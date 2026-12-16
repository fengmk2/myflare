import * as http from 'node:http';
import type { Socket } from 'node:net';
import type { GatewayMetrics } from './metrics.ts';

const hopByHop = [
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
];

function forwardHeaders(headers: http.IncomingHttpHeaders, upgrade = false) {
  const result: http.OutgoingHttpHeaders = { ...headers };
  for (const name of hopByHop) delete result[name];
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
): http.Server {
  function proxy(req: http.IncomingMessage, res: http.ServerResponse, head?: Buffer) {
    let onHeaders: ReturnType<GatewayMetrics['begin']> | undefined;
    function writeHead(status: number, headers: http.OutgoingHttpHeaders) {
      res.writeHead(status, headers);
      onHeaders?.(res);
    }

    function fail(status: number) {
      if (res.headersSent) return res.destroy();
      writeHead(status, { 'content-type': 'text/plain', connection: 'close' });
      res.end(http.STATUS_CODES[status] + '\n');
    }

    const host = req.headers.host;
    const match = host?.match(/^([a-z0-9_.-]+|\[[a-f0-9:]+\])(?::\d+)?$/i);
    if (!match || req.headersDistinct.host?.length !== 1) return fail(400);
    const hostname = match[1].toLowerCase();
    const port = resolvePort(hostname);
    if (!port) return fail(404);
    onHeaders = metrics?.begin(hostname);
    if (head && req.headers.upgrade?.toLowerCase() !== 'websocket') return fail(400);

    const upstream = http.request({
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
      writeHead(reply.statusCode!, forwardHeaders(reply.headers));
      reply.pipe(res);
    });

    if (!head) return req.pipe(upstream);
    upstream.on('upgrade', (reply, worker, initial) => {
      const client = res.socket;
      if (!client || client.destroyed) return worker.destroy();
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

  const server = http.createServer(proxy);
  server.on('upgrade', (req, socket, head) => {
    // Reuse normal HTTP response handling if a Worker declines the upgrade.
    const res = new http.ServerResponse(req);
    res.assignSocket(socket as Socket);
    res.shouldKeepAlive = false;
    res.on('finish', () => socket.end());
    socket.on('error', () => socket.destroy());
    proxy(req, res, head);
  });
  return server;
}
