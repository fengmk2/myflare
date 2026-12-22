import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'vite-plus/test';
import type { TestContext } from 'vite-plus/test';
import { bundle, collectServices, serviceDigest, validateServices } from '../src/project.ts';
import type { ServiceSpec } from '../src/service-manifest.ts';
import { DeploymentError, parseRelease } from '../src/remote.ts';
import { validateBundle } from '../src/runtime.ts';

const spec: ServiceSpec = {
  entry: 'services/relay.py',
  runtime: 'python',
  args: ['--host', '${MYFLARE_HOST}', '--port', '${MYFLARE_PORT}'],
  healthCheck: { path: '/api/status', expect: { online: true, version: 2 } },
  selfTest: true,
  source: Buffer.from('print("ready")\n').toString('base64'),
};
const config = {
  name: 'demo',
  main: 'worker/index.js',
  compatibility_date: '2026-01-01',
  no_bundle: true,
};
const worker = { config, source: 'export default {}' };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'service-manifest-'));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const write = (name: string, value: string | object) =>
    writeFileSync(join(root, name), typeof value === 'string' ? value : JSON.stringify(value));
  mkdirSync(join(root, 'services'));
  const { source, ...declaration } = spec;
  write('myflare.json', { services: { relay: declaration } });
  writeFileSync(join(root, declaration.entry), Buffer.from(source, 'base64'));
  return { root, write };
}

test('service approvals bind the app, name, script and settings independent of JSON field order', () => {
  const sha = serviceDigest('demo', 'relay', spec);
  assert.match(sha, /^[0-9a-f]{64}$/);
  assert.equal(
    sha,
    serviceDigest('demo', 'relay', {
      ...spec,
      python: '3.12',
      restart: 'always',
      healthCheck: { expect: { version: 2, online: true }, path: '/api/status' },
    }),
  );
  assert.notEqual(sha, serviceDigest('other', 'relay', spec));
  assert.notEqual(sha, serviceDigest('demo', 'other', spec));
  const edits: Array<Partial<ServiceSpec>> = [
    { args: ['--host', 'elsewhere'] },
    { restart: 'never' },
    { selfTest: false },
    { healthCheck: { path: '/api/status', expect: { online: false, version: 2 } } },
    { entry: 'services/other.py' },
    { source: Buffer.from('print("changed")').toString('base64') },
  ];
  for (const changed of edits) {
    assert.notEqual(sha, serviceDigest('demo', 'relay', { ...spec, ...changed }));
  }
});

test('bundle private Node and Python scripts beside a static or prebuilt Worker and parse over HTTPS', async (t) => {
  const { root, write } = fixture(t);
  mkdirSync(join(root, 'public'));
  write('public/index.html', 'welcome');
  const site = { ...config, main: undefined, assets: { directory: './public' } };
  write('wrangler.json', site);
  const built = await bundle(root);
  assert.deepEqual(built.bundle.services, { relay: spec });
  assert.deepEqual(Object.keys(built.bundle.assets ?? {}), ['index.html']);
  assert.ok(!('services' in built.bundle.config));
  const deployed = parseRelease(Buffer.from(JSON.stringify({ action: 'deploy', ...built })));
  assert.deepEqual(deployed.bundle.services, built.bundle.services);
  write('wrangler.json', { ...site, main: 'index.js' });
  write('index.js', worker.source);
  const js = { entry: 'services/side.mjs', runtime: 'node' };
  write('myflare.json', { services: { side: js } });
  write(js.entry, 'console.log("running");');
  const result = await bundle(root);
  assert.equal(result.bundle.services?.side.runtime, 'node');
  assert.deepEqual(Object.keys(result.bundle.modules ?? {}), ['public/index.html']);
  write('public/side.mjs', 'console.log("running");');
  await assert.rejects(bundle(root), /outside the public assets/);
});

test('runtime settings travel with the release independently of workerd and service approvals', async (t) => {
  const { root, write } = fixture(t);
  write('wrangler.json', { ...config, main: 'index.js' });
  write('index.js', worker.source);
  for (const runtime of [
    { mode: 'auto' },
    { mode: 'always', idleTimeout: 604_800 },
    { mode: 'ondemand', idleTimeout: 1 },
    { idleTimeout: 600 },
  ]) {
    write('myflare.json', { runtime });
    assert.equal(collectServices(root), undefined);
    const built = await bundle(root);
    assert.deepEqual(built.bundle.runtime, runtime);
    assert.ok(!('runtime' in built.bundle.config));
    const deployed = parseRelease(Buffer.from(JSON.stringify({ action: 'deploy', ...built })));
    assert.deepEqual(deployed.bundle.runtime, runtime);
    assert.equal(deployed.bundle.services, undefined);
  }
});

