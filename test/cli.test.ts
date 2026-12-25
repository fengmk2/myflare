import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'vite-plus/test';
import type { TestContext } from 'vite-plus/test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { isRecord } from '../src/values.ts';
import type { appResources } from '../src/process-monitor.ts';
import type { TrendSeries } from '../src/trend-store.ts';
import { parseSkillOutput } from './skill-output.ts';

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  return address.port;
}

async function fixture(t: TestContext, domain?: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const root = await mkdtemp(join(tmpdir(), 'myflare-'));
  const env: NodeJS.ProcessEnv = { ...process.env, MYFLARE_HOME: join(root, 'home') };
  delete env.MYFLARE_DOMAIN;
  const port = await freePort();
  const host = 'demo.test';
  const cli = (...args: Array<string>) =>
    promisify(execFile)(process.execPath, ['dist/cli.js', ...args], { env, timeout: 15_000 });

  let daemon: ReturnType<typeof spawn> | undefined;
  async function stop() {
    if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) {
      return;
    }
    const child = daemon;
    const exited = once(child, 'exit');
    const force = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.kill('SIGTERM');
    const [, signal] = await exited;
    clearTimeout(force);
    assert.notEqual(signal, 'SIGKILL', 'daemon failed to stop gracefully');
  }
  t.onTestFinished(async () => {
    await stop();
    await rm(root, { recursive: true, force: true });
  });

  async function start(serverDomain?: string) {
    const child = spawn(process.execPath, ['dist/cli.js', 'serve', '--port', String(port)], {
      env: { ...env, ...extraEnv, MYFLARE_DOMAIN: serverDomain },
    });
    daemon = child;
    let output = '';
    const ready = Promise.withResolvers<void>();
    const timer = setTimeout(() => ready.reject(new Error(`serve timed out: ${output}`)), 10_000);
    try {
      function read(chunk: Buffer) {
        output += chunk;
        if (output.includes(`127.0.0.1:${port}`)) {
          ready.resolve();
        }
      }
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.once('error', ready.reject);
      child.once('exit', (code) => ready.reject(new Error(`serve exited (${code}): ${output}`)));
      await ready.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  async function call(path: string, method = 'GET', hostname = host, status = 200) {
    const req = request({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers: { host: hostname },
      agent: false,
    });
    const response = once(req, 'response');
    req.end();
    const [res] = await response;
    const body = await text(res);
    assert.equal(res.statusCode, status, body);
    return body;
  }

  await start(domain);
  return { root, cli, host, port, call, start, stop };
}

test(
  'assign hostnames on the server and preserve explicit routes across deploys',
  { timeout: 60_000 },
  async (t) => {
    const { cli, port, call, start, stop } = await fixture(t, 'Example.COM');
    const deploy = (...args: Array<string>) => cli('deploy', 'examples/counter', ...args);
    assert.match((await deploy()).stdout, /https:\/\/counter\.example\.com/);
    await call('/health', 'GET', 'counter.example.com');
    await assert.rejects(deploy('--name', 'bad_name'), /Invalid DNS hostname/);
    await assert.rejects(deploy('--host', '*.example.com'), /Invalid DNS hostname/);
    await assert.rejects(deploy('--name', 'other', '--host', 'COUNTER.example.com'), /already assigned/);
    await deploy('--host', 'other.example.com');
    await call('/health', 'GET', 'counter.example.com', 404);
    await assert.rejects(deploy('--name', 'other'), /already assigned/);
    await call('/health', 'GET', 'other.example.com');
    assert.match((await deploy()).stdout, /https:\/\/other\.example\.com/);
    await stop();
    await start();
    assert.match((await deploy()).stdout, /https:\/\/other\.example\.com/);
    await assert.rejects(deploy('--name', 'new-app'), /--host.*MYFLARE_DOMAIN/);
    const { stdout } = await deploy('--name', 'bad_name', '--host', 'new.localhost');
    assert.ok(stdout.includes(`http://new.localhost:${port}`));
  },
);

test('reject a wildcard as the server domain', async (t) => {
  await assert.rejects(fixture(t, '*.example.com'), /Invalid DNS hostname for MYFLARE_DOMAIN/);
});

test(
  'moving a route preserves the request host, saved release and rollback slot',
  { timeout: 30_000 },
  async (t) => {
    const { root, cli, host, call, stop, start } = await fixture(t);
    const next = 'new.example.test';
    await writeFile(
      join(root, 'wrangler.json'),
      JSON.stringify({
        name: 'site',
        main: 'index.js',
        compatibility_date: '2026-10-01',
      }),
    );
    for (const version of ['first', 'second']) {
      await writeFile(
        join(root, 'index.js'),
        `export default {
      fetch(request) { return new Response('${version} ' + new URL(request.url).host); }
    };`,
      );
      await cli('deploy', root, '--host', host);
    }
    await rm(join(root, 'index.js'));
    await cli('route', 'site', '--host', next, '--keep-old-host');
    const check = async (version: string) => {
      assert.equal((await cli('list')).stdout.trim(), `site\t${next}\trunning`);
      for (const domain of [host, next]) {
        assert.equal(await call('/', 'GET', domain), version + ' ' + domain);
      }
    };
    await check('second');
    await stop();
    await start('new-default.test');
    assert.match((await cli('list')).stdout, /site\tnew\.example\.test\tsleeping/);
    assert.equal(await call('/', 'GET', host), 'second ' + host);
    await check('second');
    await cli('rollback', 'site');
    await check('first');
    await cli('route', 'site', '--host', host);
    assert.equal(await call('/'), 'first ' + host);
    await call('/', 'GET', next, 404);
  },
);

test('route aliases reserve their hostname until the owner is deleted', { timeout: 30_000 }, async (t) => {
  const { cli, host, call, stop, start } = await fixture(t);
  const next = 'new.example.test';
  const other = 'other.example.test';
  const deploy = (name: string, domain: string) =>
    cli('deploy', 'examples/counter', '--name', name, '--host', domain);
  await deploy('a', host);
  await deploy('b', other);
  await assert.rejects(cli('route', 'a', '--host', '*.example.test'), /Invalid DNS hostname/);
  await assert.rejects(cli('route', 'missing', '--host', next), /Unknown app/);
  await cli('route', 'a', '--host', next, '--keep-old-host');
  for (const domain of [host, next]) {
    await assert.rejects(cli('route', 'b', '--host', domain, '--keep-old-host'), /already assigned/);
    await assert.rejects(deploy('c', domain), /already assigned/);
  }
  await call('/health', 'GET', other);
  await cli('delete', 'a');
  for (const domain of [host, next]) {
    await call('/health', 'GET', domain, 404);
  }
  await stop();
  await start();
  await cli('route', 'b', '--host', host);
  await call('/health', 'GET', other, 404);
  await call('/health', 'GET', host);
});

interface DashboardSnapshot {
  gateway: { cpuPercent: number; rssKiB: number; processes: number };
  apps: Array<{
    name: string;
    host: string;
    status: string;
    requests: number;
    minutes: Array<number>;
    pid: number | null;
    mode: string;
    reason: string;
    resources: ReturnType<typeof appResources>;
    idleTimeout: number;
    sleepCount: number;
    wakeCount: number;
    lastWakeMs: number | null;
    services: Array<{ status: string; pid: number | null }>;
  }>;
  port: number;
}

async function dashboardSnapshot(origin: string, hash: string) {
  const response = await fetch(origin + '/api/apps', {
    headers: { Authorization: 'Bearer ' + hash.slice(1) },
  });
  assert.equal(response.status, 200);
  const snapshot: DashboardSnapshot = await response.json();
  assert.ok(Array.isArray(snapshot.apps));
  return snapshot;
}

test('workerd process names distinguish apps and survive restarts', { timeout: 30_000 }, async (t) => {
  const { cli, root, stop } = await fixture(t, 'example.test');
  const { workerd } = await import('../src/project.ts');
  const canName =
    process.platform !== 'linux' ||
    (await symlink(workerd, join(root, 'probe')).then(
      () => true,
      () => false,
    ));
  const { stdout } = await cli('dashboard', '--port', String(await freePort()), '--no-open');
  const { origin, hash } = new URL(stdout.trim());
  async function checkNames() {
    const { apps: running } = await dashboardSnapshot(origin, hash);
    assert.deepEqual(
      running.map((app) => app.name),
      ['alpha', 'beta-2'],
    );
    for (const { name, pid } of running) {
      const field = process.platform === 'darwin' ? 'ucomm' : 'comm';
      const ps = async (column: string) =>
        (await promisify(execFile)('ps', ['-p', String(pid), '-o', column + '='])).stdout.trim();
      assert.ok((await ps('args')).startsWith('mf-' + name + ' serve '));
      if (canName) {
        assert.equal(await ps(field), 'mf-' + name);
      }
    }
  }
  await cli('deploy', 'examples/counter', '--name', 'alpha');
  await cli('deploy', 'examples/counter', '--name', 'beta-2');
  await checkNames();
  async function processLinks() {
    const home = join(root, 'home');
    const directories = (await readdir(home)).filter((entry) => entry.startsWith('.runtime-')).sort();
    return Promise.all(
      directories.map(async (directory) => {
        const [label] = await readdir(join(home, directory));
        const { dev, ino } = await stat(join(home, directory, label), { bigint: true });
        return { directory, label, dev, ino };
      }),
    );
  }
  const original = await processLinks();
  if (canName) {
    assert.deepEqual(original.map(({ label }) => label).sort(), ['mf-alpha', 'mf-beta-2']);
    if (process.platform === 'darwin') {
      // macOS resolves executable paths by inode even when ps shows the right argv[0].
      const files = [...original, await stat(workerd, { bigint: true })];
      assert.equal(new Set(files.map(({ dev, ino }) => String(dev) + ':' + String(ino))).size, 3);
    }
  }
  await cli('route', 'alpha', '--host', 'renamed.example.test');
  await cli('restart', 'beta-2');
  await checkNames();
  assert.deepEqual(await processLinks(), original);
  await cli('delete', 'beta-2');
  if (canName) {
    assert.equal((await processLinks()).length, 1);
  }
  await stop();
  assert.deepEqual(await processLinks(), []);
});

test(
  'private dashboard tracks app traffic and revokes log access on delete',
  { timeout: 30_000 },
  async (t) => {
    const { cli, host, call, port } = await fixture(t);
    const { stdout } = await cli('dashboard', '--port', String(await freePort()), '--no-open');
    const { origin, hash } = new URL(stdout.trim());
    const logs = '/api/apps/counter/logs';
    const api = () => dashboardSnapshot(origin, hash);
    async function readLogs(status = 200) {
      const response = await fetch(origin + logs, {
        headers: { Authorization: 'Bearer ' + hash.slice(1) },
      });
      assert.equal(response.status, status);
      const result: unknown = await response.json();
      if (status !== 200) {
        return;
      }
      assert.ok(result && typeof result === 'object' && 'logs' in result && typeof result.logs === 'string');
      return result.logs.trim();
    }
    for (const path of ['/api/apps', logs]) {
      const response = await fetch(origin + path);
      assert.equal(response.status, 401);
      await response.body?.cancel();
    }
    assert.deepEqual((await api()).apps, []);
    const admin = async () => {
      const response = await fetch(origin + '/api/gateway/trends?range=24h', {
        headers: { Authorization: 'Bearer ' + hash.slice(1) },
      });
      assert.equal(response.status, 200);
      const series: TrendSeries = await response.json();
      assert.equal(series.name, '@gateway');
      return series.points.reduce((n, point) => n + point.requests, 0);
    };
    assert.equal(await admin(), 0);
    await (await fetch(origin)).text();
    assert.equal(await admin(), 1);
    await cli('deploy', 'examples/counter', '--host', host);
    await call('/health');
    const snapshot = await api();
    assert.equal(await admin(), 1);
    assert.ok(snapshot.gateway.rssKiB > 0 && snapshot.gateway.cpuPercent >= 0);
    assert.equal(snapshot.gateway.processes, 1);
    assert.equal(snapshot.port, port);
    assert.equal(snapshot.apps.length, 1);
    const [app] = snapshot.apps;
    assert.equal(app.name, 'counter');
    assert.equal(app.host, host);
    assert.equal(app.status, 'running');
    assert.ok(app.resources && app.resources.rssKiB > 0);
    assert.equal(app.resources.rssKiB, app.resources.worker.rssKiB);
    assert.ok(app.resources.cpuPercent >= 0);
    assert.ok(app.resources.processes >= 1);
    assert.deepEqual(app.resources.services, []);
    assert.equal(app.requests, 1);
    assert.equal(
      app.minutes.reduce((sum: number, n: number) => sum + n, 0),
      1,
    );
    assert.doesNotMatch(JSON.stringify(snapshot), /"(current|previous|bundle|config|source|vars|assets)":/);
    assert.equal(await readLogs(), (await cli('logs', 'counter')).stdout.trim());
    await call('/api/apps', 'GET', host, 404);
    await call(logs, 'GET', host, 404);
    await cli('restart', 'counter');
    const [restarted] = (await api()).apps;
    assert.equal(restarted.status, 'running');
    assert.notEqual(restarted.pid, app.pid);
    await cli('delete', 'counter');
    assert.deepEqual((await api()).apps, []);
    await readLogs(404);
  },
);

test('application trends survive gateway restarts and stop at deletion', async (t) => {
  const { cli, host, call, stop, start } = await fixture(t);
  const deploy = () => cli('deploy', 'examples/counter', '--host', host);
  await deploy();
  await cli('deploy', 'examples/counter', '--name', 'other', '--host', 'other.test');
  await cli('route', 'counter', '--host', 'new.test', '--keep-old-host');
  await call('/health');
  await call('/health', 'GET', 'new.test');
  await call('/health', 'GET', 'other.test');
  // The gateway must collect and flush traffic even if nobody opens the dashboard.
  await stop();
  await start();

  const { stdout } = await cli('dashboard', '--no-open', '--port', String(await freePort()));
  const { origin, hash } = new URL(stdout.trim());
  const trends = (name: string, range: TrendSeries['range']) =>
    fetch(origin + '/api/apps/' + name + '/trends?range=' + range, {
      headers: { Authorization: 'Bearer ' + hash.slice(1) },
    });
  async function requests(name: string, range: TrendSeries['range'] = '30d') {
    const response = await trends(name, range);
    assert.equal(response.status, 200);
    const series: TrendSeries = await response.json();
    assert.equal(series.name, name);
    assert.equal(series.range, range);
    return series.points.reduce((sum, point) => sum + point.requests, 0);
  }
  assert.equal(await requests('counter'), 2);
  assert.equal(await requests('other'), 1);
  const { apps } = await dashboardSnapshot(origin, hash);
  assert.equal(apps.length, 2);
  for (const app of apps) {
    assert.equal(app.status, 'sleeping');
    assert.equal(app.wakeCount, 0);
  }
  await call('/health');
  assert.equal(await requests('counter', '30m'), 3);
  assert.equal(await requests('counter'), 3);
  await cli('delete', 'counter');
  const missing = await trends('counter', '30d');
  assert.equal(missing.status, 404);
  await missing.body?.cancel();
  await deploy();
  assert.equal(await requests('counter'), 0);
  assert.equal(await requests('other'), 1);
});

async function readCount(socket: WebSocket) {
  const [message] = await once(socket, 'message', { signal: AbortSignal.timeout(5000) });
  assert.ok(typeof message.data === 'string');
  const result: unknown = JSON.parse(message.data);
  return result;
}

test(
  'shared counter broadcasts to both WebSockets and catches up a reconnecting client',
  { timeout: 30_000 },
  async (t) => {
    const { cli, port, call } = await fixture(t);
    const host = '127.0.0.1';
    await cli('deploy', 'examples/counter', '--host', host);
    const html = await call('/', 'GET', host);
    assert.match(html, /data-nkzw="auto"/);
    assert.match(html, /class="nkzw-badge status"/);
    assert.match(html, /--nkzw-accent-fill:/);
    assert.doesNotMatch(html, /MYFLARE_(?:MARK|STYLES|CLIENT)|@font-face|<link[^>]+stylesheet/);
    await call('/api/live', 'GET', host, 426);

    const url = `ws://${host}:${port}/api/live`;
    const clients = [new WebSocket(url), new WebSocket(url)];
    try {
      assert.deepEqual(await Promise.all(clients.map(readCount)), [{ count: 0 }, { count: 0 }]);
      // A route change must leave the original sockets connected to the same running Worker.
      const next = 'live.example.test';
      await cli('route', 'counter', '--host', next, '--keep-old-host');
      // Subscribe before the POST, since the broadcast can arrive before its HTTP response.
      const [first, second, response] = await Promise.all([
        readCount(clients[0]),
        readCount(clients[1]),
        call('/api/count', 'POST', next),
      ]);
      assert.deepEqual(JSON.parse(response), { count: 1 });
      assert.deepEqual([first, second], [{ count: 1 }, { count: 1 }]);

      const closed = once(clients[0], 'close', { signal: AbortSignal.timeout(5000) });
      clients[0].close();
      const [event] = await closed;
      assert.equal(event.code, 1000);
      const [update] = await Promise.all([readCount(clients[1]), call('/api/count', 'POST', host)]);
      assert.deepEqual(update, { count: 2 });
      clients[0] = new WebSocket(url);
      assert.deepEqual(await readCount(clients[0]), { count: 2 });
    } finally {
      for (const socket of clients) {
        socket.close();
      }
    }
  },
);

test('deploy, restart, upgrade and roll back a persistent Worker', { timeout: 60_000 }, async (t) => {
  const { root, cli, host, call, start, stop } = await fixture(t);
  await cli('deploy', 'examples/counter', '--host', host);
  assert.match((await cli('list')).stdout, /counter/);
  await call('/', 'GET', 'unknown.test', 404);
  assert.deepEqual(JSON.parse(await call('/api/count')), { count: 0 });
  assert.deepEqual(JSON.parse(await call('/api/count', 'POST')), { count: 1 });
  await cli('restart', 'counter');
  assert.deepEqual(JSON.parse(await call('/api/count')), { count: 1 });
  await cli('logs', 'counter');

  const project = join(root, 'v2');
  await mkdir(project);
  await writeFile(
    join(project, 'index.ts'),
    `
    const message: string = 'v2';
    export default { fetch() { return new Response(message); } };
  `,
  );
  const configure = (name: string) =>
    writeFile(
      join(project, 'wrangler.jsonc'),
      `{
    // This release is built from TypeScript.
    "name": "${name}", "main": "index.ts", "compatibility_date": "2026-10-01"
  }`,
    );
  await configure('other');
  await assert.rejects(cli('deploy', project, '--host', host));
  assert.deepEqual(JSON.parse(await call('/api/count')), { count: 1 });
  await cli('deploy', project, '--host', 'second.test');
  assert.equal(await call('/', 'GET', 'second.test'), 'v2');
  await configure('counter');
  await writeFile(join(project, 'index.ts'), 'throw new Error("broken release"); export default {};');
  await assert.rejects(cli('deploy', project, '--host', host), /Startup failed/);
  assert.deepEqual(JSON.parse(await call('/api/count')), { count: 1 });
  await writeFile(join(project, 'index.ts'), 'export default { fetch() { return new Response("v2"); } };');
  await cli('deploy', project, '--host', host);
  assert.equal(await call('/'), 'v2');
  await stop();
  await start();
  assert.equal(await call('/'), 'v2');
  await cli('rollback', 'counter');
  assert.deepEqual(JSON.parse(await call('/api/count')), { count: 1 });
  await cli('delete', 'counter');
  await call('/', 'GET', host, 404);
});

test('deploy a Void build and roll back its Worker and assets together', { timeout: 60_000 }, async (t) => {
  const { root, cli, host, call } = await fixture(t, 'example.com');
  const output = join(root, '.cloudflare/output/v1');
  const worker = join(output, 'workers/default');
  await mkdir(join(worker, 'bundle'), { recursive: true });
  await mkdir(join(worker, 'assets'), { recursive: true });
  await writeFile(
    join(output, 'config.json'),
    JSON.stringify({
      producer: { name: '@cloudflare/vite-plugin', version: '2.0.1' },
      buildContext: { isPreview: false, mode: 'production' },
    }),
  );
  const config = {
    name: 'void-demo',
    compatibilityDate: '2026-03-24',
    compatibilityFlags: ['nodejs_als'],
    assets: { notFoundHandling: 'single-page-application', runWorkerFirst: ['/api/*'] },
    env: { ASSETS: { type: 'assets' } },
    manifest: { type: 'complete', mainModule: 'index.js', modules: { 'index.js': { type: 'esm' } } },
  };
  await writeFile(join(worker, 'worker.config.json'), JSON.stringify(config));
  for (const version of ['one', 'two']) {
    await writeFile(
      join(worker, 'bundle/index.js'),
      'export default { fetch() { return new Response("' + version + '"); } };',
    );
    await writeFile(join(worker, 'assets/index.html'), '<h1>' + version + '</h1>');
    await cli('deploy', root, '--void', '--host', host);
    assert.equal(await call('/api/hello'), version);
    assert.equal(await call('/'), '<h1>' + version + '</h1>');
  }
  await cli('rollback', 'void-demo');
  assert.equal(await call('/api/hello'), 'one');
  assert.equal(await call('/'), '<h1>one</h1>');
  const { stdout } = await cli('deploy', root, '--void', '--name', 'another');
  assert.match(stdout, /https:\/\/another\.example\.com/);
  assert.equal(await call('/api/hello', 'GET', 'another.example.com'), 'two');
  await writeFile(
    join(worker, 'worker.config.json'),
    JSON.stringify({
      ...config,
      env: { ...config.env, AI: { type: 'ai' } },
    }),
  );
  await assert.rejects(cli('deploy', root, '--host', host), /Unsupported build binding: AI/);
  assert.equal(await call('/api/hello'), 'one');
});

test(
  'import a Void app with local resources, migrate D1 and isolate releases by app',
  { timeout: 60_000 },
  async (t) => {
    const { root, cli, call, stop, start } = await fixture(t, 'test', {
      MYFLARE_SECRET_demo__MY_KEY: 'test-only',
    });
    const output = join(root, '.cloudflare/output/v1');
    const worker = join(output, 'workers/default');
    await mkdir(join(worker, 'bundle'), { recursive: true });
    await mkdir(join(root, 'db/migrations'), { recursive: true });
    await writeFile(join(root, 'db/migrations/0001.sql'), 'CREATE TABLE items (id INTEGER PRIMARY KEY);');
    await writeFile(
      join(output, 'config.json'),
      JSON.stringify({
        producer: { name: 'tests', version: '1.0.0' },
        buildContext: { isPreview: false, mode: 'production' },
      }),
    );
    const config = {
      name: 'demo',
      compatibilityDate: '2026-10-01',
      env: {
        DB: { type: 'd1', id: 'local' },
        KV: { type: 'kv', id: 'local' },
        FILES: { type: 'r2', name: 'test-data' },
        COUNTER: { type: 'durable-object', worker: 'demo', exportName: 'Counter' },
        TASK: { type: 'queue', name: 'task' },
        RUN: { type: 'workflow', name: 'run', worker: 'demo', exportName: 'Run' },
        LIMIT: { type: 'rate-limit', namespace: '123', simple: { limit: 100, period: 10 } },
      },
      triggers: [
        { type: 'queue', name: 'task', maxBatchSize: 1 },
        { type: 'scheduled', schedule: '0 * * * *' },
      ],
      exports: {
        Counter: { type: 'durable-object', storage: 'sqlite' },
        Run: { type: 'workflow', name: 'run' },
      },
      manifest: { type: 'complete', mainModule: 'index.js', modules: { 'index.js': { type: 'esm' } } },
    };
    const write = (env: object) =>
      writeFile(join(worker, 'worker.config.json'), JSON.stringify({ ...config, env }));
    await write({
      ...config.env,
      KEY: { type: 'secrets-store-secret', storeId: 'local', secretName: 'my-key' },
    });
    await writeFile(join(root, 'myflare.jsonc'), '{"entrypoint":"extra.ts","vars":{"MARKER":"wrapped"}}');
    await writeFile(
      join(root, 'extra.ts'),
      "export * from 'myflare:worker'; export {default} from 'myflare:worker';",
    );
    await writeFile(
      join(worker, 'bundle/index.js'),
      `
    import { DurableObject, WorkflowEntrypoint } from 'cloudflare:workers';
    export class Counter extends DurableObject { read() { return 17; } }
    export class Run extends WorkflowEntrypoint { async run() { return 42; } }
    export default {
      async queue() {}, async scheduled() {},
      async fetch(req, env) {
        if (req.method === 'POST') {
          await env.DB.prepare('INSERT INTO items DEFAULT VALUES').run();
          await env.KV.put('hello','kv');
          await env.FILES.put('hello','r2');
          await caches.default.put('https://example.com/',new Response('hit', { headers: { 'cache-control':'max-age=60' }}));
        }
        return Response.json([
          await env.DB.prepare('SELECT COUNT(*) AS n FROM items').first('n'),
          await env.KV.get('hello'), await (await env.FILES.get('hello'))?.text(),
          await env.COUNTER.getByName('test').read(), (await env.LIMIT.limit({key:'test'})).success,
          await env.KEY?.get() === 'test-only', env.MARKER, !!env.RUN && !!env.TASK,
          await (await caches.default.match('https://example.com/'))?.text()
        ]);
      },
    };
  `,
    );
    const deploy = (name: string) => cli('deploy', root, '--void', '--name', name);
    await deploy('demo');
    const expected = [1, 'kv', 'r2', 17, true, true, 'wrapped', true, 'hit'];
    assert.deepEqual(JSON.parse(await call('/', 'POST')), expected);
    await stop();
    await start('test');
    assert.deepEqual(JSON.parse(await call('/')), expected);
    await assert.rejects(deploy('second'), /MYFLARE_SECRET_second__MY_KEY/);
    await write(config.env);
    await deploy('second');
    assert.deepEqual(JSON.parse(await call('/', 'GET', 'second.test')), [
      0,
      null,
      null,
      17,
      true,
      false,
      'wrapped',
      true,
      null,
    ]);
    await writeFile(join(root, 'db/migrations/0002.sql'), 'INSERT INTO missing VALUES (123)');
    await assert.rejects(deploy('demo'), /no such table/);
    assert.deepEqual(JSON.parse(await call('/')), expected);
  },
);

test('deploy Wrangler assets alone and prebuilt multi-module Workers', async (t) => {
  const { root, cli, call, host } = await fixture(t);
  await mkdir(join(root, 'public'));
  await mkdir(join(root, 'out'));
  const config = { name: 'demo', compatibility_date: '2026-03-24', assets: { directory: 'public' } };
  await writeFile(join(root, 'public/index.html'), 'Static site');
  const file = join(root, 'wrangler.json');
  await writeFile(file, JSON.stringify(config));
  await cli('deploy', root, '--host', host);
  assert.equal(await call('/'), 'Static site');
  await writeFile(join(root, 'out/value.txt'), 'from module');
  await writeFile(
    join(root, 'out/app.mjs'),
    "import value from './value.txt'; export default { fetch() { return new Response(value); } };",
  );
  await writeFile(file, JSON.stringify({ ...config, main: 'out/app.mjs', no_bundle: true }));
  await cli('deploy', root);
  assert.equal(await call('/api'), 'from module');
  await cli('rollback', 'demo');
  assert.equal(await call('/'), 'Static site');
});

test('snapshot a native config.capnp and run a Dynamic Worker after restart', async (t) => {
  const { root, cli, call, host } = await fixture(t);
  await writeFile(
    join(root, 'config.capnp'),
    `
    using Workerd = import "/workerd/workerd.capnp";
    const config :Workerd.Config = (
      services = [(name = "main", worker = (
        modules = [(name = "index.js", esModule = embed "index.js")],
        compatibilityDate = "2026-01-01", bindings = [(name = "LOADER", workerLoader = ())],
      ))],
      sockets = [(name = "http", http = (), service = "main")],
    );`,
  );
  await writeFile(
    join(root, 'index.js'),
    `export default {
    fetch(request, env) {
      return env.LOADER.get('test', () => ({
        compatibilityDate: '2026-01-01', mainModule: 'worker.js',
        modules: { 'worker.js': 'export default {fetch(){return new Response("dynamic")}}' },
      })).getEntrypoint().fetch(request);
    }
  };`,
  );
  await cli('deploy', root, '--host', host, '--name', 'demo');
  assert.equal(await call('/'), 'dynamic');
  await rm(join(root, 'index.js'));
  await cli('restart', 'demo');
  assert.equal(await call('/'), 'dynamic');
});

test(
  'deployment skill previews and hands off a release without overwriting another app',
  { timeout: 30_000 },
  async (t) => {
    const { root, cli, call, host } = await fixture(t);
    const env = {
      ...process.env,
      MYFLARE_HOME: join(root, 'home'),
      MYFLARE_CLIENT_DIR: process.cwd(),
      MYFLARE_SSH: undefined,
      MYFLARE_SSH_CONFIG: undefined,
      MYFLARE_ADMIN: undefined,
    };
    const run = async (...args: Array<string>) => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ['skills/myflare-deploy/scripts/myflare.ts', ...args],
        { env, timeout: 12_000 },
      );
      return parseSkillOutput(stdout);
    };
    const file = join(root, 'demo.myflare');
    const project = join(root, 'project');
    await mkdir(project);
    await writeFile(
      join(project, 'wrangler.json'),
      JSON.stringify({
        name: 'demo',
        main: 'index.js',
        compatibility_date: '2026-10-01',
        vars: { KEY: 'private-demo-value' },
      }),
    );
    await writeFile(join(project, 'index.js'), 'export default { fetch() { return new Response("v1"); } };');
    const plan = await run('plan', project, '--host', host);
    assert.deepEqual(plan.variables, ['KEY']);
    assert.doesNotMatch(JSON.stringify(plan), /private-demo-value/);
    const packed = await run('pack', project, '--host', host, '--out', file);
    assert.ok(typeof packed.sha256 === 'string');
    assert.equal(plan.sha256, packed.sha256);
    assert.deepEqual(await run('inspect', file), plan);
    assert.deepEqual((await run('status', '--local')).apps, []);
    await assert.rejects(run('deploy', project, '--admin', 'http://insecure.test'), /HTTPS/);
    await assert.rejects(run('status', '--ssh=-unknown'), /authorized SSH alias/);
    await assert.rejects(run('deploy', project, '--update', '--local'), /cannot create/);
    await assert.rejects(
      run('apply', file, '--name', 'demo', '--sha256', 'bad', '--local'),
      /does not match/,
    );
    await assert.rejects(
      run('apply', file, '--name', 'other', '--sha256', packed.sha256, '--local'),
      /does not match/,
    );
    assert.equal((await cli('list')).stdout.trim(), 'No apps deployed.');
    const release = await run('apply', file, '--name', 'demo', '--sha256', packed.sha256, '--local');
    assert.equal(release.url, 'https://' + host);
    assert.equal(await call('/'), 'v1');
    await writeFile(join(project, 'index.js'), 'export default { fetch() { return new Response("v2"); } };');
    await assert.rejects(run('deploy', project, '--local'), /already exists/);
    await assert.rejects(run('deploy', project, '--local', '--name', 'other', '--host', host), /another app/);
    await assert.rejects(
      run('deploy', project, '--local', '--update', '--host', 'move.test'),
      /change an existing hostname/,
    );
    assert.equal(await call('/'), 'v1');
    await run('deploy', project, '--local', '--update');
    assert.equal(await call('/'), 'v2');
    await writeFile(file, JSON.stringify({ action: 'delete', name: 'demo' }));
    await assert.rejects(run('inspect', file), /Only deployment packages/);
    assert.equal(await call('/'), 'v2');
  },
);

