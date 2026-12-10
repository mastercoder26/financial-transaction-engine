import { UnbalancedEntryError, ValidationError } from './errors.ts';
import type { Posting } from './types.ts';

/** Parse a non-negative/negative integer string into bigint minor units (rejects decimals). */
export function parseMinor(text: string): bigint {
  if (!/^-?\d+$/.test(text)) throw new ValidationError(`not an integer minor-unit amount: ${text}`);
  return BigInt(text);
}

/** Require a strictly positive amount. */
export function assertPositive(amount: bigint, what: string): void {
  if (typeof amount !== 'bigint') throw new ValidationError(`${what} must be a bigint`);
  if (amount <= 0n) throw new ValidationError(`${what} must be > 0, got ${amount}`);
}

/** Sum of postings grouped by currency. */
export function sumByCurrency(postings: readonly Posting[]): ReadonlyMap<string, bigint> {
  return postings.reduce((acc, p) => {
    const next = new Map(acc);
    next.set(p.currency, (acc.get(p.currency) ?? 0n) + p.amount);
    return next;
  }, new Map<string, bigint>());
}

/** Enforce the double-entry rule: >= 2 non-zero postings that sum to zero per currency. */
export function assertBalanced(postings: readonly Posting[]): void {
  if (postings.length < 2) throw new UnbalancedEntryError(`entry needs >= 2 postings, got ${postings.length}`);
  for (const p of postings) {
    if (p.amount === 0n) throw new UnbalancedEntryError(`zero-amount posting on ${p.accountId}`);
  }
  for (const [currency, total] of sumByCurrency(postings)) {
    if (total !== 0n) throw new UnbalancedEntryError(`postings in ${currency} sum to ${total}, expected 0`);
  }
}