test('reject invalid runtime settings in local, restored and HTTPS packages', async (t) => {
  const { root, write } = fixture(t);
  write('wrangler.json', { ...config, main: 'index.js' });
  write('index.js', worker.source);
  for (const runtime of [
    null,
    'auto',
    [],
    { mode: 'on-demand' },
    { mode: null },
    { mode: 'auto', extra: true },
    ...[0, -1, 604_801, 1.1, '30', false, null].map((idleTimeout) => ({ idleTimeout })),
  ]) {
    write('myflare.json', { runtime });
    await assert.rejects(bundle(root), /runtime/);
    assert.throws(() => validateBundle({ ...worker, runtime }), /runtime/);
    assert.throws(() => validateBundle({ config: {}, source: 'native', native: true, runtime }), /runtime/);
    const body = Buffer.from(
      JSON.stringify({ action: 'deploy', name: config.name, bundle: { ...worker, runtime } }),
    );
    assert.throws(
      () => parseRelease(body),
      (e) => e instanceof DeploymentError && e.status === 400,
    );
  }
  write('myflare.json', { runtime: { mode: 'auto' }, extra: true });
  await assert.rejects(bundle(root), /myflare.json/);
});

test('read service declarations from the root of a Void project and preserve the JSONC overlay', async (t) => {
  const { root, write } = fixture(t);
  const output = '.cloudflare/output/v1';
  const dir = output + '/workers/default';
  mkdirSync(join(root, dir, 'bundle'), { recursive: true });
  write(output + '/config.json', {
    producer: { name: 'tests', version: '1.0.0' },
    buildContext: { isPreview: false, mode: 'production' },
  });
  write(dir + '/worker.config.json', {
    name: 'void-example',
    compatibilityDate: '2026-01-01',
    manifest: { type: 'complete', mainModule: 'index.js', modules: { 'index.js': { type: 'esm' } } },
  });
  write(dir + '/bundle/index.js', worker.source);
  write('myflare.jsonc', { vars: { MARKER: 'overlay' } });
  const { source, ...declaration } = spec;
  const runtime = { mode: 'ondemand', idleTimeout: 300 };
  write('myflare.json', { services: { relay: declaration }, runtime });
  const result = await bundle(root, undefined, true);
  assert.equal(result.bundle.services?.relay.source, source);
  assert.deepEqual(result.bundle.services, { relay: spec });
  assert.deepEqual(result.bundle.runtime, runtime);
  assert.equal(
    serviceDigest('demo', 'relay', result.bundle.services.relay),
    serviceDigest('demo', 'relay', spec),
  );
  assert.deepEqual(result.bundle.config.vars, { MARKER: 'overlay' });
});

test('reject ambiguous inputs, injection of inline source and links before service collection', async (t) => {
  const { root, write } = fixture(t);
  write('config.capnp', '');
  await assert.rejects(bundle(root), /Native workerd configs/);
  write('myflare.json', { services: { relay: spec } });
  assert.throws(() => collectServices(root), /Invalid local service/);
  write('myflare.json', 'invalid-private-argument');
  assert.throws(
    () => collectServices(root),
    (error: Error) => !error.message.includes('private-argument'),
  );
  write('myflare.json', { services: { app: { runtime: 'node', entry: 'services/test.js' } } });
  symlinkSync(join(root, spec.entry), join(root, 'services/test.js'));
  assert.throws(() => collectServices(root), /Symlinks/);
  rmSync(join(root, 'services'), { recursive: true });
  mkdirSync(join(root, 'outside'));
  write('outside/test.js', 'private');
  symlinkSync(join(root, 'outside'), join(root, 'services'));
  assert.throws(() => collectServices(root), /Symlinks/);
});

test('local and remote validation reject malformed services and invalid script encodings', () => {
  const invalid = [
    null,
    [],
    {},
    { constructor: spec },
    { '../path': spec },
    Object.fromEntries(Array.from({ length: 9 }, (_, i) => ['s' + i, spec])),
    ...[
      { runtime: 'shell' },
      { runtime: 'node' },
      { python: '3.9' },
      { command: 'echo' },
      { env: {} },
      { entry: 'public/relay.py' },
      { entry: 'services/../relay.py' },
      { args: ['${PRIVATE}'] },
      { args: ['a\0b'] },
      { args: ['x'.repeat(1025)] },
      { restart: 'sometimes' },
      { selfTest: '--run' },
      { healthCheck: { path: '//outside', expect: { ok: true } } },
      { healthCheck: { path: '/x', expect: {} } },
      { healthCheck: { path: '/x', expect: { ok: {} } } },
      { healthCheck: { path: '/x', expect: { ok: true }, method: 'POST' } },
      { source: '' },
      { source: 'AA==' },
      { source: '/w==' },
      { source: spec.source + '\n' },
      { source: 'A'.repeat(1_500_000) },
    ].map((edit) => ({ relay: { ...spec, ...edit } })),
  ];
  for (const services of invalid) {
    const release = { ...worker, services };
    assert.throws(() => validateBundle(release), /local service/i);
    const body = Buffer.from(JSON.stringify({ action: 'deploy', name: config.name, bundle: release }));
    assert.throws(
      () => parseRelease(body),
      (e) => e instanceof DeploymentError && e.status === 400,
    );
  }
  assert.throws(() => validateServices({ relay: spec }, { 'file.txt': spec.source }), /public assets/);
  assert.throws(
    () => validateBundle({ source: 'native', config: {}, native: true, services: { relay: spec } }),
    /native bundle/,
  );
});
