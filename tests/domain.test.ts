import { describe, expect, it } from 'vitest';
import { decide } from '../src/domain/decide.ts';
import { UnbalancedEntryError, ValidationError } from '../src/domain/errors.ts';
import { applyCommit } from '../src/domain/evolve.ts';
import { assertBalanced, parseMinor } from '../src/domain/money.ts';
import { overlayLookup, viewLookup, type StateLookup } from '../src/domain/state.ts';
import type { AccountState, Posting } from '../src/domain/types.ts';
import { available, funds } from '../src/domain/types.ts';
import { CASH, wallet } from './helpers.ts';

const st = (a: AccountState['account'], balance: bigint, held = 0n, version = 1): AccountState => ({ account: a, balance, held, version });

function lookupOf(...accounts: AccountState[]): StateLookup {
  return viewLookup({ accounts: new Map(accounts.map((a) => [a.account.id, a])), holds: new Map(), transfers: new Map() });
}

describe('double-entry postings', () => {
  it('accepts balanced multi-leg entries and rejects unbalanced ones', () => {
    const ok: Posting[] = [
      { accountId: 'a', amount: 100n, currency: 'USD' },
      { accountId: 'b', amount: -60n, currency: 'USD' },
      { accountId: 'c', amount: -40n, currency: 'USD' },
    ];
    expect(() => assertBalanced(ok)).not.toThrow();
    expect(() => assertBalanced([{ accountId: 'a', amount: 1n, currency: 'USD' }])).toThrow(UnbalancedEntryError);
    expect(() => assertBalanced([...ok.slice(0, 2)])).toThrow(UnbalancedEntryError);
    expect(() => assertBalanced([{ accountId: 'a', amount: 0n, currency: 'USD' }, { accountId: 'b', amount: 0n, currency: 'USD' }])).toThrow(UnbalancedEntryError);
  });

  it('requires zero sum per currency, not just overall', () => {
    const mixed: Posting[] = [
      { accountId: 'a', amount: 100n, currency: 'USD' },
      { accountId: 'b', amount: -100n, currency: 'EUR' },
    ];
    expect(() => assertBalanced(mixed)).toThrow(/USD/);
  });

  it('parses integer minor units only (no floats)', () => {
    expect(parseMinor('12345')).toBe(12345n);
    expect(() => parseMinor('12.34')).toThrow(ValidationError);
  });

  it('transfer produces a balanced Posted entry and keeps total balance at zero', () => {
    const a = st(wallet('a'), -1000n);
    const b = st(wallet('b'), 0n);
    const cash = st(CASH, 1000n);
    const lookup = lookupOf(a, b, cash);
    const d = decide({ kind: 'transfer', idempotencyKey: 'k', transferId: 't1', from: 'a', to: 'b', amount: 250n }, lookup);
    expect(d.rejected).toBeUndefined();
    const posted = d.events.find((e) => e.type === 'Posted');
    expect(posted?.type === 'Posted' && posted.postings.reduce((s, p) => s + p.amount, 0n)).toBe(0n);
    const after = overlayLookup(lookup, applyCommit(lookup, d.events));
    expect(funds(after.account('a')!)).toBe(750n);
    expect(funds(after.account('b')!)).toBe(250n);
    const total = ['a', 'b', 'cash'].reduce((s, id) => s + after.account(id)!.balance, 0n);
    expect(total).toBe(0n);
    expect(after.account('a')!.version).toBe(2);
    expect(after.account('cash')!.version).toBe(1);
  });

  it('rejects overdrafts as a recorded event rather than throwing', () => {
    const lookup = lookupOf(st(wallet('a'), -100n), st(wallet('b'), 0n));
    const d = decide({ kind: 'transfer', idempotencyKey: 'k', transferId: 't1', from: 'a', to: 'b', amount: 101n }, lookup);
    expect(d.rejected).toBe('insufficient_funds');
    expect(d.events).toEqual([{ type: 'CommandRejected', reference: 't1', reason: 'insufficient_funds' }]);
  });

  it('validates malformed commands', () => {
    const lookup = lookupOf(st(wallet('a'), -100n), st({ ...wallet('e'), currency: 'EUR' }, 0n));
    const base = { kind: 'transfer', idempotencyKey: 'k', transferId: 't', from: 'a', to: 'e', amount: 1n } as const;
    expect(() => decide(base, lookup)).toThrow(/currency mismatch/);
    expect(() => decide({ ...base, to: 'a' }, lookup)).toThrow(/differ/);
    expect(() => decide({ ...base, to: 'zz' }, lookup)).toThrow(/unknown account/);
    expect(() => decide({ ...base, to: 'e', amount: 0n }, lookup)).toThrow(/> 0/);
  });

  it('holds reserve funds; capture posts and releases; refunds are bounded', () => {
    let lookup = lookupOf(st(wallet('a'), -1000n), st(wallet('b'), 0n));
    const step = (cmd: Parameters<typeof decide>[0]) => {
      const d = decide(cmd, lookup);
      lookup = overlayLookup(lookup, applyCommit(lookup, d.events));
      return d;
    };
    step({ kind: 'placeHold', idempotencyKey: 'h', holdId: 'h1', payer: 'a', payee: 'b', amount: 800n });
    expect(available(lookup.account('a')!)).toBe(200n);
    expect(step({ kind: 'transfer', idempotencyKey: 'x', transferId: 'tx', from: 'a', to: 'b', amount: 300n }).rejected).toBe('insufficient_funds');
    expect(step({ kind: 'captureHold', idempotencyKey: 'c0', holdId: 'h1', amount: 900n }).rejected).toBe('capture_exceeds_hold');
    step({ kind: 'captureHold', idempotencyKey: 'c', holdId: 'h1', amount: 500n });
    expect(lookup.account('a')!.held).toBe(0n);
    expect(funds(lookup.account('a')!)).toBe(500n);
    expect(funds(lookup.account('b')!)).toBe(500n);
    expect(step({ kind: 'releaseHold', idempotencyKey: 'r', holdId: 'h1' }).rejected).toBe('hold_not_open');
    step({ kind: 'transfer', idempotencyKey: 't', transferId: 't2', from: 'a', to: 'b', amount: 100n });
    expect(step({ kind: 'refund', idempotencyKey: 'f1', transferId: 't2', refundId: 'f1', amount: 60n }).rejected).toBeUndefined();
    expect(step({ kind: 'refund', idempotencyKey: 'f2', transferId: 't2', refundId: 'f2', amount: 41n }).rejected).toBe('refund_exceeds_transfer');
    expect(lookup.transfer('t2')!.refunded).toBe(60n);
    expect(funds(lookup.account('a')!)).toBe(460n);
  });
});
