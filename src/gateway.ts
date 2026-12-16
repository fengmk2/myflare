import { createServer, request, ServerResponse, STATUS_CODES } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, Server } from 'node:http';
import type { GatewayMetrics } from './metrics.ts';

const hopByHop = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

function forwardHeaders(headers: IncomingHttpHeaders, upgrade = false) {
  const result: OutgoingHttpHeaders = { ...headers };
  for (const name of hopByHop) {
    delete result[name];
  }
  for (const token of headers.connection?.split(',') ?? []) {
    delete result[token.trim().toLowerCase()];
  }
  if (upgrade) {
    result.connection = 'Upgrade';
    result.upgrade = 'websocket';
  }
  return result;
}

export function createGateway(
  resolvePort: (hostname: string) => number | undefined,
  metrics?: Pick<GatewayMetrics, 'begin'>,
): Server {
  function proxy(req: IncomingMessage, res: ServerResponse, head?: Buffer) {
    const host = req.headers.host;
    const match = host?.match(/^([a-z0-9_.-]+|\[[a-f0-9:]+\])(?::\d+)?$/i);
    const hostname = req.headersDistinct.host?.length === 1 ? match?.[1].toLowerCase() : undefined;
    const port = hostname ? resolvePort(hostname) : undefined;
    const onHeaders = port && hostname ? metrics?.begin(hostname) : undefined;

    function writeHead(status: number, headers: OutgoingHttpHeaders) {
      res.writeHead(status, headers);
      onHeaders?.(res);
    }

    function fail(status: number) {
      if (res.headersSent) {
        return res.destroy();
      }
      writeHead(status, { 'content-type': 'text/plain', connection: 'close' });
      res.end(STATUS_CODES[status] + '\n');
    }

    if (!hostname) {
      return fail(400);
    }
    if (!port) {
      return fail(404);
    }
    if (head && req.headers.upgrade?.toLowerCase() !== 'websocket') {
      return fail(400);
    }

    const upstream = request({
      host: '127.0.0.1',
      port,
      method: req.method,
      path: req.url,
      headers: { ...forwardHeaders(req.headers, !!head), host },
      agent: false,
    });
    req.on('error', () => upstream.destroy());
    res.on('close', () => upstream.destroy());
    upstream.on('error', () => fail(502));
    upstream.on('response', (reply) => {
      reply.on('error', () => res.destroy());
      writeHead(reply.statusCode ?? 502, forwardHeaders(reply.headers));
      reply.pipe(res);
    });

    if (!head) {
      return req.pipe(upstream);
    }
    upstream.on('upgrade', (reply, worker, initial) => {
      const client = res.socket;
      if (!client || client.destroyed) {
        return worker.destroy();
      }
      if (reply.statusCode !== 101 || reply.headers.upgrade?.toLowerCase() !== 'websocket') {
        worker.destroy();
        return fail(502);
      }
      writeHead(101, forwardHeaders(reply.headers, true));
      res.flushHeaders();
      res.detachSocket(client);
      client.on('close', () => worker.destroy());
      worker.on('close', () => client.destroy());
      worker.on('error', () => client.destroy());
      // Either peer may have sent a frame alongside its handshake.
      worker.write(head);
      client.write(initial);
      client.pipe(worker).pipe(client);
    });
    upstream.end();
  }

  const server = createServer(proxy);
  server.on('upgrade', (req, socket, head) => {
    // Reuse normal HTTP response handling if a Worker declines the upgrade.
    const res = new ServerResponse(req);
    res.assignSocket(req.socket);
    res.shouldKeepAlive = false;
    res.on('finish', () => socket.end());
    socket.on('error', () => socket.destroy());
    proxy(req, res, head);
  });
  return server;
}
