import type { ChildProcess } from 'node:child_process';
import { indexChildren, processTree, readProcessTable } from './service-budget.ts';
import type { ProcessInfo } from './service-budget.ts';

interface Usage {
  cpuPercent: number;
  rssKiB: number;
  processes: number;
}

interface Sample {
  sampledAt: number;
  usage: WeakMap<ChildProcess, Usage>;
}

// The dashboard and the gateway share this Node process. Account for its own
// CPU time only, independently of workerd and Local Service descendants.
export class GatewayMonitor {
  private last = process.cpuUsage();
  private time = performance.now();
  private cpuPercent: number | undefined;

  sample() {
    const now = performance.now();
    const elapsed = now - this.time;
    if (elapsed >= 1000 || this.cpuPercent === undefined) {
      const cpu = process.cpuUsage();
      const micros = cpu.user - this.last.user + cpu.system - this.last.system;
      this.cpuPercent = Math.round(micros / Math.max(1, elapsed)) / 10;
      this.last = cpu;
      this.time = now;
    }
    return {
      cpuPercent: this.cpuPercent,
      rssKiB: Math.round(process.memoryUsage.rss() / 1024),
      processes: 1,
    };
  }
}

function sum(items: Array<Usage>) {
  let cpuPercent = 0;
  let rssKiB = 0;
  let processes = 0;
  for (const item of items) {
    cpuPercent += item.cpuPercent;
    rssKiB += item.rssKiB;
    processes += item.processes;
  }
  return { cpuPercent: Math.round(cpuPercent * 10) / 10, rssKiB, processes };
}

// Never cache a system process table. Keep only aggregate numbers for live
// children of this gateway, keyed by handle so recycled PIDs cannot match.
export function measure(roots: Array<ChildProcess>, table: Map<number, ProcessInfo>): Sample {
  const children = indexChildren(table);
  const usage = new WeakMap<ChildProcess, Usage>();
  for (const child of roots) {
    const root = child.pid && table.get(child.pid);
    if (!root || root.parent !== process.pid || child.exitCode !== null || child.signalCode !== null) {
      continue;
    }
    const members = processTree(children, root);
    usage.set(child, sum(members.map((m) => ({ cpuPercent: m.cpu, rssKiB: m.rssKiB, processes: 1 }))));
  }
  return { sampledAt: Date.now(), usage };
}

export class ProcessMonitor {
  private pending?: Promise<Sample | null>;
  private last: Sample | null = null;
  private expires = 0;

  async sample(roots: Array<ChildProcess>) {
    if (!roots.length) {
      return null;
    }
    if (this.pending) {
      return this.pending;
    }
    if (
      this.expires > performance.now() &&
      (!this.last || roots.every((child) => this.last?.usage.has(child)))
    ) {
      return this.last;
    }
    this.pending = readProcessTable()
      .then((table) => measure(roots, table))
      .catch(() => null);
    try {
      this.last = await this.pending;
      this.expires = performance.now() + 1500;
      return this.last;
    } finally {
      this.pending = undefined;
    }
  }
}

// Reconcile the snapshot with the current handles after ps completes. An
// incomplete tree during a restart should display as unavailable, never zero.
export function appResources(
  sample: Sample | null,
  child: ChildProcess,
  groups: Array<{ name: string; children: Array<ChildProcess> }>,
) {
  const worker = sample?.usage.get(child);
  if (!sample || !worker) {
    return null;
  }
  const services = [];
  for (const group of groups) {
    const items = [];
    for (const root of group.children) {
      const item = sample.usage.get(root);
      if (!item) {
        return null;
      }
      items.push(item);
    }
    services.push({ name: group.name, ...sum(items) });
  }
  return { ...sum([worker, ...services]), sampledAt: sample.sampledAt, worker, services };
}
