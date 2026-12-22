import type { Bundle } from './project.ts';
import type { GatewayLease } from './gateway.ts';
import { validateRuntime } from './service-manifest.ts';
import { isRecord } from './values.ts';

export function defaultIdleTimeout(value?: string) {
  if (value === undefined) {
    return 600;
  }
  const idleTimeout = Number(value);
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error('Expected MYFLARE_IDLE_TIMEOUT in whole seconds.');
  }
  validateRuntime({ idleTimeout });
  return idleTimeout;
}

function populated(value: unknown) {
  return Array.isArray(value) ? value.length > 0 : Boolean(value);
}

// Configuration covers scheduled work. Scan ordinary worker entrypoints and
// prebuilt JS modules too. This is a conservative hint, not a JS interpreter.
function backgroundWork(bundle: Bundle) {
  const { config, native } = bundle;
  if (native) {
    return 'Native configuration';
  }
  const reasons: Array<string> = [];
  if (isRecord(config.triggers) && populated(config.triggers.crons)) {
    reasons.push('Cron');
  }
  if (isRecord(config.queues) && populated(config.queues.consumers)) {
    reasons.push('Queue consumers');
  }
  if (populated(config.workflows)) {
    reasons.push('Workflows');
  }
  const features = new Set<string>();
  function scan(source: string) {
    if (/\bsetAlarm\b|\balarm\s*\(/.test(source)) {
      features.add('Durable Object alarms');
    }
    if (/\bwaitUntil\b/.test(source)) {
      features.add('waitUntil');
    }
  }
  scan(bundle.source);
  for (const [name, data] of Object.entries(bundle.modules ?? {})) {
    if (/\.[cm]?js$/i.test(name)) {
      scan(Buffer.from(data, 'base64').toString('utf8'));
    }
  }
  return [...reasons, ...features].join(', ');
}

export function runtimePolicy(bundle: Bundle, defaultSeconds: number) {
  const mode = bundle.runtime?.mode ?? 'auto';
  const idleTimeout = bundle.runtime?.idleTimeout ?? defaultSeconds;
  let pinned = '';
  if (mode === 'always') {
    pinned = 'Always on by configuration';
  } else if (mode === 'auto') {
    pinned = backgroundWork(bundle);
  }
  return { mode, idleTimeout, canSleep: !pinned, pinned };
}

type Phase = 'running' | 'sleeping' | 'starting' | 'stopping' | 'stopped';

// One record per application, shared by its primary hostname and aliases.
// Never retain a release or the Worker process through timers or client sockets.
export class Lifecycle {
  readonly policy: ReturnType<typeof runtimePolicy>;
  status: Phase = 'sleeping';
  sleepCount = 0;
  wakeCount = 0;
  lastWakeMs: number | null = null;
  retryAt = 0;
  private idleSince: number | null = null;
  private timer?: NodeJS.Timeout;
  private elapsed = false;
  private requests = 0;
  private sockets = 0;
  private expire: (state: Lifecycle) => void;
  constructor(policy: ReturnType<typeof runtimePolicy>, expire: (state: Lifecycle) => void) {
    this.policy = policy;
    this.expire = expire;
  }
  transition(status: Phase) {
    this.elapsed = false;
    clearTimeout(this.timer);
    this.status = status;
    if (status === 'running') {
      this.retryAt = 0;
      this.idle();
    } else if (status !== 'sleeping' && status !== 'stopping') {
      this.idleSince = null;
    }
  }
  idle() {
    if (this.status !== 'running' || this.requests || this.sockets || !this.policy.canSleep) {
      return;
    }
    this.elapsed = false;
    clearTimeout(this.timer);
    this.idleSince = Date.now();
    this.timer = setTimeout(() => {
      this.elapsed = true;
      this.expire(this);
    }, this.policy.idleTimeout * 1000).unref();
  }
  get expired() {
    return this.status === 'running' && this.elapsed && !this.requests && !this.sockets;
  }
  acquire(port: number): GatewayLease {
    this.requests++;
    this.elapsed = false;
    clearTimeout(this.timer);
    this.idleSince = null;
    let socket = false;
    let released = false;
    return {
      port,
      upgrade: () => {
        if (!released && !socket) {
          socket = true;
          this.requests--;
          this.sockets++;
        }
      },
      release: () => {
        if (released) {
          return;
        }
        released = true;
        if (socket) {
          this.sockets--;
        } else {
          this.requests--;
        }
        this.idle();
      },
    };
  }
  private reason(hold?: string) {
    if (this.status === 'starting') {
      return 'Starting application';
    }
    if (this.status === 'stopping') {
      return 'Stopping application';
    }
    if (this.status === 'stopped') {
      return 'Startup failed or process exited';
    }
    const seconds = this.policy.idleTimeout;
    const duration = seconds % 60 === 0 ? String(seconds / 60) + 'm' : String(seconds) + 's';
    if (this.status === 'sleeping') {
      return this.sleepCount ? 'Idle for ' + duration + ' or more' : 'Wakes on request';
    }
    if (this.policy.pinned) {
      return this.policy.pinned;
    }
    if (hold) {
      return hold;
    }
    if (this.sockets) {
      return String(this.sockets) + (this.sockets === 1 ? ' active WebSocket' : ' active WebSockets');
    }
    if (this.requests) {
      return String(this.requests) + (this.requests === 1 ? ' active request' : ' active requests');
    }
    return 'Sleeps after ' + duration + ' idle';
  }
  snapshot(hold?: string) {
    const { mode, idleTimeout, canSleep } = this.policy;
    return {
      status: this.status,
      mode,
      idleTimeout,
      canSleep,
      reason: this.reason(hold),
      idleSince: hold ? null : this.idleSince,
      sleepCount: this.sleepCount,
      wakeCount: this.wakeCount,
      lastWakeMs: this.lastWakeMs,
      activeRequests: this.requests,
      activeWebSockets: this.sockets,
    };
  }
}
