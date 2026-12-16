#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { accessClient, adminOrigin, deploymentLimits, isRecord, upload } from './access.ts';
import { client, setup } from './client.ts';

const usage = `Myflare Deploy • Node.js 24.11+ on macOS, Linux or WSL
  setup
  login [--admin HTTPS_ORIGIN]
  status [--name APP] [--admin HTTPS_ORIGIN | --ssh ALIAS | --local]
  plan [DIR] [--void] [--name APP] [--host HOST]
  deploy [DIR] [--void] [--name APP] [--host HOST] [--update] [--admin HTTPS_ORIGIN | --ssh ALIAS | --local]
  pack [DIR] [--void] [--name APP] [--host HOST] --out FILE
  inspect FILE
  apply FILE --name APP --sha256 HASH [--update] [--admin HTTPS_ORIGIN | --ssh ALIAS | --local]

Set --admin, MYFLARE_ADMIN or ~/.config/myflare/admin to a trusted HTTPS origin. No public default.
MYFLARE_SSH can supply the alias. MYFLARE_SSH_CONFIG optionally selects a trusted SSH config.
Only setup installs dependencies. plan, pack and inspect never contact the gateway.
Only deploy and apply publish. --update requires an existing app and keeps its hostname.`;
const MiB = 1024 * 1024;
const MAX = 256 * MiB;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const print = (obj: unknown) => console.log(JSON.stringify(obj, null, 2));
function fail(message: string): never {
  throw new Error(message);
}
function messageOf(error: unknown) {
  return error instanceof Error ? error.message : 'Unexpected Myflare error.';
}
const appPattern = /^[a-z0-9][a-z0-9_-]{0,62}$/;
function appName(name: unknown) {
  if (typeof name !== 'string' || !appPattern.test(name)) {
    fail('Invalid Myflare app name');
  }
  return name;
}
function hostName(host: unknown) {
  if (
    typeof host !== 'string' ||
    host.length > 253 ||
    !host.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))
  ) {
    fail('Expected an exact hostname without scheme or port');
  }
  return host.toLowerCase();
}

// The command is constant. No project name, path or release bytes enter a remote shell command.
const remote =
  "curl -q --silent --show-error --noproxy '*' --max-time 180 --unix-socket \"${MYFLARE_HOME:-$HOME/.local/share/myflare}/control.sock\" --header 'Content-Type: application/json' --data-binary @- --write-out '\\n%{http_code}' http://localhost/";
interface TransportOptions {
  admin?: string;
  local?: boolean;
  ssh?: string;
}

interface SocketDestination {
  https: false;
  target: string;
  bin: string;
  args: Array<string>;
}

interface HttpsDestination {
  https: true;
  target: string;
  api?: ReturnType<typeof accessClient>;
}

type Destination = SocketDestination | HttpsDestination;

function transport(options: TransportOptions): Destination {
  const alias = options.ssh ?? process.env.MYFLARE_SSH;
  const admin = options.admin ?? process.env.MYFLARE_ADMIN;
  if ([options.local, alias !== undefined, admin !== undefined].filter(Boolean).length > 1) {
    fail('Choose one destination. Check --admin, --local, --ssh, MYFLARE_ADMIN and MYFLARE_SSH.');
  }
  if (!options.local && alias === undefined) {
    return { target: adminOrigin(admin), https: true };
  }
  if (options.local) {
    return { https: false, target: 'local', bin: '/bin/sh', args: ['-c', remote] };
  }
  if (!alias || !/^(?:[a-zA-Z0-9_][\w.-]*@)?[a-zA-Z0-9][\w.-]*$/.test(alias)) {
    fail('Specify an authorized SSH alias using --ssh or MYFLARE_SSH. No automatic local fallback.');
  }
  const config = process.env.MYFLARE_SSH_CONFIG;
  const args = [
    ...(config ? ['-F', resolve(config)] : []),
    '-T',
    '-oBatchMode=yes',
    '-oConnectTimeout=10',
    '-oStrictHostKeyChecking=yes',
    '-oForwardAgent=no',
    '-oClearAllForwardings=yes',
    '--',
    alias,
    remote,
  ];
  return { https: false, target: alias, bin: 'ssh', args };
}

function send(dest: SocketDestination, input: string | Buffer) {
  const result = spawnSync(dest.bin, dest.args, {
    input,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
    timeout: 200_000,
  });
  if (result.error || result.status !== 0) {
    // Keep remote stdout, arbitrary server banners and command bodies out of diagnostics.
    const reason =
      result.error && 'code' in result.error
        ? String(result.error.code)
        : result.stderr?.includes('Host key verification failed')
          ? 'host key unverified'
          : result.stderr?.includes('Permission denied')
            ? 'SSH authentication denied'
            : 'exit ' + result.status;
    fail('Transport failed (' + reason + '). Check SSH, remote curl and the private Myflare socket.');
  }
  const match = /^([\s\S]*)\n(\d{3})$/.exec(result.stdout);
  if (!match) {
    fail('Unexpected gateway response. Check remote shell startup output.');
  }
  if (match[2] === '403') {
    fail('Cloudflare Access authentication required. Use the HTTPS deployment flow.');
  }
  if (match[2] !== '200') {
    const reason = match[1].split('\n')[0];
    if (
      /^(?:Hostname already assigned|Hostname reserved|Pass --host|Set MYFLARE_SECRET_|Deployment exceeds)/.test(
        reason,
      )
    ) {
      fail(reason.slice(0, 180));
    }
    fail(
      'The gateway rejected the request (HTTP ' + match[2] + '). Check the app log privately on the host.',
    );
  }
  return match[1];
}

