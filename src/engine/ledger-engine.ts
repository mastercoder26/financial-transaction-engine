import { IdempotencyCache } from '../cache/idempotency-cache.ts';
import { commandReference, type Command, type CommandResult, type ReadRefs } from '../domain/commands.ts';
import { decide, readRefs } from '../domain/decide.ts';
import { ConcurrencyConflictError, IdempotencyConflictError, RetryExhaustedError } from '../domain/errors.ts';
import { EMPTY_VIEW, trackingLookup, viewLookup, type StateView } from '../domain/state.ts';
import type { Account } from '../domain/types.ts';
import type { CommitOutcome, CommitRequest } from '../state/commit.ts';
import { requestHash } from '../state/hash.ts';
import type { LedgerStore, LockedSession } from '../store/store.ts';
import { backoffDelay, DEFAULT_RETRY, sleep, type RetryPolicy } from './retry.ts';

export type ConcurrencyMode = 'optimistic' | 'pessimistic';

export interface EngineOptions {
  readonly mode: ConcurrencyMode;
  readonly retry?: RetryPolicy;
  readonly cache?: IdempotencyCache;
  readonly random?: () => number;
}

/** Result of executing one command through the engine. */
export interface ExecuteResult {
  readonly result: CommandResult;
  /** Commit attempts made (1 = no OCC conflict). */
  readonly attempts: number;
  /** The idempotency key already had an outcome (store or cache). */
  readonly duplicate: boolean;
  readonly fromCache: boolean;
}

/** Hold/transfer ids that must be read to discover which accounts a command touches. */
function preRefs(cmd: Command): ReadRefs | undefined {
  if (cmd.kind === 'captureHold' || cmd.kind === 'releaseHold') return { accounts: [], holds: [cmd.holdId], transfers: [] };
  if (cmd.kind === 'refund') return { accounts: [], holds: [], transfers: [cmd.transferId] };
  return undefined;
}

/**
 * Command handler: decides commands against store state and commits the resulting events,
 * under optimistic (validate-at-commit + jittered retry) or pessimistic (ordered account
 * locks) concurrency control. Idempotency is enforced by the store; an optional cache
 * short-circuits repeated keys.
 */
export class LedgerEngine {
  private readonly retry: RetryPolicy;
  private readonly random: () => number;

  constructor(
    private readonly store: LedgerStore,
    private readonly opts: EngineOptions,
  ) {
    this.retry = opts.retry ?? DEFAULT_RETRY;
    this.random = opts.random ?? Math.random;
  }

  get mode(): ConcurrencyMode {
    return this.opts.mode;
  }

  /** Open accounts (idempotent per account id). */
  async openAccounts(accounts: readonly Account[]): Promise<void> {
    await Promise.all(
      accounts.map((account) =>
        this.store.commit({
          idempotencyKey: `open:${account.id}`,
          requestHash: `open:${account.type}:${account.currency}:${account.allowNegative}`,
          reference: account.id,
          events: [{ type: 'AccountOpened', account }],
          readSet: new Map(),
        }),
      ),
    );
  }

  /** Execute a command exactly once per idempotency key. */
  async execute(cmd: Command): Promise<ExecuteResult> {
    const hash = requestHash(cmd);
    const cached = await this.opts.cache?.get(cmd.idempotencyKey);
    if (cached) {
      if (cached.requestHash !== hash) throw new IdempotencyConflictError(cmd.idempotencyKey);
      return { result: cached.result, attempts: 0, duplicate: true, fromCache: true };
    }
    const { outcome, attempts } =
      this.opts.mode === 'optimistic' ? await this.runOptimistic(cmd, hash) : await this.runPessimistic(cmd, hash);
    await this.opts.cache?.put(cmd.idempotencyKey, { requestHash: hash, result: outcome.result });
    return { result: outcome.result, attempts, duplicate: outcome.duplicate, fromCache: false };
  }

  private async refsFor(cmd: Command, read: (refs: ReadRefs) => Promise<StateView>): Promise<ReadRefs> {
    const pre = preRefs(cmd);
    const view = pre ? await read(pre) : EMPTY_VIEW;
    return { ...readRefs(cmd, viewLookup(view)), idempotencyKey: cmd.idempotencyKey };
  }

  /** If the read already shows an outcome for this key, return it as a duplicate. */
  private existing(cmd: Command, hash: string, view: StateView): CommitOutcome | undefined {
    const rec = view.idempotency;
    if (!rec) return undefined;
    if (rec.requestHash !== hash) throw new IdempotencyConflictError(cmd.idempotencyKey);
    return { result: rec.result, duplicate: true };
  }

  private buildRequest(cmd: Command, hash: string, view: StateView): CommitRequest {
    const { lookup, readSet } = trackingLookup(viewLookup(view));
    const decision = decide(cmd, lookup);
    const base = {
      idempotencyKey: cmd.idempotencyKey,
      requestHash: hash,
      reference: commandReference(cmd),
      events: decision.events,
      readSet: readSet(),
    };
    return decision.rejected ? { ...base, rejected: decision.rejected } : base;
  }

  private async runOptimistic(cmd: Command, hash: string): Promise<{ outcome: CommitOutcome; attempts: number }> {
    for (let attempt = 1; attempt <= this.retry.maxAttempts; attempt += 1) {
      try {
        const refs = await this.refsFor(cmd, (r) => this.store.read(r));
        const view = await this.store.read(refs);
        const outcome = this.existing(cmd, hash, view) ?? (await this.store.commit(this.buildRequest(cmd, hash, view)));
        return { outcome, attempts: attempt };
      } catch (err) {
        if (!(err instanceof ConcurrencyConflictError)) throw err;
        await sleep(backoffDelay(this.retry, attempt, this.random));
      }
    }
    throw new RetryExhaustedError(this.retry.maxAttempts);
  }

  private async runPessimistic(cmd: Command, hash: string): Promise<{ outcome: CommitOutcome; attempts: number }> {
    const refs = await this.refsFor(cmd, (r) => this.store.read(r));
    const outcome = await this.store.withLocks(refs.accounts, async (session: LockedSession) => {
      const view = await session.read(refs);
      return this.existing(cmd, hash, view) ?? session.commit(this.buildRequest(cmd, hash, view));
    });
    return { outcome, attempts: 1 };
  }
}
