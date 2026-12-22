import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { get } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { serviceDigest } from './service-manifest.ts';
import { prepareService, spawnService } from './service-sandbox.ts';
import type { Service } from './service-sandbox.ts';
import type { ServiceSpec } from './service-manifest.ts';
import { stopTree, watchBudget } from './service-budget.ts';
import { isRecord } from './values.ts';
import { readBody } from './uploads.ts';

type Job = ReturnType<typeof spawnService>;
type Status =
  | 'sleeping'
  | 'starting'
  | 'running'
  | 'stopped'
  | 'unhealthy'
  | 'retrying'
  | 'blocked'
  | 'failed';
type Check = NonNullable<ServiceSpec['healthCheck']>;
type Run = ReturnType<typeof runProcess>;

async function probe(host: string, port: number, check: Check) {
  // Never follow a redirect, resolve the public hostname or forward admin credentials.
  return new Promise<boolean>((resolve) => {
    const req = get(
      {
        host: '127.0.0.1',
        port,
        path: check.path,
        headers: { Host: host },
        agent: false,
        signal: AbortSignal.timeout(2000),
      },
      (res) => {
        void readBody(res, 16_384)
          .then((raw) => {
            const data: unknown = JSON.parse(raw.toString('utf8'));
            resolve(
              res.statusCode === 200 &&
                isRecord(data) &&
                Object.entries(check.expect).every(([k, v]) => Object.hasOwn(data, k) && data[k] === v),
            );
          })
          .catch(() => resolve(false))
          .finally(() => res.destroy());
      },
    );
    req.on('error', () => resolve(false));
  });
}

// Never publish arbitrary stdout or stderr. Even trusted programs can print
// credentials. Only emit lifecycle events and the constrained test result.
function runProcess(job: Job, log: (message: string) => void, test: boolean) {
  const { child, rules, scratch, clean } = job;
  child.stderr.resume();
  let sample = '';
  if (test) {
    child.stdout.on('data', (data: Buffer) => {
      sample = (sample + data.toString()).slice(-4096);
    });
  } else {
    child.stdout.resume();
  }
  let stopped: Promise<void> | undefined;
  const stop = () => (stopped ??= stopTree(child));
  const cancel = child.pid
    ? watchBudget(child.pid, scratch, rules, (reason) => {
        log('Service limit exceeded: ' + reason);
        void stop().catch(() => log('Process cleanup failed.'));
      })
    : () => {};
  const finished = new Promise<number | null>((resolve) => {
    child.once('error', () => resolve(null));
    // A short test can exit while the final stdout chunk is still in flight.
    child.once(test ? 'close' : 'exit', (code: number | null) => resolve(code));
  }).then(async (code) => {
    cancel();
    try {
      await stop();
      clean();
    } catch {
      log('Process cleanup failed.');
    }
    return { code, passed: code === 0 && /^PASS(?:$|:)/m.test(sample) };
  });
  return { child, stop, finished, ready: job.ready, busy: join(scratch, '.myflare-busy') };
}

