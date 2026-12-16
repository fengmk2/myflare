import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, test } from 'vite-plus/test';
import type { Bundle } from '../src/project.ts';

const root = mkdtempSync(join(tmpdir(), 'myflare-d1-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const previous = process.env.MYFLARE_HOME;
process.env.MYFLARE_HOME = join(root, 'home');
const { applyMigrations, collectMigrations, validateMigrations } = await import('../src/migrations.ts');
const { home } = await import('../src/project.ts');
const { start, stop } = await import('../src/runtime.ts');
assert.equal(home, process.env.MYFLARE_HOME);
if (previous === undefined) {
  delete process.env.MYFLARE_HOME;
} else {
  process.env.MYFLARE_HOME = previous;
}

test('collects SQL in filename order and keeps each binding scoped to its directory', () => {
  const folder = join(root, 'wrangler');
  mkdirSync(join(folder, 'migrations'), { recursive: true });
  mkdirSync(join(folder, 'other'));
  writeFileSync(join(folder, 'migrations/02.sql'), 'SELECT 2');
  writeFileSync(join(folder, 'migrations/01.sql'), 'SELECT 1');
  writeFileSync(join(folder, 'other/03.sql'), 'SELECT 3');
  const config = { d1_databases: [{ binding: 'DB' }, { binding: 'OTHER', migrations_dir: 'other' }] };
  const files = collectMigrations(folder, config)!;
  assert.deepEqual(files, [
    { binding: 'DB', name: '01.sql', sql: 'SELECT 1' },
    { binding: 'DB', name: '02.sql', sql: 'SELECT 2' },
    { binding: 'OTHER', name: '03.sql', sql: 'SELECT 3' },
  ]);
  assert.equal(config.d1_databases[1].migrations_dir, undefined);
  assert.equal(collectMigrations(folder, {}), undefined);
  assert.throws(() => validateMigrations([files[0], files[0]], config), /unique/);
  assert.throws(() => validateMigrations([{ ...files[0], binding: 'MISSING' }], config), /Invalid/);
  assert.throws(() => validateMigrations([{ ...files[0], name: '../outside.sql' }], config), /Invalid/);
  assert.throws(() => collectMigrations(folder, config), /migrations_dir/);
  assert.throws(
    () =>
      collectMigrations(folder, {
        d1_databases: [{ binding: 'DB', migrations_dir: '../' }],
      }),
    /inside the project/,
  );
  symlinkSync(join(folder, 'other/03.sql'), join(folder, 'migrations/03.sql'));
  assert.throws(() => collectMigrations(folder, { d1_databases: [{ binding: 'DB' }] }), /regular/);
});

test(
  'Void D1 migrations survive restarts, check history and roll back a failed batch',
  { timeout: 30_000 },
  async () => {
    const folder = join(root, 'void');
    const dir = join(folder, 'db/migrations');
    mkdirSync(join(dir, 'meta'), { recursive: true });
    writeFileSync(join(dir, 'meta/_journal.json'), '{}');
    writeFileSync(
      join(dir, '001.sql'),
      `
    CREATE TABLE notes (
      id INTEGER PRIMARY KEY,
      body TEXT NOT NULL
    );--> statement-breakpoint
    INSERT INTO notes (body) VALUES ('one; two');
  `,
    );
    const config = {
      main: 'worker/index.js',
      no_bundle: true,
      compatibility_date: '2026-03-24',
      d1_databases: [{ binding: 'DB', database_id: 'local-db' }],
    };
    const source = `export default {
    async fetch(request, env) {
      const { results } = await env.DB.prepare('SELECT body FROM notes ORDER BY id').all();
      return Response.json(results.map(row => row.body));
    }
  };`;
    const release = (): Bundle => ({ config, source, migrations: collectMigrations(folder, config) });
    async function query(name: string, bundle: Bundle = { config, source }) {
      const { child, port } = await start(name, bundle);
      try {
        const response = await fetch('http://127.0.0.1:' + port);
        assert.equal(response.status, 200);
        const rows: unknown = await response.json();
        return rows;
      } finally {
        await stop(child);
      }
    }

    const original = release();
    assert.deepEqual(await query('demo', original), ['one; two']);
    assert.deepEqual(await query('demo', original), ['one; two']);
    writeFileSync(join(dir, '002.sql'), "INSERT INTO notes (body) VALUES ('three');");
    writeFileSync(join(dir, '003.sql'), 'CREATE TABLE example (x INT); INSERT INTO missing VALUES (1);');
    await assert.rejects(applyMigrations('demo', release()), /no such table: missing/);
    assert.deepEqual(await query('demo'), ['one; two']);
    writeFileSync(join(dir, '003.sql'), 'CREATE TABLE example (x INT);');
    await applyMigrations('demo', release());
    await applyMigrations('demo', original);
    assert.deepEqual(await query('demo'), ['one; two', 'three']);
    writeFileSync(join(dir, '002.sql'), "INSERT INTO notes (body) VALUES ('changed');");
    await assert.rejects(applyMigrations('demo', release()), /history changed.*002\.sql/);
    assert.deepEqual(await query('different-app', original), ['one; two']);
    assert.deepEqual(
      readdirSync(join(home, 'demo/state')).filter((file) => file.startsWith('.migrate-')),
      [],
    );
  },
);
