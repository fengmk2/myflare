import { defineHandler } from 'void';
import { db, eq } from 'void/db';
import { kv } from 'void/kv';
import { defineLiveStream } from 'void/live';
import { queues } from 'void/queues';
import { storage } from 'void/storage';
import { getRoom } from 'void/ws/server';
import { messages } from '@schema';
import counter from '../../../durable-objects/counter';
import report from '../../../workflows/report';

declare const __NATIVE_ORIGIN__: string;

declare module 'void' {
  interface CloudBindings {
    DEMO_LIMITER: RateLimit;
    DEMO_SECRET: SecretsStoreSecret;
  }
}

const live = defineLiveStream({ id: 'demo' });
const pause = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 200);
  });

async function checkQueue() {
  // Share one job per minute across all visitors, including concurrent checks.
  const minute = Math.floor(Date.now() / 60_000);
  if (await counter.get('demo').claimJob(minute)) {
    await queues.receipt.send(minute);
  }
  for (let i = 0; i < 20; i++) {
    if ((await kv.get<number>('demo:receipt')) === minute) {
      return { ok: true, delivered: true, minute };
    }
    await pause();
  }
  return { ok: false, error: 'No delivery receipt yet. Try again in one minute.' };
}

async function checkWorkflow() {
  // A stable ID lets repeat visitors inspect the same durable result.
  const id = 'myflare-demo';
  const instance = await report.create({ id }).catch(() => report.get(id));
  for (let i = 0; i < 20; i++) {
    const { status, output } = await instance.status();
    if (status === 'complete' && output === 42) {
      return { ok: true, status, output };
    }
    if (status === 'errored' || status === 'terminated') {
      break;
    }
    await pause();
  }
  return { ok: false, error: 'The workflow has not returned the expected result.' };
}

export const GET = defineHandler(async (c) => {
  c.header('Cache-Control', 'no-store');
  try {
    switch (c.req.param('id')) {
      case 'worker-loader':
      case 'python': {
        const origin = __NATIVE_ORIGIN__;
        if (!origin) {
          return c.json({ ok: false, error: 'Native companion not configured.' }, 503);
        }
        const path = c.req.param('id') === 'python' ? '/api/services/python' : '/api/services/worker-loader';
        const reply = await fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
        if (!reply.ok) {
          break;
        }
        const data = await reply.json<{
          ok: boolean;
          message?: string;
          isolate?: string;
          runtime?: string;
          text?: string;
          sha256?: string;
        }>();
        if (data.ok !== true) {
          break;
        }
        return path.endsWith('/python')
          ? { ok: true, runtime: data.runtime, text: data.text, sha256: data.sha256 }
          : { ok: true, message: data.message, isolate: data.isolate };
      }
      case 'd1': {
        const row = await db.select().from(messages).where(eq(messages.id, 1)).get();
        if (row?.message === 'Hello from D1') {
          return { ok: true, message: row.message };
        }
        break;
      }
      case 'kv': {
        const key = 'demo:kv';
        await kv.put(key, { message: 'Hello from KV' });
        const value = await kv.get<{ message: string }>(key);
        if (value?.message === 'Hello from KV') {
          return { ok: true, message: value.message };
        }
        break;
      }
      case 'r2': {
        const key = 'demo.txt';
        await storage.put(key, 'Hello from R2');
        const message = await (await storage.get(key))?.text();
        if (message === 'Hello from R2') {
          return { ok: true, key, message };
        }
        break;
      }
      case 'durable-state': {
        const count = await counter.get('demo').increment();
        if (Number.isSafeInteger(count) && count > 0) {
          return { ok: true, count };
        }
        break;
      }
      case 'facets': {
        const ctx: Partial<Pick<ExecutionContext, 'exports'>> = c.executionCtx;
        if (!ctx.exports) {
          break;
        }
        const host = ctx.exports.FacetHost.getByName('demo');
        const response = await host.fetch('https://facet.invalid/');
        const { count } = await response.json<{ count: number }>();
        if (Number.isSafeInteger(count) && count > 0) {
          return { ok: true, count };
        }
        break;
      }
      case 'rooms': {
        const { connections } = await getRoom('/api/room').actions.inspect();
        if (Number.isSafeInteger(connections)) {
          return { ok: true, connections };
        }
        break;
      }
      case 'live': {
        const topic = 'demo:updates';
        await live.publish(topic, { message: 'Hello from Live' });
        return { ok: true, topic, published: true };
      }
      case 'queues':
        return await checkQueue();
      case 'workflows':
        return await checkWorkflow();
      case 'cron': {
        const time = await kv.get<number>('demo:heartbeat');
        if (time && Date.now() - time < 120_000) {
          return { ok: true, cron: '* * * * *', lastRun: new Date(time).toISOString() };
        }
        return { ok: false, error: 'Waiting for a scheduled run. Try again in one minute.' };
      }
      case 'rate-limit': {
        const { success } = await c.env.DEMO_LIMITER.limit({ key: 'demo' });
        if (typeof success === 'boolean') {
          return { ok: true, allowed: success };
        }
        break;
      }
      case 'cache': {
        const key = new Request('https://demo.invalid/myflare-cache');
        const cache = caches.default;
        await cache.put(
          key,
          new Response('Hello from cache', { headers: { 'Cache-Control': 'public, max-age=60' } }),
        );
        const message = await (await cache.match(key))?.text();
        if (message === 'Hello from cache') {
          return { ok: true, message };
        }
        break;
      }
      case 'secrets':
        if (await c.env.DEMO_SECRET.get()) {
          return { ok: true, configured: true };
        }
        return { ok: false, error: 'The demo marker is missing.' };
      default:
        return c.json({ ok: false, error: 'Unknown service.' }, 404);
    }
    return { ok: false, error: 'The service returned an unexpected result.' };
  } catch {
    // Keep internal errors, storage paths and binding values out of public responses.
    return c.json({ ok: false, error: 'The service check could not be completed.' }, 503);
  }
});