class Instance {
  service: Service;
  port: number;
  readonly digest: string;
  status: Status = 'stopped';
  startedAt: number | null = null;
  restarts = 0;
  events: Array<string> = [];
  run?: Run;
  test?: Run;
  timer?: NodeJS.Timeout;
  failures = 0;
  constructor(service: Service, port: number) {
    this.service = service;
    this.digest = serviceDigest(service.app, service.name, service.spec);
    this.port = port;
  }
  log(message: string) {
    this.events.push(new Date().toISOString() + ' ' + message);
    if (this.events.length > 60) {
      this.events.shift();
    }
  }
  snapshot() {
    const { name, spec } = this.service;
    return {
      name,
      runtime: spec.runtime,
      status: this.status,
      pid: this.run?.child.pid ?? null,
      startedAt: this.startedAt,
      restarts: this.restarts,
      sha256: this.digest,
      selfTest: spec.selfTest === true,
    };
  }
  retry() {
    this.status = 'retrying';
    const ms = Math.min(60_000, 3000 * 2 ** Math.min(5, this.failures++));
    this.log('Retrying in ' + ms / 1000 + 's.');
    this.timer = setTimeout(() => {
      this.restarts++;
      void this.start().catch(() => {
        if (this.status === 'failed') {
          this.retry();
        }
      });
    }, ms).unref();
  }
  async start() {
    const { spec, host } = this.service;
    this.status = 'starting';
    this.log('Starting ' + spec.runtime + ' service.');
    let run: Run;
    try {
      run = runProcess(spawnService(this.service, this.port), (msg) => this.log(msg), false);
    } catch {
      this.status = 'blocked';
      this.log('Start blocked. Check host policy, sandbox and approval.');
      throw new Error('Local service startup blocked.');
    }
    this.run = run;
    this.startedAt = Date.now();
    void run.finished.then(({ code }) => {
      if (this.run !== run) {
        return;
      }
      const starting = this.status === 'starting';
      this.run = undefined;
      if (this.startedAt && Date.now() - this.startedAt >= 60_000) {
        this.failures = 0;
      }
      this.startedAt = null;
      clearTimeout(this.timer);
      this.status = 'failed';
      this.log('Process exited ' + (code === null ? 'unexpectedly' : 'with code ' + code) + '.');
      if (starting) {
        return;
      }
      if (spec.restart === 'never' || (spec.restart === 'on-failure' && code === 0)) {
        if (code === 0) {
          this.status = 'stopped';
        }
        return;
      }
      this.retry();
    });
    const check = spec.healthCheck;
    const deadline = Date.now() + 15_000;
    await Promise.race([run.ready, run.finished, delay(15_000, undefined, { ref: false })]);
    while (Date.now() < deadline) {
      await delay(check ? 350 : 300);
      if (this.run !== run) {
        throw new Error('Local service exited during startup.');
      }
      if (!check || (await probe(host, this.port, check))) {
        if (this.run !== run) {
          throw new Error('Local service stopped.');
        }
        this.status = 'running';
        this.log(check ? 'Health check passed.' : 'Process running.');
        if (check) {
          this.monitor(run, check);
        }
        return;
      }
    }
    if (this.run === run) {
      await this.stop();
      this.status = 'failed';
      this.log('Startup health check timed out.');
    }
    throw new Error('Local service health check failed.');
  }
  monitor(run: Run, check: Check) {
    this.timer = setTimeout(() => {
      void probe(this.service.host, this.port, check).then((ok) => {
        if (this.run !== run) {
          return;
        }
        const status = ok ? 'running' : 'unhealthy';
        if (this.status !== status) {
          this.log(ok ? 'Healthy again.' : 'Health check failed.');
        }
        this.status = status;
        this.monitor(run, check);
      });
    }, 15_000).unref();
  }
  async stop() {
    clearTimeout(this.timer);
    const jobs = [this.test, this.run];
    this.test = undefined;
    this.run = undefined;
    this.startedAt = null;
    this.status = 'stopped';
    await Promise.all(
      jobs.map(async (job) => {
        if (job) {
          await job.stop();
          await job.finished;
        }
      }),
    );
    this.log('Stopped.');
  }
  selfTest() {
    if (!this.service.spec.selfTest || this.status !== 'running' || this.test) {
      throw new Error('Self-test unavailable or already running.');
    }
    this.log('Self-test started.');
    const job = runProcess(spawnService(this.service, this.port, true), (msg) => this.log(msg), true);
    this.test = job;
    const timer = setTimeout(() => {
      void job.stop().catch(() => this.log('Test timeout.'));
    }, 320_000).unref();
    return job.finished.then(({ passed }) => {
      clearTimeout(timer);
      if (this.test === job) {
        this.test = undefined;
      }
      this.log(passed ? 'Self-test PASS' : 'Self-test failed.');
      return passed;
    });
  }
}

