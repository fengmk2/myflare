import { createServer, request, ServerResponse, STATUS_CODES } from 'node:http';
import type {
  ClientRequest,
  IncomingHttpHeaders,
  IncomingMessage,
  OutgoingHttpHeaders,
  Server,
} from 'node:http';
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

export interface GatewayLease {
  port: number;
  release: () => void;
  upgrade?: () => void;
  internal?: boolean;
}

type Target = number | GatewayLease | undefined;

export function createGateway(
  resolvePort: (hostname: string, req: IncomingMessage, upgrade: boolean) => Target | Promise<Target>,
  metrics?: Pick<GatewayMetrics, 'begin'>,
): Server {
  const queued = new WeakMap<IncomingMessage['socket'], Set<() => void>>();

  function onDisconnect(req: IncomingMessage, res: ServerResponse, abort: () => void) {
    res.once('close', abort);
    // For pipelined HTTP requests, only the first response owns the socket
    // and receives 'close'. Watch the others until Node attaches each one.
    if (!res.socket) {
      const waiting = queued.get(req.socket) ?? new Set<() => void>();
      if (!queued.has(req.socket)) {
        queued.set(req.socket, waiting);
        req.socket.once('close', () => {
          for (const cancel of waiting) {
            cancel();
          }
        });
      }
      waiting.add(abort);
      res.once('socket', () => waiting.delete(abort));
    }
  }

  async function proxy(req: IncomingMessage, res: ServerResponse, head?: Buffer) {
    const host = req.headers.host;
    const match = host?.match(/^([a-z0-9_.-]+|\[[a-f0-9:]+\])(?::\d+)?$/i);
    const hostname = req.headersDistinct.host?.length === 1 ? match?.[1].toLowerCase() : undefined;
    let onHeaders: ReturnType<GatewayMetrics['begin']> | undefined;

    function writeHead(status: number, headers: OutgoingHttpHeaders) {
      res.writeHead(status, headers);
      onHeaders?.(res);
    }

    function fail(status: number) {
      if (res.headersSent || res.destroyed || req.socket.destroyed) {
        res.destroy();
        return;
      }
      writeHead(status, { 'content-type': 'text/plain', connection: 'close' });
      res.end(STATUS_CODES[status] + '\n');
    }

    if (!hostname) {
      return fail(400);
    }
    if (head && req.headers.upgrade?.toLowerCase() !== 'websocket') {
      return fail(400);
    }

    // Leave the incoming stream paused during a cold start. The client can
    // disappear before the resolver hands us a lease, even during an upload.
    req.on('error', () => res.destroy());
    res.on('error', () => res.destroy());
    let target: Target;
    try {
      target = await resolvePort(hostname, req, !!head);
    } catch {
      return fail(503);
    }
    if (!target) {
      return fail(404);
    }
    const lease = typeof target === 'number' ? undefined : target;
    let released = false;
    function release() {
      if (!released) {
        released = true;
        lease?.release();
      }
    }
    if (res.destroyed || res.closed || req.socket.destroyed) {
      return release();
    }
    res.once('finish', release);
    let upstream: ClientRequest | undefined;
    onDisconnect(req, res, () => {
      upstream?.destroy();
      release();
    });
    if (!lease?.internal) {
      onHeaders = metrics?.begin(hostname);
    }
    try {
      upstream = request({
        host: '127.0.0.1',
        port: typeof target === 'number' ? target : target.port,
        method: req.method,
        path: req.url,
        headers: { ...forwardHeaders(req.headers, !!head), host },
        agent: false,
      });
    } catch {
      return fail(502);
    }
    upstream.on('error', () => fail(502));
    upstream.on('response', (reply) => {
      reply.on('error', () => res.destroy());
      writeHead(reply.statusCode ?? 502, forwardHeaders(reply.headers));
      reply.pipe(res);
    });

    if (!head) {
      req.pipe(upstream);
      return;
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
      // After a successful upgrade the socket outlives the HTTP response.
      lease?.upgrade?.();
      client.once('close', release);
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

  const server = createServer((req, res) => {
    void proxy(req, res);
  });
  server.on('upgrade', (req, socket, head) => {
    // Reuse normal HTTP response handling if a Worker declines the upgrade.
    const res = new ServerResponse(req);
    res.assignSocket(req.socket);
    res.shouldKeepAlive = false;
    res.on('finish', () => socket.end());
    socket.on('error', () => socket.destroy());
    // An upgraded socket is half-open by default. The peer can disconnect
    // before we have a Worker socket to pipe it to.
    socket.once('end', () => {
      if (res.socket) {
        socket.destroy();
      }
    });
    void proxy(req, res, head);
  });
  return server;
}
