import { PGlite } from '@electric-sql/pglite';
import type { IsolationLevel, SqlDatabase, SqlExecutor } from './executor.ts';

/**
 * PGlite executes in-process and settles its promises from microtasks, so a busy set of
 * async clients can starve timers (e.g. OCC backoff sleeps) indefinitely. Yielding one
 * macrotask per transaction emulates the fairness a network round trip would provide.
 */
const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function wrap(q: Pick<PGlite, 'query'>): SqlExecutor {
  return {
    async query<R>(sql: string, params: readonly unknown[] = []) {
      const res = await q.query<R>(sql, [...params]);
      return { rows: res.rows, affectedRows: res.affectedRows ?? 0 };
    },
  };
}

/**
 * PostgreSQL compiled to WASM, running in-process. PGlite has a single backend
 * connection, so transactions are executed one at a time (serialized by PGlite's
 * internal mutex); row locks and SERIALIZABLE are honoured but never contend.
 */
export class PgliteDatabase implements SqlDatabase {
  readonly backend = 'pglite' as const;
  private constructor(private readonly db: PGlite) {}

  /** `dataDir` undefined = in-memory; a path = persisted via the Node filesystem. */
  static async create(dataDir?: string): Promise<PgliteDatabase> {
    const db = dataDir ? await PGlite.create(dataDir) : await PGlite.create();
    return new PgliteDatabase(db);
  }

  query<R = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
    return wrap(this.db).query<R>(sql, params);
  }

  async transaction<T>(isolation: IsolationLevel, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    await yieldToEventLoop();
    return this.db.transaction(async (tx) => {
      await tx.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
      return fn(wrap(tx));
    });
  }

  async exec(sql: string): Promise<void> {
    await this.db.exec(sql);
  }

  async close(): Promise<void> {
    await this.db.close();
  }
}