export class LocalServices {
  enabled = process.env.MYFLARE_LOCAL_SERVICES === '1';
  autoApprove: boolean;
  private byApp = new Map<string, Map<string, Instance>>();
  private dormant = new Map<
    string,
    { items: Array<ReturnType<Instance['snapshot']>>; events: Map<string, Array<string>> }
  >();
  constructor(protectedGateway: boolean) {
    this.autoApprove = this.enabled && protectedGateway && process.env.MYFLARE_SERVICE_AUTO_APPROVE === '1';
  }
  async prepare(
    app: string,
    host: string,
    services: Record<string, ServiceSpec> | undefined,
    verifiedOwner: boolean,
  ) {
    if (!services) {
      return;
    }
    if (!this.enabled) {
      throw new Error('Local services are disabled on this gateway.');
    }
    for (const [name, spec] of Object.entries(services)) {
      await prepareService({ app, host, name, spec }, this.autoApprove && verifiedOwner);
    }
  }
  async start(
    app: string,
    host: string,
    services: Record<string, ServiceSpec> | undefined,
    restoring: boolean,
    workerPort: number,
    history?: Array<{ name: string; restarts: number; events: Array<string> }>,
  ) {
    const previous = this.dormant.get(app);
    this.dormant.delete(app);
    if (!services) {
      return;
    }
    const group = new Map<string, Instance>();
    this.byApp.set(app, group);
    for (const [name, spec] of Object.entries(services)) {
      // The relay and probes use this app's loopback listener, even during
      // startup. They never enter the public request queue or hold a lease.
      const service = new Instance({ app, host, name, spec }, workerPort);
      const saved = history?.find((entry) => entry.name === name);
      service.events = previous?.events.get(name) ?? saved?.events ?? [];
      service.restarts = previous?.items.find((item) => item.name === name)?.restarts ?? saved?.restarts ?? 0;
      group.set(name, service);
      if (!this.enabled) {
        service.status = 'blocked';
        continue;
      }
      try {
        await service.start();
      } catch (error) {
        if (!restoring) {
          throw error;
        }
        if (service.status === 'failed' && spec.restart !== 'never') {
          service.retry();
        }
      }
    }
  }
  // Keep only public metadata while asleep, never a copy of an approved script.
  registerDormant(
    app: string,
    services: Record<string, ServiceSpec> | undefined,
    status: 'sleeping' | 'failed' = 'sleeping',
  ) {
    const items = Object.entries(services ?? {}).map(([name, spec]) => ({
      name,
      runtime: spec.runtime,
      status,
      pid: null,
      startedAt: null,
      restarts: 0,
      sha256: serviceDigest(app, name, spec),
      selfTest: spec.selfTest === true,
    }));
    this.dormant.set(app, { items, events: new Map() });
  }
  hold(app: string) {
    for (const item of this.byApp.get(app)?.values() ?? []) {
      if (item.test) {
        return 'Local service self-test';
      }
      if (item.status !== 'running') {
        // Never turn a manual service stop into an implicit restart on traffic.
        return 'Local service ' + item.service.name + ' is ' + item.status;
      }
      if (item.run) {
        try {
          if (lstatSync(item.run.busy, { throwIfNoEntry: false })) {
            return 'Local service ' + item.service.name + ' is busy';
          }
        } catch {
          return 'Cannot check local service activity';
        }
      }
    }
    return undefined;
  }
  async sleep(app: string) {
    const items = this.snapshot(app);
    const events = new Map<string, Array<string>>();
    for (const [name, service] of this.byApp.get(app) ?? []) {
      events.set(name, service.events);
    }
    await this.halt(app);
    for (const item of items) {
      item.status = 'sleeping';
      item.pid = null;
      item.startedAt = null;
    }
    this.dormant.set(app, { items, events });
  }
  async halt(app: string) {
    this.dormant.delete(app);
    const group = this.byApp.get(app);
    this.byApp.delete(app);
    if (group) {
      await Promise.all([...group.values()].map((service) => service.stop()));
    }
  }
  // Private supervisor pipe only. Busy paths and event buffers are never
  // included in the dashboard or the CLI's service inventory.
  supervisorState(app: string) {
    return [...(this.byApp.get(app)?.values() ?? [])].map((item) => ({
      ...item.snapshot(),
      testPid: item.test?.child.pid,
      busyFile: item.run?.busy,
      events: item.events,
    }));
  }
  processRoots(app: string) {
    const roots = [];
    for (const [name, item] of this.byApp.get(app) ?? []) {
      const children = [];
      for (const job of [item.run, item.test]) {
        if (job && job.child.pid && job.child.exitCode === null && job.child.signalCode === null) {
          children.push(job.child);
        }
      }
      if (children.length) {
        roots.push({ name, children });
      }
    }
    return roots;
  }
  snapshot(app: string) {
    return (
      this.dormant.get(app)?.items ??
      [...(this.byApp.get(app)?.values() ?? [])].map((item) => item.snapshot())
    );
  }
  async control(
    app: string,
    name: string,
    action: string,
    completion?: { test?: Promise<boolean> },
    onSettled?: () => void,
  ) {
    const item = this.byApp.get(app)?.get(name);
    if (!item) {
      const saved = this.dormant.get(app);
      const status = saved?.items.find((service) => service.name === name)?.status;
      if (saved && status) {
        const message =
          status === 'sleeping'
            ? 'Service is sleeping. It wakes with the application.'
            : 'Application startup failed.';
        if (action === 'logs') {
          return [...(saved.events.get(name) ?? []), message].join('\n');
        }
        throw new Error(message);
      }
      throw new Error('Unknown local service.');
    }
    if (action === 'logs') {
      return item.events.join('\n') || 'No events.';
    }
    if (!this.enabled) {
      throw new Error('Local services are disabled.');
    }
    if (action === 'self-test') {
      const test = item.selfTest().finally(onSettled);
      if (completion) {
        completion.test = test;
      }
      return 'Self-test started. See service logs for the result.';
    }
    if (action !== 'stop' && action !== 'restart') {
      throw new Error('Invalid service action.');
    }
    await item.stop();
    if (action === 'restart') {
      item.restarts++;
      await item.start();
    }
    return name + ' is ' + item.status;
  }
}
