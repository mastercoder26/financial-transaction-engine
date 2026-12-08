import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryRedis } from '../src/cache/memory-redis.ts';
import { KvLeaseLock } from '../src/cache/redis-lock.ts';
import { ConcurrencyConflictError, LockTimeoutError, RetryExhaustedError } from '../src/domain/errors.ts';
import { LedgerEngine } from '../src/engine/ledger-engine.ts';
import { funds } from '../src/domain/types.ts';
import type { WalLedgerStore } from '../src/store/wal/wal-store.ts';
import { walletId } from '../src/sim/workload.ts';
import { checkAll } from '../src/verify/invariants.ts';
import { openWal, seedLedger, tempDir, transfer } from './helpers.ts';

describe('optimistic concurrency control', () => {
  let cleanup: () => Promise<void>;
  let store: WalLedgerStore;
  beforeEach(async () => {
    const t = await tempDir();
    cleanup = t.cleanup;
    store = await openWal(t.dir);
  });
  afterEach(async () => {
    await store.close();
    await cleanup();
  });

  it('store rejects a commit whose read set is stale', async () => {
    await seedLedger(store, 'optimistic', 2, 1000n);
    const v = store.state.account(walletId(0))!.version;
    const req = (key: string) => ({
      idempotencyKey: key,
      requestHash: key,
      reference: key,
      readSet: new Map([[walletId(0), v]]),
      events: [{ type: 'Posted', entryId: key, cause: 'transfer', postings: [
        { accountId: walletId(0), amount: 1n, currency: 'USD' },
        { accountId: walletId(1), amount: -1n, currency: 'USD' },
      ] }] as const,
    });
    await store.commit(req('first'));
    await expect(store.commit(req('second'))).rejects.toBeInstanceOf(ConcurrencyConflictError);
  });

  it('concurrent transfers on a hot account conflict, retry and all apply exactly once', async () => {
    const engine = await seedLedger(store, 'optimistic', 8, 100_000n);
    const n = 200;
    const results = await Promise.all(
      Array.from({ length: n }, (_, i) => engine.execute(transfer(`hot-${i}`, walletId(0), walletId(1 + (i % 7)), 10n))),
    );
    expect(results.every((r) => r.result.status === 'accepted')).toBe(true);
    expect(results.some((r) => r.attempts > 1)).toBe(true);
    expect(funds(store.state.account(walletId(0))!)).toBe(100_000n - 10n * BigInt(n));
    const inv = checkAll(await store.projection(), await store.readCommits());
    expect(Object.values(inv).every(Boolean)).toBe(true);
  });

  it('gives up with RetryExhaustedError when the retry budget is too small', async () => {
    await seedLedger(store, 'optimistic', 3, 100_000n);
    const engine = new LedgerEngine(store, { mode: 'optimistic', retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 } });
    const outcomes = await Promise.allSettled(
      Array.from({ length: 30 }, (_, i) => engine.execute(transfer(`x-${i}`, walletId(0), walletId(1 + (i % 2)), 1n))),
    );
    const failed = outcomes.filter((o) => o.status === 'rejected');
    expect(failed.length).toBeGreaterThan(0);
    failed.forEach((f) => expect((f as PromiseRejectedResult).reason).toBeInstanceOf(RetryExhaustedError));
  });
});

describe('pessimistic locking', () => {
  it('opposite-direction transfers on the same pair never deadlock (sorted lock order)', async () => {
    const { dir, cleanup } = await tempDir();
    const store = await openWal(dir, { lockTimeoutMs: 5_000 });
    const engine = await seedLedger(store, 'pessimistic', 3, 1_000_000n);
    const ops = Array.from({ length: 300 }, (_, i) => {
      const [a, b] = i % 2 ? [walletId(0), walletId(1)] : [walletId(1), walletId(0)];
      return engine.execute(transfer(`p-${i}`, a, b, BigInt(1 + (i % 5))));
    });
    const results = await Promise.all(ops);
    expect(results.every((r) => r.result.status === 'accepted' && r.attempts === 1)).toBe(true);
    const inv = checkAll(await store.projection(), await store.readCommits());
    expect(Object.values(inv).every(Boolean)).toBe(true);
    await store.close();
    await cleanup();
  });

  it('early lock release (sequenced visibility) keeps invariants and acks only durable commits', async () => {
    const { dir, cleanup } = await tempDir();
    const store = await openWal(dir, { visibility: 'sequenced', fsync: true });
    const engine = await seedLedger(store, 'pessimistic', 4, 1_000_000n);
    const results = await Promise.all(Array.from({ length: 120 }, (_, i) =>
      engine.execute(transfer(`elr-${i}`, walletId(i % 2), walletId(2 + (i % 2)), 3n))));
    expect(results.every((r) => r.result.status === 'accepted')).toBe(true);
    // Every acknowledged commit is already applied to the durable projection.
    for (let i = 0; i < 120; i += 1) expect(store.state.idempotency(`elr-${i}`)).toBeDefined();
    // Hot-pair commits were batched together despite the locks (group commit not serialized by locks).
    expect(store.walStats.records / store.walStats.batches).toBeGreaterThan(1.5);
    const inv = checkAll(await store.projection(), await store.readCommits());
    expect(Object.values(inv).every(Boolean)).toBe(true);
    await store.close();
    await cleanup();
  });

  it('in-memory lock: FIFO hand-off, timeout and lease expiry', async () => {
    const lock = new InMemoryRedis();
    const order: number[] = [];
    const first = await lock.acquire('r', 10_000, 1_000);
    const waiters = [1, 2, 3].map((i) => lock.acquire('r', 10_000, 1_000).then(async (l) => {
      order.push(i);
      await lock.release(l);
    }));
    await lock.release(first);
    await Promise.all(waiters);
    expect(order).toEqual([1, 2, 3]);

    await lock.acquire('busy', 10_000, 1_000);
    await expect(lock.acquire('busy', 10_000, 20)).rejects.toBeInstanceOf(LockTimeoutError);

    await lock.acquire('lease', 15, 1_000);
    const next = await lock.acquire('lease', 1_000, 500);
    expect(next.resource).toBe('lease');
    await lock.close();
  });

  it('KV lease lock (Redis SET NX PX protocol) provides mutual exclusion', async () => {
    const lock = new KvLeaseLock(new InMemoryRedis());
    let inside = 0;
    let maxInside = 0;
    await Promise.all(Array.from({ length: 20 }, async () => {
      const l = await lock.acquire('crit', 5_000, 5_000);
      inside += 1;
      maxInside = Math.max(maxInside, inside);
      await new Promise((r) => setTimeout(r, 1));
      inside -= 1;
      await lock.release(l);
    }));
    expect(maxInside).toBe(1);
  });
});