test('local writes respect the gateway limit without changing the active release', async (t) => {
  const { root, cli, call, host } = await fixture(t, undefined, { MYFLARE_MAX_DEPLOY_MIB: '1' });
  await mkdir(join(root, 'public'));
  await writeFile(
    join(root, 'wrangler.json'),
    JSON.stringify({
      name: 'site',
      assets: { directory: './public' },
      compatibility_date: '2026-01-01',
    }),
  );
  const index = join(root, 'public', 'index.html');
  await writeFile(index, 'before');
  await cli('deploy', root, '--host', host);
  await writeFile(index, 'x'.repeat(800 * 1024));
  await assert.rejects(cli('deploy', root), /size limit/);
  assert.equal(await call('/'), 'before');
});

test(
  'service approvals bind code, arguments and host, with rollback, cleanup and a private sandbox',
  { timeout: 60_000, skip: process.platform !== 'darwin' },
  async (t) => {
    const { root, cli, host, call, stop, start } = await fixture(t, undefined, {
      MYFLARE_LOCAL_SERVICES: '1',
      MYFLARE_SERVICE_AUTO_APPROVE: '1',
      MYFLARE_SECRET_SENTINEL: 'never-forward',
    });
    const project = join(root, 'demo');
    await mkdir(join(project, 'services'), { recursive: true });
    await writeFile(join(root, 'other-app-data'), 'private fixture');
    await writeFile(
      join(project, 'wrangler.json'),
      JSON.stringify({ name: 'demo', main: 'index.js', compatibility_date: '2026-01-01' }),
    );
    await writeFile(join(project, 'index.js'), 'export default {fetch(){return Response.json({ok:true})}}');
    const program = join(project, 'services', 'helper.mjs');
    const manifest = join(project, 'myflare.json');
    const spec = {
      runtime: 'node',
      entry: 'services/helper.mjs',
      selfTest: true,
      args: ['${MYFLARE_HOST}', '${MYFLARE_PORT}'],
      healthCheck: { path: '/health', expect: { ok: true } },
    };
    await writeFile(manifest, JSON.stringify({ services: { helper: spec } }));
    const script = `
import {readFileSync,writeFileSync} from 'node:fs';
import {createServer,connect} from 'node:net';
import assert from 'node:assert/strict';
assert.equal(process.execPath.split('/').pop(),process.argv.includes('--self-test')?'mf-test-helper@demo':'mf-helper@demo');
assert.equal(process.env.MYFLARE_SECRET_SENTINEL,undefined);
assert.equal(process.env.MYFLARE_HOME,undefined);
assert.equal(process.argv[2],process.env.MYFLARE_HOST);
assert.equal(process.argv[3],process.env.MYFLARE_PORT);
assert.throws(()=>readFileSync(${JSON.stringify(join(root, 'other-app-data'))}),/EPERM|EACCES|ENOENT/);
assert.throws(()=>writeFileSync(${JSON.stringify(join(root, 'output'))},'bad'),/EPERM|EACCES|ENOENT/);
assert.throws(()=>writeFileSync(process.argv[1],'changed'),/EPERM|EACCES|EROFS/);
writeFileSync('scratch','ok');
await new Promise((resolve,reject)=>createServer().once('error',resolve).listen(0,'127.0.0.1',()=>reject(Error('listener allowed'))));
await new Promise((resolve,reject)=>connect(Number(process.argv[3]),'127.0.0.1').once('error',resolve).once('connect',()=>reject(Error('gateway allowed'))));
console.log('PRIVATE_OUTPUT');
if(process.argv.includes('--self-test'))console.log('PASS');
else setInterval(()=>{},1000);`;
    await writeFile(program, script);
    const deploy = () => cli('deploy', project, '--host', host);
    async function approve() {
      const result = await cli('service-review', project, '--name', 'demo');
      const data: unknown = JSON.parse(result.stdout);
      assert.ok(Array.isArray(data) && isRecord(data[0]));
      const sha256: unknown = data[0].sha256;
      assert.ok(typeof sha256 === 'string');
      const args = ['approve', project, '--service', 'helper', '--name', 'demo', '--host', host, '--sha256'];
      await assert.rejects(cli(...args, 'f'.repeat(64)), /Verify the service/);
      await cli(...args, sha256);
      return sha256;
    }
    const control = (command: string) => cli(command, 'demo', '--service', 'helper');
    async function state() {
      const result = await cli('services', 'demo');
      const data: unknown = JSON.parse(result.stdout);
      assert.ok(Array.isArray(data));
      const entry: unknown = data[0];
      assert.ok(isRecord(entry));
      return entry;
    }
    await assert.rejects(deploy(), /approval required/);
    const original = await approve();
    await deploy();
    const current = await state();
    assert.equal(current.status, 'running');
    assert.equal(current.sha256, original);
    const ps = await promisify(execFile)('/bin/ps', ['-p', String(current.pid), '-o', 'ucomm=']);
    assert.equal(ps.stdout.trim(), 'mf-helper@demo');
    assert.match((await control('self-test')).stdout, /PASS/);
    assert.doesNotMatch((await control('logs')).stdout, /PRIVATE_OUTPUT/);
    await assert.rejects(cli('route', 'demo', '--host', 'second.test'), /approval required/);
    await writeFile(manifest, JSON.stringify({ services: { helper: { ...spec, args: [] } } }));
    await assert.rejects(deploy(), /approval required/);
    assert.equal((await state()).pid, current.pid);
    await writeFile(manifest, JSON.stringify({ services: { helper: spec } }));
    await writeFile(program, 'process.exit(1)');
    await approve();
    await assert.rejects(deploy(), /exited during startup/);
    assert.equal((await state()).sha256, original);
    assert.equal((await state()).status, 'running');
    await writeFile(program, script + '\n// next release');
    await approve();
    await deploy();
    assert.notEqual((await state()).sha256, original);
    await cli('rollback', 'demo');
    assert.equal((await state()).sha256, original);
    const first = (await state()).pid;
    assert.ok(typeof first === 'number' && first > 1);
    process.kill(first, 'SIGTERM');
    for (let i = 0; i < 35; i++) {
      const next = await state();
      if (next.status === 'running' && next.pid !== first) {
        break;
      }
      await delay(150);
    }
    const recovered = await state();
    assert.equal(recovered.status, 'running');
    assert.notEqual(recovered.pid, first);
    await control('stop');
    assert.equal((await state()).status, 'stopped');
    await control('restart');
    assert.equal((await state()).status, 'running');
    await stop();
    await start();
    assert.equal((await state()).status, 'sleeping');
    assert.equal((await state()).pid, null);
    assert.equal((await state()).sha256, original);
    await call('/health');
    assert.equal((await state()).status, 'running');
    await cli('delete', 'demo');
    await assert.rejects(deploy(), /approval required/);
  },
);

