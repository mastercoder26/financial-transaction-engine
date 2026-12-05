import type { IdempotencyRecord } from './commands.ts';
import type { AccountState, Hold, TransferRecord } from './types.ts';

/** Read-only access to ledger state used by `decide` and `evolve`. */
export interface StateLookup {
  account(id: string): AccountState | undefined;
  hold(id: string): Hold | undefined;
  transfer(id: string): TransferRecord | undefined;
}

/** New versions of every entity changed by one commit. */
export interface StatePatch {
  readonly accounts: ReadonlyMap<string, AccountState>;
  readonly holds: ReadonlyMap<string, Hold>;
  readonly transfers: ReadonlyMap<string, TransferRecord>;
}

/** Plain-object view of a subset of state, as returned by store reads. */
export interface StateView {
  readonly accounts: ReadonlyMap<string, AccountState>;
  readonly holds: ReadonlyMap<string, Hold>;
  readonly transfers: ReadonlyMap<string, TransferRecord>;
  /** Present when the read asked for an idempotency key that already has an outcome. */
  readonly idempotency?: IdempotencyRecord;
}

export const EMPTY_VIEW: StateView = { accounts: new Map(), holds: new Map(), transfers: new Map() };

/** Build a lookup over a view. */
export function viewLookup(view: StateView): StateLookup {
  return {
    account: (id) => view.accounts.get(id),
    hold: (id) => view.holds.get(id),
    transfer: (id) => view.transfers.get(id),
  };
}

/** Lookup that reads `patch` first, then falls back to `base`. */
export function overlayLookup(base: StateLookup, patch: StatePatch): StateLookup {
  return {
    account: (id) => patch.accounts.get(id) ?? base.account(id),
    hold: (id) => patch.holds.get(id) ?? base.hold(id),
    transfer: (id) => patch.transfers.get(id) ?? base.transfer(id),
  };
}

/** Lookup that records the version of every account it returns (the OCC read set). */
export function trackingLookup(base: StateLookup): { lookup: StateLookup; readSet: () => ReadonlyMap<string, number> } {
  const reads = new Map<string, number>();
  const lookup: StateLookup = {
    account: (id) => {
      const st = base.account(id);
      if (st) reads.set(id, st.version);
      return st;
    },
    hold: (id) => base.hold(id),
    transfer: (id) => base.transfer(id),
  };
  return { lookup, readSet: () => new Map(reads) };
}
