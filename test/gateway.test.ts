import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, get as httpGet, request } from 'node:http';
import type { ClientRequest, IncomingMessage, Server, ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { text } from 'node:stream/consumers';
import { test, vi } from 'vite-plus/test';
import type { TestContext } from 'vite-plus/test';
import { createGateway } from '../src/gateway.ts';
import { GatewayMetrics } from '../src/metrics.ts';

async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

async function responseFrom(request: ClientRequest) {
  const event = await once(request, 'response');
  const response: IncomingMessage = event[0];
  return response;
}

async function upstreamReply(worker: Server) {
  const event = await once(worker, 'request');
  const reply: ServerResponse = event[1];
  return reply;
}

function get(port: number, host: string) {
  return httpGet({ host: '127.0.0.1', port, headers: { host }, agent: false });
}

test(
  'routes a streaming request by hostname and filters hop-by-hop headers',
  { timeout: 5000 },
  async (t) => {
    const worker = createServer((req, res) => {
      assert.equal(req.url, '/stream?a=1');
      assert.equal(req.headers.host, 'Demo.Example.COM:8080');
      assert.equal(req.headers['x-forwarded-proto'], 'https');
      assert.equal(req.headers['x-private'], undefined);
      res.writeHead(201, {
        connection: 'x-hidden',
        'x-hidden': 'secret',
        'set-cookie': ['a=1', 'b=2'],
      });
      req.pipe(res);
    });
    const target = await listen(t, worker);
    const release = vi.fn();
    const port = await listen(
      t,
      createGateway((name) => (name === 'demo.example.com' ? { port: target, release } : undefined)),
    );
    const req = request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/stream?a=1',
      agent: false,
      headers: {
        host: 'Demo.Example.COM:8080',
        'x-forwarded-proto': 'https',
        connection: 'x-private',
        'x-private': 'secret',
      },
    });
    req.write('hello');
    const res = await responseFrom(req);
    assert.equal(res.statusCode, 201);
    assert.equal(res.headers['x-hidden'], undefined);
    assert.deepEqual(res.headers['set-cookie'], ['a=1', 'b=2']);
    assert.equal(String((await once(res, 'data'))[0]), 'hello');
    assert.equal(release.mock.calls.length, 0);
    const ended = once(res, 'end');
    req.end('world');
    assert.equal(String((await once(res, 'data'))[0]), 'world');
    await ended;
    assert.equal(release.mock.calls.length, 1);
  },
);

test('unknown host gets 404 and an unreachable Worker gets 502', async (t) => {
  const worker = createServer();
  const target = await listen(t, worker);
  await new Promise<void>((resolve) => {
    worker.close(() => resolve());
  });
  const metrics = new GatewayMetrics();
  const release = vi.fn();
  const port = await listen(
    t,
    createGateway((name) => (name === 'demo.test' ? { port: target, release } : undefined), metrics),
  );
  for (const [host, expected] of [
    ['other.test', 404],
    ['demo.test', 502],
  ] as const) {
    const res = await responseFrom(get(port, host));
    assert.equal(res.statusCode, expected);
    res.resume();
  }
  assert.equal(release.mock.calls.length, 1);
  assert.equal(metrics.snapshot('other.test').requests, 0);
  assert.equal(metrics.snapshot('demo.test').requests, 1);
  assert.equal(metrics.snapshot('demo.test').errors, 1);
});

test('counts completed requests by host and minute using time to headers', { timeout: 5000 }, async (t) => {
  const metrics = new GatewayMetrics();
  let now = Date.UTC(2026, 0, 1);
  let elapsed = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
  const worker = createServer();
  const target = await listen(t, worker);
  const port = await listen(
    t,
    createGateway(() => target, metrics),
  );

  async function respond(host: string, status: number, duration: number) {
    const request = upstreamReply(worker);
    const response = responseFrom(get(port, host));
    const upstream = await request;
    elapsed += duration;
    upstream.writeHead(status);
    upstream.write('first');
    const client = await response;
    const end = once(client, 'end');
    client.resume();
    elapsed += 500; // Time streaming the body is outside the header latency.
    upstream.end('done');
    await end;
  }

  await respond('App.test:8080', 200, 10);
  await respond('app.test', 404, 20);
  await respond('other.test', 503, 70);
  now += 2 * 60_000;
  await respond('app.test', 500, 30);
  assert.deepEqual(metrics.snapshot('app.test'), {
    requests: 3,
    errors: 1,
    sockets: 0,
    lastRequestAt: now,
    avgMs: 20,
    minutes: [...Array(27).fill(0), 2, 0, 1],
  });
  assert.equal(metrics.snapshot('other.test').avgMs, 70);
  assert.deepEqual(
    metrics.pending('app.test').map(({ at, requests, totalMs, errors }) => [at, requests, totalMs, errors]),
    [
      [now - 120_000, 2, 30, 0],
      [now, 1, 30, 1],
    ],
  );
  assert.equal(metrics.pending().length, 3);
  metrics.clearPending();
  assert.deepEqual(metrics.pending(), []);
  now += 28 * 60_000;
  assert.deepEqual(metrics.snapshot('app.test').minutes, [0, 1, ...Array(28).fill(0)]);
  await respond('app.test', 200, 40);
  assert.equal(metrics.pending('app.test')[0].totalMs, 40);
  assert.deepEqual(metrics.snapshot('app.test').minutes, [0, 1, ...Array(27).fill(0), 1]);
  now += 60 * 60_000;
  assert.deepEqual(metrics.snapshot('app.test').minutes, Array(30).fill(0));
  assert.equal(metrics.snapshot('app.test').requests, 4);
});

