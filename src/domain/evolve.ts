import { CorruptStateError } from './errors.ts';
import type { LedgerEvent } from './events.ts';
import { assertBalanced } from './money.ts';
import type { StateLookup, StatePatch } from './state.ts';
import type { AccountState, Hold, TransferRecord } from './types.ts';

interface Draft {
  readonly accounts: Map<string, AccountState>;
  readonly holds: Map<string, Hold>;
  readonly transfers: Map<string, TransferRecord>;
}

function mustAccount(base: StateLookup, d: Draft, id: string): AccountState {
  const st = d.accounts.get(id) ?? base.account(id);
  if (!st) throw new CorruptStateError(`event references unknown account ${id}`);
  return st;
}

function mustHold(base: StateLookup, d: Draft, id: string): Hold {
  const h = d.holds.get(id) ?? base.hold(id);
  if (!h) throw new CorruptStateError(`event references unknown hold ${id}`);
  return h;
}

function mustTransfer(base: StateLookup, d: Draft, id: string): TransferRecord {
  const t = d.transfers.get(id) ?? base.transfer(id);
  if (!t) throw new CorruptStateError(`event references unknown transfer ${id}`);
  return t;
}

function releaseHeld(base: StateLookup, d: Draft, hold: Hold): void {
  const payer = mustAccount(base, d, hold.payer);
  d.accounts.set(payer.account.id, { ...payer, held: payer.held - hold.amount });
}

/** Apply one event into the draft (draft maps are local to `applyCommit`). */
function applyEvent(base: StateLookup, d: Draft, ev: LedgerEvent): void {
  switch (ev.type) {
    case 'AccountOpened': {
      if (d.accounts.has(ev.account.id) || base.account(ev.account.id)) {
        throw new CorruptStateError(`account ${ev.account.id} opened twice`);
      }
      d.accounts.set(ev.account.id, { account: ev.account, balance: 0n, held: 0n, version: 0 });
      return;
    }
    case 'TransferRequested': {
      if (d.transfers.has(ev.transferId) || base.transfer(ev.transferId)) {
        throw new CorruptStateError(`transfer ${ev.transferId} recorded twice`);
      }
      d.transfers.set(ev.transferId, {
        transferId: ev.transferId,
        from: ev.from,
        to: ev.to,
        amount: ev.amount,
        currency: ev.currency,
        refunded: 0n,
      });
      return;
    }
    case 'Posted': {
      assertBalanced(ev.postings);
      for (const p of ev.postings) {
        const st = mustAccount(base, d, p.accountId);
        if (st.account.currency !== p.currency) throw new CorruptStateError(`currency mismatch on ${p.accountId}`);
        d.accounts.set(p.accountId, { ...st, balance: st.balance + p.amount });
      }
      return;
    }
    case 'HoldPlaced': {
      if (d.holds.has(ev.holdId) || base.hold(ev.holdId)) throw new CorruptStateError(`hold ${ev.holdId} placed twice`);
      const payer = mustAccount(base, d, ev.payer);
      d.accounts.set(ev.payer, { ...payer, held: payer.held + ev.amount });
      d.holds.set(ev.holdId, {
        holdId: ev.holdId,
        payer: ev.payer,
        payee: ev.payee,
        amount: ev.amount,
        currency: ev.currency,
        status: 'open',
        captured: 0n,
      });
      return;
    }
    case 'HoldCaptured': {
      const hold = mustHold(base, d, ev.holdId);
      releaseHeld(base, d, hold);
      d.holds.set(hold.holdId, { ...hold, status: 'captured', captured: ev.amount });
      return;
    }
    case 'HoldReleased': {
      const hold = mustHold(base, d, ev.holdId);
      releaseHeld(base, d, hold);
      d.holds.set(hold.holdId, { ...hold, status: 'released' });
      return;
    }
    case 'Refunded': {
      const t = mustTransfer(base, d, ev.transferId);
      d.transfers.set(t.transferId, { ...t, refunded: t.refunded + ev.amount });
      return;
    }
    case 'CommandRejected':
    case 'Settled':
      return;
  }
}

/**
 * Fold the events of one commit into a patch. Every account changed by the commit gets
 * exactly one version increment, so replaying the log reproduces projection versions.
 */
export function applyCommit(base: StateLookup, events: readonly LedgerEvent[]): StatePatch {
  const draft: Draft = { accounts: new Map(), holds: new Map(), transfers: new Map() };
  for (const ev of events) applyEvent(base, draft, ev);
  const accounts = new Map<string, AccountState>();
  for (const [id, st] of draft.accounts) {
    const prev = base.account(id);
    accounts.set(id, { ...st, version: (prev?.version ?? 0) + 1 });
  }
  return { accounts, holds: draft.holds, transfers: draft.transfers };
}
