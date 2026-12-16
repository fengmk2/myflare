import { DurableObject } from 'cloudflare:workers';

declare const page: string;

interface CounterContext {
  exports: { Counter: DurableObjectNamespace<Counter> };
}

export class Counter extends DurableObject {
  read() {
    return this.ctx.storage.kv.get<number>('count') ?? 0;
  }

  increment() {
    const count = this.read() + 1;
    this.ctx.storage.kv.put('count', count);
    const message = JSON.stringify({ count });
    for (const socket of this.ctx.getWebSockets()) {
      // A client that disconnects mid-broadcast must not fail the increment.
      try {
        socket.send(message);
      } catch {
        /* closed */
      }
    }
    return count;
  }

  fetch() {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({ count: this.read() }));
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    if (message === 'ping') {
      socket.send('pong');
    } else {
      socket.close(1008, 'Read-only subscription');
    }
  }

  webSocketClose(socket: WebSocket) {
    socket.close(1000);
  }
}

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

export default {
  async fetch(request: Request, _env: object, ctx: CounterContext) {
    const { pathname } = new URL(request.url);
    const method = request.method;
    if (pathname === '/api/live') {
      if (method !== 'GET') {
        return methodNotAllowed('GET');
      }
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected a WebSocket upgrade', {
          status: 426,
          headers: { ...headers, Upgrade: 'websocket' },
        });
      }
      const origin = request.headers.get('Origin');
      if (origin && (!URL.canParse(origin) || new URL(origin).host !== new URL(request.url).host)) {
        return new Response('Forbidden', { status: 403, headers });
      }
      return ctx.exports.Counter.getByName('shared').fetch(request);
    }
    if (pathname === '/api/count') {
      if (method === 'POST' && request.headers.get('Sec-Fetch-Site') === 'cross-site') {
        return new Response('Forbidden', { status: 403, headers });
      }
      if (method !== 'GET' && method !== 'POST') {
        return methodNotAllowed('GET, POST');
      }
      const counter = ctx.exports.Counter.getByName('shared');
      const count = method === 'POST' ? await counter.increment() : await counter.read();
      return Response.json({ count }, { headers });
    }
    if (pathname !== '/' && pathname !== '/health') {
      return new Response('Not found', { status: 404, headers });
    }
    if (method !== 'GET' && method !== 'HEAD') {
      return methodNotAllowed('GET, HEAD');
    }
    if (pathname === '/health') {
      return Response.json({ ok: true }, { headers });
    }
    return new Response(page, {
      headers: {
        ...headers,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'",
      },
    });
  },
};

function methodNotAllowed(allow: string) {
  return new Response('Method not allowed', { status: 405, headers: { ...headers, Allow: allow } });
}
