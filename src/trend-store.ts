import type { DatabaseSync, StatementSync } from 'node:sqlite';

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

// The gateway runs the admin dashboard and cannot share a deployed app name.
export const gatewayName = '@gateway';

export const trendRanges = {
  '5m': { stepMs: minute, count: 5 },
  '15m': { stepMs: minute, count: 15 },
  '30m': { stepMs: minute, count: 30 },
  '1h': { stepMs: minute, count: 60 },
  '24h': { stepMs: 15 * minute, count: 96 },
  '7d': { stepMs: hour, count: 168 },
  '30d': { stepMs: 6 * hour, count: 120 },
};
export type TrendRange = keyof typeof trendRanges;

export function isTrendRange(range: string): range is TrendRange {
  return Object.hasOwn(trendRanges, range);
}

interface Measurements {
  at: number;
  requests: number;
  errors: number;
  cpuPercent: number | null;
  rssKiB: number | null;
}

export interface TrendRow extends Measurements {
  name: string;
  totalMs: number;
}

export interface TrendSeries {
  name: string;
  now: number;
  range: TrendRange;
  stepMs: number;
  count: number;
  points: Array<Measurements & { avgMs: number | null }>;
}

function align(at: number, step: number) {
  return Math.floor(at / step) * step;
}

interface Totals {
  requests: number;
  errors: number;
  elapsed: number;
  cpu: number;
  cpuSamples: number;
  rss: number;
  rssSamples: number;
}

export class TrendStore {
  private readonly db: DatabaseSync;
  private readonly upsert: StatementSync;
  private readonly prune: StatementSync;
  private readonly query: StatementSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS app_trends (
        name TEXT NOT NULL,
        appName TEXT GENERATED ALWAYS AS (NULLIF(name, '${gatewayName}')) VIRTUAL
          REFERENCES apps(name) ON DELETE CASCADE,
        resolution INTEGER NOT NULL, at INTEGER NOT NULL,
        requests INTEGER NOT NULL, errors INTEGER NOT NULL, elapsed REAL NOT NULL,
        cpu REAL NOT NULL, cpuSamples INTEGER NOT NULL, rss INTEGER NOT NULL, rssSamples INTEGER NOT NULL,
        PRIMARY KEY(name, resolution, at)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS app_trends_expiry ON app_trends(resolution, at);
    `);
    // A late sample for an app deleted during collection must not abort the batch.
    this.upsert = db.prepare(`
      INSERT INTO app_trends
      SELECT :name, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE :name = '${gatewayName}' OR EXISTS (SELECT 1 FROM apps WHERE name = :name)
      ON CONFLICT(name, resolution, at) DO UPDATE SET
        requests = requests + excluded.requests, errors = errors + excluded.errors,
        elapsed = elapsed + excluded.elapsed,
        cpu = cpu + excluded.cpu, cpuSamples = cpuSamples + excluded.cpuSamples,
        rss = rss + excluded.rss, rssSamples = rssSamples + excluded.rssSamples
    `);
    this.prune = db.prepare('DELETE FROM app_trends WHERE resolution = ? AND at < ?');
    this.query = db.prepare(`
      SELECT at - (at % ?) AS bucket, SUM(requests) AS requests, SUM(errors) AS errors,
        SUM(elapsed) AS elapsed, SUM(cpu) AS cpu, SUM(cpuSamples) AS cpuSamples,
        SUM(rss) AS rss, SUM(rssSamples) AS rssSamples
      FROM app_trends WHERE name = ? AND resolution = ? AND at BETWEEN ? AND ?
      GROUP BY bucket
    `);
  }

  write(rows: Array<TrendRow>, now: number) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [resolution, retention] of [
        [minute, day],
        [hour, 30 * day],
      ]) {
        const first = align(now, resolution) + resolution - retention;
        this.prune.run(resolution, first);
        for (const row of rows) {
          if (row.at < first || row.at > now) {
            continue;
          }
          this.upsert.run(
            { name: row.name },
            resolution,
            align(row.at, resolution),
            row.requests,
            row.errors,
            row.totalMs,
            row.cpuPercent ?? 0,
            Number(row.cpuPercent !== null),
            row.rssKiB ?? 0,
            Number(row.rssKiB !== null),
          );
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  read(name: string, range: TrendRange, now: number, pending: Array<TrendRow> = []): TrendSeries {
    const { stepMs, count } = trendRanges[range];
    const first = align(now, stepMs) - (count - 1) * stepMs;
    const buckets = new Map<number, Totals>();
    function bucket(at: number) {
      const start = align(at, stepMs);
      let totals = buckets.get(start);
      if (!totals) {
        totals = { requests: 0, errors: 0, elapsed: 0, cpu: 0, cpuSamples: 0, rss: 0, rssSamples: 0 };
        buckets.set(start, totals);
      }
      return totals;
    }
    // Use minute records for the open hour even on long ranges. This also
    // excludes future minutes from its hourly total after a clock rollback.
    const split = stepMs >= hour ? align(now, hour) : first;
    const collect = (resolution: number, from: number, to: number) => {
      for (const row of this.query.iterate(stepMs, name, resolution, from, to)) {
        const totals = bucket(Number(row.bucket));
        totals.requests += Number(row.requests);
        totals.errors += Number(row.errors);
        totals.elapsed += Number(row.elapsed);
        totals.cpu += Number(row.cpu);
        totals.cpuSamples += Number(row.cpuSamples);
        totals.rss += Number(row.rss);
        totals.rssSamples += Number(row.rssSamples);
      }
    };
    if (split > first) {
      collect(hour, first, split - 1);
    }
    collect(minute, split, now);
    // Dashboard reads include unwritten deltas, without flushing or sampling.
    for (const row of pending) {
      if (row.name === name && row.at >= first && row.at <= now) {
        const totals = bucket(row.at);
        totals.requests += row.requests;
        totals.errors += row.errors;
        totals.elapsed += row.totalMs;
        totals.cpu += row.cpuPercent ?? 0;
        totals.cpuSamples += Number(row.cpuPercent !== null);
        totals.rss += row.rssKiB ?? 0;
        totals.rssSamples += Number(row.rssKiB !== null);
      }
    }
    const points = [...buckets.entries()]
      .sort(([a], [b]) => a - b)
      .map(([at, t]) => ({
        at,
        requests: t.requests,
        errors: t.errors,
        avgMs: t.requests ? t.elapsed / t.requests : null,
        cpuPercent: t.cpuSamples ? t.cpu / t.cpuSamples : null,
        rssKiB: t.rssSamples ? t.rss / t.rssSamples : null,
      }));
    return { name, now, range, stepMs, count, points };
  }
}
