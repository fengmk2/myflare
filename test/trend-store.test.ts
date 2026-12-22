import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'vite-plus/test';
import type { TestContext } from 'vite-plus/test';
import { gatewayName, TrendStore, trendRanges, isTrendRange } from '../src/trend-store.ts';
import type { TrendRow } from '../src/trend-store.ts';

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const midnight = Date.UTC(2026, 11, 10);
const now = midnight + 7 * hour + 23 * minute + 1234;

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.onTestFinished(() => db.close());
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE apps (name TEXT PRIMARY KEY);
    INSERT INTO apps VALUES ('one'), ('two');
  `);
  return { db, store: new TrendStore(db) };
}

function sample(at: number, extra?: Partial<TrendRow>): TrendRow {
  return { name: 'one', at, requests: 1, errors: 0, totalMs: 10, cpuPercent: null, rssKiB: null, ...extra };
}

test('every range includes the current aligned bucket and uses only observed points', (t) => {
  const { store } = fixture(t);
  for (const range of Object.keys(trendRanges)) {
    assert.ok(isTrendRange(range));
    const { stepMs, count } = trendRanges[range];
    const end = now - (now % stepMs);
    const start = end - (count - 1) * stepMs;
    const rows = [sample(now), sample(start - 1), sample(start), sample(now + 1)];
    const result = store.read('one', range, now, rows);
    assert.deepEqual(result, {
      name: 'one',
      range,
      now,
      stepMs,
      count,
      points: [start, end].map((at) => ({
        at,
        requests: 1,
        errors: 0,
        avgMs: 10,
        cpuPercent: null,
        rssKiB: null,
      })),
    });
    store.write(rows, now);
    assert.deepEqual(store.read('one', range, now), result);
    store.write([], now + 31 * day);
  }
  assert.equal(isTrendRange('constructor'), false);
});

test('persisted and pending deltas weight latency by requests and resources by available samples', (t) => {
  const { db, store } = fixture(t);
  const at = now - (now % minute);
  store.write(
    [
      sample(at, { cpuPercent: 0, rssKiB: 12 }),
      sample(at, { requests: 0, totalMs: 0, cpuPercent: 30, rssKiB: 21 }),
      sample(at, { name: 'two', errors: 1 }),
    ],
    now,
  );
  const reopened = new TrendStore(db);
  const pending = [sample(now, { requests: 3, errors: 1, totalMs: 90 }), sample(now, { name: 'two' })];
  const live = reopened.read('one', '5m', now, pending);
  assert.deepEqual(live.points, [{ at, requests: 4, errors: 1, avgMs: 25, cpuPercent: 15, rssKiB: 16.5 }]);
  assert.equal(reopened.read('one', '5m', now).points[0].requests, 1);
  reopened.write(pending, now);
  assert.deepEqual(reopened.read('one', '5m', now), live);
  assert.equal(reopened.read('two', '5m', now).points[0].requests, 2);
  db.exec("DELETE FROM apps WHERE name = 'one'");
  reopened.write(pending, now);
  db.exec("INSERT INTO apps VALUES ('one')");
  assert.deepEqual(reopened.read('one', '30d', now).points, []);
  assert.equal(reopened.read('two', '30d', now).points[0].requests, 3);
});

test('admin metrics survive without an app and stay separate from admin and gateway deployments', (t) => {
  const { db, store } = fixture(t);
  db.exec("INSERT INTO apps VALUES ('admin'), ('gateway')");
  const gateway = sample(now, { name: gatewayName, requests: 2, cpuPercent: 12, rssKiB: 300 });
  const adminApp = sample(now, { name: 'admin', requests: 3 });
  const gatewayApp = sample(now, { name: 'gateway', requests: 4 });
  store.write([gateway, adminApp, gatewayApp], now);
  for (const row of [gateway, adminApp, gatewayApp]) {
    assert.equal(store.read(row.name, '5m', now).points[0].requests, row.requests);
  }
  db.exec('DELETE FROM apps');
  store.write([gateway, adminApp, gatewayApp, sample(now, { name: '@other' })], now);
  const reopened = new TrendStore(db);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM apps').get()?.n, 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  for (const name of ['admin', 'gateway', '@other']) {
    assert.deepEqual(reopened.read(name, '30d', now + hour).points, []);
  }
  const [point] = reopened.read(gatewayName, '30d', now + hour).points;
  assert.equal(point.requests, 4);
  assert.equal(point.cpuPercent, 12);
  assert.equal(point.rssKiB, 300);
});

test('long ranges combine completed hours and the current hour once, even after a clock rollback', (t) => {
  const { store } = fixture(t);
  const later = now + 10 * minute;
  store.write(
    [
      sample(now - hour, { cpuPercent: 6 }),
      sample(now - hour - minute, { cpuPercent: 0 }),
      sample(now, { cpuPercent: 9, rssKiB: 27 }),
      sample(later, { cpuPercent: 87, rssKiB: 5 }),
      sample(midnight - 10 * day, { requests: 0, totalMs: 0, cpuPercent: 0, rssKiB: 11 }),
    ],
    later,
  );
  assert.deepEqual(store.read('one', '30d', now).points, [
    { at: midnight - 10 * day, requests: 0, errors: 0, avgMs: null, cpuPercent: 0, rssKiB: 11 },
    { at: midnight + 6 * hour, requests: 3, errors: 0, avgMs: 10, cpuPercent: 5, rssKiB: 27 },
  ]);
  assert.equal(store.read('one', '7d', now).points.length, 2);
  assert.equal(store.read('one', '30d', later + hour).points[1].requests, 4);
});

test('minute and hourly retention stay bounded and prune on empty flushes', (t) => {
  const { db, store } = fixture(t);
  const size = () => db.prepare('SELECT COUNT(*) AS n FROM app_trends').get()?.n;
  const rows = Array.from({ length: 31 * 24 }, (_, i) => sample(now - i * hour));
  rows.push(...Array.from({ length: 25 * 60 }, (_, i) => sample(now - i * minute)));
  store.write(rows, now);
  assert.equal(size(), 24 * 60 + 30 * 24);
  for (const range of ['24h', '7d', '30d'] as const) {
    assert.equal(store.read('one', range, now).points.length, trendRanges[range].count);
  }
  store.write([], now + day);
  assert.equal(size(), 29 * 24);
  store.write([], now + 30 * day);
  assert.equal(size(), 0);
});

test('a failed hourly write also rolls back minute updates and pruning', (t) => {
  const { db, store } = fixture(t);
  store.write([sample(now)], now);
  db.exec(`CREATE TRIGGER reject_hour BEFORE INSERT ON app_trends WHEN NEW.resolution = ${hour}
    BEGIN SELECT RAISE(ABORT, 'full'); END;`);
  const later = now + 31 * day;
  assert.throws(() => store.write([sample(later)], later), /full/);
  assert.equal(store.read('one', '5m', now).points.length, 1);
  assert.deepEqual(store.read('one', '5m', later).points, []);
});
