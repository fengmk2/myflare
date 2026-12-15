import { maxPackageBytes } from './limits.ts';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { appName, home, workerd, type Bundle } from './project.ts';

interface Migration {
  binding: string;
  name: string;
  sql: string;
}

export function collectMigrations(folder: string, config: Record<string, any>): Migration[] | undefined {
  const databases = config.d1_databases;
  if (!databases?.length) return;
  const root = realpathSync(folder);
  const migrations: Migration[] = [];
  let bytes = 0;
  const defaults = new Set<string>();
  for (const database of databases) {
    const { binding, migrations_dir: custom } = database;
    // The directory is a build input. Only the SQL files belong in a release.
    delete database.migrations_dir;
    const voidDB = (binding === 'DB' || databases.length === 1) && existsSync(join(root, 'db/migrations'));
    const directory = resolve(root, custom ?? (voidDB ? 'db/migrations' : 'migrations'));
    const path = relative(root, directory);
    if (path === '..' || path.startsWith('../')) throw new Error('Migration directory must be inside the project.');
    if (!existsSync(directory)) continue;
    if (realpathSync(directory) !== directory) throw new Error('Symlinks are not supported in migration directories.');
    const files = readdirSync(directory, { withFileTypes: true })
      .filter(file => file.name.endsWith('.sql'))
      .map(file => {
        if (!file.isFile()) throw new Error('Expected a regular migration file: ' + file.name);
        return file.name;
      }).sort();
    if (!files.length) continue;
    if (!custom && defaults.has(directory)) {
      throw new Error('Set migrations_dir for each D1 binding to disambiguate the migrations.');
    }
    if (!custom) defaults.add(directory);
    for (const name of files) {
      const file = join(directory, name);
      bytes += statSync(file).size;
      if (bytes > maxPackageBytes) throw new Error('D1 migrations exceed the 256 MiB deployment limit.');
      migrations.push({ binding, name, sql: readFileSync(file, 'utf8') });
    }
  }
  if (!migrations.length) return;
  validateMigrations(migrations, config);
  return migrations;
}

export function validateMigrations(migrations: unknown, config: Record<string, any>): void {
  if (migrations === undefined) return;
  if (!Array.isArray(migrations) || !Array.isArray(config.d1_databases)) throw new Error('Invalid D1 migrations.');
  const bindings = new Set(config.d1_databases.map(database => database.binding));
  const previous = new Map<string, string>();
  for (const file of migrations) {
    if (!file || typeof file.binding !== 'string' || !bindings.has(file.binding) ||
        typeof file.name !== 'string' || !/^[^/\\\0]+\.sql$/.test(file.name) ||
        typeof file.sql !== 'string' || file.sql.includes('\0')) {
      throw new Error('Invalid D1 migration file or binding.');
    }
    if (file.name <= (previous.get(file.binding) ?? '')) {
      throw new Error('Expected unique D1 migration files in filename order.');
    }
    previous.set(file.binding, file.name);
  }
}

// The pinned workerd accepts a whole SQLite script in prepare(). Keeping each
// file intact preserves trigger bodies, multiline SQL and quoted semicolons.
const runner = `
export default {
  async test(_controller, env) {
    for (const [binding, files] of plan) {
      const db = env[binding];
      await db.prepare('CREATE TABLE IF NOT EXISTS _myflare_migrations (name TEXT PRIMARY KEY, checksum TEXT NOT NULL)').run();
      const { results } = await db.prepare('SELECT name, checksum FROM _myflare_migrations ORDER BY rowid').all();
      const pending = [];
      for (const [index, file] of files.entries()) {
        const applied = results[index];
        if (applied) {
          if (file.name !== applied.name || file.checksum !== applied.checksum) {
            throw new Error('D1 migration history changed for ' + binding + ': ' + applied.name);
          }
          continue;
        }
        pending.push(db.prepare(file.sql));
        pending.push(db.prepare('INSERT INTO _myflare_migrations (name, checksum) VALUES (?, ?)').bind(file.name, file.checksum));
      }
      // An older release may declare only a prefix of this database's history.
      if (pending.length) await db.batch(pending);
    }
  }
};
`;

export async function applyMigrations(name: string, bundle: Bundle): Promise<void> {
  validateMigrations(bundle.migrations, bundle.config);
  if (!bundle.migrations?.length) return;
  const files = bundle.migrations.map(file => ({
    ...file, checksum: createHash('sha256').update(file.sql).digest('hex'),
  }));
  const plan = Object.entries(Object.groupBy(files, file => file.binding));
  const state = join(home, appName(name), 'state');
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const directory = mkdtempSync(join(state, '.migrate-'));
  try {
    const config = {
      name, main: 'index.js', no_bundle: true,
      compatibility_date: bundle.config.compatibility_date,
      d1_databases: bundle.config.d1_databases,
    };
    writeFileSync(join(directory, 'wrangler.json'), JSON.stringify(config));
    writeFileSync(join(directory, 'index.js'), 'const plan = ' + JSON.stringify(plan) + ';\n' + runner);
    // Run only the helper, with the app's D1 state and no TCP listener.
    await promisify(execFile)(workerd, [
      'test', '--experimental', 'wrangler.json', '--data-dir=' + state, '-s', 'http=unix:private.sock',
    ], { cwd: directory, env: { TZ: 'UTC' }, timeout: 60_000 });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
