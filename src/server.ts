import { once } from 'node:events';
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FetchImplementation } from 'jose';
import { createGateway } from './gateway.ts';
import { startDashboard } from './dashboard.ts';
import { accessConfig } from './access.ts';
import { checkTarget, DeploymentError, parseRelease, type Mode } from './remote.ts';
import { deploymentLimits } from './limits.ts';
import { readBody } from './uploads.ts';
import { GatewayMetrics } from './metrics.ts';
import { appName, control, home, hostname, type Bundle } from './project.ts';
import { recentLogs, start, stop, validateBundle } from './runtime.ts';

interface App {
  name: string;
  host: string;
  current: string;
  previous?: string | null;
}

export interface Command {
  action: string;
  port?: number;
  name?: string;
  host?: string;
  keepOldHost?: boolean;
  bundle?: Bundle;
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
  const limits = deploymentLimits(process.env.MYFLARE_MAX_DEPLOY_MIB);
  const adminEmail = process.env.MYFLARE_ACCESS_EMAIL;
  const domain = process.env.MYFLARE_DOMAIN && hostname(process.env.MYFLARE_DOMAIN, 'MYFLARE_DOMAIN');
  process.umask(0o077);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if ((lstatSync(home).mode & 0o077) !== 0) throw new Error('MYFLARE_HOME must be private (chmod 700): ' + home);
  await checkSocket();
  const db = new DatabaseSync(join(home, 'registry.sqlite'));
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('CREATE TABLE IF NOT EXISTS apps (name TEXT PRIMARY KEY, host TEXT NOT NULL UNIQUE, current TEXT NOT NULL, previous TEXT)');
  db.exec('CREATE TABLE IF NOT EXISTS aliases (host TEXT PRIMARY KEY, name TEXT NOT NULL REFERENCES apps(name) ON DELETE CASCADE)');
  // Once protected, losing the launch environment must never reopen socket writes.
  db.exec('CREATE TABLE IF NOT EXISTS gateway_policy (name TEXT PRIMARY KEY)');
  if (access?.deployEmail) db.exec("INSERT OR IGNORE INTO gateway_policy VALUES ('access_required')");
  const protectedWrites = !!db.prepare("SELECT 1 FROM gateway_policy WHERE name = 'access_required'").get();
  const lookup = db.prepare('SELECT * FROM apps WHERE name = ?');
  const current = db.prepare('SELECT name, host, current FROM apps WHERE name = ?');
  const all = db.prepare('SELECT name, host, current FROM apps ORDER BY name');
  // Keep the prior large release inside SQLite during updates.
  const save = db.prepare(`INSERT INTO apps(name, host, current) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET
    host=excluded.host, current=excluded.current, previous=apps.current`);
  // Never load release bundles, source files or bindings for a dashboard refresh.
  const inventory = db.prepare('SELECT name, host, previous IS NOT NULL AS rollback FROM apps ORDER BY name');
  const inventoryForName = db.prepare('SELECT host FROM apps WHERE name = ?');
  // Both primary names and aliases point directly at the app. Moving a route
  // leaves its runtime, active connections and crash recovery registration intact.
  const routes = new Map<string, string>();
  const active = new Map<string, Awaited<ReturnType<typeof start>> & { startedAt: number }>();
  const metrics = new GatewayMetrics();
  const startedAt = Date.now();
  let dashboard: Awaited<ReturnType<typeof startDashboard>> | undefined;
  let closing = false;

  function appUrl(host: string) {
    const local = host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1';
    return local ? `http://${host}:${port}` : `https://${host}`;
  }

  function checkHost(name: string, host: string) {
    if (access?.host === host) throw new DeploymentError(409, 'Hostname reserved for the dashboard: ' + host);
    const owner = routes.get(host);
    if (owner && owner !== name) throw new DeploymentError(409, 'Hostname already assigned: ' + host);
  }

