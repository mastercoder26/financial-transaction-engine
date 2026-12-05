import type { Account, Posting } from './types.ts';

/** Why a journal entry was posted. */
export type PostingCause = 'transfer' | 'capture' | 'refund' | 'settlement';

/** Net position of a settlement participant (positive = net receiver). */
export interface NetPosition {
  readonly participant: string;
  readonly accountId: string;
  readonly net: bigint;
}

/** Domain events. The append-only log of these is the system of record. */
export type LedgerEvent =
  | { readonly type: 'AccountOpened'; readonly account: Account }
  | {
      readonly type: 'TransferRequested';
      readonly transferId: string;
      readonly from: string;
      readonly to: string;
      readonly amount: bigint;
      readonly currency: string;
    }
  | {
      readonly type: 'Posted';
      readonly entryId: string;
      readonly cause: PostingCause;
      readonly postings: readonly Posting[];
    }
  | {
      readonly type: 'HoldPlaced';
      readonly holdId: string;
      readonly payer: string;
      readonly payee: string;
      readonly amount: bigint;
      readonly currency: string;
    }
  | { readonly type: 'HoldCaptured'; readonly holdId: string; readonly amount: bigint }
  | { readonly type: 'HoldReleased'; readonly holdId: string }
  | { readonly type: 'Refunded'; readonly transferId: string; readonly refundId: string; readonly amount: bigint }
  | { readonly type: 'CommandRejected'; readonly reference: string; readonly reason: RejectionReason }
  | {
      readonly type: 'Settled';
      readonly cycleId: string;
      readonly grossTotal: bigint;
      readonly netTotal: bigint;
      readonly positions: readonly NetPosition[];
    };

export type LedgerEventType = LedgerEvent['type'];

export const EVENT_TYPES: readonly LedgerEventType[] = [
  'AccountOpened',
  'TransferRequested',
  'Posted',
  'HoldPlaced',
  'HoldCaptured',
  'HoldReleased',
  'Refunded',
  'CommandRejected',
  'Settled',
];

export type RejectionReason =
  | 'insufficient_funds'
  | 'hold_not_open'
  | 'capture_exceeds_hold'
  | 'refund_exceeds_transfer'
  | 'refund_insufficient_funds';

/** An event as persisted: global sequence number plus the commit it belongs to. */
export interface StoredEvent {
  readonly seq: number;
  readonly commitSeq: number;
  readonly event: LedgerEvent;
}
