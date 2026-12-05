import type { ReadRefs } from '../domain/commands.ts';
import type { StateView } from '../domain/state.ts';
import type { CommitOutcome, CommitRecord, CommitRequest } from '../state/commit.ts';
import type { StateSnapshot } from '../state/ledger-state.ts';

/** Operations available inside a pessimistic (locked) section. */
export interface LockedSession {
  read(refs: ReadRefs): Promise<StateView>;
  commit(req: CommitRequest): Promise<CommitOutcome>;
}

/**
 * Repository interface every storage backend implements. The commit log (events grouped
 * into commits) is the system of record; account/hold/transfer tables are projections.
 */
export interface LedgerStore {
  /** Backend identifier recorded in benchmark output, e.g. `wal-file`, `pglite`, `postgres`. */
  readonly backend: string;
  /** Snapshot-consistent read of committed state (no locks). */
  read(refs: ReadRefs): Promise<StateView>;
  /**
   * Atomically: dedupe by idempotency key, validate every (account, version) in
   * `req.readSet` (OCC), append the events, update projections. Throws
   * `ConcurrencyConflictError` when validation fails.
   */
  commit(req: CommitRequest): Promise<CommitOutcome>;
  /** Run `fn` holding exclusive locks on `accountIds`, acquired in sorted order (deadlock-free). */
  withLocks<T>(accountIds: readonly string[], fn: (session: LockedSession) => Promise<T>): Promise<T>;
  /** Full commit log in order (used for replay checks). */
  readCommits(): Promise<readonly CommitRecord[]>;
  /** Full materialized projection (used for invariant checks). */
  projection(): Promise<StateSnapshot>;
  close(): Promise<void>;
}

/** Sorted, de-duplicated lock order. Every backend acquires account locks in this order. */
export function lockOrder(ids: readonly string[]): readonly string[] {
  return [...new Set(ids)].sort();
}
