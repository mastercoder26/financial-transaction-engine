import { LockTimeoutError } from '../domain/errors.ts';
import type { DistributedLock, KeyValueStore, Lease } from './kv.ts';

interface Entry {
  readonly value: string;
  readonly expiresAt: number;
}

interface Waiter {
  readonly token: string;
  readonly ttlMs: number;
  readonly resolve: (lease: Lease) => void;
  readonly timer: NodeJS.Timeout;
}

interface Holder {
  readonly token: string;
  readonly timer: NodeJS.Timeout;
}

/**
 * In-process implementation of the Redis subset (`KeyValueStore`) and of the lease lock
 * (`DistributedLock`). Used whenever REDIS_URL is not set. Lock waiters are queued FIFO
 * and woken directly on release instead of polling, which is the main behavioural
 * difference from the Redis-backed lock.
 */
export class InMemoryRedis implements KeyValueStore, DistributedLock {
  private readonly data = new Map<string, Entry>();
  private readonly holders = new Map<string, Holder>();
  private readonly waiters = new Map<string, Waiter[]>();
  private tokenCounter = 0;

  constructor(private readonly now: () => number = Date.now) {}

  private live(key: string): Entry | undefined {
    const e = this.data.get(key);
    if (e && e.expiresAt <= this.now()) {
      this.data.delete(key);
      return undefined;
    }
    return e;
  }

  async get(key: string): Promise<string | null> {
    return this.live(key)?.value ?? null;
  }

  async set(key: string, value: string, ttlMs?: number): Promise<void> {
    this.data.set(key, { value, expiresAt: ttlMs === undefined ? Infinity : this.now() + ttlMs });
  }

  async setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean> {
    if (this.live(key)) return false;
    await this.set(key, value, ttlMs);
    return true;
  }

  async deleteIfEquals(key: string, value: string): Promise<boolean> {
    if (this.live(key)?.value !== value) return false;
    this.data.delete(key);
    return true;
  }

  acquire(resource: string, ttlMs: number, timeoutMs: number): Promise<Lease> {
    const token = `t${++this.tokenCounter}`;
    if (!this.holders.has(resource)) return Promise.resolve(this.grant(resource, token, ttlMs));
    return new Promise<Lease>((resolve, reject) => {
      const timer = setTimeout(() => {
        const queue = this.waiters.get(resource) ?? [];
        this.waiters.set(resource, queue.filter((w) => w.token !== token));
        reject(new LockTimeoutError(resource, timeoutMs));
      }, timeoutMs);
      timer.unref();
      this.waiters.set(resource, [...(this.waiters.get(resource) ?? []), { token, ttlMs, resolve, timer }]);
    });
  }

  async release(lease: Lease): Promise<void> {
    const holder = this.holders.get(lease.resource);
    if (holder?.token !== lease.token) return;
    clearTimeout(holder.timer);
    this.handOff(lease.resource);
  }

  private grant(resource: string, token: string, ttlMs: number): Lease {
    const timer = setTimeout(() => {
      if (this.holders.get(resource)?.token === token) this.handOff(resource);
    }, ttlMs);
    timer.unref();
    this.holders.set(resource, { token, timer });
    return { resource, token };
  }

  /** Pass the lock to the next FIFO waiter, or free it. */
  private handOff(resource: string): void {
    const queue = this.waiters.get(resource) ?? [];
    const [next, ...rest] = queue;
    if (!next) {
      this.holders.delete(resource);
      this.waiters.delete(resource);
      return;
    }
    clearTimeout(next.timer);
    this.waiters.set(resource, rest);
    next.resolve(this.grant(resource, next.token, next.ttlMs));
  }

  async close(): Promise<void> {
    this.holders.forEach((h) => clearTimeout(h.timer));
    this.waiters.forEach((q) => q.forEach((w) => clearTimeout(w.timer)));
    this.holders.clear();
    this.waiters.clear();
    this.data.clear();
  }
}
