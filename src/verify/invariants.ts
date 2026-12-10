import { available } from '../domain/types.ts';
import type { CommitRecord } from '../state/commit.ts';
import { LedgerState, type StateSnapshot } from '../state/ledger-state.ts';
import { encodeJson } from '../state/codec.ts';

/** Per-currency sum of all account balances; double-entry requires every value to be 0. */
export function balanceTotals(snap: StateSnapshot): ReadonlyMap<string, bigint> {
  const out = new Map<string, bigint>();
  for (const a of snap.accounts) out.set(a.account.currency, (out.get(a.account.currency) ?? 0n) + a.balance);
  return out;
}

/** Sum of all balances is zero in every currency. */
export function zeroSum(snap: StateSnapshot): boolean {
  return [...balanceTotals(snap).values()].every((v) => v === 0n);
}

/** No account that forbids overdraft has negative available funds. */
export function noOverdraft(snap: StateSnapshot): boolean {
  return snap.accounts.every((a) => a.account.allowNegative || available(a) >= 0n);
}

/** Each account's `held` equals the sum of its open holds. */
export function holdsConsistent(snap: StateSnapshot): boolean {
  const openByPayer = new Map<string, bigint>();
  for (const h of snap.holds) {
    if (h.status === 'open') openByPayer.set(h.payer, (openByPayer.get(h.payer) ?? 0n) + h.amount);
  }
  return snap.accounts.every((a) => a.held === (openByPayer.get(a.account.id) ?? 0n));
}

/** No idempotency key appears in more than one commit (no double-apply). */
export function uniqueIdempotency(commits: readonly CommitRecord[]): boolean {
  return new Set(commits.map((c) => c.idempotencyKey)).size === commits.length;
}

/** Canonical text of the entity tables (accounts, holds, transfers), order-independent. */
export function canonicalEntities(snap: StateSnapshot): string {
  const byKey = <T>(xs: readonly T[], key: (x: T) => string): T[] => [...xs].sort((a, b) => key(a).localeCompare(key(b)));
  return encodeJson({
    accounts: byKey(snap.accounts, (a) => a.account.id),
    holds: byKey(snap.holds, (h) => h.holdId),
    transfers: byKey(snap.transfers, (t) => t.transferId),
  });
}

/** Two states have identical accounts (balance, held, version), holds and transfers. */
export function sameEntities(a: StateSnapshot, b: StateSnapshot): boolean {
  return canonicalEntities(a) === canonicalEntities(b);
}

/** Folding the commit log from scratch reproduces the projection exactly. */
export function replayMatches(commits: readonly CommitRecord[], projection: StateSnapshot): boolean {
  return sameEntities(LedgerState.replay(commits).snapshot(), projection);
}

/** Named results of the standard invariant suite. */
export interface InvariantResults {
  readonly zeroSum: boolean;
  readonly noOverdraft: boolean;
  readonly holdsConsistent: boolean;
  readonly uniqueIdempotency: boolean;
  readonly replayMatchesProjection: boolean;
}

/** Run every state invariant against a projection and its commit log. */
export function checkAll(projection: StateSnapshot, commits: readonly CommitRecord[]): InvariantResults {
  return {
    zeroSum: zeroSum(projection),
    noOverdraft: noOverdraft(projection),
    holdsConsistent: holdsConsistent(projection),
    uniqueIdempotency: uniqueIdempotency(commits),
    replayMatchesProjection: replayMatches(commits, projection),
  };
}
