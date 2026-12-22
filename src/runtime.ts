import { isRecord } from './values.ts';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  readlinkSync,
  statSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { isReadable } from 'node:stream';
import { validateServices } from './service-manifest.ts';
import { applyMigrations, validateMigrations } from './migrations.ts';
import { appName, home, workerd } from './project.ts';
import type { Bundle } from './project.ts';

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
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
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
  if (!files) {
    return;
  }
  mkdirSync(root);
  for (const [key, data] of Object.entries(files)) {
    if (key.split('/').some((part) => !part || part === '.' || part === '..')) {
      throw new Error('Invalid release path: ' + key);
    }
    const path = join(root, key);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data, { encoding: 'base64', flag: 'wx' });
  }
}

export function validateBundle(bundle: unknown): asserts bundle is Bundle {
  if (!isRecord(bundle) || !isRecord(bundle.config) || typeof bundle.source !== 'string') {
    throw new Error('Invalid bundle');
  }
  for (const files of [bundle.assets, bundle.modules]) {
    if (
      files !== undefined &&
      (!isRecord(files) || Object.values(files).some((value) => typeof value !== 'string'))
    ) {
      throw new Error('Invalid release files');
    }
  }
  if (bundle.native !== undefined && bundle.native !== true) {
    throw new Error('Invalid native bundle');
  }
  const { main, assets } = bundle.config;
  if (bundle.native) {
    if (!bundle.source || main || assets || bundle.migrations || bundle.services !== undefined) {
      throw new Error('Invalid native bundle');
    }
    return;
  }
  // Previous releases used index.js at the app root. Keep them restartable.
  if (main === undefined) {
    if (!bundle.assets) {
      throw new Error('Missing Worker entry or assets');
    }
  } else if (
    typeof main !== 'string' ||
    !/^(?:index\.js|worker\/[^/]+\.[cm]?js)$/.test(main) ||
    !bundle.source
  ) {
    throw new Error('Invalid Worker entry');
  }
  if (assets && (!isRecord(assets) || assets.directory !== './public' || !bundle.assets)) {
    throw new Error('Invalid asset directory');
  }
  validateMigrations(bundle.migrations, bundle.config);
  validateServices(bundle.services, bundle.assets);
}

function workerEnv(name: string, bundle: Bundle) {
  const env: NodeJS.ProcessEnv = { TZ: 'UTC' };
  // Only project the declared secrets for this exact app. Never copy the gateway environment.
  const secrets = bundle.config.secrets_store_secrets ?? [];
  if (!Array.isArray(secrets)) {
    throw new Error('Invalid secrets bindings');
  }
  for (const secret of secrets) {
    if (!isRecord(secret) || typeof secret.secret_name !== 'string') {
      throw new Error('Invalid secret name');
    }
    const key = secret.secret_name.toUpperCase().replaceAll(/[^A-Z0-9]/g, '_');
    const variable = 'MYFLARE_SECRET_' + name + '__' + key;
    const value = process.env[variable];
    if (value === undefined) {
      throw new Error('Set ' + variable + ' in the gateway environment');
    }
    env['WORKERD_SECRET_' + key] = value;
  }
  return env;
}

// macOS derives a process name from its executable. Keep one private link per
// app for the life of the gateway, including restarts, updates and rollbacks.
const processLinks = new Map<string, string>();

function removeLinkDirectory(directory: string) {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    console.warn('Failed to remove process link', error);
  }
}

export function releaseProcessLink(name: string) {
  const file = processLinks.get(name);
  if (file) {
    processLinks.delete(name);
    removeLinkDirectory(dirname(file));
  }
}

function executableFor(name: string, label: string) {
  const existing = processLinks.get(name);
  if (existing) {
    // Only reuse our own link if it still targets the installed runtime.
    const actual = lstatSync(existing);
    if (process.platform === 'linux') {
      if (actual.isSymbolicLink() && readlinkSync(existing) === workerd) {
        return existing;
      }
    } else {
      const expected = statSync(workerd);
      if (actual.isFile() && actual.dev === expected.dev && actual.ino === expected.ino) {
        return existing;
      }
    }
    throw new Error('Unexpected workerd executable for ' + name);
  }

  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(home, '.runtime-'));
    const file = join(dir, label);
    if (process.platform === 'linux') {
      symlinkSync(workerd, file);
    } else {
      linkSync(workerd, file);
    }
    processLinks.set(name, file);
    return file;
  } catch {
    // For example, hard links cannot cross volumes. Keep the label in ps.
    if (dir) {
      removeLinkDirectory(dir);
    }
    return workerd;
  }
}

function spawnWorker(name: string, args: Array<string>, cwd: string, env: NodeJS.ProcessEnv, log: number) {
  const label = 'mf-' + appName(name);
  return spawn(executableFor(name, label), args, {
    cwd,
    env,
    argv0: label,
    stdio: ['ignore', log, log, 'pipe'],
  });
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
    const main = bundle.config.main;
    if (typeof main === 'string' && main) {
      writeFileSync(join(cwd, main), bundle.source);
    }
    writeFileSync(join(cwd, 'wrangler.json'), JSON.stringify(bundle.config));
    await applyMigrations(name, bundle);
    args.push('--data-dir=state', 'wrangler.json');
  }
  const log = openSync(join(cwd, 'worker.log'), 'a');
  let child;
  try {
    child = spawnWorker(name, args, cwd, env, log);
  } finally {
    closeSync(log);
  }

  const control = child.stdio[3];
  if (!control || !('read' in control) || !isReadable(control)) {
    if (child.pid) {
      await stop(child);
    }
    throw new Error('Missing workerd control stream');
  }
  const lines = createInterface({ input: control });
  const ready = Promise.withResolvers<number>();
  const timeout = setTimeout(
    () => ready.reject(new Error('Worker startup timed out')),
    bundle.native ? 90_000 : 10_000,
  );
  const failed = (code: number | null, signal: NodeJS.Signals | null) => {
    const reason = signal ?? 'exit code ' + String(code);
    const details = recentLogs(name).slice(-1500);
    ready.reject(
      new Error('Startup failed for ' + name + ' (' + reason + ')' + (details ? ': ' + details : '')),
    );
  };
  child.once('error', ready.reject);
  child.once('exit', failed);
  try {
    lines.on('line', (line) => {
      try {
        const event: unknown = JSON.parse(line);
        if (
          isRecord(event) &&
          event.event === 'listen' &&
          event.socket === 'http' &&
          typeof event.port === 'number'
        ) {
          ready.resolve(event.port);
        }
      } catch (error) {
        ready.reject(error);
      }
    });
    return { child, port: await ready.promise };
  } catch (error) {
    if (child.pid) {
      await stop(child);
    }
    throw error;
  } finally {
    child.off('exit', failed);
    lines.close();
    clearTimeout(timeout);
  }
}