  function saveRoute(name: string, host: string, oldHost: string | undefined,
    options: { keepOldHost?: boolean, release?: string }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      // Promoting an alias must remove it from the alias table atomically.
      db.prepare('DELETE FROM aliases WHERE host = ? AND name = ?').run(host, name);
      if (options.release !== undefined) save.run(name, host, options.release);
      else db.prepare('UPDATE apps SET host = ? WHERE name = ?').run(host, name);
      if (options.keepOldHost && oldHost && oldHost !== host) {
        db.prepare('INSERT INTO aliases(host, name) VALUES (?, ?)').run(oldHost, name);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (oldHost && !options.keepOldHost) routes.delete(oldHost);
    routes.set(host, name);
  }

  function snapshot() {
    const apps = inventory.all().map(row => {
      const host = String(row.host);
      const name = String(row.name);
      const runtime = active.get(name);
      return {
        name, host, url: appUrl(host), rollback: Boolean(row.rollback),
        status: runtime ? 'running' : 'stopped', pid: runtime?.child.pid ?? null,
        startedAt: runtime?.startedAt ?? null, ...metrics.snapshot(name),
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

  async function halt(name: string) {
    const running = active.get(name);
    active.delete(name);
    if (running) await stop(running.child);
  }

  async function launch(app: App, bundle?: Bundle) {
    // Only capture the stable app name in the exit listener, never the release.
    const { name } = app;
    const runtime = { ...await start(name, bundle ?? JSON.parse(app.current)), startedAt: Date.now() };
    active.set(name, runtime);
    runtime.child.once('exit', () => {
      if (closing || active.get(name) !== runtime) return;
      active.delete(name);
      console.error(name + ' stopped unexpectedly. Retrying in 3 seconds.');
      setTimeout(() => {
        if (closing) return;
        enqueue(async () => {
          const saved = current.get(name) as unknown as App | undefined;
          if (saved && !active.has(name)) await launch(saved);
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
    }, access, access?.deployEmail ? deployRemote : undefined, limits);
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
      return (inventory.all() as unknown as Pick<App, 'name' | 'host'>[]).map(app =>
        [app.name, app.host, active.has(app.name) ? 'running' : 'stopped'].join('\t')
      ).join('\n') || 'No apps deployed.';
    }
    const name = appName(command.name);
    if (command.action === 'logs' || command.action === 'delete' || command.action === 'route') {
      const host = inventoryForName.get(name)?.host as string | undefined;
      if (!host) throw new Error('Unknown app: ' + name);
      if (command.action === 'logs') return recentLogs(name);
      if (command.action === 'route') {
        if (!command.host) throw new Error('Pass --host to select a hostname.');
        if (command.keepOldHost !== undefined && typeof command.keepOldHost !== 'boolean') {
          throw new Error('Invalid keepOldHost flag.');
        }
        const target = hostname(command.host);
        checkHost(name, target);
        if (target !== host) saveRoute(name, target, host, { keepOldHost: command.keepOldHost });
        return name + ' is routed to ' + appUrl(target);
      }
      db.prepare('DELETE FROM apps WHERE name = ?').run(name);
      for (const [route, owner] of routes) if (owner === name) routes.delete(route);
      await halt(name);
      metrics.remove(name);
      return 'Removed ' + name + '. Data retained in ' + join(home, name);
    }
    const old = (command.action === 'rollback' ? lookup : current).get(name) as unknown as App | undefined;
    if (!old && command.action !== 'deploy') throw new Error('Unknown app: ' + name);
    let next: App;
    switch (command.action) {
      case 'deploy': {
        const requested = command.host ?? old?.host;
        if (requested === undefined && !domain) {
          throw new Error('Pass --host for a new app or set MYFLARE_DOMAIN when starting myflare serve.');
        }
        const host = hostname(requested ?? `${name}.${domain}`);
        checkHost(name, host);
        validateBundle(command.bundle);
        next = { name, host, current: JSON.stringify(command.bundle) };
        break;
      }
      case 'rollback':
        if (!old?.previous) throw new Error('No previous version for ' + name);
        next = { ...old, current: old.previous };
        break;
      case 'restart':
        next = old!;
        break;
      default:
        throw new Error('Unknown command');
    }
    if (old) await halt(name);
    try {
      await launch(next, command.action === 'deploy' ? command.bundle : undefined);
      if (command.action !== 'restart') saveRoute(name, next.host, old?.host, { release: next.current });
      if (old && old.host !== next.host) metrics.remove(name);
    } catch (error) {
      await halt(name);
      if (old) await launch(old);
      throw error;
    }
    return name + ' is running on ' + appUrl(next.host);
  }

  const admin = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/' || closing) throw new Error('Unavailable');
      const command: Command = JSON.parse((await readBody(req, limits.maxDeploymentBytes)).toString());
      if (closing) throw new Error('Shutting down');
      const assertions = req.headersDistinct['cf-access-jwt-assertion'];
      const assertion = assertions?.length === 1 ? assertions[0] : undefined;
      res.end(await enqueue(() => run(command, assertion)));
    } catch (error) {
      if (!req.complete) res.shouldKeepAlive = false;
      res.writeHead(error instanceof DeploymentError ? error.status : 400).end((error as Error).message);
    }
  });
  const gateway = createGateway(host => {
    const name = routes.get(host);
    return name ? active.get(name)?.port : undefined;
  }, {
    // All of an app's hostnames share the same dashboard counters.
    begin: host => metrics.begin(routes.get(host)!),
  });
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
    for (const row of db.prepare('SELECT host, name FROM apps UNION ALL SELECT host, name FROM aliases').iterate()) {
      const host = String(row.host);
      if (host === access?.host) throw new Error('Dashboard hostname already in use by an app: ' + host);
      if (routes.has(host)) throw new Error('Duplicate app hostname: ' + host);
      routes.set(host, String(row.name));
    }
    if (access) await openDashboard();
    gateway.listen(port, '127.0.0.1');
    await once(gateway, 'listening');
    admin.listen(control);
    await once(admin, 'listening');
    chmodSync(control, 0o600);
    await enqueue(async () => {
      for (const app of all.iterate() as unknown as Iterable<App>) {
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
