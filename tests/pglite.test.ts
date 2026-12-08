import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConcurrencyConflictError, IdempotencyConflictError } from '../src/domain/errors.ts';
import { LedgerEngine } from '../src/engine/ledger-engine.ts';
import { drive } from '../src/sim/driver.ts';
import { mulberry32 } from '../src/sim/rng.ts';
import { PaymentWorkload, walletId } from '../src/sim/workload.ts';
import { PgliteDatabase } from '../src/store/sql/pglite-db.ts';
import { SqlLedgerStore } from '../src/store/sql/sql-store.ts';
import { checkAll } from '../src/verify/invariants.ts';
import { seedLedger, transfer } from './helpers.ts';

describe('PGlite (PostgreSQL WASM) adapter integration', () => {
  let store: SqlLedgerStore;
  let engine: LedgerEngine;

  beforeAll(async () => {
    store = await SqlLedgerStore.open(await PgliteDatabase.create());
    engine = await seedLedger(store, 'optimistic', 12, 100_000n);
  });
  afterAll(async () => {
    await store.close();
  });

  it('reports its backend', () => {
    expect(store.backend).toBe('pglite');
  });

  it('runs a mixed concurrent workload under both concurrency modes with all invariants', async () => {
    const perm = PaymentWorkload.permutation(12, mulberry32(3));
    for (const mode of ['optimistic', 'pessimistic'] as const) {
      const eng = new LedgerEngine(store, { mode });
      const sources = Array.from({ length: 6 }, (_, c) =>
        new PaymentWorkload({ accounts: 12, zipfS: 1.0, minAmount: 1, maxAmount: 900 }, `${mode}-${c}`, mulberry32(c + 11), perm));
      const r = await drive({ engine: eng, sources, durationMs: 60_000, maxPerClient: 40 });
      expect(r.completed + r.exhausted).toBe(240);
    }
    const projection = await store.projection();
    const commits = await store.readCommits();
    const inv = checkAll(projection, commits);
    expect(inv).toEqual({ zeroSum: true, noOverdraft: true, holdsConsistent: true, uniqueIdempotency: true, replayMatchesProjection: true });
  });

  it('enforces idempotency through the UNIQUE index', async () => {
    const cmd = transfer('pg-idem', walletId(0), walletId(1), 3n);
    const [a, b] = await Promise.all([engine.execute(cmd), engine.execute(cmd)]);
    expect([a.duplicate, b.duplicate].sort()).toEqual([false, true]);
    await expect(engine.execute(transfer('pg-idem', walletId(0), walletId(1), 4n))).rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it('detects stale read sets with a version check inside the transaction', async () => {
    const view = await store.read({ accounts: [walletId(2)], holds: [], transfers: [] });
    const v = view.accounts.get(walletId(2))!.version;
    const req = (key: string) => ({
      idempotencyKey: key,
      requestHash: key,
      reference: key,
      readSet: new Map([[walletId(2), v]]),
      events: [{ type: 'Posted', entryId: key, cause: 'transfer', postings: [
        { accountId: walletId(2), amount: 1n, currency: 'USD' },
        { accountId: walletId(3), amount: -1n, currency: 'USD' },
      ] }] as const,
    });
    await store.commit(req('occ-a'));
    await expect(store.commit(req('occ-b'))).rejects.toBeInstanceOf(ConcurrencyConflictError);
    const commits = await store.readCommits();
    expect(commits.some((c) => c.idempotencyKey === 'occ-b')).toBe(false);
  });

  it('pessimistic sections lock rows with SELECT ... FOR UPDATE in id order', async () => {
    const eng = new LedgerEngine(store, { mode: 'pessimistic' });
    const res = await Promise.all(Array.from({ length: 40 }, (_, i) =>
      eng.execute(transfer(`pl-${i}`, i % 2 ? walletId(4) : walletId(5), i % 2 ? walletId(5) : walletId(4), 2n))));
    expect(res.every((r) => r.result.status === 'accepted')).toBe(true);
  });
});
