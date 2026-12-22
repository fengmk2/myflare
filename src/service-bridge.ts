// Private pipe between the Rust gateway and an app's sandbox supervisor.
// Only a running app with Local Services needs an ongoing supervisor.
import { createInterface } from 'node:readline';
import { LocalServices } from './local-services.ts';
import { appName, hostname } from './project.ts';
import { prepareService, revokeServices } from './service-sandbox.ts';
import { serviceDigest, validateServices } from './service-manifest.ts';
import { isRecord } from './values.ts';
import type { JsonObject } from './values.ts';

process.umask(0o077);
const services = new LocalServices(process.env.MYFLARE_SERVICE_AUTO_APPROVE === '1');
const commands = createInterface({ input: process.stdin, crlfDelay: Infinity });
let app: string;
let closing = false;
let timer: NodeJS.Timeout | undefined;
let previous = '';

function send(message: object) {
  if (!closing) {
    process.stdout.write(JSON.stringify(message) + '\n');
  }
}

function publish() {
  // Retry, health and exit events can occur without a command.
  const items = services.supervisorState(app);
  const current = JSON.stringify(items);
  if (current !== previous) {
    previous = current;
    send({ items });
  }
}

function reply(id: number, result: string) {
  publish();
  send({ id, result });
}

function failed(id: number, err: unknown) {
  publish();
  // Never echo malformed JSON, filesystem details or child stderr.
  const error =
    err instanceof Error && !(err instanceof SyntaxError) && !('code' in err)
      ? err.message
      : 'Local service operation failed.';
  send({ id, error });
}

function isHistory(entry: unknown): entry is { name: string; restarts: number; events: Array<string> } {
  return (
    isRecord(entry) &&
    typeof entry.name === 'string' &&
    typeof entry.restarts === 'number' &&
    Array.isArray(entry.events) &&
    entry.events.every((value) => typeof value === 'string')
  );
}

async function init(command: JsonObject) {
  app = appName(command.app);
  if (command.op === 'revoke') {
    revokeServices(app);
    return;
  }
  if (typeof command.host !== 'string') {
    throw new Error('Invalid service host.');
  }
  const host = hostname(command.host);
  const specs: unknown = command.specs;
  validateServices(specs);
  if (!specs) {
    throw new Error('Missing service declaration.');
  }
  if (command.op === 'approve') {
    const name = appName(command.service);
    const spec = specs[name];
    if (
      !services.enabled ||
      !Object.hasOwn(specs, name) ||
      serviceDigest(app, name, spec) !== command.sha256
    ) {
      throw new Error('Service review digest mismatch.');
    }
    await prepareService({ app, host, name, spec }, true);
    return;
  }
  if (command.op === 'prepare') {
    return services.prepare(app, host, specs, command.verified === true);
  }
  const { port, history } = command;
  if (
    command.op !== 'start' ||
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535 ||
    !Array.isArray(history) ||
    !history.every(isHistory)
  ) {
    throw new Error('Invalid service startup.');
  }
  await services.start(app, host, specs, command.restoring === true, port, history);
  timer = setInterval(publish, 250);
}

async function control(command: JsonObject, id: number) {
  const service = appName(command.service);
  const action = command.action;
  if (!timer || (action !== 'stop' && action !== 'restart' && action !== 'self-test')) {
    throw new Error('Unknown local service command.');
  }
  const completion: { test?: Promise<boolean> } = {};
  const message = await services.control(app, service, action, completion);
  publish();
  if (completion.test) {
    // A long self-test must never block the next stop/restart command.
    const wait = command.wait === true;
    void completion.test
      .then((passed) => {
        publish();
        if (wait) {
          if (passed) {
            reply(id, 'PASS');
          } else {
            failed(id, new Error('Self-test failed.'));
          }
        }
      })
      .catch(() => failed(id, new Error('Self-test failed.')));
    if (wait) {
      return;
    }
  }
  reply(id, message);
}

function stop() {
  closing = true;
  commands.close();
  process.stdin.destroy();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
process.stdout.on('error', stop);

async function run() {
  try {
    for await (const line of commands) {
      if (closing) {
        break;
      }
      const command: unknown = JSON.parse(line);
      if (!isRecord(command) || typeof command.id !== 'number') {
        break;
      }
      const id = command.id;
      try {
        if (!app) {
          await init(command);
          reply(id, '');
          if (!timer) {
            break;
          }
        } else {
          await control(command, id);
        }
      } catch (error) {
        failed(id, error);
        if (!timer) {
          break;
        }
      }
    }
  } finally {
    // EOF also covers a crashed or forcibly terminated gateway.
    stop();
    clearInterval(timer);
    if (app) {
      await services.halt(app);
    }
  }
}

void run().catch(() => {
  process.exitCode = 1;
});