async function inventory(dest: Destination) {
  if (dest.https) {
    const api = dest.api ?? accessClient(dest.target);
    const snapshot = await api();
    if (!Array.isArray(snapshot.apps)) {
      fail('Unexpected gateway inventory.');
    }
    const deployEnabled = snapshot.deployEnabled === true;
    const limits = deploymentLimits(snapshot);
    const hasLimits = snapshot.maxDeploymentBytes !== undefined && snapshot.chunkBytes !== undefined;
    const apps = snapshot.apps.map((app: unknown) => {
      if (!isRecord(app) || !app.host || (app.status !== 'running' && app.status !== 'stopped')) {
        fail('Unexpected gateway app status.');
      }
      const host = hostName(app.host);
      if (!matchesAppUrl(app.url, host)) {
        fail('Unexpected gateway app URL.');
      }
      return { name: appName(app.name), host, state: app.status };
    });
    return { ...dest, api, deployEnabled, limits, hasLimits, apps };
  }
  const body = send(dest, '{"action":"list"}');
  const apps =
    body === 'No apps deployed.'
      ? []
      : body.split('\n').map((line) => {
          const [name, host, state, extra] = line.split('\t');
          if (!host || extra !== undefined || !['running', 'stopped'].includes(state)) {
            fail('Unexpected list response');
          }
          return { name: appName(name), host: hostName(host), state };
        });
  return { ...dest, apps };
}

// Admin API traffic always uses HTTPS. A gateway may also manage a local-only Worker.
function matchesAppUrl(url: unknown, host: unknown): url is string {
  if (typeof url !== 'string' || !host) {
    return false;
  }
  const name = hostName(host);
  if (name === 'localhost' || name.endsWith('.localhost') || name === '127.0.0.1') {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' && parsed.hostname === name && parsed.origin === url;
  }
  return url === 'https://' + name;
}

function metadataKeys(value: unknown) {
  if (value === undefined) {
    return [];
  }
  if (!isRecord(value)) {
    fail('Invalid Myflare release');
  }
  return Object.keys(value);
}

function release(rawName: unknown, rawHost: unknown, bundle: unknown) {
  const name = appName(rawName);
  const host = rawHost === undefined ? undefined : hostName(rawHost);
  if (
    !isRecord(bundle) ||
    !isRecord(bundle.config) ||
    bundle.config.name !== name ||
    typeof bundle.source !== 'string'
  ) {
    fail('Invalid Myflare release');
  }
  const data = Buffer.from(JSON.stringify({ action: 'deploy', name, host, bundle }));
  if (data.length > MAX) {
    fail(`Encoded release exceeds ${MAX / MiB} MiB`);
  }
  const migrations = bundle.migrations ?? [];
  if (!Array.isArray(migrations)) {
    fail('Invalid release migrations');
  }
  const summary = {
    name,
    host: host ?? '(existing hostname or gateway default)',
    bytes: data.length,
    sha256: hash(data),
    native: !!bundle.native,
    assets: metadataKeys(bundle.assets).length,
    modules: metadataKeys(bundle.modules).length,
    migrations: migrations.map((file: unknown) => {
      if (!isRecord(file) || typeof file.binding !== 'string' || typeof file.name !== 'string') {
        fail('Invalid release migration');
      }
      return [file.binding, file.name];
    }),
    settings: Object.keys(bundle.config).sort(),
    variables: metadataKeys(bundle.config.vars).sort(),
  };
  return { name, host, data, summary };
}

function readPackage(file?: string) {
  if (!file) {
    fail('Expected a release file');
  }
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > MAX) {
    fail(`Expected a release file up to ${MAX / MiB} MiB`);
  }
  const bytes = readFileSync(file);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('Invalid release JSON');
  }
  if (!isRecord(parsed) || parsed.action !== 'deploy') {
    fail('Only deployment packages are accepted');
  }
  const item = release(parsed.name, parsed.host, parsed.bundle);
  if (!item.data.equals(bytes)) {
    fail('Expected an unchanged release produced by pack');
  }
  return item;
}

