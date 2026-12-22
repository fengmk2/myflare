import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test, vi } from 'vite-plus/test';
import { appResources, measure, ProcessMonitor, GatewayMonitor } from '../src/process-monitor.ts';
import type { ProcessInfo } from '../src/service-budget.ts';

test('gateway CPU measurements exclude children and separate live and history intervals', () => {
  let now = 0;
  let user = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(process, 'cpuUsage').mockImplementation(() => ({ user, system: 0 }));
  const live = new GatewayMonitor();
  const history = new GatewayMonitor();
  now = 5000;
  user = 6_000_000;
  assert.equal(live.sample().cpuPercent, 120);
  now = 60_000;
  assert.equal(live.sample().cpuPercent, 0);
  assert.equal(history.sample().cpuPercent, 10);
  assert.equal(history.sample().processes, 1);
  assert.ok(history.sample().rssKiB > 0);
});

function child() {
  return spawn(process.execPath, ['-e', "console.log('ready'); setTimeout(()=>{}, 20000)"], {
    env: {},
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

test('resource samples account for Worker, helper and self-test trees and omit unrelated processes', async () => {
  const worker = child();
  const helper = child();
  const selfTest = child();
  const roots = [worker, helper, selfTest];
  try {
    await Promise.all(roots.map((proc) => once(proc.stdout, 'data')));
    const table = new Map<number, ProcessInfo>();
    function add(pid: number, parent: number, cpu: number, rssKiB: number) {
      table.set(pid, { pid, parent, cpu, rssKiB, group: pid, started: 'now' });
    }
    assert.ok(worker.pid && helper.pid && selfTest.pid);
    add(worker.pid, process.pid, 123.4, 4096);
    add(helper.pid, process.pid, 1.1, 512);
    add(selfTest.pid, process.pid, 2.2, 128);
    add(10_000_001, helper.pid, 1.2, 512);
    add(10_000_002, 10_000_001, 1.3, 256);
    add(10_000_003, process.pid, 100, 1_048_576);
    const groups = [{ name: 'helper', children: [helper, selfTest] }];
    const usage = appResources(measure(roots, table), worker, groups);
    assert.ok(usage);
    assert.equal(usage.cpuPercent, 129.2);
    assert.equal(usage.rssKiB, 5504);
    assert.equal(usage.processes, 5);
    assert.deepEqual(usage.services, [{ name: 'helper', cpuPercent: 5.8, rssKiB: 1408, processes: 4 }]);
    assert.doesNotMatch(JSON.stringify(usage), /pid|parent|group|started|argv|env/i);
    add(helper.pid, 1, 1, 500);
    assert.equal(appResources(measure(roots, table), worker, groups), null);
    assert.equal(appResources(null, worker, groups), null);
    const monitor = new ProcessMonitor();
    assert.equal(await monitor.sample([]), null);
    const [first, second] = await Promise.all([monitor.sample(roots), monitor.sample(roots)]);
    assert.ok(first);
    assert.equal(first, second);
    assert.equal(await monitor.sample(roots), first);
    const actual = appResources(first, worker, groups);
    assert.ok(actual && actual.processes === 3 && actual.rssKiB > 0);
  } finally {
    for (const proc of roots) {
      proc.kill();
    }
  }
});
