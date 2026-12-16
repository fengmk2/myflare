import type { ServerResponse } from 'node:http';

const windowSize = 30;

interface Totals {
  requests: number;
  errors: number;
  sockets: number;
  lastRequestAt: number | null;
  totalMs: number;
  buckets: Array<{ minute: number; count: number }>;
}

function record(totals: Totals, status: number, elapsedMs: number) {
  const now = Date.now();
  totals.requests++;
  if (status >= 500 && status < 600) {
    totals.errors++;
  }
  totals.totalMs += elapsedMs;
  totals.lastRequestAt = now;

  // Reuse a slot every 30 minutes, including after long idle periods.
  const minute = Math.floor(now / 60_000);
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

  begin(host: string) {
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
    const start = performance.now();
    return (response: ServerResponse) => {
      const elapsedMs = performance.now() - start;
      const status = response.statusCode;
      if (status === 101 && response.socket) {
        record(totals, status, elapsedMs);
        totals.sockets++;
        response.socket.once('close', () => {
          totals.sockets--;
        });
      } else {
        // A streaming response may be aborted long after its headers were sent.
        response.once('finish', () => record(totals, status, elapsedMs));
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

  remove(host: string) {
    this.#hosts.delete(host);
  }
}