async function publish(destination: Destination, item: ReturnType<typeof release>, update = false) {
  if (destination.https && item.summary.native) {
    fail('Native config.capnp requires the trusted gateway CLI with --access on a protected gateway.');
  }
  const dest = await inventory(destination);
  const { apps } = dest;
  if (dest.https && !dest.deployEnabled) {
    fail('HTTPS deployment is disabled on this gateway.');
  }
  if (dest.https && item.data.length > dest.limits.maxDeploymentBytes) {
    const limit = dest.limits.maxDeploymentBytes;
    const size = limit % MiB === 0 ? `${limit / MiB} MiB` : `${limit} bytes`;
    fail(
      `Encoded release exceeds this gateway's deployment limit of ${size}. Reduce the release or upgrade the gateway.`,
    );
  }
  const current = apps.find((app) => app.name === item.name);
  if (current && !update) {
    fail('App already exists at ' + current.host + '. Use --update only for an intended replacement.');
  }
  if (!current && update) {
    fail('App does not exist. --update cannot create a new app.');
  }
  if (current && item.host && current.host !== item.host) {
    fail('Refusing to change an existing hostname.');
  }
  if (item.host && apps.some((app) => app.name !== item.name && app.host === item.host)) {
    fail('Hostname belongs to another app.');
  }
  try {
    let url;
    if (dest.https) {
      const reply = await upload(dest.api, item, update, dest.limits.chunkBytes);
      if (
        reply?.name !== item.name ||
        reply.sha256 !== item.summary.sha256 ||
        reply.status !== 'running' ||
        !matchesAppUrl(reply.url, reply.host)
      ) {
        fail('Deployment receipt did not match the release.');
      }
      url = new URL(reply.url);
    } else {
      const reply = send(dest, item.data);
      const prefix = item.name + ' is running on ';
      if (!reply.startsWith(prefix)) {
        fail('Unknown deployment response.');
      }
      url = new URL(reply.slice(prefix.length));
    }
    const after = (await inventory(dest)).apps.find((app) => app.name === item.name);
    if (
      !after ||
      after.state !== 'running' ||
      after.host !== url.hostname ||
      (current && current.host !== after.host) ||
      (item.host && item.host !== after.host)
    ) {
      fail('The resulting route or process differs from the plan.');
    }
    print({ target: dest.target, ...after, url: url.origin, sha256: item.summary.sha256 });
  } catch (error) {
    fail(messageOf(error) + ' Check status and the live app before attempting another deployment.');
  }
}

async function main() {
  const {
    positionals: [action, path, ...rest],
    values: options,
  } = parseArgs({
    allowPositionals: true,
    options: {
      name: { type: 'string' },
      host: { type: 'string' },
      ssh: { type: 'string' },
      admin: { type: 'string' },
      void: { type: 'boolean' },
      update: { type: 'boolean' },
      local: { type: 'boolean' },
      out: { type: 'string' },
      sha256: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (options.help || !action) {
    return console.log(usage);
  }
  const modes: Record<string, Array<string>> = {
    setup: [],
    login: ['admin'],
    status: ['name', 'admin', 'ssh', 'local'],
    inspect: [],
    plan: ['name', 'host', 'void'],
    pack: ['name', 'host', 'void', 'out'],
    deploy: ['name', 'host', 'void', 'admin', 'ssh', 'local', 'update'],
    apply: ['name', 'sha256', 'admin', 'ssh', 'local', 'update'],
  };
  if (
    !Object.hasOwn(modes, action) ||
    rest.length ||
    (['setup', 'status', 'login'].includes(action) && path) ||
    Object.keys(options).some((key) => !modes[action].includes(key))
  ) {
    fail(usage);
  }
  if (options.name !== undefined) {
    appName(options.name);
  }
  if (action === 'setup') {
    return print(setup());
  }
  if (action === 'status' || action === 'login') {
    const dest = transport(options);
    if (action === 'login') {
      if (!dest.https) {
        fail('Login uses HTTPS. Unset MYFLARE_SSH before signing in.');
      }
      dest.api = accessClient(dest.target, true);
    }
    const snapshot = await inventory(dest);
    const apps = snapshot.apps.filter((app) => !options.name || app.name === options.name);
    if (!snapshot.https) {
      return print({ target: dest.target, apps });
    }
    return print({
      target: dest.target,
      deployEnabled: snapshot.deployEnabled,
      ...(action === 'login'
        ? { authenticated: true }
        : { apps, ...(snapshot.hasLimits && snapshot.limits) }),
    });
  }
  if (action === 'inspect' || action === 'apply') {
    const item = readPackage(path);
    if (action === 'inspect') {
      return print(item.summary);
    }
    if (item.name !== options.name || item.summary.sha256 !== options.sha256) {
      fail('App name or SHA-256 does not match the trusted handoff.');
    }
    return publish(transport(options), item, options.update);
  }
  const bundler = await client();
  const project = await bundler.bundle(resolve(path || '.'), options.name, options.void);
  const item = release(project.name, options.host, project.bundle);
  if (action === 'plan') {
    return print(item.summary);
  }
  if (action === 'pack') {
    if (!options.out) {
      fail('pack requires --out FILE');
    }
    writeFileSync(options.out, item.data, { flag: 'wx', mode: 0o600 });
    return print({ file: resolve(options.out), ...item.summary });
  }
  return publish(transport(options), item, options.update);
}

try {
  await main();
} catch (error) {
  console.error(messageOf(error));
  process.exitCode = 1;
}
