import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request, type OutgoingHttpHeaders } from 'node:http';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { startDashboard } from '../src/dashboard.ts';
import { DeploymentError } from '../src/remote.ts';

async function fixture(
  t: TestContext, access?: Parameters<typeof startDashboard>[3], deploy?: Parameters<typeof startDashboard>[4],
) {
  const apps = [{ name: 'demo_1', host: 'demo.localhost' }];
  const reads: string[] = [];
  const { server, url } = await startDashboard(0, () => {
    reads.push('apps');
    return { apps };
  }, name => {
    reads.push(name);
    if (name !== apps[0].name) throw new Error('Private error in /home/worker.log');
    return 'first\nsecond';
  }, access, deploy);
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  assert.equal(address.address, '127.0.0.1');
  const { origin, hash } = new URL(url);
  assert.equal(origin, 'http://127.0.0.1:' + address.port);
  assert.match(hash, /^#[\w-]{43}$/);
  const token = hash.slice(1);
  const authorization = 'Bearer ' + token;

  // Preserve the raw path and Host header for traversal and rebinding tests.
  async function call(path: string, headers: OutgoingHttpHeaders = {}, method = 'GET', data?: string | Buffer[]) {
    const req = request(origin, { method, path, headers, agent: false });
    const reply = once(req, 'response');
    if (Array.isArray(data)) {
      for (const chunk of data) req.write(chunk);
      req.end();
    } else req.end(data);
    const [res] = await reply;
    const body = await text(res);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.ok(!body.includes(token));
    return { status: res.statusCode, headers: res.headers, body };
  }
  return { apps, reads, call, authorization, origin, token };
}

test('serves a static dashboard shell and authenticated JSON on loopback', async t => {
  const { apps, call, authorization, origin, reads } = await fixture(t);
  const page = await call('/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html/);
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(page.headers['content-security-policy'], /connect-src 'self'/);
  assert.deepEqual(reads, []);
  const list = await call('/api/apps', { authorization, origin, 'sec-fetch-site': 'same-origin' });
  assert.equal(list.status, 200);
  assert.match(list.headers['content-type'], /^application\/json/);
  assert.deepEqual(JSON.parse(list.body), { apps });
  const result = await call('/api/apps/demo_1/logs', { authorization });
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.body), { logs: 'first\nsecond' });
  assert.deepEqual(reads, ['apps', 'demo_1']);
});

test('each dashboard requires its own bearer token in a single header', async t => {
  const { call, token, reads, authorization } = await fixture(t);
  const other = await fixture(t);
  assert.notEqual(other.token, token);
  for (const path of ['/api/apps', '/api/apps/demo_1/logs']) {
    assert.equal((await call(path)).status, 401);
    assert.equal((await call(path + '?token=' + token)).status, 401);
    assert.equal((await call(path, { authorization: other.authorization })).status, 401);
    assert.equal((await call(path, { authorization: [authorization, 'Bearer wrong'] })).status, 401);
  }
  assert.deepEqual(reads, []);
});

