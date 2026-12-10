import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdirSync, openSync, readSync, fstatSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { applyMigrations, validateMigrations } from './migrations.ts';
import { home, workerd, type Bundle } from './project.ts';

export function recentLogs(name: string) {
  const fd = openSync(join(home, name, 'worker.log'), 'r');
  try {
    const size = fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(size, 64 * 1024));
    readSync(fd, tail, 0, tail.length, size - tail.length);
    return tail.toString().trimEnd().split('\n').slice(-50).join('\n');
  } finally {
    closeSync(fd);
  }
}

export async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
  try {
    await exited;
  } finally {
    clearTimeout(timeout);
  }
}

function restore(root: string, files?: Record<string, string>) {
  rmSync(root, { recursive: true, force: true });
  if (!files) return;
  mkdirSync(root);
  for (const [key, data] of Object.entries(files)) {
    if (key.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('Invalid release path: ' + key);
    }
    const path = join(root, key);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data, { encoding: 'base64', flag: 'wx' });
  }
}

export function validateBundle(bundle: Bundle | undefined) {
  if (!bundle?.config || typeof bundle.source !== 'string') throw new Error('Invalid bundle');
  const { main, assets } = bundle.config;
  if (bundle.native) {
    if (!bundle.source || main || assets || bundle.migrations) throw new Error('Invalid native bundle');
    return;
  }
  // Previous releases used index.js at the app root. Keep them restartable.
  if (main === undefined) {
    if (!bundle.assets) throw new Error('Missing Worker entry or assets');
  } else if (typeof main !== 'string' || !/^(?:index\.js|worker\/[^/]+\.[cm]?js)$/.test(main) || !bundle.source) {
    throw new Error('Invalid Worker entry');
  }
  if (assets && ((assets as { directory?: string }).directory !== './public' || !bundle.assets)) {
    throw new Error('Invalid asset directory');
  }
  validateMigrations(bundle.migrations, bundle.config);
}

function workerEnv(name: string, bundle: Bundle) {
  const env: NodeJS.ProcessEnv = { TZ: 'UTC' };
  // Only project the declared secrets for this exact app. Never copy the gateway environment.
  for (const secret of (bundle.config.secrets_store_secrets ?? []) as { secret_name: string }[]) {
    const key = secret.secret_name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
    const variable = 'MYFLARE_SECRET_' + name + '__' + key;
    const value = process.env[variable];
    if (value === undefined) throw new Error('Set ' + variable + ' in the gateway environment');
    env['WORKERD_SECRET_' + key] = value;
  }
  return env;
}

export async function start(name: string, bundle: Bundle) {
  validateBundle(bundle);
  const env = workerEnv(name, bundle);
  const cwd = join(home, name);
  mkdirSync(join(cwd, 'state'), { recursive: true });
  restore(join(cwd, 'public'), bundle.assets);
  restore(join(cwd, 'worker'), bundle.modules ?? {});
  const args = ['serve', '--experimental', '-s', 'http=127.0.0.1:0', '--control-fd=3'];
  if (bundle.native) {
    writeFileSync(join(cwd, 'config.bin'), bundle.source, 'base64');
    mkdirSync(join(cwd, 'state/pyodide'), { recursive: true });
    args.push('--pyodide-bundle-disk-cache-dir=state/pyodide', '-b', 'config.bin');
  } else {
    const main = bundle.config.main as string | undefined;
    if (main) writeFileSync(join(cwd, main), bundle.source);
    writeFileSync(join(cwd, 'wrangler.json'), JSON.stringify(bundle.config));
    await applyMigrations(name, bundle);
    args.push('--data-dir=state', 'wrangler.json');
  }
  const log = openSync(join(cwd, 'worker.log'), 'a');
  let child;
  try {
    child = spawn(workerd, args, {
      cwd, env,
      stdio: ['ignore', log, log, 'pipe'],
    });
  } finally {
    closeSync(log);
  }

  const lines = createInterface({ input: child.stdio[3] as Readable });
  const ready = Promise.withResolvers<number>();
  const timeout = setTimeout(() => ready.reject(new Error('Worker startup timed out')), bundle.native ? 90_000 : 10_000);
  const failed = () => ready.reject(new Error('Startup failed. ' + recentLogs(name).slice(-1500)));
  child.once('error', ready.reject);
  child.once('exit', failed);
  try {
    lines.on('line', line => {
      try {
        const event = JSON.parse(line);
        if (event.event === 'listen' && event.socket === 'http') ready.resolve(event.port);
      } catch (error) {
        ready.reject(error);
      }
    });
    return { child, port: await ready.promise };
  } catch (error) {
    if (child.pid) await stop(child);
    throw error;
  } finally {
    child.off('exit', failed);
    lines.close();
    clearTimeout(timeout);
  }
}
