#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { request } from 'node:http';
import { resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { appName, bundle, control, hostname } from './project.ts';
import type { Command } from './server.ts';

const usage = `Myflare — self-host Workers on your machine

  myflare serve [--port 8787]
  myflare dashboard [--port 8788] [--no-open]
  myflare deploy [directory] [--host <hostname>] [--name <app>] [--void]
  myflare list
  myflare logs <app>
  myflare restart <app>
  myflare rollback <app>
  myflare delete <app>

Set MYFLARE_HOME to use a separate app registry and data directory.
Start the server with MYFLARE_DOMAIN=example.com to assign <app>.example.com
to new apps. Redeployments keep the current hostname unless you pass --host.`;

async function send(command: Command, print = true) {
  const payload = JSON.stringify(command);
  const result = await new Promise<string>((accept, reject) => {
    const req = request({
      socketPath: control, method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, res => {
      let output = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { output += chunk; });
      res.on('error', reject);
      res.on('end', () => res.statusCode === 200 ? accept(output) : reject(new Error(output)));
    });
    req.on('error', error => {
      const code = (error as NodeJS.ErrnoException).code;
      reject(code === 'ENOENT' || code === 'ECONNREFUSED'
        ? new Error('Start myflare serve first. Cannot reach ' + control)
        : error);
    });
    req.end(payload);
  });
  if (print) console.log(result);
  return result;
}

async function main() {
  const { positionals: [action, target, ...extra], values } = parseArgs({
    options: {
      host: { type: 'string' }, name: { type: 'string' }, port: { type: 'string' },
      'no-open': { type: 'boolean' },
      void: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });
  if (!action || values.help) return console.log(usage);
  if (extra.length || (action !== 'deploy' && (values.host || values.name || values.void)) ||
      (!['serve', 'dashboard'].includes(action) && values.port !== undefined) ||
      (action !== 'dashboard' && values['no-open']) || (['serve', 'list', 'dashboard'].includes(action) && target)) {
    throw new Error(usage);
  }
  switch (action) {
    case 'dashboard': {
      const port = values.port === undefined ? undefined : Number(values.port);
      if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('Invalid port');
      const url = await send({ action, port }, false);
      if (values['no-open']) return console.log(url);
      try {
        await promisify(execFile)(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { timeout: 10000 });
        console.log('Opened the private dashboard at ' + new URL(url).origin);
      } catch {
        throw new Error('Could not open a browser. Run myflare dashboard --no-open to get a private access link.');
      }
      return;
    }
    case 'serve': {
      const port = Number(values.port ?? 8787);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
      const { serve } = await import('./server.ts');
      return serve(port);
    }
    case 'deploy': {
      const host = values.host === undefined ? undefined : hostname(values.host);
      const project = await bundle(resolve(target ?? '.'), values.name, values.void);
      return send({ action, host, ...project });
    }
    case 'list':
      return send({ action });
    case 'logs':
    case 'restart':
    case 'rollback':
    case 'delete':
      return send({ action, name: appName(target) });
    default:
      throw new Error(usage);
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
