/** Minimal Redis-like key/value interface (the subset this engine relies on). */
export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  /** SET key value [PX ttlMs] */
  set(key: string, value: string, ttlMs?: number): Promise<void>;
  /** SET key value NX PX ttlMs — true if the key was set. */
  setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean>;
  /** Atomic compare-and-delete (Lua script on Redis). */
  deleteIfEquals(key: string, value: string): Promise<boolean>;
  close(): Promise<void>;
}

/** Proof of lock ownership. */
export interface Lease {
  readonly resource: string;
  readonly token: string;
}

/** Lease-based mutual exclusion (Redis `SET NX PX` semantics). */
export interface DistributedLock {
  /** Acquire `resource`; the lease auto-expires after `ttlMs`; rejects with `LockTimeoutError` after `timeoutMs`. */
  acquire(resource: string, ttlMs: number, timeoutMs: number): Promise<Lease>;
  /** Release if still owned by `lease` (no-op otherwise). */
  release(lease: Lease): Promise<void>;
}
