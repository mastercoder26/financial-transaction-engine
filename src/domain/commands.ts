import type { NetPosition } from './events.ts';

/** Client commands. Every command carries a client-chosen idempotency key. */
export type Command =
  | {
      readonly kind: 'transfer';
      readonly idempotencyKey: string;
      readonly transferId: string;
      /** Account debited (for customer wallets: the payer). */
      readonly from: string;
      /** Account credited (for customer wallets: the payee). */
      readonly to: string;
      readonly amount: bigint;
    }
  | {
      readonly kind: 'placeHold';
      readonly idempotencyKey: string;
      readonly holdId: string;
      readonly payer: string;
      readonly payee: string;
      readonly amount: bigint;
    }
  | { readonly kind: 'captureHold'; readonly idempotencyKey: string; readonly holdId: string; readonly amount: bigint }
  | { readonly kind: 'releaseHold'; readonly idempotencyKey: string; readonly holdId: string }
  | {
      readonly kind: 'refund';
      readonly idempotencyKey: string;
      readonly transferId: string;
      readonly refundId: string;
      readonly amount: bigint;
    }
  | {
      readonly kind: 'settle';
      readonly idempotencyKey: string;
      readonly cycleId: string;
      readonly grossTotal: bigint;
      readonly positions: readonly NetPosition[];
    };

export type CommandKind = Command['kind'];

/** Outcome of a command, stored alongside the idempotency key and returned on duplicates. */
export type CommandResult =
  | { readonly status: 'accepted'; readonly reference: string; readonly firstSeq: number }
  | { readonly status: 'rejected'; readonly reference: string; readonly reason: string };

/** Durable record of an idempotency key's outcome. */
export interface IdempotencyRecord {
  readonly key: string;
  readonly requestHash: string;
  readonly result: CommandResult;
  readonly commitSeq: number;
}

/** Entity ids a command needs to read before deciding (plus, optionally, its idempotency key). */
export interface ReadRefs {
  readonly accounts: readonly string[];
  readonly holds: readonly string[];
  readonly transfers: readonly string[];
  readonly idempotencyKey?: string;
}

/** Stable reference string of the business object a command targets. */
export function commandReference(cmd: Command): string {
  switch (cmd.kind) {
    case 'transfer':
      return cmd.transferId;
    case 'placeHold':
    case 'captureHold':
    case 'releaseHold':
      return cmd.holdId;
    case 'refund':
      return cmd.refundId;
    case 'settle':
      return cmd.cycleId;
  }
}
