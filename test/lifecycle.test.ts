import assert from 'node:assert/strict';
import { test } from 'vite-plus/test';
import { defaultIdleTimeout, Lifecycle, runtimePolicy } from '../src/lifecycle.ts';
import type { Bundle } from '../src/project.ts';

const http = { config: {}, source: 'export default { fetch() {} }' };

const policy = (options: Partial<Bundle>) => runtimePolicy({ ...http, ...options }, 600);

test('default policy accounts for scheduled work, local services and overrides', () => {
  assert.deepEqual(policy({}), { mode: 'auto', idleTimeout: 600, canSleep: true, pinned: '' });
  assert.equal(defaultIdleTimeout(), 600);
  assert.equal(defaultIdleTimeout('42'), 42);
  for (const invalid of ['0', '1.5', '-1', '604801', '', '1e2']) {
    assert.throws(() => defaultIdleTimeout(invalid));
  }
  const scheduled = {
    triggers: { crons: ['0 * * * *'] },
    queues: { consumers: [{ queue: 'q' }] },
    workflows: [{ name: 'flow' }],
  };
  assert.equal(policy({ config: scheduled }).pinned, 'Cron, Queue consumers, Workflows');
  assert.match(policy({ native: true }).pinned, /Native/);
  assert.match(policy({ source: 'ctx.waitUntil(task)' }).pinned, /waitUntil/);
  assert.match(policy({ source: 'async alarm() {}' }).pinned, /alarm/);
  const modules = { 'lib.mjs': Buffer.from('storage.setAlarm(Date.now())').toString('base64') };
  assert.match(policy({ modules }).pinned, /alarm/);
  assert.equal(policy({ runtime: { mode: 'always' } }).canSleep, false);
  assert.equal(policy({ config: scheduled, runtime: { mode: 'ondemand' } }).canSleep, true);
  assert.equal(policy({ runtime: { idleTimeout: 23 } }).idleTimeout, 23);
  assert.equal(
    policy({
      config: { queues: { producers: [{}], consumers: [] }, workflows: [], triggers: { crons: [] } },
      services: { relay: { runtime: 'node', entry: 'services/relay.js', source: 'MQ==' } },
    }).canSleep,
    true,
  );
});

test('a request arriving before an idle stop is processed cancels it', async () => {
  const timeout = Promise.withResolvers<void>();
  const state = new Lifecycle(runtimePolicy(http, 0.01), () => timeout.resolve());
  state.transition('running');
  await timeout.promise;
  assert.ok(state.expired);
  const first = state.acquire(1);
  const second = state.acquire(1);
  assert.ok(!state.expired);
  first.upgrade?.();
  assert.equal(state.snapshot().activeWebSockets, 1);
  second.release();
  second.release();
  assert.equal(state.snapshot().activeRequests, 0);
  assert.equal(state.snapshot().idleSince, null);
  first.release();
  assert.equal(typeof state.snapshot().idleSince, 'number');
  state.transition('stopping');
  state.transition('sleeping');
  assert.equal(state.snapshot().status, 'sleeping');
});
