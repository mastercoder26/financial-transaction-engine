import type { IsolationLevel, SqlDatabase, SqlExecutor } from './executor.ts';

interface PgClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
  release(): void;
}

interface PgPool {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
  connect(): Promise<PgClient>;
  end(): Promise<void>;
}

function wrap(c: Pick<PgClient, 'query'>): SqlExecutor {
  return {
    async query<R>(sql: string, params: readonly unknown[] = []) {
      const res = await c.query(sql, [...params]);
      return { rows: res.rows as R[], affectedRows: res.rowCount ?? 0 };
    },
  };
}

/** Real PostgreSQL server via node-postgres (`pg`), loaded lazily; only used when DATABASE_URL is set. */
export class PgDatabase implements SqlDatabase {
  readonly backend = 'postgres' as const;
  private constructor(private readonly pool: PgPool) {}

  static async connect(connectionString: string, maxConnections = 32): Promise<PgDatabase> {
    const mod = await import('pg');
    const pg = mod.default;
    pg.types.setTypeParser(20, (v: string) => BigInt(v));
    const pool = new pg.Pool({ connectionString, max: maxConnections }) as unknown as PgPool;
    return new PgDatabase(pool);
  }

  query<R = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
    return wrap(this.pool).query<R>(sql, params);
  }

  async transaction<T>(isolation: IsolationLevel, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
      const out = await fn(wrap(client));
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async exec(sql: string): Promise<void> {
    await this.pool.query(sql);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
