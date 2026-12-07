import { PgDatabase } from './sql/pg-db.ts';
import { PgliteDatabase } from './sql/pglite-db.ts';
import { SqlLedgerStore } from './sql/sql-store.ts';

/** PostgreSQL store: real server via `pg` when DATABASE_URL is set, otherwise in-process PGlite. */
export async function openSqlStore(env: NodeJS.ProcessEnv = process.env, pgliteDataDir?: string): Promise<SqlLedgerStore> {
  const url = env['DATABASE_URL'];
  const db = url ? await PgDatabase.connect(url) : await PgliteDatabase.create(pgliteDataDir);
  return SqlLedgerStore.open(db);
}
