import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { get } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { text } from 'node:stream/consumers';
import { promisify } from 'node:util';
import { test } from 'vite-plus/test';

function release(mode: 'auto' | 'always') {
  return JSON.stringify({
    config: { name: 'demo', no_bundle: true, main: 'index.js', compatibility_date: '2026-01-01' },
    source: `export default {fetch() {return new Response('${mode}')}}`,
    runtime: { mode },
  });
}

test(
  'native gateway isolates broken legacy releases and reindexes older gateway writes',
  { timeout: 45_000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'myflare-'));
    t.onTestFinished(() => rm(home, { recursive: true, force: true }));
    const env = { HOME: home, MYFLARE_HOME: home, PATH: process.env.PATH };
    const cli = (...args: Array<string>) =>
      promisify(execFile)(process.execPath, ['dist/cli.js', ...args], { env, timeout: 10_000 });
    const registry = join(home, 'registry.sqlite');
    {
      using db = new DatabaseSync(registry);
      db.exec(
        'CREATE TABLE apps (name TEXT PRIMARY KEY, host TEXT NOT NULL UNIQUE, current TEXT NOT NULL, previous TEXT)',
      );
      const insert = db.prepare('INSERT INTO apps VALUES (?, ?, ?, NULL)');
      insert.run('bad', 'bad.test', '{');
      insert.run('demo', 'demo.test', release('auto'));
    }

    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const { port } = address;
    await server[Symbol.asyncDispose]();

    async function call(host: string, status: number) {
      const req = get({
        host: '127.0.0.1',
        port,
        headers: { host },
        agent: false,
        signal: AbortSignal.timeout(10_000),
      });
      const [res] = await once(req, 'response');
      const body = await text(res);
      assert.equal(res.statusCode, status);
      return body;
    }

    async function serve(check: () => Promise<void>) {
      const child = spawn(process.execPath, ['dist/cli.js', 'serve', '--port', String(port)], { env });
      const ready = Promise.withResolvers<void>();
      const timer = setTimeout(() => ready.reject(new Error('Gateway startup timed out')), 10_000);
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk;
        if (output.includes(`127.0.0.1:${port}`)) {
          ready.resolve();
        }
      });
      child.stderr.resume();
      child.once('error', ready.reject);
      child.once('exit', () => ready.reject(new Error('Gateway exited before startup')));
      try {
        await ready.promise;
        await check();
      } finally {
        clearTimeout(timer);
        if (child.exitCode === null && child.signalCode === null && child.pid) {
          const exited = once(child, 'exit');
          const force = setTimeout(() => child.kill('SIGKILL'), 5000);
          child.kill('SIGTERM');
          const [, signal] = await exited;
          clearTimeout(force);
          assert.notEqual(signal, 'SIGKILL');
        }
      }
    }

    await serve(async () => {
      const list = (await cli('list')).stdout;
      assert.match(list, /^bad\tbad\.test\tstopped$/m);
      assert.match(list, /^demo\tdemo\.test\tsleeping$/m);
      await call('bad.test', 503);
      await cli('delete', 'bad');
      await call('bad.test', 404);
      assert.equal(await call('demo.test', 200), 'auto');
      assert.equal((await cli('list')).stdout.trim(), 'demo\tdemo.test\trunning');
    });

    // Simulate an older gateway replacing the release without updating its metadata.
    {
      using db = new DatabaseSync(registry);
      db.prepare("UPDATE apps SET current = ? WHERE name = 'demo'").run(release('always'));
    }
    await serve(async () => {
      assert.equal((await cli('list')).stdout.trim(), 'demo\tdemo.test\trunning');
      assert.equal(await call('demo.test', 200), 'always');
    });
  },
);