test('a removed hostname ignores late responses from the previous app', { timeout: 5000 }, async (t) => {
  const metrics = new GatewayMetrics();
  const worker = createServer();
  const target = await listen(t, worker);
  const port = await listen(
    t,
    createGateway(() => target, metrics),
  );
  const request = upstreamReply(worker);
  const response = responseFrom(get(port, 'app.test'));
  const old = await request;
  metrics.remove('app.test');
  worker.once('request', (_req, res) => res.end('new'));
  const current = await responseFrom(get(port, 'app.test'));
  current.resume();
  await once(current, 'end');
  old.writeHead(500).end('old');
  const late = await response;
  late.resume();
  await once(late, 'end');
  assert.equal(metrics.snapshot('app.test').requests, 1);
  assert.equal(metrics.snapshot('app.test').errors, 0);
  assert.equal(metrics.pending('app.test')[0].requests, 1);
  metrics.remove('app.test');
  assert.deepEqual(metrics.pending(), []);
  assert.deepEqual(metrics.snapshot('app.test'), {
    requests: 0,
    errors: 0,
    sockets: 0,
    lastRequestAt: null,
    avgMs: null,
    minutes: Array(30).fill(0),
  });
});

test('client disconnect closes a streaming upstream response', { timeout: 5000 }, async (t) => {
  const worker = createServer((_req, res) => res.write('start'));
  const target = await listen(t, worker);
  const metrics = new GatewayMetrics();
  const release = vi.fn();
  const port = await listen(
    t,
    createGateway(() => ({ port: target, release }), metrics),
  );
  const request = upstreamReply(worker);
  const req = get(port, 'demo.test');
  const reply = await request;
  const closed = once(reply, 'close');
  await once(req, 'response');
  req.destroy();
  await closed;
  assert.equal(release.mock.calls.length, 1);
  assert.equal(metrics.snapshot('demo.test').requests, 0);
});

test('forwards WebSocket upgrade, buffered bytes and subsequent traffic', { timeout: 5000 }, async (t) => {
  const worker = createServer();
  worker.on('upgrade', (req, socket, head) => {
    assert.equal(req.headers.host, 'ws.example.com');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nfirst',
    );
    socket.write(head);
    socket.pipe(socket);
  });
  const target = await listen(t, worker);
  const metrics = new GatewayMetrics();
  const upgrade = vi.fn();
  const release = vi.fn();
  const wake = Promise.withResolvers<void>();
  const gateway = createGateway(async (_host, req, websocket) => {
    assert.equal(websocket, true);
    assert.equal(req.url, '/socket');
    await wake.promise;
    return { port: target, release, upgrade };
  }, metrics);
  const port = await listen(t, gateway);
  const connected = once(gateway, 'connection');
  const client = connect(port, '127.0.0.1');
  t.onTestFinished(() => {
    client.destroy();
  });
  const [downstream] = await connected;
  const closed = once(downstream, 'close');
  client.write(
    'GET /socket HTTP/1.1\r\nHost: ws.example.com\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nsecond',
  );
  await once(gateway, 'upgrade');
  assert.equal(upgrade.mock.calls.length, 0);
  wake.resolve();
  let received = '';
  for await (const chunk of client) {
    received += chunk;
    assert.equal(upgrade.mock.calls.length, 1);
    assert.equal(release.mock.calls.length, 0);
    assert.equal(metrics.snapshot('ws.example.com').sockets, 1);
    if (received.endsWith('firstsecond')) {
      client.write('third');
    }
    if (received.endsWith('firstsecondthird')) {
      break;
    }
  }
  assert.match(received, /^HTTP\/1\.1 101 /);
  assert.match(received, /\r\n\r\nfirstsecondthird$/);
  await closed;
  assert.equal(release.mock.calls.length, 1);
  const snapshot = metrics.snapshot('ws.example.com');
  assert.equal(snapshot.sockets, 0);
  assert.equal(snapshot.requests, 1);
  assert.equal(snapshot.errors, 0);
});

