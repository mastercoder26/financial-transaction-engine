import type { IdempotencyRecord } from '../../domain/commands.ts';
import type { AccountState, AccountType, Hold, HoldStatus, TransferRecord } from '../../domain/types.ts';
import { decodeJson } from '../../state/codec.ts';

/** Raw row shapes (bigint columns arrive as bigint from both PGlite and the configured pg parser). */
export interface AccountRow {
  id: string;
  type: string;
  currency: string;
  allow_negative: boolean;
  balance: bigint;
  held: bigint;
  version: number;
}

export interface HoldRow {
  hold_id: string;
  payer: string;
  payee: string;
  amount: bigint;
  currency: string;
  status: string;
  captured: bigint;
}

export interface TransferRow {
  transfer_id: string;
  from_id: string;
  to_id: string;
  amount: bigint;
  currency: string;
  refunded: bigint;
}

export interface CommitRow {
  commit_seq: bigint | number;
  idempotency_key: string;
  request_hash: string;
  first_seq: bigint | number;
  result: string;
}

export const ACCOUNT_COLS = 'id, type, currency, allow_negative, balance, held, version';
export const HOLD_COLS = 'hold_id, payer, payee, amount, currency, status, captured';
export const TRANSFER_COLS = 'transfer_id, from_id, to_id, amount, currency, refunded';

export const toAccount = (r: AccountRow): AccountState => ({
  account: { id: r.id, type: r.type as AccountType, currency: r.currency, allowNegative: r.allow_negative },
  balance: BigInt(r.balance),
  held: BigInt(r.held),
  version: Number(r.version),
});

export const toHold = (r: HoldRow): Hold => ({
  holdId: r.hold_id,
  payer: r.payer,
  payee: r.payee,
  amount: BigInt(r.amount),
  currency: r.currency,
  status: r.status as HoldStatus,
  captured: BigInt(r.captured),
});

export const toTransfer = (r: TransferRow): TransferRecord => ({
  transferId: r.transfer_id,
  from: r.from_id,
  to: r.to_id,
  amount: BigInt(r.amount),
  currency: r.currency,
  refunded: BigInt(r.refunded),
});

export const toIdempotency = (r: CommitRow): IdempotencyRecord => ({
  key: r.idempotency_key,
  requestHash: r.request_hash,
  result: decodeJson(r.result),
  commitSeq: Number(r.commit_seq),
});
