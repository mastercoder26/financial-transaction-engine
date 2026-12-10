import type { CommandResult } from '../domain/commands.ts';
import { decodeJson, encodeJson } from '../state/codec.ts';
import type { KeyValueStore } from './kv.ts';

/** Cached outcome of an idempotency key. */
export interface CachedOutcome {
  readonly requestHash: string;
  readonly result: CommandResult;
}

/**
 * Read-through idempotency cache in front of the store. The store's unique
 * idempotency index remains authoritative; the cache only short-circuits retries.
 */
export class IdempotencyCache {
  constructor(
    private readonly kv: KeyValueStore,
    private readonly ttlMs = 24 * 3600 * 1000,
    private readonly prefix = 'idem:',
  ) {}

  async get(key: string): Promise<CachedOutcome | undefined> {
    const raw = await this.kv.get(this.prefix + key);
    return raw === null ? undefined : decodeJson<CachedOutcome>(raw);
  }

  async put(key: string, outcome: CachedOutcome): Promise<void> {
    await this.kv.set(this.prefix + key, encodeJson(outcome), this.ttlMs);
  }
}
