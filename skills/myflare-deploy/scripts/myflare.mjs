#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { client, setup } from './client.mjs';

const usage = `Myflare Deploy • Node.js 24.11+ on macOS, Linux or WSL
  setup
  status [--name APP] (--ssh ALIAS | --local)
  plan [DIR] [--void] [--name APP] [--host HOST]
  deploy [DIR] [--void] [--name APP] [--host HOST] [--update] (--ssh ALIAS | --local)
  pack [DIR] [--void] [--name APP] [--host HOST] --out FILE
  inspect FILE
  apply FILE --name APP --sha256 HASH [--update] (--ssh ALIAS | --local)

MYFLARE_SSH can supply the alias. MYFLARE_SSH_CONFIG optionally selects a trusted SSH config.
Only setup installs dependencies. plan, pack and inspect never contact the gateway.
Only deploy and apply publish. --update requires an existing app and keeps its hostname.`;
const MAX = 32 * 1024 * 1024;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const print = obj => console.log(JSON.stringify(obj, null, 2));
const fail = message => { throw new Error(message); };
const appPattern = /^[a-z0-9][a-z0-9_-]{0,62}$/;
function appName(name) {
  if (typeof name !== 'string' || !appPattern.test(name)) fail('Invalid Myflare app name');
  return name;
}
function hostName(host) {
  if (host === undefined) return;
  if (typeof host !== 'string' || host.length > 253 || !host.split('.').every(
    part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))) fail('Expected an exact hostname without scheme or port');
  return host.toLowerCase();
}

// The command is constant. No project name, path or release bytes enter a remote shell command.
const remote = "curl -q --silent --show-error --noproxy '*' --max-time 180 --unix-socket \"${MYFLARE_HOME:-$HOME/.local/share/myflare}/control.sock\" --header 'Content-Type: application/json' --data-binary @- --write-out '\\n%{http_code}' http://localhost/";
function transport(options) {
  const alias = options.ssh ?? process.env.MYFLARE_SSH;
  if (options.local && (options.ssh !== undefined || alias)) fail('Choose one destination. Unset MYFLARE_SSH before --local.');
  if (options.local) return { target: 'local', bin: '/bin/sh', args: ['-c', remote] };
  if (!alias || !/^(?:[a-zA-Z0-9_][\w.-]*@)?[a-zA-Z0-9][\w.-]*$/.test(alias)) {
    fail('Specify an authorized SSH alias using --ssh or MYFLARE_SSH. No automatic local fallback.');
  }
  const config = process.env.MYFLARE_SSH_CONFIG;
  const args = [
    ...(config ? ['-F', resolve(config)] : []), '-T', '-oBatchMode=yes', '-oConnectTimeout=10',
    '-oStrictHostKeyChecking=yes', '-oForwardAgent=no', '-oClearAllForwardings=yes', '--', alias, remote,
  ];
  return { target: alias, bin: 'ssh', args };
}

function send(dest, input) {
  const result = spawnSync(dest.bin, dest.args, {
    input, encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 200_000,
  });
  if (result.error || result.status !== 0) {
    // Keep remote stdout, arbitrary server banners and command bodies out of diagnostics.
    const reason = result.error?.code || (result.stderr.includes('Host key verification failed') ? 'host key unverified'
      : result.stderr.includes('Permission denied') ? 'SSH authentication denied' : 'exit ' + result.status);
    fail('Transport failed (' + reason + '). Check SSH, remote curl and the private Myflare socket.');
  }
  const match = /^([\s\S]*)\n(\d{3})$/.exec(result.stdout);
  if (!match) fail('Unexpected gateway response. Check remote shell startup output.');
  if (match[2] !== '200') {
    const reason = match[1].split('\n')[0];
    if (/^(?:Hostname already assigned|Hostname reserved|Pass --host|Set MYFLARE_SECRET_|Deployment exceeds)/.test(reason)) {
      fail(reason.slice(0, 180));
    }
    fail('The gateway rejected the request (HTTP ' + match[2] + '). Check the app log privately on the host.');
  }
  return match[1];
}

function inventory(dest) {
  const body = send(dest, '{"action":"list"}');
  if (body === 'No apps deployed.') return [];
  return body.split('\n').map(line => {
    const [name, host, state, extra] = line.split('\t');
    if (!host || extra !== undefined || !['running', 'stopped'].includes(state)) fail('Unexpected list response');
    return { name: appName(name), host: hostName(host), state };
  });
}

