import { once } from 'node:events';
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FetchImplementation } from 'jose';
import { createGateway } from './gateway.ts';
import { startDashboard } from './dashboard.ts';
import { accessConfig } from './access.ts';
import { checkTarget, DeploymentError, parseRelease, type Mode } from './remote.ts';
import { GatewayMetrics } from './metrics.ts';
import { appName, control, home, hostname, type Bundle } from './project.ts';
import { recentLogs, start, stop, validateBundle } from './runtime.ts';

interface App {
  name: string;
  host: string;
  current: string;
  previous: string | null;
}

export interface Command {
  action: string;
  port?: number;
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

export async function serve(port: number, dashboardPort = 8788, fetchKeys?: FetchImplementation) {
  const access = accessConfig(process.env, fetchKeys);
  const adminEmail = process.env.MYFLARE_ACCESS_EMAIL;
  const domain = process.env.MYFLARE_DOMAIN && hostname(process.env.MYFLARE_DOMAIN, 'MYFLARE_DOMAIN');
  process.umask(0o077);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if ((lstatSync(home).mode & 0o077) !== 0) throw new Error('MYFLARE_HOME must be private (chmod 700): ' + home);
  await checkSocket();
  const db = new DatabaseSync(join(home, 'registry.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS apps (name TEXT PRIMARY KEY, host TEXT NOT NULL UNIQUE, current TEXT NOT NULL, previous TEXT)');
  // Once protected, losing the launch environment must never reopen socket writes.
  db.exec('CREATE TABLE IF NOT EXISTS gateway_policy (name TEXT PRIMARY KEY)');
  if (access?.deployEmail) db.exec("INSERT OR IGNORE INTO gateway_policy VALUES ('access_required')");
  const protectedWrites = !!db.prepare("SELECT 1 FROM gateway_policy WHERE name = 'access_required'").get();
  const lookup = db.prepare('SELECT * FROM apps WHERE name = ?');
  const all = db.prepare('SELECT * FROM apps ORDER BY name');
  const save = db.prepare(`INSERT INTO apps VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET
    host=excluded.host, current=excluded.current, previous=excluded.previous`);
  // Never load release bundles, source files or bindings for a dashboard refresh.
  const inventory = db.prepare('SELECT name, host, previous IS NOT NULL AS rollback FROM apps ORDER BY name');
  const inventoryForName = db.prepare('SELECT host FROM apps WHERE name = ?');
  const owner = db.prepare('SELECT name FROM apps WHERE host = ? AND name <> ?');
  const active = new Map<string, Awaited<ReturnType<typeof start>> & { startedAt: number }>();
  const metrics = new GatewayMetrics();
  const startedAt = Date.now();
  let dashboard: Awaited<ReturnType<typeof startDashboard>> | undefined;
  let closing = false;

  function appUrl(host: string) {
    const local = host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1';
    return local ? `http://${host}:${port}` : `https://${host}`;
  }

  function snapshot() {
    const apps = inventory.all().map(row => {
      const host = String(row.host);
      const runtime = active.get(host);
      return {
        name: String(row.name), host, url: appUrl(host), rollback: Boolean(row.rollback),
        status: runtime ? 'running' : 'stopped', pid: runtime?.child.pid ?? null,
        startedAt: runtime?.startedAt ?? null, ...metrics.snapshot(host),
      };
    });
    return { apps, startedAt, now: Date.now(), port, domain };
  }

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
    const runtime = { ...await start(app.name, JSON.parse(app.current)), startedAt: Date.now() };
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

  async function deployRemote(body: Buffer, mode: Mode, email: string, assertion: string) {
    if (!access?.deployEmail || email !== access.deployEmail) throw new DeploymentError(403, 'Forbidden');
    const { name, host, bundle, sha256 } = parseRelease(body);
    if (closing) throw new DeploymentError(503, 'Gateway is shutting down.');
    return enqueue(async () => {
      const current = inventoryForName.get(name)?.host as string | undefined;
      checkTarget(mode, host, current);
      const target = host ?? current ?? (domain && name + '.' + domain);
      try {
        if (!target) throw new Error();
        hostname(target);
      } catch {
        throw new DeploymentError(400, 'Specify a valid hostname or configure a gateway domain.');
      }
      if (target === access.host || owner.get(target, name)) {
        throw new DeploymentError(409, 'This hostname is reserved or already assigned.');
      }
      try {
        await run({ action: 'deploy', name, host: target, bundle }, assertion);
      } catch (error) {
        if (error instanceof DeploymentError) throw error;
        console.error(JSON.stringify({ event: 'deployment-failed', name, host: target, email, mode, sha256 }));
        throw new DeploymentError(422, 'Activation failed. Check the app status, bindings and migration history.');
      }
      const result = { name, host: target, url: appUrl(target), status: 'running', sha256 };
      console.log(JSON.stringify({ event: 'deployment', email, mode, ...result }));
      return result;
    });
  }

  async function openDashboard(requested?: number) {
    const listenPort = requested ?? dashboardPort;
    if (!Number.isInteger(listenPort) || listenPort < (requested === undefined ? 0 : 1) || listenPort > 65535) throw new Error('Invalid dashboard port');
    if (dashboard && requested !== undefined && Number(new URL(dashboard.url).port || 80) !== requested) {
      throw new Error('Dashboard is already running at ' + new URL(dashboard.url).origin);
    }
    dashboard ??= await startDashboard(listenPort, snapshot, name => {
      if (!inventoryForName.get(name)) throw new Error('Unknown app');
      return recentLogs(name);
    }, access, access?.deployEmail ? deployRemote : undefined);
    return dashboard.url;
  }

  async function run(command: Command, assertion?: string) {
    // Authenticate at execution, even after uploads and time spent in the queue.
    // Keep the credential out of the command, database, worker environment and logs.
    if (protectedWrites && !['list', 'logs', 'dashboard'].includes(command.action)) {
      if (!access || !adminEmail || !assertion || await access.verify(assertion) !== adminEmail) {
        throw new DeploymentError(403, 'Cloudflare Access authentication required. Use the signed-in deployment skill or pass --access with the trusted admin origin.');
      }
    }
    if (command.action === 'dashboard') return openDashboard(command.port);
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
      metrics.remove(old!.host);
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
        if (access?.host === host) throw new Error('Hostname reserved for the dashboard: ' + host);
        if (owner.get(host, name)) {
          throw new Error('Hostname already assigned: ' + host);
        }
        validateBundle(command.bundle);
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
      if (old && old.host !== next.host) metrics.remove(old.host);
    } catch (error) {
      await halt(next.host);
      if (old) await launch(old);
      throw error;
    }
    return name + ' is running on ' + appUrl(next.host);
  }

  const admin = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/' || closing) throw new Error('Unavailable');
      const command = await readCommand(req);
      if (closing) throw new Error('Shutting down');
      const assertions = req.headersDistinct['cf-access-jwt-assertion'];
      const assertion = assertions?.length === 1 ? assertions[0] : undefined;
      res.end(await enqueue(() => run(command, assertion)));
    } catch (error) {
      res.writeHead(error instanceof DeploymentError ? error.status : 400).end((error as Error).message);
    }
  });
  const gateway = createGateway(host => active.get(host)?.port, metrics);
  async function shutdown() {
    if (closing) return;
    closing = true;
    gateway.close();
    admin.close();
    await pending;
    dashboard?.server.close();
    dashboard?.server.closeAllConnections();
    await Promise.all([...active.keys()].map(halt));
    db.close();
  }

  try {
    if (access) {
      if (db.prepare('SELECT 1 FROM apps WHERE host = ?').get(access.host)) {
        throw new Error('Dashboard hostname already in use by an app: ' + access.host);
      }
      await openDashboard();
    }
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
