import type { ReadRefs } from '../domain/commands.ts';
import { CorruptStateError } from '../domain/errors.ts';
import { applyCommit } from '../domain/evolve.ts';
import type { StateLookup, StatePatch, StateView } from '../domain/state.ts';
import type { AccountState, Hold, TransferRecord } from '../domain/types.ts';
import type { CommitRecord, IdempotencyRecord } from './commit.ts';

/** Serializable form of a full ledger state (snapshot payload). */
export interface StateSnapshot {
  readonly lastSeq: number;
  readonly lastCommitSeq: number;
  readonly accounts: readonly AccountState[];
  readonly holds: readonly Hold[];
  readonly transfers: readonly TransferRecord[];
  readonly idempotency: readonly IdempotencyRecord[];
}

/**
 * Materialized ledger state (the balance projection plus hold/transfer/idempotency tables).
 * Entity values are immutable; this container owns the only mutable maps and is updated
 * exclusively through `applyRecord`, so a fold of the commit log reproduces it exactly.
 */
export class LedgerState implements StateLookup {
  private readonly accounts = new Map<string, AccountState>();
  private readonly holds = new Map<string, Hold>();
  private readonly transfers = new Map<string, TransferRecord>();
  private readonly idem = new Map<string, IdempotencyRecord>();
  private seq = 0;
  private commitSeq = 0;

  /** Restore from a snapshot (or start empty). */
  static from(snapshot?: StateSnapshot): LedgerState {
    const st = new LedgerState();
    if (!snapshot) return st;
    snapshot.accounts.forEach((a) => st.accounts.set(a.account.id, a));
    snapshot.holds.forEach((h) => st.holds.set(h.holdId, h));
    snapshot.transfers.forEach((t) => st.transfers.set(t.transferId, t));
    snapshot.idempotency.forEach((r) => st.idem.set(r.key, r));
    st.seq = snapshot.lastSeq;
    st.commitSeq = snapshot.lastCommitSeq;
    return st;
  }

  /** Fold a sequence of commit records into a fresh state (pure replay). */
  static replay(records: Iterable<CommitRecord>, from?: StateSnapshot): LedgerState {
    const st = LedgerState.from(from);
    for (const r of records) {
      if (r.commitSeq > st.commitSeq) st.applyRecord(r);
    }
    return st;
  }

  get lastSeq(): number {
    return this.seq;
  }

  get lastCommitSeq(): number {
    return this.commitSeq;
  }

  account(id: string): AccountState | undefined {
    return this.accounts.get(id);
  }

  hold(id: string): Hold | undefined {
    return this.holds.get(id);
  }

  transfer(id: string): TransferRecord | undefined {
    return this.transfers.get(id);
  }

  idempotency(key: string): IdempotencyRecord | undefined {
    return this.idem.get(key);
  }

  accountCount(): number {
    return this.accounts.size;
  }

  allAccounts(): readonly AccountState[] {
    return [...this.accounts.values()];
  }

  allHolds(): readonly Hold[] {
    return [...this.holds.values()];
  }

  allIdempotency(): readonly IdempotencyRecord[] {
    return [...this.idem.values()];
  }

  /** Copy out the entities named in `refs`. */
  view(refs: ReadRefs): StateView {
    const pick = <T>(ids: readonly string[], get: (id: string) => T | undefined): Map<string, T> =>
      new Map(ids.flatMap((id) => {
        const v = get(id);
        return v === undefined ? [] : [[id, v] as const];
      }));
    const view: StateView = {
      accounts: pick(refs.accounts, (id) => this.accounts.get(id)),
      holds: pick(refs.holds, (id) => this.holds.get(id)),
      transfers: pick(refs.transfers, (id) => this.transfers.get(id)),
    };
    const idem = refs.idempotencyKey === undefined ? undefined : this.idem.get(refs.idempotencyKey);
    return idem ? { ...view, idempotency: idem } : view;
  }

  /** Merge a precomputed patch (must have been computed against this state's current values). */
  applyPatch(patch: StatePatch): void {
    patch.accounts.forEach((v, k) => this.accounts.set(k, v));
    patch.holds.forEach((v, k) => this.holds.set(k, v));
    patch.transfers.forEach((v, k) => this.transfers.set(k, v));
  }

  /** Apply one commit record (in strict commit-sequence order). */
  applyRecord(r: CommitRecord, patch?: StatePatch): void {
    if (r.commitSeq !== this.commitSeq + 1) {
      throw new CorruptStateError(`commit gap: expected ${this.commitSeq + 1}, got ${r.commitSeq}`);
    }
    this.applyPatch(patch ?? applyCommit(this, r.events));
    this.idem.set(r.idempotencyKey, {
      key: r.idempotencyKey,
      requestHash: r.requestHash,
      result: r.result,
      commitSeq: r.commitSeq,
    });
    this.commitSeq = r.commitSeq;
    this.seq = r.firstSeq + r.events.length - 1;
  }

  /** Full serializable copy. */
  snapshot(): StateSnapshot {
    return {
      lastSeq: this.seq,
      lastCommitSeq: this.commitSeq,
      accounts: this.allAccounts(),
      holds: this.allHolds(),
      transfers: [...this.transfers.values()],
      idempotency: this.allIdempotency(),
    };
  }
}
