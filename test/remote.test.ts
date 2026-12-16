import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { test } from 'vite-plus/test';
import { bundle } from '../src/project.ts';
import { checkTarget, DeploymentError, parseRelease } from '../src/remote.ts';

const config = { name: 'hello', main: 'worker/index.js', no_bundle: true, compatibility_date: '2026-01-01' };
const worker = { config, source: 'export default {fetch(){return new Response("hello")}}' };
const app = { action: 'deploy', name: 'hello', bundle: worker };
const json = (data: unknown) => Buffer.from(JSON.stringify(data));
const status = (code: number) => (error: unknown) =>
  error instanceof DeploymentError && error.status === code;

test('accept Wrangler, prebuilt, static and migrated D1 releases with a digest over the original bytes', async () => {
  const counter = await bundle(resolve('examples/counter'));
  const body = Buffer.from(JSON.stringify({ action: 'deploy', ...counter }, null, 2) + '\n');
  const result = parseRelease(body);
  assert.equal(result.sha256, createHash('sha256').update(body).digest('hex'));
  assert.equal(result.name, 'counter');
  assert.equal(result.bundle.source, counter.bundle.source);
  assert.equal(parseRelease(json({ ...app, host: 'App.example.com' })).host, 'app.example.com');
  const files = { 'index.html': Buffer.from('hello').toString('base64') };
  const site = parseRelease(
    json({
      ...app,
      bundle: {
        source: '',
        assets: files,
        config: { ...config, main: undefined, assets: { directory: './public' } },
      },
    }),
  );
  assert.deepEqual(site.bundle.assets, files);
  const migrations = [{ name: '001.sql', binding: 'DB', sql: 'CREATE TABLE demo (id INT)' }];
  const migrated = parseRelease(
    json({
      ...app,
      bundle: {
        ...worker,
        config: { ...config, d1_databases: [{ binding: 'DB' }] },
        migrations,
      },
    }),
  );
  assert.deepEqual(migrated.bundle.migrations, migrations);
});

test('HTTP accepts deploy packages only and rejects native configs, bad paths and mismatched bindings', () => {
  const invalid = [
    {},
    null,
    { ...app, action: 'delete' },
    { ...app, action: 'rollback' },
    { ...app, port: 8787 },
    { ...app, name: 'another' },
    { ...app, host: 'https://example.com' },
    { ...app, host: null },
    { ...app, bundle: { ...worker, native: true } },
    { ...app, bundle: { ...worker, modules: { '../example.txt': 'YQ==' } } },
    { ...app, bundle: { ...worker, modules: { 'foo.txt': 'invalid' } } },
    { ...app, bundle: { ...worker, assets: {} } },
    { ...app, bundle: { ...worker, migrations: [{ binding: 'DB', name: '01.sql', sql: 'SELECT 1' }] } },
    ...[
      { main: '../index.js' },
      { main: 'index.js' },
      { no_bundle: false },
      { assets: { directory: '../' } },
      { rules: [] },
      { name: 'other' },
    ].map((fields) => ({ ...app, bundle: { ...worker, config: { ...config, ...fields } } })),
  ];
  for (const item of invalid) {
    assert.throws(() => parseRelease(json(item)), status(400));
  }
  assert.throws(() => parseRelease(Buffer.from('{ "private"')), status(400));
});

test('create and update preconditions preserve the existing app route', () => {
  checkTarget('create', 'demo.test', undefined);
  checkTarget('update', undefined, 'demo.test');
  checkTarget('update', 'demo.test', 'demo.test');
  assert.throws(() => checkTarget('update', undefined, undefined), status(409));
  assert.throws(() => checkTarget('create', undefined, 'demo.test'), status(409));
  assert.throws(() => checkTarget('update', 'another.test', 'demo.test'), status(409));
});