test('rejects other hosts, origins, cross-site requests and writes before reading data', async t => {
  const { call, authorization, reads } = await fixture(t);
  for (const headers of [
    { host: 'rebound.example' }, { host: '127.0.0.1:1' }, { origin: 'null' },
    { origin: 'http://127.0.0.1:1' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' },
  ]) {
    assert.equal((await call('/api/apps', { authorization, ...headers })).status, 403);
  }
  for (const method of ['POST', 'DELETE', 'PUT', 'PATCH', 'HEAD', 'OPTIONS']) {
    const result = await call('/api/apps', { authorization }, method);
    assert.equal(result.status, 405);
    assert.equal(result.headers.allow, 'GET');
  }
  assert.deepEqual(reads, []);
});

test('rejects unsafe log paths and hides lookup errors', async t => {
  const { call, authorization, reads } = await fixture(t);
  for (const name of ['..', '../demo_1', '%2e%2e', 'a%2fb', 'a%5cb', 'a/b', 'demo.1', 'x'.repeat(64)]) {
    assert.equal((await call('/api/apps/' + name + '/logs', { authorization })).status, 404);
  }
  assert.equal((await call('/api/apps/demo_1/restart', { authorization })).status, 404);
  assert.deepEqual(reads, []);
  const missing = await call('/api/apps/missing/logs', { authorization });
  assert.equal(missing.status, 404);
  assert.deepEqual(JSON.parse(missing.body), { error: 'Not Found' });
  assert.deepEqual(reads, ['missing']);
});

test('a tunnel hostname requires Access on every request, independently of the local bearer', async t => {
  const host = 'admin.example.com';
  const { call, authorization, reads } = await fixture(t, {
    host,
    async verify(assertion) {
      if (assertion === 'expired') throw new Error('key server unavailable');
      return assertion === 'signed' ? 'owner@example.com' : null;
    },
  });
  const signed = { host, 'cf-access-jwt-assertion': 'signed' };
  for (const path of ['/', '/api/apps', '/api/apps/demo_1/logs']) {
    for (const headers of [
      { host }, { host, authorization }, { host, 'cf-access-authenticated-user-email': 'owner@example.com' },
      { host, 'cf-access-jwt-assertion': 'expired' }, { host, 'cf-access-jwt-assertion': 'forged' },
      { ...signed, origin: 'https://evil.example' },
    ]) assert.equal((await call(path, headers)).status, 403);
  }
  assert.deepEqual(reads, []);
  assert.equal((await call('/api/apps', { 'cf-access-jwt-assertion': 'signed' })).status, 401);
  assert.equal((await call('/', { ...signed, 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site' })).status, 200);
  assert.equal((await call('/api/apps', { ...signed, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await call('/api/apps', { ...signed, origin: 'https://' + host })).status, 200);
  assert.equal((await call('/api/apps/demo_1/logs', signed)).status, 200);
  assert.equal((await call('/api/apps', { authorization })).status, 200);
});

const owner = 'owner@example.com';
const access = {
  host: 'admin.example.com', deployEmail: owner,
  async verify(assertion: string) {
    if (assertion === 'unavailable') throw new Error('Key server unavailable');
    if (assertion === 'viewer') return 'viewer@example.com';
    return assertion === 'signed' ? owner : null;
  },
};
const signed = { host: access.host, 'cf-access-jwt-assertion': 'signed' };
const upload = { ...signed, 'content-type': 'application/json', 'x-myflare-deploy': 'create' };

test('only the pinned Access identity can discover and submit deployments', async t => {
  const submitted: unknown[] = [];
  const { apps, call, authorization } = await fixture(t, access, async (body, mode, email) => {
    submitted.push({ body, mode, email });
    return { name: 'demo', status: 'running' };
  });
  const json = '{ "name":"demo", "body":"Hello 世界" }\n';
  const getApps = async (headers: OutgoingHttpHeaders) => JSON.parse((await call('/api/apps', headers)).body);
  assert.deepEqual(await getApps(signed), { apps, deployEnabled: true });
  assert.deepEqual(await getApps({ authorization }), { apps });
  assert.deepEqual(await getApps({ ...signed, 'cf-access-jwt-assertion': 'viewer' }), { apps });
  for (const headers of [
    { authorization }, { ...upload, host: 'other.example.com' },
    { host: access.host, 'x-myflare-deploy': 'create', 'content-type': 'application/json',
      'cf-access-authenticated-user-email': owner, authorization },
    { ...upload, 'cf-access-jwt-assertion': 'forged' }, { ...upload, 'cf-access-jwt-assertion': 'unavailable' },
    { ...upload, 'cf-access-jwt-assertion': 'viewer' }, { ...upload, 'cf-access-jwt-assertion': ['signed', 'signed'] },
    { ...upload, origin: 'https://other.example.com' }, { ...upload, 'sec-fetch-site': 'cross-site' },
    { ...upload, 'sec-fetch-site': 'same-site' },
  ]) {
    assert.equal((await call('/api/deploy', headers, 'POST', json)).status, 403);
  }
  assert.deepEqual(submitted, []);
  for (const mode of ['create', 'update']) {
    const response = await call('/api/deploy', {
      ...upload, 'x-myflare-deploy': mode, 'content-type': 'application/json; charset=UTF-8',
    }, 'POST', json);
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), { name: 'demo', status: 'running' });
  }
  assert.deepEqual(submitted, ['create', 'update'].map(mode => ({ body: Buffer.from(json), mode, email: owner })));
});

test('the deployment route requires both an explicit email and an enabled handler', async t => {
  const disabled = await fixture(t, access);
  const unpinned = await fixture(t, { ...access, deployEmail: undefined }, async () => assert.fail('unreachable'));
  for (const { apps, call } of [disabled, unpinned]) {
    assert.deepEqual(JSON.parse((await call('/api/apps', signed)).body), { apps });
    assert.equal((await call('/api/deploy', upload, 'POST', '{}')).status, 403);
  }
});

test('deployment accepts only an exact POST route, a single mode and unencoded JSON', async t => {
  let calls = 0;
  const { call } = await fixture(t, access, async () => { calls++; });
  for (const path of ['/api/deploy/', '/api/deploy?mode=create', '/api/%64eploy', '/api/apps', '/']) {
    assert.equal((await call(path, upload, 'POST', '{}')).status, 405);
  }
  for (const method of ['GET', 'PUT', 'DELETE', 'OPTIONS']) {
    const result = await call('/api/deploy', upload, method);
    assert.equal(result.status, 405);
    assert.equal(result.headers.allow, 'POST');
  }
  for (const headers of [
    { ...upload, 'content-type': 'text/plain' },
    { ...upload, 'content-type': 'application/json; charset=utf-16' },
    { ...upload, 'content-type': ['application/json', 'application/json'] },
    { ...upload, 'content-encoding': 'gzip' },
  ]) assert.equal((await call('/api/deploy', headers, 'POST', '{}')).status, 415);
  for (const mode of ['', 'delete', ['create', 'update'], ['create', 'create']]) {
    assert.equal((await call('/api/deploy', { ...upload, 'x-myflare-deploy': mode }, 'POST', '{}')).status, 400);
  }
  assert.equal((await call('/api/deploy', signed, 'POST', '{}')).status, 400);
  assert.equal((await call('/api/deploy', upload, 'POST', '')).status, 400);
  assert.equal(calls, 0);
});

test('deployment caps both declared and streamed bytes and limits error details', async t => {
  let calls = 0;
  const { call } = await fixture(t, access, async body => {
    calls++;
    if (body.toString() === 'invalid') throw new DeploymentError(400, 'Malformed release');
    throw new Error('Private app path and configuration');
  });
  const size = 32 * 1024 * 1024;
  assert.equal((await call('/api/deploy', { ...upload, 'content-length': size + 1 }, 'POST')).status, 413);
  const chunks = Array<Buffer>(32).fill(Buffer.alloc(1024 * 1024));
  chunks.push(Buffer.from('!'));
  assert.equal((await call('/api/deploy', upload, 'POST', chunks)).status, 413);
  assert.equal(calls, 0);
  const invalid = await call('/api/deploy', upload, 'POST', 'invalid');
  assert.equal(invalid.status, 400);
  assert.deepEqual(JSON.parse(invalid.body), { error: 'Malformed release' });
  const failure = await call('/api/deploy', upload, 'POST', '{}');
  assert.equal(failure.status, 500);
  assert.deepEqual(JSON.parse(failure.body), { error: 'Internal Server Error' });
  assert.equal(calls, 2);
});
