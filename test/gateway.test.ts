import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, get as httpGet, request } from 'node:http';
import type { ClientRequest, IncomingMessage, Server, ServerResponse } from 'node:http';
import { connect } from 'node:net';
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
    const port = await listen(
      t,
      createGateway((name) => (name === 'demo.example.com' ? target : undefined)),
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
    req.end('world');
    assert.equal(String((await once(res, 'data'))[0]), 'world');
  },
);

test('unknown host gets 404 and an unreachable Worker gets 502', async (t) => {
  const worker = createServer();
  const target = await listen(t, worker);
  await new Promise<void>((resolve) => {
    worker.close(() => resolve());
  });
  const metrics = new GatewayMetrics();
  const port = await listen(
    t,
    createGateway((name) => (name === 'demo.test' ? target : undefined), metrics),
  );
  for (const [host, expected] of [
    ['other.test', 404],
    ['demo.test', 502],
  ] as const) {
    const res = await responseFrom(get(port, host));
    assert.equal(res.statusCode, expected);
    res.resume();
  }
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
  now += 28 * 60_000;
  assert.deepEqual(metrics.snapshot('app.test').minutes, [0, 1, ...Array(28).fill(0)]);
  await respond('app.test', 200, 40);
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
  metrics.remove('app.test');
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
  const port = await listen(
    t,
    createGateway(() => target, metrics),
  );
  const request = upstreamReply(worker);
  const req = get(port, 'demo.test');
  const reply = await request;
  const closed = once(reply, 'close');
  await once(req, 'response');
  req.destroy();
  await closed;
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
  const gateway = createGateway(() => target, metrics);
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
  let received = '';
  for await (const chunk of client) {
    received += chunk;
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
  const snapshot = metrics.snapshot('ws.example.com');
  assert.equal(snapshot.sockets, 0);
  assert.equal(snapshot.requests, 1);
  assert.equal(snapshot.errors, 0);
});
