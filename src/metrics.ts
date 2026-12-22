import type { ServerResponse } from 'node:http';
import type { TrendRow } from './trend-store.ts';

const windowSize = 30;

interface Totals {
  requests: number;
  errors: number;
  sockets: number;
  lastRequestAt: number | null;
  totalMs: number;
  buckets: Array<{ minute: number; count: number }>;
}

function record(
  totals: Totals,
  pending: Map<number, TrendRow>,
  name: string,
  status: number,
  elapsedMs: number,
) {
  const now = Date.now();
  const minute = Math.floor(now / 60_000);
  let delta = pending.get(minute);
  if (!delta) {
    // Retain up to an hour of traffic if consecutive SQLite writes fail.
    if (pending.size >= 60) {
      pending.delete(Math.min(...pending.keys()));
    }
    delta = { name, at: minute * 60_000, requests: 0, errors: 0, totalMs: 0, cpuPercent: null, rssKiB: null };
    pending.set(minute, delta);
  }
  delta.requests++;
  delta.totalMs += elapsedMs;
  totals.requests++;
  if (status >= 500 && status < 600) {
    totals.errors++;
    delta.errors++;
  }
  totals.totalMs += elapsedMs;
  totals.lastRequestAt = now;

  // Reuse a slot every 30 minutes, including after long idle periods.
  const index = minute % windowSize;
  const bucket = totals.buckets[index];
  if (bucket?.minute === minute) {
    bucket.count++;
  } else {
    totals.buckets[index] = { minute, count: 1 };
  }
}

export class GatewayMetrics {
  #hosts = new Map<string, Totals>();
  #pending = new Map<string, Map<number, TrendRow>>();

  #register(host: string) {
    // Capture this registration so a late response can't update a reused hostname.
    const totals: Totals = this.#hosts.get(host) ?? {
      requests: 0,
      errors: 0,
      sockets: 0,
      lastRequestAt: null,
      totalMs: 0,
      buckets: [],
    };
    this.#hosts.set(host, totals);
    let pending = this.#pending.get(host);
    if (!pending) {
      pending = new Map();
      this.#pending.set(host, pending);
    }
    return { totals, pending };
  }

  recordRequest(name: string, status: number, elapsedMs: number) {
    const { totals, pending } = this.#register(name);
    record(totals, pending, name, status, elapsedMs);
  }

  begin(host: string) {
    const { totals, pending } = this.#register(host);
    const start = performance.now();
    return (response: ServerResponse) => {
      const elapsedMs = performance.now() - start;
      const status = response.statusCode;
      if (status === 101 && response.socket) {
        record(totals, pending, host, status, elapsedMs);
        totals.sockets++;
        response.socket.once('close', () => {
          totals.sockets--;
        });
      } else {
        // A streaming response may be aborted long after its headers were sent.
        response.once('finish', () => record(totals, pending, host, status, elapsedMs));
      }
    };
  }

  snapshot(host: string) {
    const totals = this.#hosts.get(host);
    const first = Math.floor(Date.now() / 60_000) - windowSize + 1;
    const minutes = Array.from({ length: windowSize }, (_, offset) => {
      const minute = first + offset;
      const slot = totals?.buckets[minute % windowSize];
      return slot?.minute === minute ? slot.count : 0;
    });
    return {
      requests: totals?.requests ?? 0,
      errors: totals?.errors ?? 0,
      sockets: totals?.sockets ?? 0,
      lastRequestAt: totals?.lastRequestAt ?? null,
      avgMs: totals?.requests ? totals.totalMs / totals.requests : null,
      minutes,
    };
  }

  pending(name?: string) {
    if (name !== undefined) {
      return Array.from(this.#pending.get(name)?.values() ?? []);
    }
    return Array.from(this.#pending.values()).flatMap((batch) => [...batch.values()]);
  }

  clearPending() {
    for (const pending of this.#pending.values()) {
      // In-flight streams still hold this map and may finish after the flush.
      pending.clear();
    }
  }

  reset(host: string) {
    this.#hosts.delete(host);
  }

  remove(host: string) {
    this.reset(host);
    this.#pending.delete(host);
  }
}
