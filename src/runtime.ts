import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdirSync, openSync, readSync, fstatSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { home, type Bundle } from './project.ts';

const workerd = createRequire(import.meta.url).resolve('workerd/bin/workerd');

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

export async function start(name: string, bundle: Bundle) {
  const cwd = join(home, name);
  mkdirSync(join(cwd, 'state'), { recursive: true });
  const assets = join(cwd, 'public');
  // Restore the complete asset snapshot for this release, including on rollback.
  rmSync(assets, { recursive: true, force: true });
  if (bundle.assets) {
    mkdirSync(assets);
    for (const [key, data] of Object.entries(bundle.assets)) {
      if (key.split('/').some(part => !part || part === '.' || part === '..')) {
        throw new Error('Invalid asset path: ' + key);
      }
      const path = join(assets, key);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, data, { encoding: 'base64', flag: 'wx' });
    }
  }
  writeFileSync(join(cwd, 'index.js'), bundle.source);
  writeFileSync(join(cwd, 'wrangler.json'), JSON.stringify(bundle.config));
  const log = openSync(join(cwd, 'worker.log'), 'a');
  let child;
  try {
    child = spawn(workerd, [
      'serve', ...(bundle.assets ? ['--experimental'] : []),
      'wrangler.json', '--data-dir=state', '-s', 'http=127.0.0.1:0', '--control-fd=3',
    ], {
      cwd,
      env: { TZ: 'UTC' },
      stdio: ['ignore', log, log, 'pipe'],
    });
  } finally {
    closeSync(log);
  }

  const lines = createInterface({ input: child.stdio[3] as Readable });
  const ready = Promise.withResolvers<number>();
  const timeout = setTimeout(() => ready.reject(new Error('Worker startup timed out')), 10000);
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
