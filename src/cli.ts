#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { request } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import {
  appName,
  bundle,
  control,
  home,
  hostname,
  collectServices,
  serviceDigest,
  workerd,
} from './project.ts';
import { maxPackageBytes } from './limits.ts';
import type { Command } from './server.ts';

const usage = `Myflare — self-host Workers on your machine

  myflare serve [--port 8787]
  myflare dashboard [--port 8788] [--no-open]
  myflare deploy [directory] [--host <hostname>] [--name <app>] [--void] [--access <origin>]
  myflare route <app> --host <hostname> [--keep-old-host] [--access <origin>]
  myflare list
  myflare services <app>
  myflare service-review [directory] --name <app>
  myflare approve [directory] --name <app> --host <hostname> --service <name> --sha256 <digest> [--access <origin>]
  myflare logs <app> [--service <name>]
  myflare restart <app> [--service <name>] [--access <origin>]
  myflare stop <app> --service <name> [--access <origin>]
  myflare self-test <app> --service <name> [--access <origin>]
  myflare rollback <app> [--access <origin>]
  myflare delete <app> [--access <origin>]

For protected gateways, sign in with cloudflared access login --quiet https://admin.example.com
and pass --access https://admin.example.com on each write. Only use a trusted local socket.
Set MYFLARE_HOME to use a separate app registry and data directory.
Start the server with MYFLARE_DOMAIN=example.com to assign <app>.example.com
to new apps. Redeployments keep the current hostname unless you pass --host.`;

async function accessToken(origin: string) {
  const match = /^https:\/\/([a-z0-9.-]+)\/?$/i.exec(origin);
  if (!match) {
    throw new Error('Use an HTTPS origin such as --access https://admin.example.com');
  }
  const app = 'https://' + hostname(match[1], '--access');
  try {
    const { stdout } = await promisify(execFile)('cloudflared', ['access', 'token', '--app=' + app], {
      timeout: 30_000,
      maxBuffer: 64 * 1024,
    });
    const token = stdout.trim();
    if (/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
      return token;
    }
  } catch {
    // Child process errors may contain private stdout or stderr.
  }
  throw new Error('Cannot get a Cloudflare Access token. Run cloudflared access login --quiet ' + app);
}

async function send(command: Command, { print = true, access }: { print?: boolean; access?: string } = {}) {
  const payload = JSON.stringify(command);
  const size = Buffer.byteLength(payload);
  if (size > maxPackageBytes) {
    throw new Error('Encoded deployment exceeds 256 MiB.');
  }
  const token = access === undefined ? undefined : await accessToken(access);
  const result = await new Promise<string>((accept, reject) => {
    const req = request(
      {
        socketPath: control,
        method: 'POST',
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': size,
          ...(token && { 'CF-Access-Jwt-Assertion': token }),
        },
      },
      (res) => {
        let output = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          output += chunk;
        });
        res.on('error', reject);
        res.on('end', () => (res.statusCode === 200 ? accept(output) : reject(new Error(output))));
      },
    );
    req.on('error', (error) => {
      const code = 'code' in error ? error.code : undefined;
      reject(
        code === 'ENOENT' || code === 'ECONNREFUSED'
          ? new Error('Start myflare serve first. Cannot reach ' + control)
          : error,
      );
    });
    req.end(payload);
  });
  if (print) {
    console.log(result);
  }
  return result;
}