function release(name, host, bundle) {
  appName(name);
  if (!bundle?.config || bundle.config.name !== name || typeof bundle.source !== 'string') fail('Invalid Myflare release');
  const data = Buffer.from(JSON.stringify({ action: 'deploy', name, host: hostName(host), bundle }));
  if (data.length > MAX) fail('Encoded release exceeds 32 MiB');
  const summary = {
    name, host: hostName(host) ?? '(existing hostname or gateway default)',
    bytes: data.length, sha256: hash(data), native: !!bundle.native,
    assets: Object.keys(bundle.assets || {}).length, modules: Object.keys(bundle.modules || {}).length,
    migrations: (bundle.migrations || []).map(file => [file.binding, file.name]),
    settings: Object.keys(bundle.config).sort(), variables: Object.keys(bundle.config.vars || {}).sort(),
  };
  return { name, host: hostName(host), data, summary };
}

function readPackage(file) {
  const stat = file && statSync(file);
  if (!stat || !stat.isFile() || stat.size > MAX) fail('Expected a release file up to 32 MiB');
  const bytes = readFileSync(file);
  let parsed;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch { fail('Invalid release JSON'); }
  if (parsed?.action !== 'deploy') fail('Only deployment packages are accepted');
  const item = release(parsed.name, parsed.host, parsed.bundle);
  if (!item.data.equals(bytes)) fail('Expected an unchanged release produced by pack');
  return item;
}

function publish(dest, item, update) {
  const apps = inventory(dest);
  const current = apps.find(app => app.name === item.name);
  if (current && !update) fail('App already exists at ' + current.host + '. Use --update only for an intended replacement.');
  if (!current && update) fail('App does not exist. --update cannot create a new app.');
  if (current && item.host && current.host !== item.host) fail('Refusing to change an existing hostname.');
  if (item.host && apps.some(app => app.name !== item.name && app.host === item.host)) fail('Hostname belongs to another app.');
  try {
    const reply = send(dest, item.data);
    const prefix = item.name + ' is running on ';
    if (!reply.startsWith(prefix)) fail('Unknown deployment response.');
    const url = new URL(reply.slice(prefix.length));
    const after = inventory(dest).find(app => app.name === item.name);
    if (!after || after.state !== 'running' || after.host !== url.hostname ||
        (current && current.host !== after.host) || (item.host && item.host !== after.host)) {
      fail('The resulting route or process differs from the plan.');
    }
    print({ target: dest.target, ...after, url: url.origin, sha256: item.summary.sha256 });
  } catch (error) {
    fail(error.message + ' Check status and the live app before attempting another deployment.');
  }
}

async function main() {
  const { positionals: [action, path, ...rest], values: options } = parseArgs({
    allowPositionals: true,
    options: {
      name: { type: 'string' }, host: { type: 'string' }, ssh: { type: 'string' },
      void: { type: 'boolean' }, update: { type: 'boolean' }, local: { type: 'boolean' },
      out: { type: 'string' }, sha256: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (options.help || !action) return console.log(usage);
  const modes = {
    setup: [], status: ['name', 'ssh', 'local'], inspect: [],
    plan: ['name', 'host', 'void'], pack: ['name', 'host', 'void', 'out'],
    deploy: ['name', 'host', 'void', 'ssh', 'local', 'update'],
    apply: ['name', 'sha256', 'ssh', 'local', 'update'],
  };
  if (!Object.hasOwn(modes, action) || rest.length || (['setup', 'status'].includes(action) && path) ||
      Object.keys(options).some(key => !modes[action].includes(key))) fail(usage);
  if (options.name !== undefined) appName(options.name);
  if (action === 'setup') return print(setup());
  if (action === 'status') {
    const dest = transport(options);
    const apps = inventory(dest).filter(app => !options.name || app.name === options.name);
    return print({ target: dest.target, apps });
  }
  if (action === 'inspect' || action === 'apply') {
    const item = readPackage(path);
    if (action === 'inspect') return print(item.summary);
    if (item.name !== options.name || item.summary.sha256 !== options.sha256) fail('App name or SHA-256 does not match the trusted handoff.');
    return publish(transport(options), item, options.update);
  }
  const { bundle } = await client();
  const project = await bundle(resolve(path || '.'), options.name, options.void);
  const item = release(project.name, options.host, project.bundle);
  if (action === 'plan') return print(item.summary);
  if (action === 'pack') {
    if (!options.out) fail('pack requires --out FILE');
    writeFileSync(options.out, item.data, { flag: 'wx', mode: 0o600 });
    return print({ file: resolve(options.out), ...item.summary });
  }
  publish(transport(options), item, options.update);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
