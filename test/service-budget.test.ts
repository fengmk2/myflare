import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vite-plus/test';
import { stopTree, watchBudget } from '../src/service-budget.ts';

test('monitor actual service memory and disk; stop a detached child and its independent session', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'service-budget-'));
  // Keep stdout open in the separate session, so its close proves that the
  // grandchild was stopped even after the original group leader has exited.
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
        const { spawn } = require('node:child_process');
        spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setTimeout(() => {}, 20000)"],
          { detached: true, stdio: ['ignore', 'inherit', 'ignore'] });
        setTimeout(() => {}, 20000);
      `,
    ],
    { detached: true, cwd: scratch, env: {}, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const closed = once(child.stdout, 'close');
  const stops: Array<() => void> = [];
  try {
    await once(child.stdout, 'data');
    const pid = child.pid;
    assert.ok(pid);
    writeFileSync(join(scratch, 'data'), Buffer.alloc(2 * 1024 * 1024, 1));
    const monitor = (memoryMiB: number, diskMiB: number) =>
      new Promise<string>((resolve) => {
        stops.push(watchBudget(pid, scratch, { memoryMiB, diskMiB, cpuPercent: 1000 }, resolve));
      });
    const reasons = await Promise.all([monitor(1, 100), monitor(1000, 1)]);
    assert.match(reasons[0], /memory/i);
    assert.match(reasons[1], /disk/i);
    await stopTree(child);
    await closed;
    assert.equal(child.signalCode, 'SIGTERM');
    await stopTree(child);
  } finally {
    for (const stop of stops) {
      stop();
    }
    await stopTree(child);
    rmSync(scratch, { recursive: true, force: true });
  }
}, 15_000);
