import { once } from 'node:events';
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createGateway } from './gateway.ts';
import { appName, control, home, hostname, type Bundle } from './project.ts';
import { recentLogs, start, stop } from './runtime.ts';

interface App {
  name: string;
  host: string;
  current: string;
  previous: string | null;
}

export interface Command {
  action: string;
  name?: string;
  host?: string;
  bundle?: Bundle;
}

async function readCommand(req: IncomingMessage): Promise<Command> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 32 * 1024 * 1024) throw new Error('Deployment exceeds 32 MiB');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

async function checkSocket() {
  if (Buffer.byteLength(control) > 103) throw new Error('Choose a shorter MYFLARE_HOME for the Unix socket');
  if (!lstatSync(control, { throwIfNoEntry: false })?.isSocket()) return;
  const probe = createConnection(control);
  try {
    await once(probe, 'connect');
    throw new Error('Myflare is already running in ' + home);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw error;
    unlinkSync(control);
  } finally {
    probe.destroy();
  }
}

export async function serve(port: number) {
  const domain = process.env.MYFLARE_DOMAIN && hostname(process.env.MYFLARE_DOMAIN, 'MYFLARE_DOMAIN');
  process.umask(0o077);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if ((lstatSync(home).mode & 0o077) !== 0) throw new Error('MYFLARE_HOME must be private (chmod 700): ' + home);
  await checkSocket();
  const db = new DatabaseSync(join(home, 'registry.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS apps (name TEXT PRIMARY KEY, host TEXT NOT NULL UNIQUE, current TEXT NOT NULL, previous TEXT)');
  const lookup = db.prepare('SELECT * FROM apps WHERE name = ?');
  const all = db.prepare('SELECT * FROM apps ORDER BY name');
  const save = db.prepare(`INSERT INTO apps VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET
    host=excluded.host, current=excluded.current, previous=excluded.previous`);
  const active = new Map<string, Awaited<ReturnType<typeof start>>>();
  let closing = false;

  // Serialize control requests and crash recovery so two processes never own the same SQLite state.
  let pending = Promise.resolve();
  function enqueue<T>(fn: () => Promise<T>) {
    const task = pending.then(fn);
    pending = task.then(() => {}, () => {});
    return task;
  }

  async function halt(host: string) {
    const running = active.get(host);
    active.delete(host);
    if (running) await stop(running.child);
  }

  async function launch(app: App) {
    const runtime = await start(app.name, JSON.parse(app.current));
    active.set(app.host, runtime);
    runtime.child.once('exit', () => {
      if (closing || active.get(app.host) !== runtime) return;
      active.delete(app.host);
      console.error(app.name + ' stopped unexpectedly. Retrying in 3 seconds.');
      setTimeout(() => {
        if (closing) return;
        enqueue(async () => {
          const saved = lookup.get(app.name) as unknown as App | undefined;
          if (saved && !active.has(saved.host)) await launch(saved);
        }).catch(console.error);
      }, 3000).unref();
    });
  }

  async function run(command: Command) {
    if (command.action === 'list') {
      return (all.all() as unknown as App[]).map(app =>
        [app.name, app.host, active.has(app.host) ? 'running' : 'stopped'].join('\t')
      ).join('\n') || 'No apps deployed.';
    }
    const name = appName(command.name);
    const old = lookup.get(name) as unknown as App | undefined;
    if (!old && command.action !== 'deploy') throw new Error('Unknown app: ' + name);
    if (command.action === 'logs') return recentLogs(name);
    if (command.action === 'delete') {
      db.prepare('DELETE FROM apps WHERE name = ?').run(name);
      await halt(old!.host);
      return 'Removed ' + name + '. Data retained in ' + join(home, name);
    }

    let next: App;
    switch (command.action) {
      case 'deploy': {
        const requested = command.host ?? old?.host;
        if (requested === undefined && !domain) {
          throw new Error('Pass --host for a new app or set MYFLARE_DOMAIN when starting myflare serve.');
        }
        const host = hostname(requested ?? `${name}.${domain}`);
        if (db.prepare('SELECT name FROM apps WHERE host = ? AND name <> ?').get(host, name)) {
          throw new Error('Hostname already assigned: ' + host);
        }
        if (!command.bundle?.source || command.bundle.config?.main !== 'index.js') throw new Error('Invalid bundle');
        next = { name, host, current: JSON.stringify(command.bundle), previous: old?.current ?? null };
        break;
      }
      case 'rollback':
        if (!old?.previous) throw new Error('No previous version for ' + name);
        next = { ...old, current: old.previous, previous: old.current };
        break;
      case 'restart':
        next = old!;
        break;
      default:
        throw new Error('Unknown command');
    }
    if (old) await halt(old.host);
    try {
      await launch(next);
      save.run(next.name, next.host, next.current, next.previous);
    } catch (error) {
      await halt(next.host);
      if (old) await launch(old);
      throw error;
    }
    const local = next.host === 'localhost' || next.host.endsWith('.localhost') || next.host === '127.0.0.1';
    const url = local ? `http://${next.host}:${port}` : `https://${next.host}`;
    return name + ' is running on ' + url;
  }

  const admin = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/' || closing) throw new Error('Unavailable');
      const command = await readCommand(req);
      if (closing) throw new Error('Shutting down');
      res.end(await enqueue(() => run(command)));
    } catch (error) {
      res.writeHead(400).end((error as Error).message);
    }
  });
  const gateway = createGateway(host => active.get(host)?.port);
  async function shutdown() {
    if (closing) return;
    closing = true;
    gateway.close();
    admin.close();
    await pending;
    await Promise.all([...active.keys()].map(halt));
    db.close();
  }

  try {
    gateway.listen(port, '127.0.0.1');
    await once(gateway, 'listening');
    admin.listen(control);
    await once(admin, 'listening');
    chmodSync(control, 0o600);
    await enqueue(async () => {
      for (const app of all.all() as unknown as App[]) {
        await launch(app).catch(error => console.error(app.name, error.message));
      }
    });
    console.log('Myflare listening on http://127.0.0.1:' + port);
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  } catch (error) {
    await shutdown();
    throw error;
  }
}
