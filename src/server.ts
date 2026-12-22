import { once } from 'node:events';
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLOutputValue } from 'node:sqlite';
import type { FetchImplementation } from 'jose';
import { createGateway } from './gateway.ts';
import { startDashboard } from './dashboard.ts';
import { accessConfig } from './access.ts';
import { checkTarget, DeploymentError, parseRelease } from './remote.ts';
import type { Mode } from './remote.ts';
import { deploymentLimits } from './limits.ts';
import { readBody } from './uploads.ts';
import { isRecord } from './values.ts';
import { LocalServices } from './local-services.ts';
import { prepareService, revokeServices } from './service-sandbox.ts';
import { validateServices, serviceDigest } from './service-manifest.ts';
import type { ServiceSpec } from './service-manifest.ts';
import { GatewayMetrics } from './metrics.ts';
import { appName, control, home, hostname } from './project.ts';
import type { Bundle } from './project.ts';
import { recentLogs, releaseProcessLink, start, stop, validateBundle } from './runtime.ts';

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
  service?: string;
  spec?: ServiceSpec;
  sha256?: string;
}

// SQLite returns a union of all possible storage types, even for TEXT columns.
function readApp(row: Record<string, SQLOutputValue>): App {
  const { name, host, current, previous } = row;
  if (
    typeof name !== 'string' ||
    typeof host !== 'string' ||
    typeof current !== 'string' ||
    (previous !== undefined && previous !== null && typeof previous !== 'string')
  ) {
    throw new Error('Invalid application in the registry');
  }
  return { name, host, current, previous };
}

function storedBundle(json: string) {
  const bundle: unknown = JSON.parse(json);
  validateBundle(bundle);
  return bundle;
}

