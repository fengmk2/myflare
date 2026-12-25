import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { OutgoingHttpHeader } from 'node:http';
import { text } from 'node:stream/consumers';
import { test } from 'vite-plus/test';
import type { TestContext } from 'vite-plus/test';
import { startDashboard } from '../src/dashboard.ts';
import { DeploymentError } from '../src/remote.ts';

// Exercise duplicate fields even for headers normally sent only once.
type Headers = Record<string, OutgoingHttpHeader | undefined>;
const trendsPath = '/api/apps/demo_1/trends?range=24h';
const gatewayTrendsPath = '/api/gateway/trends?range=24h';

async function fixture(
  t: TestContext,
  access?: Parameters<typeof startDashboard>[3],
  deploy?: Parameters<typeof startDashboard>[4],
  limits?: Parameters<typeof startDashboard>[5],
  serviceControl?: Parameters<typeof startDashboard>[6],
) {
  const apps = [{ name: 'demo_1', host: 'demo.localhost' }];
  const reads: Array<string> = [];
  const admin: Array<{ status: number; elapsedMs: number }> = [];
  const { server, url } = await startDashboard(
    0,
    (legacy) => {
      reads.push(legacy ? 'legacy-apps' : 'apps');
      return { apps };
    },
    (name) => {
      reads.push(name);
      if (name !== apps[0].name) {
        throw new Error('Private error in /home/worker.log');
      }
      return 'first\nsecond';
    },
    access,
    deploy,
    limits,
    serviceControl,
    (name, range) => {
      reads.push(name + ':' + range);
      if (name === 'broken') {
        throw new Error('Private database path');
      }
      return name === apps[0].name || name === '@gateway'
        ? { name, range, now: 123, stepMs: 60_000, count: 30, points: [] }
        : undefined;
    },
    (status, elapsedMs) => admin.push({ status, elapsedMs }),
  );
  t.onTestFinished(() => {
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  assert.equal(address.address, '127.0.0.1');
  const { origin, hash } = new URL(url);
  assert.equal(origin, 'http://127.0.0.1:' + address.port);
  assert.match(hash, /^#[\w-]{43}$/);
  const token = hash.slice(1);
  const authorization = 'Bearer ' + token;

  // Preserve the raw path and Host header for traversal and rebinding tests.
  async function call(
    path: string,
    headers: Headers = {},
    method = 'GET',
    data?: string | Buffer | Array<Buffer>,
  ) {
    const req = request(origin, { method, path, headers, agent: false });
    const reply = once(req, 'response');
    if (Array.isArray(data)) {
      for (const chunk of data) {
        req.write(chunk);
      }
      req.end();
    } else {
      req.end(data);
    }
    const [res] = await reply;
    const body = await text(res);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.ok(!body.includes(token));
    return { status: res.statusCode, headers: res.headers, body };
  }
  return { apps, reads, admin, call, authorization, origin, token };
}

test('serves a static dashboard shell and authenticated JSON on loopback', async (t) => {
  const { apps, call, authorization, origin, reads } = await fixture(t);
  const page = await call('/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html/);
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(page.headers['content-security-policy'], /connect-src 'self'/);
  const mark = await readFile(new URL('../website/public/mark.svg', import.meta.url), 'base64');
  const icon = 'data:image/svg+xml;base64,' + mark;
  assert.ok(page.body.includes('href="' + icon + '"'));
  assert.ok(page.body.includes('src="' + icon + '"'));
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

test('Admin embeds Apollo without external styles, scripts or fonts', async (t) => {
  const { call } = await fixture(t);
  const { body } = await call('/');
  assert.match(body, /<html [^>]*data-nkzw="auto"/);
  assert.match(body, /class="nkzw-segments/);
  assert.match(body, /class="nkzw-switch"/);
  const selects = body.match(/<span class="nkzw-select"[^>]*>\s*<select[\s\S]*?<\/span>/g);
  assert.equal(selects?.length, 3);
  for (const select of selects ?? []) {
    assert.match(select, /<svg aria-hidden="true"><use href="#caret-down"/);
  }
  assert.doesNotMatch(body, /MYFLARE_STYLES|<link[^>]+stylesheet|<script[^>]+src=/i);
  const css = body.match(/<style>([\s\S]*?)<\/style>/)?.[1];
  assert.ok(css);
  assert.ok(css.includes('--nkzw-accent-fill:'));
  assert.ok(css.includes('.nkzw-button'));
  assert.doesNotMatch(css, /@font-face|@import|url\((?!['"]?data:)/i);
});

test('each dashboard requires its own bearer token in a single header', async (t) => {
  const { call, token, reads, authorization } = await fixture(t);
  const other = await fixture(t);
  assert.notEqual(other.token, token);
  for (const path of ['/api/apps', '/api/apps/demo_1/logs', trendsPath, gatewayTrendsPath]) {
    assert.equal((await call(path)).status, 401);
    assert.equal((await call(path + '?token=' + token)).status, 401);
    assert.equal((await call(path, { authorization: other.authorization })).status, 401);
    assert.equal((await call(path, { authorization: [authorization, 'Bearer wrong'] })).status, 401);
  }
  assert.deepEqual(reads, []);
});

test('rejects other hosts, origins, cross-site requests and writes before reading data', async (t) => {
  const { call, authorization, reads } = await fixture(t);
  for (const headers of [
    { host: 'rebound.example' },
    { host: '127.0.0.1:1' },
    { origin: 'null' },
    { origin: 'http://127.0.0.1:1' },
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site' },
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

test('rejects unsafe log paths and hides lookup errors', async (t) => {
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

test('a tunnel hostname requires Access on every request, independently of the local bearer', async (t) => {
  const host = 'admin.example.com';
  const { call, authorization, reads } = await fixture(t, {
    host,
    async verify(assertion) {
      if (assertion === 'expired') {
        throw new Error('key server unavailable');
      }
      return assertion === 'signed' ? 'owner@example.com' : null;
    },
  });
  const signed = { host, 'cf-access-jwt-assertion': 'signed' };
  for (const path of ['/', '/api/apps', '/api/apps/demo_1/logs', trendsPath, gatewayTrendsPath]) {
    for (const headers of [
      { host },
      { host, authorization },
      { host, 'cf-access-authenticated-user-email': 'owner@example.com' },
      { host, 'cf-access-jwt-assertion': 'expired' },
      { host, 'cf-access-jwt-assertion': 'forged' },
      { ...signed, origin: 'https://evil.example' },
    ]) {
      assert.equal((await call(path, headers)).status, 403);
    }
  }
  assert.deepEqual(reads, []);
  assert.equal((await call('/api/apps', { 'cf-access-jwt-assertion': 'signed' })).status, 401);
  assert.equal(
    (await call('/', { ...signed, 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site' })).status,
    200,
  );
  assert.equal((await call('/api/apps', { ...signed, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await call('/api/apps', { ...signed, origin: 'https://' + host })).status, 200);
  assert.equal((await call('/api/apps/demo_1/logs', signed)).status, 200);
  assert.equal((await call('/api/apps', { authorization })).status, 200);
});

const owner = 'owner@example.com';
const access = {
  host: 'admin.example.com',
  deployEmail: owner,
  async verify(assertion: string) {
    if (assertion === 'unavailable') {
      throw new Error('Key server unavailable');
    }
    if (assertion === 'viewer') {
      return 'viewer@example.com';
    }
    return assertion === 'signed' ? owner : null;
  },
};
const signed = { host: access.host, 'cf-access-jwt-assertion': 'signed' };
const upload = { ...signed, 'content-type': 'application/json', 'x-myflare-deploy': 'create' };
const limits = { maxDeploymentBytes: 64, chunkBytes: 16 };

test('trends require a local bearer or verified Access identity and a single supported range', async (t) => {
  const { call, authorization, reads } = await fixture(t, access);
  assert.equal((await call(trendsPath, { ...signed, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await call(trendsPath, signed, 'POST')).status, 405);
  for (const name of ['..', 'a/b', 'a%2Fb', '%64emo', 'demo.1', '@gateway', '%40gateway', 'x'.repeat(64)]) {
    assert.equal((await call('/api/apps/' + name + '/trends?range=24h', signed)).status, 404);
  }
  const path = '/api/apps/demo_1/trends';
  for (const query of [
    '',
    '?range=',
    '?range=1d',
    '?range=%35m',
    '?range=constructor',
    '?range=5m&range=7d',
    '?range=5m&app=x',
  ]) {
    assert.equal((await call(path + query, signed)).status, 404);
    assert.equal((await call('/api/gateway/trends' + query, signed)).status, 404);
  }
  assert.deepEqual(reads, []);
  const ranges = ['5m', '15m', '30m', '1h', '24h', '7d', '30d'];
  for (const range of ranges) {
    const result = await call(path + '?range=' + range, { ...signed, 'cf-access-jwt-assertion': 'viewer' });
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(result.body), {
      name: 'demo_1',
      range,
      now: 123,
      stepMs: 60_000,
      count: 30,
      points: [],
    });
  }
  assert.equal((await call(trendsPath, { authorization })).status, 200);
  assert.deepEqual(
    reads,
    [...ranges, '24h'].map((range) => 'demo_1:' + range),
  );
});

test('missing applications and trend storage failures return generic errors', async (t) => {
  const { call } = await fixture(t, access);
  const missing = await call('/api/apps/missing/trends?range=1h', signed);
  assert.equal(missing.status, 404);
  assert.deepEqual(JSON.parse(missing.body), { error: 'Not Found' });
  const failure = await call('/api/apps/broken/trends?range=1h', signed);
  assert.equal(failure.status, 500);
  assert.deepEqual(JSON.parse(failure.body), { error: 'Internal Server Error' });
});

test('dashboard requests lifecycle states while legacy remote clients keep the old inventory', async (t) => {
  const { call, reads, authorization } = await fixture(t, access);
  const page = await call('/', signed);
  assert.match(page.body, /Myflare-Status-Version/);
  assert.match(page.body, /<th data-sort="cpuPercent"/);
  assert.match(page.body, /<th data-sort="rssKiB"/);
  assert.match(page.body, /<table id="resource-table"/);
  assert.ok(page.body.includes('id="trend-app"'));
  assert.ok(page.body.includes('id="trend-metric"'));
  assert.ok(page.body.includes('id="view-trends"'));
  for (const range of ['5m', '15m', '30m', '1h', '24h', '7d', '30d']) {
    assert.ok(page.body.includes('data-range="' + range + '"'));
  }
  for (const status of ['running', 'sleeping', 'starting', 'stopping', 'stopped']) {
    assert.ok(page.body.includes('<option value="' + status + '">'));
  }
  const version = { 'myflare-status-version': '2' };
  assert.equal((await call('/api/apps', { host: access.host, ...version })).status, 403);
  assert.equal((await call('/api/apps', signed)).status, 200);
  assert.equal((await call('/api/apps', { ...signed, ...version })).status, 200);
  assert.equal((await call('/api/apps', { authorization })).status, 200);
  assert.deepEqual(reads, ['legacy-apps', 'apps', 'apps']);
});

const servicePath = '/api/apps/demo_1/services/media-helper';
const controlHeaders = {
  ...signed,
  origin: 'https://' + access.host,
  'x-myflare-service': 'control',
  'content-type': 'application/json',
};

test('Admin records shell loads, writes and errors while excluding unauthorized requests and polling', async (t) => {
  const { call, admin, authorization, reads } = await fixture(
    t,
    access,
    async () => ({}),
    undefined,
    async () => 'ok',
  );
  assert.equal((await call('/', { host: access.host })).status, 403);
  assert.equal((await call(gatewayTrendsPath)).status, 401);
  assert.equal(
    (await call('/api/deploy', { ...upload, 'cf-access-jwt-assertion': 'viewer' }, 'POST', '{}')).status,
    403,
  );
  assert.equal((await call(gatewayTrendsPath, { authorization })).status, 200);
  assert.equal((await call(gatewayTrendsPath, signed)).status, 200);
  assert.deepEqual(reads, ['@gateway:24h', '@gateway:24h']);
  for (const path of ['/api/apps', trendsPath, '/api/apps/demo_1/logs', servicePath + '/logs']) {
    assert.equal((await call(path, signed)).status, 200);
  }
  assert.equal(admin.length, 0);
  assert.equal((await call('/')).status, 200);
  assert.equal((await call('/', signed)).status, 200);
  assert.equal((await call('/api/deploy', upload, 'POST', '{}')).status, 200);
  assert.equal((await call(servicePath, controlHeaders, 'POST', '{"action":"stop"}')).status, 200);
  assert.equal((await call('/api/apps/missing/logs', signed)).status, 404);
  assert.equal((await call('/api/apps/broken/trends?range=7d', signed)).status, 500);
  assert.deepEqual(
    admin.map((item) => item.status),
    [200, 200, 200, 200, 404, 500],
  );
  assert.ok(admin.every(({ elapsedMs }) => Number.isFinite(elapsedMs) && elapsedMs >= 0));
});

test('service logs require dashboard authorization and never invoke a write', async (t) => {
  const reads: Array<Array<unknown>> = [];
  const { call, authorization } = await fixture(t, access, undefined, undefined, async (...args) => {
    reads.push(args);
    return 'Service online';
  });
  const path = servicePath + '/logs';
  assert.equal((await call(path)).status, 401);
  assert.equal((await call(path, { host: access.host, authorization })).status, 403);
  assert.equal((await call(path, controlHeaders, 'POST', '{"action":"stop"}')).status, 405);
  assert.equal((await call(servicePath, signed)).status, 405);
  for (const service of ['../other', '..', '%2e%2e', 'invalid/path', 'invalid%2Fpath', 'foo.bar']) {
    const url = '/api/apps/demo_1/services/' + service;
    assert.equal((await call(url + '/logs', signed)).status, 404);
    assert.notEqual((await call(url, controlHeaders, 'POST', '{"action":"restart"}')).status, 200);
  }
  assert.deepEqual(reads, []);
  for (const headers of [signed, { authorization }]) {
    const result = await call(path, headers);
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(result.body), { logs: 'Service online' });
  }
  assert.deepEqual(reads, [
    ['demo_1', 'media-helper', 'logs'],
    ['demo_1', 'media-helper', 'logs'],
  ]);
});

test('service controls require the pinned owner, exact origin, custom header and one bounded action', async (t) => {
  const calls: Array<Array<unknown>> = [];
  const { call, authorization, origin } = await fixture(t, access, undefined, undefined, async (...args) => {
    calls.push(args);
    return 'Accepted';
  });
  const body = '{"action":"restart"}';
  for (const change of [
    { 'cf-access-jwt-assertion': 'viewer' },
    { 'cf-access-jwt-assertion': 'unavailable' },
    { 'cf-access-jwt-assertion': ['signed', 'signed'] },
    { origin: 'https://example.com' },
    { 'x-myflare-service': ['control', 'control'] },
    { 'sec-fetch-site': 'same-site' },
  ]) {
    const response = await call(servicePath, { ...controlHeaders, ...change }, 'POST', body);
    assert.equal(response.status, 403);
  }
  for (const missing of ['origin', 'x-myflare-service']) {
    const headers: Headers = { ...controlHeaders };
    delete headers[missing];
    assert.equal((await call(servicePath, headers, 'POST', body)).status, 403);
  }
  const local = { 'x-myflare-service': 'control', 'content-type': 'application/json', authorization, origin };
  assert.equal((await call(servicePath, local, 'POST', body)).status, 403);
  for (const change of [{ 'content-type': 'text/plain' }, { 'content-encoding': 'gzip' }]) {
    assert.equal((await call(servicePath, { ...controlHeaders, ...change }, 'POST', body)).status, 415);
  }
  for (const input of ['{', 'null', '{}', '{"action":"approve"}', '{"action":"restart","args":[]}']) {
    assert.equal((await call(servicePath, controlHeaders, 'POST', input)).status, 400);
  }
  assert.equal((await call(servicePath, controlHeaders, 'POST', body.padEnd(129))).status, 413);
  assert.deepEqual(calls, []);
  const actions = ['restart', 'stop', 'self-test'];
  for (const action of actions) {
    const result = await call(servicePath, controlHeaders, 'POST', JSON.stringify({ action }));
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(result.body), { result: 'Accepted' });
  }
  assert.deepEqual(
    calls,
    actions.map((a) => ['demo_1', 'media-helper', a, 'signed']),
  );
});

test('service control errors omit private details and do not authorize approval', async (t) => {
  const { call } = await fixture(t, access, undefined, undefined, async (_name, _id, action) => {
    if (action === 'restart') {
      throw new DeploymentError(403, 'Private authorization error');
    }
    throw new Error('Private process details');
  });
  const logs = await call(servicePath + '/logs', signed);
  const restart = await call(servicePath, controlHeaders, 'POST', '{"action":"restart"}');
  const stop = await call(servicePath, controlHeaders, 'POST', '{"action":"stop"}');
  assert.equal(logs.status, 404);
  assert.equal(restart.status, 403);
  assert.equal(stop.status, 409);
  for (const result of [logs, restart, stop]) {
    assert.ok(!result.body.includes('Private'));
  }
});

test('only the pinned Access identity can discover and submit deployments', async (t) => {
  const submitted: Array<unknown> = [];
  const { apps, call, authorization } = await fixture(t, access, async (body, mode, email) => {
    submitted.push({ body, mode, email });
    return { name: 'demo', status: 'running' };
  });
  const json = '{ "name":"demo", "body":"Hello 世界" }\n';
  const getApps = async (headers: Headers) => {
    const result: unknown = JSON.parse((await call('/api/apps', headers)).body);
    return result;
  };
  assert.deepEqual(await getApps(signed), {
    apps,
    deployEnabled: true,
    maxDeploymentBytes: 256 * 1024 * 1024,
    chunkBytes: 16 * 1024 * 1024,
  });
  assert.deepEqual(await getApps({ authorization }), { apps });
  assert.deepEqual(await getApps({ ...signed, 'cf-access-jwt-assertion': 'viewer' }), { apps });
  for (const headers of [
    { authorization },
    { ...upload, host: 'other.example.com' },
    {
      host: access.host,
      'x-myflare-deploy': 'create',
      'content-type': 'application/json',
      'cf-access-authenticated-user-email': owner,
      authorization,
    },
    { ...upload, 'cf-access-jwt-assertion': 'forged' },
    { ...upload, 'cf-access-jwt-assertion': 'unavailable' },
    { ...upload, 'cf-access-jwt-assertion': 'viewer' },
    { ...upload, 'cf-access-jwt-assertion': ['signed', 'signed'] },
    { ...upload, origin: 'https://other.example.com' },
    { ...upload, 'sec-fetch-site': 'cross-site' },
    { ...upload, 'sec-fetch-site': 'same-site' },
  ]) {
    assert.equal((await call('/api/deploy', headers, 'POST', json)).status, 403);
  }
  assert.deepEqual(submitted, []);
  for (const mode of ['create', 'update']) {
    const response = await call(
      '/api/deploy',
      {
        ...upload,
        'x-myflare-deploy': mode,
        'content-type': 'application/json; charset=UTF-8',
      },
      'POST',
      json,
    );
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), { name: 'demo', status: 'running' });
  }
  assert.deepEqual(
    submitted,
    ['create', 'update'].map((mode) => ({ body: Buffer.from(json), mode, email: owner })),
  );
});

test('the deployment route requires both an explicit email and an enabled handler', async (t) => {
  const disabled = await fixture(t, access);
  const unpinned = await fixture(t, { ...access, deployEmail: undefined }, async () =>
    assert.fail('unreachable'),
  );
  for (const { apps, call } of [disabled, unpinned]) {
    assert.deepEqual(JSON.parse((await call('/api/apps', signed)).body), { apps });
    assert.equal((await call('/api/deploy', upload, 'POST', '{}')).status, 403);
  }
});

test('deployment requires an exact POST route, a single mode and an unencoded body', async (t) => {
  let calls = 0;
  const { call } = await fixture(t, access, async () => {
    calls++;
    return { accepted: true };
  });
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
  ]) {
    assert.equal((await call('/api/deploy', headers, 'POST', '{}')).status, 415);
  }
  for (const mode of ['', 'delete', ['create', 'update'], ['create', 'create']]) {
    assert.equal(
      (await call('/api/deploy', { ...upload, 'x-myflare-deploy': mode }, 'POST', '{}')).status,
      400,
    );
  }
  assert.equal((await call('/api/deploy', signed, 'POST', '{}')).status, 400);
  assert.equal((await call('/api/deploy', upload, 'POST', '')).status, 400);
  assert.equal(
    (await call('/api/deploy', { ...upload, 'content-type': 'application/octet-stream' }, 'POST', '{}'))
      .status,
    400,
  );
  assert.equal(
    (await call('/api/deploy', { ...upload, 'x-myflare-upload': randomUUID() }, 'POST', '{}')).status,
    400,
  );
  assert.equal(calls, 0);
});

test('deployment caps both declared and streamed bytes and limits error details', async (t) => {
  let calls = 0;
  const { apps, call } = await fixture(
    t,
    access,
    async (body) => {
      calls++;
      if (body.length === limits.maxDeploymentBytes) {
        return { accepted: true };
      }
      if (body.toString() === 'invalid') {
        throw new DeploymentError(400, 'Malformed release');
      }
      throw new Error('Private app path and configuration');
    },
    limits,
  );
  assert.deepEqual(JSON.parse((await call('/api/apps', signed)).body), {
    apps,
    deployEnabled: true,
    ...limits,
  });
  const size = limits.maxDeploymentBytes;
  assert.equal((await call('/api/deploy', { ...upload, 'content-length': size + 1 }, 'POST')).status, 413);
  const chunks = [Buffer.alloc(size), Buffer.from('!')];
  assert.equal((await call('/api/deploy', upload, 'POST', chunks)).status, 413);
  assert.equal(calls, 0);
  assert.equal((await call('/api/deploy', upload, 'POST', '{}'.padEnd(size))).status, 200);
  const invalid = await call('/api/deploy', upload, 'POST', 'invalid');
  assert.equal(invalid.status, 400);
  assert.deepEqual(JSON.parse(invalid.body), { error: 'Malformed release' });
  const failure = await call('/api/deploy', upload, 'POST', '{}');
  assert.equal(failure.status, 500);
  assert.deepEqual(JSON.parse(failure.body), { error: 'Internal Server Error' });
  assert.equal(calls, 3);
});

// Two equal slices with a UTF-8 character split across the boundary.
const payload = Buffer.from('{"value":"12345世界🌐12345"}');
const digest = createHash('sha256').update(payload).digest('hex');
const wrongDigest = '0'.repeat(64);

async function chunkFixture(t: TestContext) {
  const submitted: Array<unknown> = [];
  const { call } = await fixture(
    t,
    access,
    async (body, mode, email, assertion) => {
      submitted.push({ body, mode, email, assertion });
      return { name: 'demo', status: 'running' };
    },
    limits,
  );
  const headers = {
    ...signed,
    'content-type': 'application/octet-stream',
    'x-myflare-deploy': 'update',
    'x-myflare-upload': randomUUID(),
    'x-myflare-sha256': digest,
  };
  function send(start: number, fields: Headers = headers, data?: Buffer | Array<Buffer>) {
    const end = start + limits.chunkBytes;
    return call(
      '/api/deploy',
      {
        'x-myflare-range': `bytes ${start}-${end - 1}/${payload.length}`,
        ...fields,
      },
      'POST',
      data ?? payload.subarray(start, end),
    );
  }
  return { submitted, headers, send };
}

test('each slice requires the pinned Access identity and only the complete bytes are published', async (t) => {
  const { submitted, headers, send } = await chunkFixture(t);
  const first = await send(0);
  assert.equal(first.status, 200);
  assert.deepEqual(JSON.parse(first.body), { received: 16, total: 32 });
  const { 'cf-access-jwt-assertion': assertion, ...unsigned } = headers;
  for (const fields of [unsigned, { ...unsigned, 'cf-access-jwt-assertion': 'viewer' }]) {
    assert.equal((await send(16, fields)).status, 403);
  }
  assert.deepEqual(submitted, []);
  const final = await send(16);
  assert.equal(final.status, 200);
  assert.deepEqual(JSON.parse(final.body), { name: 'demo', status: 'running' });
  assert.deepEqual(submitted, [{ body: payload, mode: 'update', email: owner, assertion }]);
});

test('a pending upload rejects conflicting offsets, modes, totals and digests', async (t) => {
  const { submitted, headers, send } = await chunkFixture(t);
  assert.equal((await send(0)).status, 200);
  assert.equal((await send(15)).status, 409);
  for (const change of [
    { 'x-myflare-deploy': 'create' },
    { 'x-myflare-range': 'bytes 16-31/33' },
    { 'x-myflare-sha256': wrongDigest },
  ]) {
    assert.equal((await send(16, { ...headers, ...change })).status, 409);
  }
  assert.deepEqual(submitted, []);
});

test('upload metadata, actual slice lengths and both size limits are checked before publishing', async (t) => {
  const { submitted, headers, send } = await chunkFixture(t);
  for (const change of [
    { 'x-myflare-upload': 'invalid' },
    { 'x-myflare-sha256': 'abc' },
    { 'x-myflare-sha256': digest.toUpperCase() },
    { 'x-myflare-range': 'bytes 0-15/15' },
    { 'x-myflare-range': 'bytes 15-0/32' },
    { 'x-myflare-range': ['bytes 0-15/32', 'bytes 0-15/32'] },
  ]) {
    assert.equal((await send(0, { ...headers, ...change })).status, 400);
  }
  assert.equal((await send(0, headers, payload.subarray(0, 15))).status, 400);
  assert.equal((await send(0, { ...headers, 'x-myflare-range': 'bytes 0-15/65' })).status, 413);
  assert.equal(
    (await send(0, { ...headers, 'x-myflare-range': 'bytes 0-16/32' }, payload.subarray(0, 17))).status,
    413,
  );
  assert.equal((await send(0, headers, [payload.subarray(0, 16), Buffer.from('!')])).status, 413);
  assert.deepEqual(submitted, []);
});

test('a complete upload with a bad SHA-256 is discarded before publishing', async (t) => {
  const { submitted, headers, send } = await chunkFixture(t);
  const invalid = { ...headers, 'x-myflare-sha256': wrongDigest };
  assert.equal((await send(0, invalid)).status, 200);
  assert.equal((await send(16, invalid)).status, 400);
  assert.equal((await send(16, invalid)).status, 409);
  assert.deepEqual(submitted, []);
});

test('completing a pending upload frees a slot without affecting another upload', async (t) => {
  const { submitted, headers, send } = await chunkFixture(t);
  const second = { ...headers, 'x-myflare-upload': randomUUID() };
  const third = { ...headers, 'x-myflare-upload': randomUUID() };
  assert.equal((await send(0)).status, 200);
  assert.equal((await send(0, second)).status, 200);
  assert.equal((await send(0, third)).status, 429);
  assert.deepEqual(submitted, []);
  assert.equal((await send(16, second)).status, 200);
  assert.equal((await send(0, third)).status, 200);
  assert.equal((await send(16)).status, 200);
  assert.equal(submitted.length, 2);
});
