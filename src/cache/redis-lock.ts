import { randomUUID } from 'node:crypto';
import { LockTimeoutError } from '../domain/errors.ts';
import type { DistributedLock, KeyValueStore, Lease } from './kv.ts';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Redlock-style single-instance lease lock over any `KeyValueStore`:
 * `SET lock:<r> <token> NX PX ttl`, polled with capped exponential backoff + jitter,
 * released by compare-and-delete so a holder never deletes someone else's lease.
 */
export class KvLeaseLock implements DistributedLock {
  constructor(
    private readonly kv: KeyValueStore,
    private readonly random: () => number = Math.random,
    private readonly maxBackoffMs = 20,
  ) {}

  async acquire(resource: string, ttlMs: number, timeoutMs: number): Promise<Lease> {
    const token = randomUUID();
    const key = `lock:${resource}`;
    const deadline = Date.now() + timeoutMs;
    for (let attempt = 0; ; attempt += 1) {
      if (await this.kv.setIfAbsent(key, token, ttlMs)) return { resource, token };
      if (Date.now() >= deadline) throw new LockTimeoutError(resource, timeoutMs);
      await sleep(this.random() * Math.min(this.maxBackoffMs, 2 ** attempt));
    }
  }

  async release(lease: Lease): Promise<void> {
    await this.kv.deleteIfEquals(`lock:${lease.resource}`, lease.token);
  }
}
