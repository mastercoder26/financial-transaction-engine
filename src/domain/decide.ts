import type { Command, ReadRefs } from './commands.ts';
import { ValidationError } from './errors.ts';
import type { LedgerEvent, RejectionReason } from './events.ts';
import { applyCommit } from './evolve.ts';
import { assertBalanced, assertPositive } from './money.ts';
import { overlayLookup, type StateLookup } from './state.ts';
import { available, type AccountState, type Posting } from './types.ts';

/** Result of deciding a command against current state: the events to append. */
export interface Decision {
  readonly events: readonly LedgerEvent[];
  readonly rejected?: RejectionReason;
}

function requireAccount(lookup: StateLookup, id: string): AccountState {
  const st = lookup.account(id);
  if (!st) throw new ValidationError(`unknown account ${id}`);
  return st;
}

function requirePair(lookup: StateLookup, a: string, b: string): readonly [AccountState, AccountState] {
  if (a === b) throw new ValidationError(`source and destination must differ (${a})`);
  const sa = requireAccount(lookup, a);
  const sb = requireAccount(lookup, b);
  if (sa.account.currency !== sb.account.currency) {
    throw new ValidationError(`currency mismatch ${sa.account.currency} vs ${sb.account.currency}`);
  }
  return [sa, sb];
}

function reject(reference: string, reason: RejectionReason): Decision {
  return { events: [{ type: 'CommandRejected', reference, reason }], rejected: reason };
}

/** Two-leg posting: debit `from`, credit `to`. */
function twoLeg(from: AccountState, to: AccountState, amount: bigint): readonly Posting[] {
  const currency = from.account.currency;
  return [
    { accountId: from.account.id, amount, currency },
    { accountId: to.account.id, amount: -amount, currency },
  ];
}

/** True if applying `events` would leave any no-overdraft account with negative available funds. */
function wouldOverdraw(lookup: StateLookup, events: readonly LedgerEvent[]): boolean {
  const patch = applyCommit(lookup, events);
  const after = overlayLookup(lookup, patch);
  for (const id of patch.accounts.keys()) {
    const st = after.account(id);
    if (st && !st.account.allowNegative && available(st) < 0n) return true;
  }
  return false;
}

/** Entity ids that must be read for a command; hold/transfer-based commands need a first lookup. */
export function readRefs(cmd: Command, lookup: StateLookup): ReadRefs {
  switch (cmd.kind) {
    case 'transfer':
      return { accounts: [cmd.from, cmd.to], holds: [], transfers: [cmd.transferId] };
    case 'placeHold':
      return { accounts: [cmd.payer, cmd.payee], holds: [cmd.holdId], transfers: [] };
    case 'captureHold':
    case 'releaseHold': {
      const h = lookup.hold(cmd.holdId);
      return { accounts: h ? [h.payer, h.payee] : [], holds: [cmd.holdId], transfers: [] };
    }
    case 'refund': {
      const t = lookup.transfer(cmd.transferId);
      return { accounts: t ? [t.from, t.to] : [], holds: [], transfers: [cmd.transferId] };
    }
    case 'settle':
      return { accounts: cmd.positions.map((p) => p.accountId), holds: [], transfers: [] };
  }
}

function decideSettle(cmd: Extract<Command, { kind: 'settle' }>, lookup: StateLookup): Decision {
  const postings: Posting[] = cmd.positions
    .filter((p) => p.net !== 0n)
    .map((p) => {
      const st = requireAccount(lookup, p.accountId);
      return { accountId: p.accountId, amount: -p.net, currency: st.account.currency };
    });
  const netTotal = cmd.positions.reduce((s, p) => (p.net > 0n ? s + p.net : s), 0n);
  const settled: LedgerEvent = {
    type: 'Settled',
    cycleId: cmd.cycleId,
    grossTotal: cmd.grossTotal,
    netTotal,
    positions: cmd.positions,
  };
  if (postings.length === 0) return { events: [settled] };
  assertBalanced(postings);
  const events: LedgerEvent[] = [settled, { type: 'Posted', entryId: cmd.cycleId, cause: 'settlement', postings }];
  return wouldOverdraw(lookup, events) ? reject(cmd.cycleId, 'insufficient_funds') : { events };
}