test('internal requests bypass metrics and wake errors return a generic 503', async (t) => {
  const target = await listen(
    t,
    createServer((_req, res) => res.end('ready')),
  );
  const metrics = new GatewayMetrics();
  const release = vi.fn();
  const gateway = createGateway((host, req, websocket) => {
    if (host === 'broken.test') {
      return Promise.reject(new Error('private launch details'));
    }
    return { port: target, internal: req.url === '/probe' && !websocket, release };
  }, metrics);
  const port = await listen(t, gateway);
  const broken = await responseFrom(get(port, 'broken.test'));
  assert.equal(broken.statusCode, 503);
  assert.equal(await text(broken), 'Service Unavailable\n');
  const internal = await responseFrom(
    httpGet({ host: '127.0.0.1', port, path: '/probe', headers: { host: 'app.test' }, agent: false }),
  );
  assert.equal(await text(internal), 'ready');
  assert.equal(metrics.snapshot('app.test').requests, 0);
  assert.equal(release.mock.calls.length, 1);
  assert.equal(await text(await responseFrom(get(port, 'app.test'))), 'ready');
  assert.equal(metrics.snapshot('app.test').requests, 1);
  assert.equal(release.mock.calls.length, 2);
});

test('an upload remains paused while the Worker wakes, then streams intact', { timeout: 5000 }, async (t) => {
  const worker = createServer((req, res) => req.pipe(res));
  const target = await listen(t, worker);
  const waiting = Promise.withResolvers<IncomingMessage>();
  const wake = Promise.withResolvers<void>();
  const release = vi.fn();
  const gateway = createGateway(async (_host, req) => {
    waiting.resolve(req);
    await wake.promise;
    return { port: target, release };
  });
  const port = await listen(t, gateway);
  const client = request({ host: '127.0.0.1', port, method: 'POST', agent: false });
  const reply = responseFrom(client);
  const body = 'a'.repeat(512 * 1024);
  client.end(body);
  const incoming = await waiting.promise;
  await once(incoming, 'readable');
  assert.notEqual(incoming.readableFlowing, true);
  assert.ok(incoming.readableLength < body.length);
  wake.resolve();
  assert.equal(await text(await reply), body);
  assert.equal(release.mock.calls.length, 1);
});

test(
  'late leases for abandoned requests are released without contacting a Worker',
  { timeout: 5000 },
  async (t) => {
    const worker = createServer();
    const connected = vi.fn();
    worker.on('connection', connected);
    const target = await listen(t, worker);
    for (const headers of ['Content-Length: 100', 'Connection: Upgrade\r\nUpgrade: websocket']) {
      const pending = Promise.withResolvers<IncomingMessage>();
      const release = Promise.withResolvers<void>();
      const wake = Promise.withResolvers<void>();
      const gateway = createGateway(async (_host, req) => {
        pending.resolve(req);
        await wake.promise;
        return { port: target, release: release.resolve };
      });
      const port = await listen(t, gateway);
      const client = connect(port, '127.0.0.1');
      client.write('GET / HTTP/1.1\r\nHost: demo.test\r\n' + headers + '\r\n\r\n');
      const incoming = await pending.promise;
      const closed = new Promise<void>((resolve) => {
        incoming.socket.once('close', () => resolve());
      });
      client.destroy();
      await closed;
      wake.resolve();
      await release.promise;
    }
    assert.equal(connected.mock.calls.length, 0);
  },
);

test('disconnect releases all outstanding pipelined requests', { timeout: 5000 }, async (t) => {
  const both = Promise.withResolvers<void>();
  const requests = new Set<string>();
  const worker = createServer((req) => {
    requests.add(req.url ?? '');
    if (requests.size === 2) {
      both.resolve();
    }
  });
  const target = await listen(t, worker);
  const released: Array<string> = [];
  const gateway = createGateway((_host, req) => ({
    port: target,
    release() {
      released.push(req.url ?? '');
    },
  }));
  const port = await listen(t, gateway);
  const client = connect(port, '127.0.0.1');
  const closed = new Promise<void>((resolve) => {
    gateway.once('connection', (socket) => socket.once('close', () => resolve()));
  });
  client.write('GET /a HTTP/1.1\r\nHost: demo.test\r\n\r\nGET /b HTTP/1.1\r\nHost: demo.test\r\n\r\n');
  await both.promise;
  client.destroy();
  await closed;
  assert.deepEqual(released.sort(), ['/a', '/b']);
});