async function checkSocket() {
  if (Buffer.byteLength(control) > 103) {
    throw new Error('Choose a shorter MYFLARE_HOME for the Unix socket');
  }
  if (!lstatSync(control, { throwIfNoEntry: false })?.isSocket()) {
    return;
  }
  const probe = createConnection(control);
  try {
    await once(probe, 'connect');
    throw new Error('Myflare is already running in ' + home);
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ECONNREFUSED') {
      throw error;
    }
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
  if ((lstatSync(home).mode & 0o077) !== 0) {
    throw new Error('MYFLARE_HOME must be private (chmod 700): ' + home);
  }
  await checkSocket();
  const db = new DatabaseSync(join(home, 'registry.sqlite'));
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(
    'CREATE TABLE IF NOT EXISTS apps (name TEXT PRIMARY KEY, host TEXT NOT NULL UNIQUE, current TEXT NOT NULL, previous TEXT)',
  );
  db.exec(
    'CREATE TABLE IF NOT EXISTS aliases (host TEXT PRIMARY KEY, name TEXT NOT NULL REFERENCES apps(name) ON DELETE CASCADE)',
  );
  // Once protected, losing the launch environment must never reopen socket writes.
  db.exec('CREATE TABLE IF NOT EXISTS gateway_policy (name TEXT PRIMARY KEY)');
  if (access?.deployEmail) {
    db.exec("INSERT OR IGNORE INTO gateway_policy VALUES ('access_required')");
  }
  const protectedWrites = !!db.prepare("SELECT 1 FROM gateway_policy WHERE name = 'access_required'").get();
  const services = new LocalServices(port, Boolean(access?.deployEmail && protectedWrites));
  const lookup = db.prepare('SELECT * FROM apps WHERE name = ?');
  const current = db.prepare('SELECT name, host, current FROM apps WHERE name = ?');
  const all = db.prepare('SELECT name, host, current FROM apps ORDER BY name');
  // Keep the prior large release inside SQLite during updates.
  const save =
    db.prepare(`INSERT INTO apps(name, host, current) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET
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

  function getApp(name: string, withPrevious = false) {
    const row = (withPrevious ? lookup : current).get(name);
    return row && readApp(row);
  }

  function currentHost(name: string) {
    const host = inventoryForName.get(name)?.host;
    if (host !== undefined && typeof host !== 'string') {
      throw new Error('Invalid hostname in the registry');
    }
    return host;
  }

  function appUrl(host: string) {
    const local = host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1';
    return local ? `http://${host}:${port}` : `https://${host}`;
  }

  function checkHost(name: string, host: string) {
    if (access?.host === host) {
      throw new DeploymentError(409, 'Hostname reserved for the dashboard: ' + host);
    }
    const owner = routes.get(host);
    if (owner && owner !== name) {
      throw new DeploymentError(409, 'Hostname already assigned: ' + host);
    }
  }

  function saveRoute(
    name: string,
    host: string,
    oldHost: string | undefined,
    options: { keepOldHost?: boolean; release?: string },
  ) {
    db.exec('BEGIN IMMEDIATE');
    try {
      // Promoting an alias must remove it from the alias table atomically.
      db.prepare('DELETE FROM aliases WHERE host = ? AND name = ?').run(host, name);
      if (options.release !== undefined) {
        save.run(name, host, options.release);
      } else {
        db.prepare('UPDATE apps SET host = ? WHERE name = ?').run(host, name);
      }
      if (options.keepOldHost && oldHost && oldHost !== host) {
        db.prepare('INSERT INTO aliases(host, name) VALUES (?, ?)').run(oldHost, name);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (oldHost && !options.keepOldHost) {
      routes.delete(oldHost);
    }
    routes.set(host, name);
  }

  function snapshot() {
    const apps = inventory.all().map((row) => {
      const host = String(row.host);
      const name = String(row.name);
      const runtime = active.get(name);
      return {
        name,
        host,
        url: appUrl(host),
        rollback: Boolean(row.rollback),
        services: services.snapshot(name),
        status: runtime ? 'running' : 'stopped',
        pid: runtime?.child.pid ?? null,
        startedAt: runtime?.startedAt ?? null,
        ...metrics.snapshot(name),
      };
    });
    return {
      apps,
      startedAt,
      now: Date.now(),
      port,
      domain,
      localServicesEnabled: services.enabled,
      serviceAutoApprove: services.autoApprove,
    };
  }

  // Serialize control requests and crash recovery so two processes never own the same SQLite state.
  let pending = Promise.resolve();
  function enqueue<T>(fn: () => Promise<T>) {
    const task = pending.then(fn);
    pending = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  async function halt(name: string) {
    const running = active.get(name);
    active.delete(name);
    await services.halt(name);
    if (running) {
      await stop(running.child);
    }
  }

  async function launch(app: App, release?: Bundle, restoring = true) {
    // Only capture the stable app name in the exit listener, never the release.
    const { name } = app;
    const bundle = release ?? storedBundle(app.current);
    const runtime = { ...(await start(name, bundle)), startedAt: Date.now() };
    active.set(name, runtime);
    runtime.child.once('exit', () => {
      if (closing || active.get(name) !== runtime) {
        return;
      }
      active.delete(name);
      void enqueue(async () => {
        if (!active.has(name)) {
          await services.halt(name);
        }
      }).catch(console.error);
      console.error(name + ' stopped unexpectedly. Retrying in 3 seconds.');
      setTimeout(() => {
        if (closing) {
          return;
        }
        enqueue(async () => {
          const saved = getApp(name);
          if (saved && !active.has(name)) {
            await services.halt(name);
            await launch(saved);
          }
        }).catch(console.error);
      }, 3000).unref();
    });
    if (bundle.services) {
      // The helper connects through the app hostname during its health check.
      // Stage the route in memory only and undo it on any activation failure.
      const staged = !routes.has(app.host);
      if (staged) {
        routes.set(app.host, name);
      }
      try {
        await services.start(name, app.host, bundle.services, restoring);
        if (active.get(name) !== runtime) {
          throw new Error('Worker exited while starting local services.');
        }
      } finally {
        if (staged) {
          routes.delete(app.host);
        }
      }
    }
  }

  async function deployRemote(body: Buffer, mode: Mode, email: string, assertion: string) {
    if (!access?.deployEmail || email !== access.deployEmail) {
      throw new DeploymentError(403, 'Forbidden');
    }
    const { name, host, bundle, sha256 } = parseRelease(body);
    if (closing) {
      throw new DeploymentError(503, 'Gateway is shutting down.');
    }
    return enqueue(async () => {
      const current = currentHost(name);
      checkTarget(mode, host, current);
      const target = host ?? current ?? (domain && name + '.' + domain);
      try {
        if (!target) {
          throw new Error();
        }
        hostname(target);
      } catch {
        throw new DeploymentError(400, 'Specify a valid hostname or configure a gateway domain.');
      }
      try {
        await run({ action: 'deploy', name, host: target, bundle }, assertion, true);
      } catch (error) {
        if (error instanceof DeploymentError) {
          throw error;
        }
        console.error(
          JSON.stringify({ event: 'deployment-failed', name, host: target, email, mode, sha256 }),
        );
        throw new DeploymentError(
          422,
          'Activation failed. Check the app status, bindings and migration history.',
        );
      }
      const result = { name, host: target, url: appUrl(target), status: 'running', sha256 };
      console.log(JSON.stringify({ event: 'deployment', email, mode, ...result }));
      return result;
    });
  }

  async function openDashboard(requested?: number) {
    const listenPort = requested ?? dashboardPort;
    if (
      !Number.isInteger(listenPort) ||
      listenPort < (requested === undefined ? 0 : 1) ||
      listenPort > 65_535
    ) {
      throw new Error('Invalid dashboard port');
    }
    if (dashboard && requested !== undefined && Number(new URL(dashboard.url).port || 80) !== requested) {
      throw new Error('Dashboard is already running at ' + new URL(dashboard.url).origin);
    }
    dashboard ??= await startDashboard(
      listenPort,
      snapshot,
      (name) => {
        if (!inventoryForName.get(name)) {
          throw new Error('Unknown app');
        }
        return recentLogs(name);
      },
      access,
      access?.deployEmail ? deployRemote : undefined,
      limits,
      (name, service, action, assertion) =>
        enqueue(async () => run({ action, name, service }, assertion, true)),
    );
    return dashboard.url;
  }

  async function run(
    command: unknown,
    assertion?: string,
    fromDashboard = false,
    completion?: { test?: Promise<boolean> },
  ) {
    if (!isRecord(command) || typeof command.action !== 'string') {
      throw new Error('Invalid command');
    }
    // Authenticate at execution, even after uploads and time spent in the queue.
    // Keep the credential out of the command, database, worker environment and logs.
    let verifiedOwner = false;
    if (protectedWrites && !['list', 'logs', 'dashboard', 'services'].includes(command.action)) {
      if (!access || !adminEmail || !assertion || (await access.verify(assertion)) !== adminEmail) {
        throw new DeploymentError(
          403,
          'Cloudflare Access authentication required. Use the signed-in deployment skill or pass --access with the trusted admin origin.',
        );
      }
      verifiedOwner = Boolean(access.deployEmail);
    }
    if (command.action === 'dashboard') {
      if (command.port !== undefined && typeof command.port !== 'number') {
        throw new Error('Invalid dashboard port');
      }
      return openDashboard(command.port);
    }
    if (command.action === 'list') {
      return (
        inventory
          .all()
          .map((row) => {
            const name = String(row.name);
            return [name, row.host, active.has(name) ? 'running' : 'stopped'].join('\t');
          })
          .join('\n') || 'No apps deployed.'
      );
    }
    const name = appName(command.name);
    if (command.action === 'services') {
      if (!currentHost(name)) {
        throw new Error('Unknown app: ' + name);
      }
      return JSON.stringify(services.snapshot(name), null, 2);
    }
    if (command.action === 'approve') {
      if (!services.enabled || typeof command.host !== 'string') {
        throw new Error('Enable local services and specify the host.');
      }
      const service = appName(command.service);
      const host = hostname(command.host);
      checkHost(name, host);
      const specs: unknown = { [service]: command.spec };
      validateServices(specs);
      const spec = specs?.[service];
      if (!spec || command.sha256 !== serviceDigest(name, service, spec)) {
        throw new Error('Service review digest mismatch.');
      }
      await prepareService({ app: name, name: service, host, spec }, true);
      return 'Approved ' + name + '/' + service + ' for ' + host;
    }
    if (command.service !== undefined) {
      return services.control(name, appName(command.service), command.action, completion);
    }
    if (command.action === 'logs' || command.action === 'delete' || command.action === 'route') {
      const host = currentHost(name);
      if (!host) {
        throw new Error('Unknown app: ' + name);
      }
      if (command.action === 'logs') {
        return recentLogs(name);
      }
      if (command.action === 'route') {
        if (!command.host || typeof command.host !== 'string') {
          throw new Error('Pass --host to select a hostname.');
        }
        if (command.keepOldHost !== undefined && typeof command.keepOldHost !== 'boolean') {
          throw new Error('Invalid keepOldHost flag.');
        }
        const target = hostname(command.host);
        checkHost(name, target);
        if (target !== host) {
          const current = getApp(name);
          const bundle = current && storedBundle(current.current);
          if (bundle?.services) {
            await services.prepare(name, target, bundle.services, false);
            await services.halt(name);
            routes.set(target, name);
            try {
              await services.start(name, target, bundle.services, false);
              saveRoute(name, target, host, { keepOldHost: command.keepOldHost });
            } catch (error) {
              await services.halt(name);
              if (!db.prepare('SELECT host FROM aliases WHERE host=?').get(target)) {
                routes.delete(target);
              }
              await services.start(name, host, bundle.services, true);
              throw error;
            }
          } else {
            saveRoute(name, target, host, { keepOldHost: command.keepOldHost });
          }
        }
        return name + ' is routed to ' + appUrl(target);
      }
      db.prepare('DELETE FROM apps WHERE name = ?').run(name);
      for (const [route, owner] of routes) {
        if (owner === name) {
          routes.delete(route);
        }
      }
      await halt(name);
      releaseProcessLink(name);
      revokeServices(name);
      metrics.remove(name);
      return 'Removed ' + name + '. Data retained in ' + join(home, name);
    }
    const old = getApp(name, command.action === 'rollback');
    let next: App;
    let bundle: Bundle | undefined;
    if (command.action === 'deploy') {
      const requested = command.host ?? old?.host;
      if (requested === undefined && !domain) {
        throw new Error('Pass --host for a new app or set MYFLARE_DOMAIN when starting myflare serve.');
      }
      if (requested !== undefined && typeof requested !== 'string') {
        throw new Error('Invalid DNS hostname');
      }
      const host = hostname(requested ?? `${name}.${domain}`);
      checkHost(name, host);
      validateBundle(command.bundle);
      bundle = command.bundle;
      if (fromDashboard && old) {
        const previous = storedBundle(old.current).services;
        const updated = bundle.services ?? {};
        if (previous && Object.keys(previous).some((key) => !Object.hasOwn(updated, key))) {
          throw new DeploymentError(
            409,
            'Keep all declared local services on remote updates. Remove services locally.',
          );
        }
      }
      next = { name, host, current: JSON.stringify(bundle) };
    } else if (!old) {
      throw new Error('Unknown app: ' + name);
    } else if (command.action === 'rollback') {
      if (!old.previous) {
        throw new Error('No previous version for ' + name);
      }
      next = { ...old, current: old.previous };
    } else if (command.action === 'restart') {
      next = old;
    } else {
      throw new Error('Unknown command');
    }
    bundle ??= storedBundle(next.current);
    // Preflight before interrupting the current Worker. Only an explicit
    // deployment by the verified owner can grant a new digest automatically.
    await services.prepare(
      name,
      next.host,
      bundle.services,
      verifiedOwner && command.action === 'deploy' && (!old || old.host === next.host),
    );
    if (old) {
      await halt(name);
    }
    try {
      await launch(next, bundle, false);
      if (command.action !== 'restart') {
        saveRoute(name, next.host, old?.host, { release: next.current });
      }
      if (old && old.host !== next.host) {
        metrics.remove(name);
      }
    } catch (error) {
      await halt(name);
      if (old) {
        await launch(old);
      } else {
        releaseProcessLink(name);
      }
      throw error;
    }
    return name + ' is running on ' + appUrl(next.host);
  }

  async function handleCommand(req: IncomingMessage, res: ServerResponse) {
    try {
      if (req.method !== 'POST' || req.url !== '/' || closing) {
        throw new Error('Unavailable');
      }
      const command: unknown = JSON.parse((await readBody(req, limits.maxDeploymentBytes)).toString());
      if (closing) {
        throw new Error('Shutting down');
      }
      const assertions = req.headersDistinct['cf-access-jwt-assertion'];
      const assertion = assertions?.length === 1 ? assertions[0] : undefined;
      // Start under the write lock, then let other apps deploy and let stop
      // or shutdown cancel a long self-test while the CLI waits for its result.
      const completion: { test?: Promise<boolean> } = {};
      const result = await enqueue(() => run(command, assertion, false, completion));
      if (completion.test) {
        if (!(await completion.test)) {
          throw new Error('Self-test failed.');
        }
        res.end('PASS');
      } else {
        res.end(result);
      }
    } catch (error) {
      if (!req.complete) {
        res.shouldKeepAlive = false;
      }
      res
        .writeHead(error instanceof DeploymentError ? error.status : 400)
        .end(error instanceof Error ? error.message : 'Command failed');
    }
  }
  const admin = createServer((req, res) => {
    void handleCommand(req, res);
  });
  const gateway = createGateway(
    (host) => {
      const name = routes.get(host);
      return name ? active.get(name)?.port : undefined;
    },
    {
      // All of an app's hostnames share the same dashboard counters.
      begin: (host) => {
        const name = routes.get(host);
        return name ? metrics.begin(name) : () => {};
      },
    },
  );
  async function shutdown() {
    if (closing) {
      return;
    }
    closing = true;
    gateway.close();
    admin.close();
    await pending;
    dashboard?.server.close();
    dashboard?.server.closeAllConnections();
    await Promise.all([...new Set([...active.keys(), ...routes.values()])].map(halt));
    for (const name of new Set(routes.values())) {
      releaseProcessLink(name);
    }
    db.close();
  }

  try {
    for (const row of db
      .prepare('SELECT host, name FROM apps UNION ALL SELECT host, name FROM aliases')
      .iterate()) {
      const host = String(row.host);
      if (host === access?.host) {
        throw new Error('Dashboard hostname already in use by an app: ' + host);
      }
      if (routes.has(host)) {
        throw new Error('Duplicate app hostname: ' + host);
      }
      routes.set(host, String(row.name));
    }
    if (access) {
      await openDashboard();
    }
    gateway.listen(port, '127.0.0.1');
    await once(gateway, 'listening');
    admin.listen(control);
    await once(admin, 'listening');
    chmodSync(control, 0o600);
    const onSignal = () => {
      void shutdown().catch(console.error);
    };
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
    await enqueue(async () => {
      for (const row of all.iterate()) {
        if (closing) {
          break;
        }
        try {
          await launch(readApp(row));
        } catch (error) {
          console.error(row.name, error instanceof Error ? error.message : 'Startup failed');
        }
      }
    });
    if (closing) {
      return;
    }
    console.log('Myflare listening on http://127.0.0.1:' + port);
  } catch (error) {
    await shutdown();
    throw error;
  }
}
