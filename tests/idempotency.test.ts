import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IdempotencyCache } from '../src/cache/idempotency-cache.ts';
import { InMemoryRedis } from '../src/cache/memory-redis.ts';
import { IdempotencyConflictError } from '../src/domain/errors.ts';
import { LedgerEngine } from '../src/engine/ledger-engine.ts';
import type { WalLedgerStore } from '../src/store/wal/wal-store.ts';
import { walletId } from '../src/sim/workload.ts';
import { uniqueIdempotency, zeroSum } from '../src/verify/invariants.ts';
import { openWal, seedLedger, tempDir, transfer } from './helpers.ts';

describe('idempotency', () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  let store: WalLedgerStore;

  beforeEach(async () => {
    ({ dir, cleanup } = await tempDir());
    store = await openWal(dir);
  });
  afterEach(async () => {
    await store.close();
    await cleanup();
  });

  for (const mode of ['optimistic', 'pessimistic'] as const) {
    it(`${mode}: replaying a key returns the original result without re-applying`, async () => {
      const engine = await seedLedger(store, mode, 4, 1000n);
      const cmd = transfer('pay-1', walletId(0), walletId(1), 100n);
      const first = await engine.execute(cmd);
      const second = await engine.execute(cmd);
      expect(first.duplicate).toBe(false);
      expect(second.duplicate).toBe(true);
      expect(second.result).toEqual(first.result);
      expect(store.state.account(walletId(1))!.balance).toBe(-1100n);
      expect(uniqueIdempotency(await store.readCommits())).toBe(true);
    });

    it(`${mode}: concurrent submissions of one key commit exactly once`, async () => {
      const engine = await seedLedger(store, mode, 4, 1000n);
      const cmd = transfer('pay-dup', walletId(2), walletId(3), 10n);
      const results = await Promise.all(Array.from({ length: 20 }, () => engine.execute(cmd)));
      expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
      const commits = await store.readCommits();
      expect(commits.filter((c) => c.idempotencyKey === 'pay-dup')).toHaveLength(1);
      expect(store.state.account(walletId(3))!.balance).toBe(-1010n);
      expect(zeroSum(await store.projection())).toBe(true);
    });
  }

  it('rejects reuse of a key with a different payload', async () => {
    const engine = await seedLedger(store, 'optimistic', 4, 1000n);
    await engine.execute(transfer('k', walletId(0), walletId(1), 5n));
    await expect(engine.execute(transfer('k', walletId(0), walletId(1), 6n))).rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it('rejected outcomes are idempotent too', async () => {
    const engine = await seedLedger(store, 'optimistic', 2, 50n);
    const cmd = transfer('big', walletId(0), walletId(1), 51n);
    const a = await engine.execute(cmd);
    const b = await engine.execute(cmd);
    expect(a.result.status).toBe('rejected');
    expect(b).toMatchObject({ duplicate: true, result: a.result });
  });

  it('cache short-circuits repeats while the store remains authoritative', async () => {
    await seedLedger(store, 'optimistic', 2, 500n);
    const cache = new IdempotencyCache(new InMemoryRedis());
    const engine = new LedgerEngine(store, { mode: 'optimistic', cache });
    const cmd = transfer('cached', walletId(0), walletId(1), 7n);
    const first = await engine.execute(cmd);
    const again = await engine.execute(cmd);
    expect(again.fromCache).toBe(true);
    expect(again.result).toEqual(first.result);
    const uncached = await new LedgerEngine(store, { mode: 'optimistic' }).execute(cmd);
    expect(uncached).toMatchObject({ duplicate: true, fromCache: false, result: first.result });
  });
});
