/** Row-returning SQL executor shared by the PGlite and node-postgres adapters. */
export interface SqlExecutor {
  query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<{ rows: R[]; affectedRows: number }>;
}

export type IsolationLevel = 'SERIALIZABLE' | 'REPEATABLE READ' | 'READ COMMITTED';

/** A database connection that can run transactions. */
export interface SqlDatabase extends SqlExecutor {
  readonly backend: 'pglite' | 'postgres';
  /** Run `fn` in a transaction at `isolation`; rolls back if `fn` throws. */
  transaction<T>(isolation: IsolationLevel, fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
  /** Execute a multi-statement script (DDL). */
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

/** SQLSTATE codes that mean "retry the transaction". */
export const RETRYABLE_SQLSTATES: ReadonlySet<string> = new Set(['40001', '40P01']);

/** Extract a SQLSTATE code from a driver error, if any. */
export function sqlState(err: unknown): string | undefined {
  if (err !== null && typeof err === 'object' && 'code' in err) {
    const code = (err as { code: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}
