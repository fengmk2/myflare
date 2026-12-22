import { execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const options = { timeout: 2000, maxBuffer: 4 * 1024 * 1024, env: { LC_ALL: 'C' } };

export interface ProcessInfo {
  pid: number;
  parent: number;
  group: number;
  rssKiB: number;
  cpu: number;
  started: string;
}

// Never collect arguments or the environment. A helper can put a subprocess
// in another session, so process groups alone miss e.g. a running downloader.
export async function readProcessTable() {
  const { stdout } = await execute('/bin/ps', ['-A', '-o', 'pid=,ppid=,pgid=,rss=,pcpu=,lstart='], options);
  const table = new Map<number, ProcessInfo>();
  for (const line of stdout.trim().split('\n')) {
    const [id, parent, group, rss, cpu, ...started] = line.trim().split(/\s+/);
    const pid = Number(id);
    if (pid > 1 && started.length && Number.isFinite(Number(rss)) && Number.isFinite(Number(cpu))) {
      table.set(pid, {
        pid,
        parent: Number(parent),
        group: Number(group),
        rssKiB: Number(rss),
        cpu: Number(cpu),
        started: started.join(' '),
      });
    }
  }
  return table;
}

export function indexChildren(table: Map<number, ProcessInfo>) {
  const children = new Map<number, Array<ProcessInfo>>();
  for (const proc of table.values()) {
    const list = children.get(proc.parent) ?? [];
    list.push(proc);
    children.set(proc.parent, list);
  }
  return children;
}

export function processTree(children: Map<number, Array<ProcessInfo>>, root: ProcessInfo) {
  const members = [root];
  for (const proc of members) {
    members.push(...(children.get(proc.pid) ?? []));
  }
  return members;
}

interface Limits {
  memoryMiB: number;
  diskMiB: number;
  cpuPercent: number;
}

// Soft limits, sampled every four seconds. A single CPU spike during startup
// or media decoding is fine. Only sustained CPU use triggers a stop.
export function watchBudget(
  pid: number,
  scratch: string,
  limits: Limits,
  exceeded: (reason: string) => void,
) {
  let stopped = false;
  let failures = 0;
  let hot = 0;
  let timer: NodeJS.Timeout;

  async function sample() {
    let reason: string | undefined;
    try {
      const [table, disk] = await Promise.all([
        readProcessTable(),
        execute('/usr/bin/du', ['-sk', resolve(scratch)], options),
      ]);
      const root = table.get(pid);
      if (stopped || !root || root.parent !== process.pid) {
        return;
      }
      const members = processTree(indexChildren(table), root);
      const rss = members.reduce((sum, proc) => sum + proc.rssKiB, 0);
      const cpu = members.reduce((sum, proc) => sum + proc.cpu, 0);
      const kib = Number(disk.stdout.trim().split(/\s+/, 1)[0]);
      if (!Number.isFinite(kib)) {
        throw new Error('Missing disk usage.');
      }
      hot = cpu > limits.cpuPercent ? hot + 1 : 0;
      failures = 0;
      if (members.length > 32) {
        reason = 'Process limit exceeded.';
      } else if (rss > limits.memoryMiB * 1024) {
        reason = 'Memory limit exceeded.';
      } else if (kib > limits.diskMiB * 1024) {
        reason = 'Scratch disk limit exceeded.';
      } else if (hot >= 3) {
        reason = 'CPU limit exceeded.';
      }
    } catch {
      // du can race a short-lived file. Fail closed on repeated errors.
      if (++failures >= 3) {
        reason = 'Unable to measure service resources.';
      }
    }
    if (!stopped) {
      if (reason) {
        exceeded(reason);
      } else {
        schedule();
      }
    }
  }

  function schedule() {
    timer = setTimeout(() => void sample(), 4000).unref();
  }
  schedule();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

function signal(pid: number, sig: NodeJS.Signals) {
  try {
    process.kill(pid, sig);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
      throw error;
    }
  }
}

export async function stopTree(child: ChildProcess): Promise<void> {
  const { pid } = child;
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  if (!pid || pid <= 1 || pid === process.pid || exited()) {
    return;
  }
  const table = await readProcessTable().catch(() => undefined);
  if (exited()) {
    return;
  }
  const root = table?.get(pid);
  if (!table || !root || root.parent !== process.pid) {
    // If the system process list is unavailable, only use the safe child handle.
    child.kill('SIGTERM');
    for (let i = 0; i < 30 && !exited(); i++) {
      await delay(100);
    }
    if (!exited()) {
      child.kill('SIGKILL');
    }
    return;
  }
  let members = processTree(indexChildren(table), root);
  if (root.group === pid) {
    signal(-pid, 'SIGTERM');
  }
  for (const proc of members) {
    if (proc.group !== pid) {
      signal(proc.pid, 'SIGTERM');
    }
  }
  // A descendant can outlive its parent. Match both PID and start time before
  // escalating, so a recycled PID cannot receive a delayed kill signal.
  const deadline = Date.now() + 3000;
  do {
    await delay(150);
    if (members.length === 1 && members[0] === root && exited()) {
      return;
    }
    const live = await readProcessTable();
    members = members.filter((proc) => live.get(proc.pid)?.started === proc.started);
    if (!members.length) {
      return;
    }
  } while (Date.now() < deadline);
  for (const proc of members) {
    signal(proc.pid, 'SIGKILL');
  }
}
