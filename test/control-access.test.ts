import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'vite-plus/test';
import type { TestContext } from 'vite-plus/test';
import { promisify } from 'node:util';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { serviceDigest } from '../src/service-manifest.ts';
import { isRecord } from '../src/values.ts';

async function ownerFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'myflare-owner-'));
  const env = { HOME: root, PATH: root + ':' + process.env.PATH, MYFLARE_HOME: join(root, 'home') };
  const settings = {
    ...env,
    MYFLARE_DOMAIN: 'example.test',
    MYFLARE_ACCESS_HOST: 'admin.example.com',
    MYFLARE_ACCESS_TEAM: 'test.cloudflareaccess.com',
    MYFLARE_ACCESS_EMAIL: 'owner@example.com',
    MYFLARE_ACCESS_AUD: 'a'.repeat(64),
    MYFLARE_REMOTE_DEPLOY: '1',
  };
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const key = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256', use: 'sig' };
  const issuer = 'https://' + settings.MYFLARE_ACCESS_TEAM;
  const token = (email: string) =>
    new SignJWT({ email, type: 'app' })
      .setProtectedHeader({ alg: 'RS256', kid: key.kid })
      .setSubject('test-user')
      .setIssuer(issuer)
      .setAudience(settings.MYFLARE_ACCESS_AUD)
      .setNotBefore('0s')
      .setExpirationTime('5m')
      .sign(privateKey);
  const owner = await token(settings.MYFLARE_ACCESS_EMAIL);
  let child: ReturnType<typeof spawn>;
  async function start(serverEnv: NodeJS.ProcessEnv) {
    child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
      import { serve } from './dist/server.js';
      await serve(0, 0, async url => {
        if (url !== '${issuer}/cdn-cgi/access/certs') throw new Error('Unexpected key source');
        return Response.json({ keys: [${JSON.stringify(key)}] });
      });
      process.send('ready');
      process.disconnect();
    `,
      ],
      { env: serverEnv, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
    );
    await once(child, 'message', { signal: AbortSignal.timeout(10_000) });
  }
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    const exit = once(child, 'exit');
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 5000);
    try {
      await exit;
    } finally {
      clearTimeout(force);
    }
  }
  t.onTestFinished(async () => {
    await stop();
    await rm(root, { recursive: true, force: true });
  });

  async function denied(command: object, assertion?: string | Array<string>) {
    const req = request({
      socketPath: join(env.MYFLARE_HOME, 'control.sock'),
      method: 'POST',
      agent: false,
      headers: assertion ? { 'CF-Access-Jwt-Assertion': assertion } : {},
    });
    const response = once(req, 'response');
    req.end(JSON.stringify(command));
    const [res] = await response;
    assert.equal(res.statusCode, 403);
    assert.match(await text(res), /Cloudflare Access/);
  }

  await writeFile(
    join(root, 'cloudflared'),
    `#!/bin/sh
[ "$*" = "access token --app=https://admin.example.com" ] || exit 1
printf '%s\\n' "$TEST_ASSERTION"
`,
    { mode: 0o700 },
  );
  const cli = (...args: Array<string>) =>
    promisify(execFile)(process.execPath, ['dist/cli.js', ...args], {
      env: { ...env, TEST_ASSERTION: owner },
      timeout: 10_000,
    });
  const access = ['--access', 'https://admin.example.com'];

  return { settings, env, owner, token, start, stop, denied, cli, access };
}

test(
  'a protected gateway requires the same Access owner for local mutations',
  { timeout: 30_000 },
  async (t) => {
    const { settings, env, owner, token, start, stop, denied, cli, access } = await ownerFixture(t);
    await start(settings);
    const deploy = ['deploy', 'examples/counter'];
    await assert.rejects(cli(...deploy), /Cloudflare Access/);
    await denied({
      action: 'deploy',
      name: 'native',
      bundle: { native: true, source: 'AA==', config: { name: 'native' } },
    });
    assert.equal((await cli('list')).stdout.trim(), 'No apps deployed.');
    const result = await cli(...deploy, ...access);
    assert.ok(result.stdout.includes('https://counter.example.test'));
    assert.ok(!(result.stdout + result.stderr).includes(owner));
    const route = ['route', 'counter', '--host', 'new.example.test', '--keep-old-host'];
    await assert.rejects(cli(...route), /Cloudflare Access/);
    await denied(
      { action: 'route', name: 'counter', host: 'new.example.test' },
      await token('viewer@example.com'),
    );
    await assert.rejects(
      cli('route', 'counter', '--host', settings.MYFLARE_ACCESS_HOST, ...access),
      /reserved/,
    );
    for (const action of ['deploy', 'delete', 'rollback', 'restart']) {
      await denied({ action, name: 'counter' });
    }
    for (const assertion of ['invalid', await token('viewer@example.com'), [owner, owner]]) {
      await denied({ action: 'delete', name: 'counter' }, assertion);
    }
    assert.match((await cli('list')).stdout, /counter\tcounter\.example\.test\trunning/);
    await cli('logs', 'counter');
    assert.ok(Number(new URL((await cli('dashboard', '--no-open')).stdout.trim()).port) > 0);
    await cli('restart', 'counter', ...access);
    await cli(...route, ...access);
    assert.match((await cli('list')).stdout, /counter\tnew\.example\.test\trunning/);

    // Dropping the environment on restart must not turn an existing registry into an open writer.
    await stop();
    await start(env);
    await denied({ action: 'delete', name: 'counter' });
    await denied({ action: 'route', name: 'counter', host: 'another.example.test' });
    assert.match((await cli('list')).stdout, /counter\tnew\.example\.test\tsleeping/);
    await stop();
    await start(settings);
    await cli('delete', 'counter', ...access);
    assert.equal((await cli('list')).stdout.trim(), 'No apps deployed.');
  },
);

test.skipIf(process.platform !== 'darwin')(
  'only the verified Access owner can auto-approve a service, replace its digest or control it',
  async (t) => {
    const { settings, owner, token, start, stop, denied, cli, access } = await ownerFixture(t);
    const viewer = await token('viewer@example.com');
    const name = 'example';
    const worker = {
      config: { name, main: 'worker/index.js', no_bundle: true, compatibility_date: '2026-01-01' },
      source: 'export default { fetch() { return new Response("ok") } }',
    };
    const spec = {
      runtime: 'node' as const,
      entry: 'services/relay.mjs',
      selfTest: true,
      source: Buffer.from(`
        if (process.env.MYFLARE_ACCESS_EMAIL || process.env.MYFLARE_HOME) process.exit(1);
        if (process.argv.includes('--self-test')) console.log('PASS');
        else setInterval(() => {}, 1000);
      `).toString('base64'),
    };
    const release = { action: 'deploy', name, bundle: { ...worker, services: { relay: spec } } };
    const service = '/api/apps/example/services/relay';
    async function dashboard() {
      // Connect only to this test gateway. The Host header exercises the tunnel's Access path.
      const port = Number(new URL((await cli('dashboard', '--no-open')).stdout.trim()).port);
      assert.ok(port > 0);
      return async (path: string, assertion?: string, body?: object, mode = 'create') => {
        const req = request({
          hostname: '127.0.0.1',
          port,
          path,
          agent: false,
          method: body ? 'POST' : 'GET',
          headers: {
            host: settings.MYFLARE_ACCESS_HOST,
            origin: access[1],
            ...(assertion && { 'CF-Access-Jwt-Assertion': assertion }),
            'Content-Type': 'application/json',
            ...(path === service ? { 'X-Myflare-Service': 'control' } : { 'X-Myflare-Deploy': mode }),
          },
        });
        const response = once(req, 'response');
        req.end(JSON.stringify(body));
        const [res] = await response;
        const data: unknown = JSON.parse(await text(res));
        assert.ok(isRecord(data));
        return { status: res.statusCode, data };
      };
    }
    const enabled = { ...settings, MYFLARE_LOCAL_SERVICES: '1' };
    await start(enabled);
    const manual = await dashboard();
    assert.equal((await manual('/api/apps', owner)).data.serviceAutoApprove, false);
    assert.equal((await manual('/api/deploy', owner, release)).status, 422);
    await stop();

    await start({ ...enabled, MYFLARE_SERVICE_AUTO_APPROVE: '1' });
    const api = await dashboard();
    for (const assertion of [undefined, 'invalid', viewer]) {
      assert.equal((await api('/api/deploy', assertion, release)).status, 403);
      await denied(release, assertion);
    }
    assert.deepEqual((await api('/api/apps', owner)).data.apps, []);
    assert.equal((await api('/api/deploy', owner, release)).status, 200);
    async function current() {
      const { status, data } = await api('/api/apps', owner);
      assert.equal(status, 200);
      assert.equal(data.localServicesEnabled, true);
      assert.equal(data.serviceAutoApprove, true);
      assert.ok(Array.isArray(data.apps) && data.apps.length === 1);
      const [app] = data.apps;
      assert.ok(isRecord(app) && app.name === name && app.status === 'running');
      assert.ok(Array.isArray(app.services) && app.services.length === 1);
      const [relay] = app.services;
      assert.ok(isRecord(relay) && relay.name === 'relay');
      assert.equal(relay.runtime, 'node');
      assert.ok(!Object.hasOwn(relay, 'source'));
      return relay;
    }
    const running = await current();
    assert.equal(running.status, 'running');
    assert.ok(typeof running.pid === 'number' && running.pid > 0);
    assert.equal(running.sha256, serviceDigest(name, 'relay', spec));
    for (const assertion of [undefined, 'invalid', viewer]) {
      assert.equal((await api(service, assertion, { action: 'stop' })).status, 403);
      for (const action of ['restart', 'stop', 'self-test']) {
        await denied({ action, name, service: 'relay' }, assertion);
      }
    }
    // An older client that sends the Worker alone must leave the live service intact.
    const omit = { ...release, bundle: worker };
    assert.equal((await api('/api/deploy', owner, omit, 'update')).status, 409);
    assert.deepEqual(await current(), running);
    assert.equal((await api(service, owner, { action: 'stop' })).status, 200);
    assert.equal((await current()).status, 'stopped');
    await cli('restart', name, '--service', 'relay', ...access);
    assert.equal((await current()).status, 'running');
    assert.equal((await cli('self-test', name, '--service', 'relay', ...access)).stdout.trim(), 'PASS');

    const changed = { ...spec, args: ['updated'] };
    const update = { ...release, bundle: { ...worker, services: { relay: changed } } };
    assert.equal((await api('/api/deploy', viewer, update, 'update')).status, 403);
    assert.equal((await current()).sha256, running.sha256);
    assert.equal((await api('/api/deploy', owner, update, 'update')).status, 200);
    assert.equal((await current()).sha256, serviceDigest(name, 'relay', changed));
  },
);
