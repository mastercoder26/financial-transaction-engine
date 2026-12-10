import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type { ReadRefs } from '../../domain/commands.ts';
import { ConcurrencyConflictError, IdempotencyConflictError } from '../../domain/errors.ts';
import { applyCommit } from '../../domain/evolve.ts';
import type { StateLookup, StatePatch, StateView } from '../../domain/state.ts';
import type { AccountState, Hold, TransferRecord } from '../../domain/types.ts';
import { InMemoryRedis } from '../../cache/memory-redis.ts';
import type { DistributedLock, Lease } from '../../cache/kv.ts';
import { resultFor, type CommitOutcome, type CommitRecord, type CommitRequest } from '../../state/commit.ts';
import type { LedgerState, StateSnapshot } from '../../state/ledger-state.ts';
import { lockOrder, type LedgerStore, type LockedSession } from '../store.ts';
import { NO_FAULTS, type CrashMode, type FaultInjector } from './faults.ts';
import { readAllCommits, recover, type RecoveryResult } from './recovery.ts';
import { cleanupTemp, ensureDir, segmentName, syncDir, writeSnapshot } from './segments.ts';
import { WalWriter, type WalItem, type WalStats } from './wal-writer.ts';

export interface WalStoreOptions {
  readonly dir: string;
  /** fsync each group-commit batch (default true). */
  readonly fsync?: boolean;
  /** Take a snapshot (and rotate the segment) every N events; 0 disables (default 10_000). */
  readonly snapshotEvery?: number;
  readonly faults?: FaultInjector;
  readonly crashMode?: CrashMode;
  /** Lock service for pessimistic mode (default: in-memory Redis-compatible lock). */
  readonly lock?: DistributedLock;
  readonly lockTtlMs?: number;
  readonly lockTimeoutMs?: number;
  /**
   * `durable` (default): reads see only fsynced commits and locks are held until the
   * commit is durable. `sequenced`: reads also see validated-but-not-yet-durable commits
   * and pessimistic locks are released as soon as the commit is sequenced (early lock
   * release). Clients are still acknowledged only after durability; a dependent commit
   * is always later in the log, so a crash can never keep it while losing its parent.
   */
  readonly visibility?: Visibility;
}

export type Visibility = 'durable' | 'sequenced';

interface Tagged<T> {
  readonly value: T;
  readonly commitSeq: number;
}

/** Drop overlay entries written by `commitSeq` (later commits may have overwritten them). */
function clearOverlay<T>(overlay: Map<string, Tagged<T>>, written: ReadonlyMap<string, T>, commitSeq: number): void {
  for (const id of written.keys()) {
    if (overlay.get(id)?.commitSeq === commitSeq) overlay.delete(id);
  }
}

interface PendingIdem {
  readonly record: CommitRecord;
  readonly durable: Promise<void>;
}

/**
 * From-scratch storage engine: write-ahead commit log with group commit, an in-memory
 * projection of committed state, periodic snapshots and crash recovery by replay.
 *
 * Commits are validated (idempotency + OCC versions) against the *latest sequenced*
 * state (committed + not-yet-durable overlay) and applied to the committed projection
 * only after their WAL batch is durable. Reads see committed state only.
 */
export class WalLedgerStore implements LedgerStore {
  readonly backend = 'wal-file';
  private readonly pendingAccounts = new Map<string, Tagged<AccountState>>();
  private readonly pendingHolds = new Map<string, Tagged<Hold>>();
  private readonly pendingTransfers = new Map<string, Tagged<TransferRecord>>();
  private readonly pendingIdem = new Map<string, PendingIdem>();
  private nextCommitSeq: number;
  private nextSeq: number;
  private lastSnapshotSeq: number;
  private writer!: WalWriter<StatePatch>;
  private readonly latest: StateLookup;

  private constructor(
    private readonly opts: Required<Omit<WalStoreOptions, 'lock'>> & { readonly lock: DistributedLock },
    private readonly committed: LedgerState,
    readonly recovery: RecoveryResult,
  ) {
    this.nextCommitSeq = committed.lastCommitSeq + 1;
    this.nextSeq = committed.lastSeq + 1;
    this.lastSnapshotSeq = committed.lastSeq;
    this.latest = {
      account: (id) => this.pendingAccounts.get(id)?.value ?? committed.account(id),
      hold: (id) => this.pendingHolds.get(id)?.value ?? committed.hold(id),
      transfer: (id) => this.pendingTransfers.get(id)?.value ?? committed.transfer(id),
    };
  }

