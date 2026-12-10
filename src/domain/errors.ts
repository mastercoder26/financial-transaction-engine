/** Explicit error hierarchy. Business-rule rejections are *not* errors; they are recorded as events. */

export class LedgerError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

/** Command is malformed (bad amount, unknown account, currency mismatch, ...). Never retried. */
export class ValidationError extends LedgerError {
  constructor(message: string) {
    super('VALIDATION', message);
  }
}

/** A journal entry whose postings do not sum to zero per currency. */
export class UnbalancedEntryError extends LedgerError {
  constructor(message: string) {
    super('UNBALANCED', message);
  }
}

/** OCC validation failed: a read account changed between read and commit. Retryable. */
export class ConcurrencyConflictError extends LedgerError {
  readonly accountId: string;
  constructor(accountId: string, expected: number, actual: number) {
    super('CONFLICT', `account ${accountId}: expected version ${expected}, found ${actual}`);
    this.accountId = accountId;
  }
}

/** OCC retries exhausted. */
export class RetryExhaustedError extends LedgerError {
  readonly attempts: number;
  constructor(attempts: number) {
    super('RETRY_EXHAUSTED', `gave up after ${attempts} attempts`);
    this.attempts = attempts;
  }
}

/** Same idempotency key re-used with a different request payload. */
export class IdempotencyConflictError extends LedgerError {
  constructor(key: string) {
    super('IDEMPOTENCY_CONFLICT', `idempotency key ${key} reused with a different request`);
  }
}

/** Lock could not be acquired within the timeout. */
export class LockTimeoutError extends LedgerError {
  constructor(resource: string, timeoutMs: number) {
    super('LOCK_TIMEOUT', `lock ${resource} not acquired within ${timeoutMs}ms`);
  }
}

/** The store crashed (simulated or real I/O failure) and must be re-opened (recovery). */
export class StoreCrashedError extends LedgerError {
  constructor(message: string) {
    super('STORE_CRASHED', message);
  }
}

/** Thrown by fault injection to emulate a process kill at a specific point. */
export class SimulatedCrashError extends LedgerError {
  readonly point: string;
  constructor(point: string) {
    super('SIMULATED_CRASH', `simulated crash at ${point}`);
    this.point = point;
  }
}

/** On-disk data is unreadable beyond the recoverable torn-tail case. */
export class CorruptStateError extends LedgerError {
  constructor(message: string) {
    super('CORRUPT', message);
  }
}

/** Store used after close/crash or before open. */
export class StoreClosedError extends LedgerError {
  constructor() {
    super('STORE_CLOSED', 'store is not open');
  }
}
