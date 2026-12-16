import type { WebSocketPair as WorkerSocketPair } from '@cloudflare/workers-types';
import { defineHandler } from 'void';

// Void's generated client types also import this route in a DOM-only TypeScript project.
declare const WebSocketPair: typeof WorkerSocketPair;

export const GET = defineHandler((c) => {
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
    return new Response('Expected a WebSocket upgrade', {
      status: 426,
      headers: { Upgrade: 'websocket' },
    });
  }

  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  const timeout = setTimeout(() => server.close(1000, 'Idle timeout'), 10_000);
  server.addEventListener('close', () => clearTimeout(timeout));
  server.addEventListener(
    'message',
    ({ data }) => {
      clearTimeout(timeout);
      if (typeof data !== 'string') {
        return server.close(1003, 'Send text only');
      }
      if (data.length > 1024) {
        return server.close(1009, 'Message too long');
      }
      server.send(data);
      server.close(1000, 'Echo complete');
    },
    { once: true },
  );

  const upgrade = { status: 101, webSocket: client };
  return new Response(null, upgrade);
});