  /** Open (creating or recovering) a store in `opts.dir`. */
  static async open(options: WalStoreOptions): Promise<WalLedgerStore> {
    const opts = {
      dir: options.dir,
      fsync: options.fsync ?? true,
      snapshotEvery: options.snapshotEvery ?? 10_000,
      faults: options.faults ?? NO_FAULTS,
      crashMode: options.crashMode ?? 'process',
      lock: options.lock ?? new InMemoryRedis(),
      lockTtlMs: options.lockTtlMs ?? 30_000,
      lockTimeoutMs: options.lockTimeoutMs ?? 30_000,
      visibility: options.visibility ?? 'durable',
    };
    await ensureDir(opts.dir);
    await cleanupTemp(opts.dir);
    const rec = await recover(opts.dir, { useSnapshot: true, repair: true });
    const store = new WalLedgerStore(opts, rec.state, rec);
    const seg = rec.lastSegment ?? { start: rec.state.lastCommitSeq + 1, path: join(opts.dir, segmentName(rec.state.lastCommitSeq + 1)) };
    const fh = await open(seg.path, rec.lastSegment ? 'r+' : 'w');
    if (!rec.lastSegment && opts.fsync) await syncDir(opts.dir);
    store.writer = new WalWriter<StatePatch>(fh, rec.lastSegmentBytes, {
      fsync: opts.fsync,
      faults: opts.faults,
      crashMode: opts.crashMode,
      onDurable: (items) => store.applyDurable(items),
      afterBatch: () => store.maybeSnapshot(),
    });
    return store;
  }

  /** Group-commit counters. */
  get walStats(): WalStats {
    return this.writer.counters;
  }

  /** Committed in-memory state (read-only use). */
  get state(): LedgerState {
    return this.committed;
  }

  private ensureAlive(): void {
    const dead = this.writer.dead;
    if (dead) throw dead;
  }

  async read(refs: ReadRefs): Promise<StateView> {
    this.ensureAlive();
    if (this.opts.visibility === 'durable') return this.committed.view(refs);
    const pending = refs.idempotencyKey === undefined ? undefined : this.pendingIdem.get(refs.idempotencyKey);
    if (pending) await pending.durable;
    return this.latestView(refs);
  }

  /** View over committed state plus the not-yet-durable overlay. */
  private latestView(refs: ReadRefs): StateView {
    const pick = <T>(ids: readonly string[], get: (id: string) => T | undefined): Map<string, T> =>
      new Map(ids.flatMap((id) => {
        const v = get(id);
        return v === undefined ? [] : [[id, v] as const];
      }));
    const view: StateView = {
      accounts: pick(refs.accounts, (id) => this.latest.account(id)),
      holds: pick(refs.holds, (id) => this.latest.hold(id)),
      transfers: pick(refs.transfers, (id) => this.latest.transfer(id)),
    };
    const idem = refs.idempotencyKey === undefined ? undefined : this.committed.idempotency(refs.idempotencyKey);
    return idem ? { ...view, idempotency: idem } : view;
  }

  async commit(req: CommitRequest): Promise<CommitOutcome> {
    this.ensureAlive();
    const dup = await this.findDuplicate(req);
    if (dup) return dup;
    const { result, durable } = this.sequence(req);
    await durable;
    return { result, duplicate: false };
  }