test(
  'auto sleeps a Worker, shares one wake across aliases and keeps upgraded sockets alive',
  { timeout: 40_000 },
  async (t) => {
    const { cli, port, call } = await fixture(t, undefined, { MYFLARE_IDLE_TIMEOUT: '1' });
    const host = '127.0.0.1';
    const alias = 'counter.test';
    const { stdout } = await cli('dashboard', '--no-open', '--port', String(await freePort()));
    const { origin, hash } = new URL(stdout.trim());
    const state = async () => (await dashboardSnapshot(origin, hash)).apps[0];
    await cli('deploy', 'examples/counter', '--host', host);
    await cli('route', 'counter', '--host', alias, '--keep-old-host');
    await call('/api/count', 'POST', host);
    const running = await state();
    assert.equal(running.status, 'running');
    assert.equal(running.mode, 'auto');
    assert.equal(running.idleTimeout, 1);
    await delay(1350);
    const asleep = await state();
    assert.equal(asleep.status, 'sleeping');
    assert.equal(asleep.pid, null);
    assert.equal(asleep.resources, null);
    assert.equal(asleep.sleepCount, 1);
    const originalPid = running.pid;
    assert.ok(originalPid);
    assert.throws(() => process.kill(originalPid, 0), /ESRCH/);
    await call('/', 'GET', 'unknown.test', 404);
    assert.equal((await state()).wakeCount, 0);
    await Promise.all(Array.from({ length: 12 }, (_, i) => call('/api/count', 'POST', i % 2 ? alias : host)));
    assert.deepEqual(JSON.parse(await call('/api/count', 'GET', alias)), { count: 13 });
    const awake = await state();
    assert.equal(awake.wakeCount, 1);
    assert.notEqual(awake.pid, running.pid);
    assert.ok(typeof awake.lastWakeMs === 'number');
    await delay(1350);
    assert.equal((await state()).status, 'sleeping');
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/api/live');
    try {
      assert.deepEqual(await readCount(ws), { count: 13 });
      await delay(1350);
      const open = await state();
      assert.equal(open.status, 'running');
      assert.equal(open.wakeCount, 2);
      assert.match(open.reason, /WebSocket/);
    } finally {
      ws.close();
    }
    await delay(1500);
    assert.equal((await state()).status, 'sleeping');
    await cli('delete', 'counter');
    await call('/', 'GET', alias, 404);
  },
);

