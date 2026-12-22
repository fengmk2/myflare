// Short-lived deployment adapter for the Rust gateway. Do not pass credentials
// or release data in argv. The control channel is a private stdin/stdout pipe.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { appName, home, serviceDigest } from './project.ts';
import { materialize, secretKeys, validateBundle } from './runtime.ts';
import { runtimePolicy } from './lifecycle.ts';
import { parseRelease } from './remote.ts';

function saved(name: string) {
  const db = new DatabaseSync(join(home, 'registry.sqlite'), { readOnly: true });
  try {
    const json = db.prepare('SELECT current FROM apps WHERE name = ?').get(name)?.current;
    if (typeof json !== 'string') {
      throw new Error('Missing release');
    }
    return json;
  } finally {
    db.close();
  }
}

async function main() {
  const [, , action, target, source] = process.argv;
  const name = appName(target);
  const bundle: unknown =
    source === 'remote'
      ? parseRelease(readFileSync(0)).bundle
      : JSON.parse(source === 'current' ? saved(name) : readFileSync(0, 'utf8'));
  validateBundle(bundle);
  if (action === 'materialize') {
    await materialize(name, bundle);
    return;
  }
  const policy = runtimePolicy(bundle, 600);
  const items = Object.entries(bundle.services ?? {}).map(([id, spec]) => ({
    name: id,
    runtime: spec.runtime,
    status: 'sleeping',
    pid: null,
    startedAt: null,
    restarts: 0,
    sha256: serviceDigest(name, id, spec),
    selfTest: spec.selfTest === true,
  }));
  process.stdout.write(
    JSON.stringify({
      mode: policy.mode,
      pinned: policy.pinned,
      idle: bundle.runtime?.idleTimeout,
      native: bundle.native === true,
      secrets: secretKeys(bundle),
      items,
      specs: bundle.services,
    }),
  );
}
main().catch((error: unknown) => {
  process.stderr.write(error instanceof Error ? error.message : 'Could not process deployment.');
  process.exitCode = 1;
});