async function main() {
  const {
    positionals: [action, target, ...extra],
    values,
  } = parseArgs({
    options: {
      service: { type: 'string' },
      sha256: { type: 'string' },
      host: { type: 'string' },
      name: { type: 'string' },
      port: { type: 'string' },
      'no-open': { type: 'boolean' },
      access: { type: 'string' },
      'keep-old-host': { type: 'boolean' },
      void: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });
  if (!action || values.help) {
    return console.log(usage);
  }
  if (
    extra.length ||
    (action !== 'deploy' && values.void) ||
    (!['deploy', 'approve', 'service-review'].includes(action) && values.name !== undefined) ||
    (action !== 'approve' && values.sha256 !== undefined) ||
    (values.service !== undefined && !['approve', 'logs', 'restart', 'stop', 'self-test'].includes(action)) ||
    (['stop', 'self-test'].includes(action) && !values.service) ||
    (action !== 'route' && values['keep-old-host']) ||
    (values.host !== undefined && !['deploy', 'route', 'approve'].includes(action)) ||
    (values.access !== undefined &&
      !['deploy', 'route', 'restart', 'rollback', 'delete', 'approve', 'stop', 'self-test'].includes(
        action,
      )) ||
    (!['serve', 'dashboard'].includes(action) && values.port !== undefined) ||
    (action !== 'dashboard' && values['no-open']) ||
    (['serve', 'list', 'dashboard'].includes(action) && target)
  ) {
    throw new Error(usage);
  }
  switch (action) {
    case 'dashboard': {
      const port = values.port === undefined ? undefined : Number(values.port);
      if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
        throw new Error('Invalid port');
      }
      const url = await send({ action, port }, { print: false });
      if (values['no-open']) {
        return console.log(url);
      }
      try {
        await promisify(execFile)(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], {
          timeout: 10_000,
        });
        console.log('Opened the private dashboard at ' + new URL(url).origin);
      } catch {
        throw new Error(
          'Could not open a browser. Run myflare dashboard --no-open to get a private access link.',
        );
      }
      return;
    }
    case 'serve': {
      const port = Number(values.port ?? 8787);
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new Error('Invalid port');
      }
      if (process.env.MYFLARE_GATEWAY !== 'node') {
        if (!process.execve) {
          throw new Error('The native gateway requires Node.js 24.11+ on macOS or Linux.');
        }
        const file = fileURLToPath(
          new URL('./myflare-gateway-' + process.platform + '-' + process.arch, import.meta.url),
        );
        try {
          accessSync(file, constants.X_OK);
        } catch {
          throw new Error(
            'Missing executable gateway for ' +
              process.platform +
              '/' +
              process.arch +
              '. Rebuild from source or set MYFLARE_GATEWAY=node.',
          );
        }
        process.execve(file, ['myflare-gateway', String(port)], {
          ...process.env,
          // On macOS the system allocator can cache multiple freed, release-sized
          // buffers. Limit the override to the gateway and respect operator settings.
          ...(process.platform === 'darwin'
            ? { MallocLargeCache: process.env.MallocLargeCache ?? '0' }
            : null),
          MYFLARE_NODE: process.execPath,
          MYFLARE_WORKERD: workerd,
          MYFLARE_HOME: home,
        });
      }
      const { serve } = await import('./server.ts');
      return serve(port);
    }
    case 'service-review':
    case 'approve': {
      const name = appName(values.name);
      const services = collectServices(resolve(target ?? '.'));
      if (!services) {
        throw new Error('No local services declared in myflare.json.');
      }
      if (action === 'service-review') {
        return console.log(
          JSON.stringify(
            Object.entries(services).map(([service, spec]) => ({
              name,
              service,
              runtime: spec.runtime,
              entry: spec.entry,
              sha256: serviceDigest(name, service, spec),
            })),
            null,
            2,
          ),
        );
      }
      const service = appName(values.service);
      const spec = services[service];
      if (
        !values.host ||
        !Object.hasOwn(services, service) ||
        values.sha256 !== serviceDigest(name, service, spec)
      ) {
        throw new Error('Verify the service source, --host and --sha256 from service-review.');
      }
      return send(
        { action, name, service, spec, host: hostname(values.host), sha256: values.sha256 },
        { access: values.access },
      );
    }
    case 'deploy': {
      const host = values.host === undefined ? undefined : hostname(values.host);
      const project = await bundle(resolve(target ?? '.'), values.name, values.void);
      return send({ action, host, ...project }, { access: values.access });
    }
    case 'route':
      if (!target || !values.host) {
        throw new Error(usage);
      }
      return send(
        {
          action,
          name: appName(target),
          host: hostname(values.host),
          keepOldHost: values['keep-old-host'],
        },
        { access: values.access },
      );
    case 'list':
      return send({ action, statusVersion: 2 });
    case 'services':
    case 'stop':
    case 'self-test':
    case 'logs':
    case 'restart':
    case 'rollback':
    case 'delete':
      return send({ action, name: appName(target), service: values.service }, { access: values.access });
    default:
      throw new Error(usage);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Myflare failed');
  process.exitCode = 1;
});