test(
  'local service sleeps with its Worker, skips probes and holds while busy or self-testing',
  { timeout: 45_000, skip: process.platform !== 'darwin' },
  async (t) => {
    const { cli, port, call, root, host } = await fixture(t, undefined, { MYFLARE_LOCAL_SERVICES: '1' });
    await mkdir(join(root, 'services'));
    await writeFile(
      join(root, 'wrangler.json'),
      JSON.stringify({
        name: 'media',
        main: 'index.js',
        compatibility_date: '2026-01-01',
      }),
    );
    await writeFile(join(root, 'index.js'), 'export default {fetch(){return Response.json({ok:true})}}');
    await writeFile(
      join(root, 'myflare.json'),
      JSON.stringify({
        runtime: { idleTimeout: 1 },
        services: {
          relay: {
            runtime: 'node',
            entry: 'services/relay.mjs',
            selfTest: true,
            healthCheck: { path: '/health', expect: { ok: true } },
          },
        },
      }),
    );
    await writeFile(
      join(root, 'services/relay.mjs'),
      `
      import {writeFileSync,unlinkSync} from 'node:fs';
      if (Number(process.env.MYFLARE_PORT) === ${port}) process.exit(1);
      if (process.argv.includes('--self-test')) {
        setTimeout(() => console.log('PASS'), 1600);
      } else {
        writeFileSync(process.env.MYFLARE_BUSY_FILE, 'busy');
        setTimeout(() => unlinkSync(process.env.MYFLARE_BUSY_FILE), 2100);
        setInterval(() => {}, 1000);
      }
    `,
    );
    const result: unknown = JSON.parse((await cli('service-review', root, '--name', 'media')).stdout);
    assert.ok(Array.isArray(result) && isRecord(result[0]));
    const digest: unknown = result[0].sha256;
    assert.ok(typeof digest === 'string');
    await cli('approve', root, '--name', 'media', '--host', host, '--service', 'relay', '--sha256', digest);
    const { stdout } = await cli('dashboard', '--no-open', '--port', String(await freePort()));
    const { origin, hash } = new URL(stdout.trim());
    const state = async () => (await dashboardSnapshot(origin, hash)).apps[0];
    await cli('deploy', root, '--host', host);
    await delay(1150);
    const held = await state();
    assert.match(held.reason, /busy/);
    assert.equal(held.requests, 0);
    assert.ok(held.resources);
    assert.ok(held.resources.processes >= 2);
    const [relay] = held.resources.services;
    assert.equal(relay.name, 'relay');
    assert.ok(relay.rssKiB > 0);
    assert.equal(held.resources.rssKiB, held.resources.worker.rssKiB + relay.rssKiB);
    const first = held.services[0].pid;
    assert.ok(first);
    async function waitSleeping() {
      for (let i = 0; i < 70; i++) {
        const snapshot = await state();
        if (snapshot.status === 'sleeping') {
          return snapshot;
        }
        await delay(100);
      }
      assert.fail('Service did not sleep');
    }
    const sleeping = await waitSleeping();
    assert.equal(sleeping.status, 'sleeping');
    assert.equal(sleeping.services[0].status, 'sleeping');
    assert.equal(sleeping.services[0].pid, null);
    assert.equal(sleeping.resources, null);
    assert.throws(() => process.kill(first, 0), /ESRCH/);
    await Promise.all([call('/health'), call('/health')]);
    const awake = await state();
    assert.equal(awake.wakeCount, 1);
    assert.equal(awake.requests, 2);
    assert.notEqual(awake.services[0].pid, first);
    assert.equal(awake.services[0].status, 'running');
    await waitSleeping();
    // Request traffic can only wake an existing approved version. It cannot
    // grant approval, even if a marker disappeared after the original deploy.
    const dir = join(root, 'home/.services/media');
    const marker = join(dir, (await readdir(dir))[0], 'approved');
    await rename(marker, marker + '.away');
    await call('/health', 'GET', host, 503);
    assert.equal((await state()).services[0].status, 'failed');
    await assert.rejects(stat(marker), /ENOENT/);
    await rename(marker + '.away', marker);
    await delay(3100);
    assert.match((await cli('self-test', 'media', '--service', 'relay')).stdout, /PASS/);
    assert.equal((await state()).wakeCount, 2);
    await cli('stop', 'media', '--service', 'relay');
    await delay(1300);
    await call('/health');
    assert.equal((await state()).services[0].status, 'stopped');
  },
);
