/**
 * Core ledger domain types. All monetary amounts are integer minor units held in
 * `bigint` (e.g. cents); floats are never used for money.
 */

/** Chart-of-accounts classification. */
export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';

/** Immutable account definition (fixed at open time). */
export interface Account {
  readonly id: string;
  readonly type: AccountType;
  /** ISO-4217 style currency code; every posting to the account must match. */
  readonly currency: string;
  /** When false, the account's available funds may never go below zero. */
  readonly allowNegative: boolean;
}

/**
 * Projected state of an account.
 * `balance` is the signed sum of postings (debits positive, credits negative).
 * `held` is the amount reserved by open holds (always >= 0).
 * `version` increments once per commit that changes the account (used for OCC).
 */
export interface AccountState {
  readonly account: Account;
  readonly balance: bigint;
  readonly held: bigint;
  readonly version: number;
}

/** One leg of a journal entry. Positive amount = debit, negative = credit. */
export interface Posting {
  readonly accountId: string;
  readonly amount: bigint;
  readonly currency: string;
}

export type HoldStatus = 'open' | 'captured' | 'released';

/** An authorization that reserves payer funds until captured or released. */
export interface Hold {
  readonly holdId: string;
  readonly payer: string;
  readonly payee: string;
  readonly amount: bigint;
  readonly currency: string;
  readonly status: HoldStatus;
  readonly captured: bigint;
}

/** A posted transfer, tracked so that refunds can be bounded by the original amount. */
export interface TransferRecord {
  readonly transferId: string;
  readonly from: string;
  readonly to: string;
  readonly amount: bigint;
  readonly currency: string;
  readonly refunded: bigint;
}

/** Normal-balance sign: +1 for debit-normal accounts, -1 for credit-normal accounts. */
export function normalSign(type: AccountType): 1n | -1n {
  return type === 'asset' || type === 'expense' ? 1n : -1n;
}

/** Funds in the account's natural direction (e.g. a customer wallet liability with balance -500 has 500 funds). */
export function funds(state: AccountState): bigint {
  return normalSign(state.account.type) * state.balance;
}

/** Funds minus open holds: the amount that can still be spent. */
export function available(state: AccountState): bigint {
  return funds(state) - state.held;
}
