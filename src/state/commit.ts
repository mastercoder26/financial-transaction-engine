import type { CommandResult, IdempotencyRecord } from '../domain/commands.ts';
import type { LedgerEvent } from '../domain/events.ts';

/** What the engine asks a store to persist atomically. */
export interface CommitRequest {
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly reference: string;
  readonly events: readonly LedgerEvent[];
  /** Account id -> version observed when deciding (OCC validation set). */
  readonly readSet: ReadonlyMap<string, number>;
  readonly rejected?: string;
}

export type { IdempotencyRecord };

/** A persisted commit: one atomic unit in the log. */
export interface CommitRecord {
  readonly commitSeq: number;
  readonly firstSeq: number;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly result: CommandResult;
  readonly events: readonly LedgerEvent[];
}

/** Store response to a commit. `duplicate` = idempotency key already had an outcome. */
export interface CommitOutcome {
  readonly result: CommandResult;
  readonly duplicate: boolean;
}

/** Build the result for a commit given the first event sequence assigned to it. */
export function resultFor(req: CommitRequest, firstSeq: number): CommandResult {
  return req.rejected
    ? { status: 'rejected', reference: req.reference, reason: req.rejected }
    : { status: 'accepted', reference: req.reference, firstSeq };
}