/**
 * Pure decision function: validates the command against `lookup` and returns the events
 * to append. Business-rule failures produce a `CommandRejected` event; malformed commands throw.
 */
export function decide(cmd: Command, lookup: StateLookup): Decision {
  switch (cmd.kind) {
    case 'transfer': {
      assertPositive(cmd.amount, 'amount');
      const [from, to] = requirePair(lookup, cmd.from, cmd.to);
      if (lookup.transfer(cmd.transferId)) throw new ValidationError(`transfer ${cmd.transferId} already exists`);
      const events: LedgerEvent[] = [
        {
          type: 'TransferRequested',
          transferId: cmd.transferId,
          from: cmd.from,
          to: cmd.to,
          amount: cmd.amount,
          currency: from.account.currency,
        },
        { type: 'Posted', entryId: cmd.transferId, cause: 'transfer', postings: twoLeg(from, to, cmd.amount) },
      ];
      return wouldOverdraw(lookup, events) ? reject(cmd.transferId, 'insufficient_funds') : { events };
    }
    case 'placeHold': {
      assertPositive(cmd.amount, 'amount');
      const [payer] = requirePair(lookup, cmd.payer, cmd.payee);
      if (lookup.hold(cmd.holdId)) throw new ValidationError(`hold ${cmd.holdId} already exists`);
      const events: LedgerEvent[] = [
        {
          type: 'HoldPlaced',
          holdId: cmd.holdId,
          payer: cmd.payer,
          payee: cmd.payee,
          amount: cmd.amount,
          currency: payer.account.currency,
        },
      ];
      return wouldOverdraw(lookup, events) ? reject(cmd.holdId, 'insufficient_funds') : { events };
    }
    case 'captureHold': {
      assertPositive(cmd.amount, 'amount');
      const hold = lookup.hold(cmd.holdId);
      if (!hold) throw new ValidationError(`unknown hold ${cmd.holdId}`);
      if (hold.status !== 'open') return reject(cmd.holdId, 'hold_not_open');
      if (cmd.amount > hold.amount) return reject(cmd.holdId, 'capture_exceeds_hold');
      const [payer, payee] = requirePair(lookup, hold.payer, hold.payee);
      return {
        events: [
          { type: 'HoldCaptured', holdId: hold.holdId, amount: cmd.amount },
          { type: 'Posted', entryId: `${hold.holdId}:capture`, cause: 'capture', postings: twoLeg(payer, payee, cmd.amount) },
        ],
      };
    }
    case 'releaseHold': {
      const hold = lookup.hold(cmd.holdId);
      if (!hold) throw new ValidationError(`unknown hold ${cmd.holdId}`);
      if (hold.status !== 'open') return reject(cmd.holdId, 'hold_not_open');
      requireAccount(lookup, hold.payer);
      return { events: [{ type: 'HoldReleased', holdId: hold.holdId }] };
    }
    case 'refund': {
      assertPositive(cmd.amount, 'amount');
      const t = lookup.transfer(cmd.transferId);
      if (!t) throw new ValidationError(`unknown transfer ${cmd.transferId}`);
      if (t.refunded + cmd.amount > t.amount) return reject(cmd.refundId, 'refund_exceeds_transfer');
      const [origFrom, origTo] = requirePair(lookup, t.from, t.to);
      const events: LedgerEvent[] = [
        { type: 'Refunded', transferId: t.transferId, refundId: cmd.refundId, amount: cmd.amount },
        { type: 'Posted', entryId: cmd.refundId, cause: 'refund', postings: twoLeg(origTo, origFrom, cmd.amount) },
      ];
      return wouldOverdraw(lookup, events) ? reject(cmd.refundId, 'refund_insufficient_funds') : { events };
    }
    case 'settle':
      return decideSettle(cmd, lookup);
  }
}
