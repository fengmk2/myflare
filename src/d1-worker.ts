import type { D1Database } from '@cloudflare/workers-types';

interface Step {
  name: string;
  sql: string;
  checksum: string;
}
declare const plan: Array<[string, Array<Step>]>;

export default {
  async test(_controller: unknown, env: Record<string, D1Database>) {
    for (const [binding, files] of plan) {
      const db = env[binding];
      await db
        .prepare(
          'CREATE TABLE IF NOT EXISTS _myflare_migrations (name TEXT PRIMARY KEY, checksum TEXT NOT NULL)',
        )
        .run();
      const { results } = await db
        .prepare('SELECT name, checksum FROM _myflare_migrations ORDER BY rowid')
        .all<{ name: string; checksum: string }>();
      const pending = [];
      for (const [index, file] of files.entries()) {
        const applied = results[index];
        if (applied) {
          if (file.name !== applied.name || file.checksum !== applied.checksum) {
            throw new Error('D1 migration history changed for ' + binding + ': ' + applied.name);
          }
          continue;
        }
        pending.push(
          db.prepare(file.sql),
          db
            .prepare('INSERT INTO _myflare_migrations (name, checksum) VALUES (?, ?)')
            .bind(file.name, file.checksum),
        );
      }
      // An older release may declare only a prefix of this database's history.
      if (pending.length) {
        await db.batch(pending);
      }
    }
  },
};