  /**
   * Validate (OCC versions) and sequence a commit: assign sequence numbers, publish its
   * effects to the overlay and queue it for group commit. Synchronous, so validation and
   * sequencing are atomic with respect to other commits.
   */
  private sequence(req: CommitRequest): { readonly result: CommitRecord['result']; readonly durable: Promise<void> } {
    for (const [id, version] of req.readSet) {
      const cur = this.latest.account(id);
      if (!cur || cur.version !== version) throw new ConcurrencyConflictError(id, version, cur?.version ?? -1);
    }
    const patch = applyCommit(this.latest, req.events);
    const commitSeq = this.nextCommitSeq;
    const firstSeq = this.nextSeq;
    const record: CommitRecord = {
      commitSeq,
      firstSeq,
      idempotencyKey: req.idempotencyKey,
      requestHash: req.requestHash,
      result: resultFor(req, firstSeq),
      events: req.events,
    };
    this.nextCommitSeq += 1;
    this.nextSeq += req.events.length;
    patch.accounts.forEach((value, id) => this.pendingAccounts.set(id, { value, commitSeq }));
    patch.holds.forEach((value, id) => this.pendingHolds.set(id, { value, commitSeq }));
    patch.transfers.forEach((value, id) => this.pendingTransfers.set(id, { value, commitSeq }));
    const durable = this.writer.append(record, patch);
    // Observe rejections immediately; callers still await (and see) the failure.
    durable.catch(() => undefined);
    this.pendingIdem.set(req.idempotencyKey, { record, durable });
    return { result: record.result, durable };
  }

  private async findDuplicate(req: CommitRequest): Promise<CommitOutcome | undefined> {
    const pending = this.pendingIdem.get(req.idempotencyKey);
    if (pending) {
      await pending.durable;
      return this.asDuplicate(req, pending.record.requestHash, pending.record.result);
    }
    const done = this.committed.idempotency(req.idempotencyKey);
    return done ? this.asDuplicate(req, done.requestHash, done.result) : undefined;
  }

  private asDuplicate(req: CommitRequest, storedHash: string, result: CommitRecord['result']): CommitOutcome {
    if (storedHash !== req.requestHash) throw new IdempotencyConflictError(req.idempotencyKey);
    return { result, duplicate: true };
  }

  async withLocks<T>(accountIds: readonly string[], fn: (session: LockedSession) => Promise<T>): Promise<T> {
    this.ensureAlive();
    const early = this.opts.visibility === 'sequenced';
    const leases: Lease[] = [];
    const awaitingDurability: Promise<void>[] = [];
    const commitEarly = async (req: CommitRequest): Promise<CommitOutcome> => {
      this.ensureAlive();
      const dup = await this.findDuplicate(req);
      if (dup) return dup;
      const { result, durable } = this.sequence(req);
      awaitingDurability.push(durable);
      return { result, duplicate: false };
    };
    let out: T;
    try {
      for (const id of lockOrder(accountIds)) {
        leases.push(await this.opts.lock.acquire(`acct:${id}`, this.opts.lockTtlMs, this.opts.lockTimeoutMs));
      }
      out = await fn({ read: (refs) => this.read(refs), commit: early ? commitEarly : (req) => this.commit(req) });
    } finally {
      await Promise.all(leases.reverse().map((l) => this.opts.lock.release(l)));
    }
    await Promise.all(awaitingDurability);
    return out;
  }

  /** Apply durable records to the committed projection, in commit order. */
  private applyDurable(items: readonly WalItem<StatePatch>[]): void {
    for (const { record, meta } of items) {
      this.opts.faults.hit('midApply');
      this.committed.applyRecord(record, meta);
      clearOverlay(this.pendingAccounts, meta.accounts, record.commitSeq);
      clearOverlay(this.pendingHolds, meta.holds, record.commitSeq);
      clearOverlay(this.pendingTransfers, meta.transfers, record.commitSeq);
      this.pendingIdem.delete(record.idempotencyKey);
    }
  }

  /** Snapshot + segment rotation once `snapshotEvery` events accumulated since the last one. */
  private async maybeSnapshot(): Promise<void> {
    const every = this.opts.snapshotEvery;
    if (every <= 0 || this.committed.lastSeq - this.lastSnapshotSeq < every) return;
    const snap = this.committed.snapshot();
    await writeSnapshot(this.opts.dir, snap, this.opts.faults, this.opts.fsync);
    this.lastSnapshotSeq = snap.lastSeq;
    const path = join(this.opts.dir, segmentName(snap.lastCommitSeq + 1));
    const fh: FileHandle = await open(path, 'w');
    if (this.opts.fsync) await syncDir(this.opts.dir);
    await this.writer.switchFile(fh);
  }

  async readCommits(): Promise<readonly CommitRecord[]> {
    return readAllCommits(this.opts.dir);
  }

  async projection(): Promise<StateSnapshot> {
    return this.committed.snapshot();
  }

  async close(): Promise<void> {
    await this.writer.close();
  }
}
