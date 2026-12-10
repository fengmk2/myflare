import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  await new Promise<void>(resolve => server.close(() => resolve()));
  return address.port;
}

async function fixture(t: TestContext, domain?: string) {
  const root = await mkdtemp(join(tmpdir(), 'myflare-'));
  const env: NodeJS.ProcessEnv = { ...process.env, MYFLARE_HOME: join(root, 'home') };
  delete env.MYFLARE_DOMAIN;
  const port = await freePort();
  const host = 'demo.test';
  const cli = (...args: string[]) =>
    promisify(execFile)(process.execPath, ['dist/cli.js', ...args], { env, timeout: 15_000 });

  let daemon: ReturnType<typeof spawn> | undefined;
  async function stop() {
    if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) return;
    const child = daemon;
    const exited = once(child, 'exit');
    const force = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.kill('SIGTERM');
    const [, signal] = await exited;
    clearTimeout(force);
    assert.notEqual(signal, 'SIGKILL', 'daemon failed to stop gracefully');
  }
  t.after(async () => {
    await stop();
    await rm(root, { recursive: true, force: true });
  });

  async function start(serverDomain?: string) {
    const child = spawn(process.execPath, ['dist/cli.js', 'serve', '--port', String(port)], {
      env: { ...env, MYFLARE_DOMAIN: serverDomain },
    });
    daemon = child;
    let output = '';
    const ready = Promise.withResolvers<void>();
    const timer = setTimeout(() => ready.reject(new Error(`serve timed out: ${output}`)), 10_000);
    try {
      function read(chunk: Buffer) {
        output += chunk;
        if (output.includes(`127.0.0.1:${port}`)) ready.resolve();
      }
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.once('error', ready.reject);
      child.once('exit', code => ready.reject(new Error(`serve exited (${code}): ${output}`)));
      await ready.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  async function call(path: string, method = 'GET', hostname = host, status = 200) {
    const req = request({
      host: '127.0.0.1', port, path, method, headers: { host: hostname }, agent: false,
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

test('assign hostnames on the server and preserve explicit routes across deploys', { timeout: 60_000 }, async t => {
  const { cli, port, call, start, stop } = await fixture(t, 'Example.COM');
  const deploy = (...args: string[]) => cli('deploy', 'examples/counter', ...args);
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
});

test('reject a wildcard as the server domain', async t => {
  await assert.rejects(fixture(t, '*.example.com'), /Invalid DNS hostname for MYFLARE_DOMAIN/);
});

test('private dashboard tracks app traffic and revokes log access on delete', { timeout: 30_000 }, async t => {
  const { cli, host, call, port } = await fixture(t);
  const { stdout } = await cli('dashboard', '--port', String(await freePort()), '--no-open');
  const { origin, hash } = new URL(stdout.trim());
  const logs = '/api/apps/counter/logs';
  async function api(path = '/api/apps', status = 200) {
    const response = await fetch(origin + path, {
      headers: { Authorization: 'Bearer ' + hash.slice(1) },
    });
    assert.equal(response.status, status);
    return response.json();
  }
  for (const path of ['/api/apps', logs]) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 401);
    await response.body?.cancel();
  }
  assert.deepEqual((await api()).apps, []);
  await cli('deploy', 'examples/counter', '--host', host);
  await call('/health');
  const snapshot = await api();
  assert.equal(snapshot.port, port);
  assert.equal(snapshot.apps.length, 1);
  const [app] = snapshot.apps;
  assert.equal(app.name, 'counter');
  assert.equal(app.host, host);
  assert.equal(app.status, 'running');
  assert.equal(app.requests, 1);
  assert.equal(app.minutes.reduce((sum: number, n: number) => sum + n, 0), 1);
  assert.doesNotMatch(JSON.stringify(snapshot), /"(current|previous|bundle|config|source|vars|assets)":/);
  assert.equal((await api(logs)).logs.trim(), (await cli('logs', 'counter')).stdout.trim());
  await call('/api/apps', 'GET', host, 404);
  await call(logs, 'GET', host, 404);
  await cli('restart', 'counter');
  const [restarted] = (await api()).apps;
  assert.equal(restarted.status, 'running');
  assert.notEqual(restarted.pid, app.pid);
  await cli('delete', 'counter');
  assert.deepEqual((await api()).apps, []);
  await api(logs, 404);
});

test('shared counter broadcasts to both WebSockets and catches up a reconnecting client', { timeout: 30_000 }, async t => {
  const { cli, port, call } = await fixture(t);
  const host = '127.0.0.1';
  await cli('deploy', 'examples/counter', '--host', host);
  await call('/api/live', 'GET', host, 426);

  const url = `ws://${host}:${port}/api/live`;
  async function readCount(socket: WebSocket) {
    const [message] = await once(socket, 'message', { signal: AbortSignal.timeout(5000) });
    return JSON.parse(message.data);
  }

  const clients = [new WebSocket(url), new WebSocket(url)];
  try {
    assert.deepEqual(await Promise.all(clients.map(readCount)), [{ count: 0 }, { count: 0 }]);
    // Subscribe before the POST, since the broadcast can arrive before its HTTP response.
    const [first, second, response] = await Promise.all([
      readCount(clients[0]), readCount(clients[1]), call('/api/count', 'POST', host),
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
    for (const socket of clients) socket.close();
  }
});

test('deploy, restart, upgrade and roll back a persistent Worker', { timeout: 60_000 }, async t => {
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
  await writeFile(join(project, 'index.ts'), `
    const message: string = 'v2';
    export default { fetch() { return new Response(message); } };
  `);
  const configure = (name: string) => writeFile(join(project, 'wrangler.jsonc'), `{
    // This release is built from TypeScript.
    "name": "${name}", "main": "index.ts", "compatibility_date": "2026-10-01"
  }`);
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

test('deploy a Void build and roll back its Worker and assets together', { timeout: 60_000 }, async t => {
  const { root, cli, host, call } = await fixture(t, 'example.com');
  const output = join(root, '.cloudflare/output/v1');
  const worker = join(output, 'workers/default');
  await mkdir(join(worker, 'bundle'), { recursive: true });
  await mkdir(join(worker, 'assets'), { recursive: true });
  await writeFile(join(output, 'config.json'), JSON.stringify({
    producer: { name: '@cloudflare/vite-plugin', version: '2.0.1' },
    buildContext: { isPreview: false, mode: 'production' },
  }));
  const config = {
    name: 'void-demo', compatibilityDate: '2026-03-24', compatibilityFlags: ['nodejs_als'],
    assets: { notFoundHandling: 'single-page-application', runWorkerFirst: ['/api/*'] },
    env: { ASSETS: { type: 'assets' } },
    manifest: { type: 'complete', mainModule: 'index.js', modules: { 'index.js': { type: 'esm' } } },
  };
  await writeFile(join(worker, 'worker.config.json'), JSON.stringify(config));
  for (const version of ['one', 'two']) {
    await writeFile(join(worker, 'bundle/index.js'),
      'export default { fetch() { return new Response("' + version + '"); } };');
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
  await writeFile(join(worker, 'worker.config.json'), JSON.stringify({
    ...config, env: { ...config.env, DB: { type: 'd1' } },
  }));
  await assert.rejects(cli('deploy', root, '--host', host), /Unsupported build binding: DB/);
  assert.equal(await call('/api/hello'), 'one');
});
