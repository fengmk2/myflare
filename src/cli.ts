#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { request } from 'node:http';
import { resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { appName, bundle, control, hostname } from './project.ts';
import { maxPackageBytes } from './limits.ts';
import type { Command } from './server.ts';

const usage = `Myflare — self-host Workers on your machine

  myflare serve [--port 8787]
  myflare dashboard [--port 8788] [--no-open]
  myflare deploy [directory] [--host <hostname>] [--name <app>] [--void] [--access <origin>]
  myflare route <app> --host <hostname> [--keep-old-host] [--access <origin>]
  myflare list
  myflare logs <app>
  myflare restart <app> [--access <origin>]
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
    (action !== 'deploy' && (values.name !== undefined || values.void)) ||
    (action !== 'route' && values['keep-old-host']) ||
    (values.host !== undefined && !['deploy', 'route'].includes(action)) ||
    (values.access !== undefined && !['deploy', 'route', 'restart', 'rollback', 'delete'].includes(action)) ||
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
      const { serve } = await import('./server.ts');
      return serve(port);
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
      return send({ action });
    case 'logs':
    case 'restart':
    case 'rollback':
    case 'delete':
      return send({ action, name: appName(target) }, { access: values.access });
    default:
      throw new Error(usage);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Myflare failed');
  process.exitCode = 1;
});
