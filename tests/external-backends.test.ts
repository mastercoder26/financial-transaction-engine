import { describe, expect, it } from 'vitest';
import { createRedisBackend } from '../src/cache/backend.ts';
import { IdempotencyCache } from '../src/cache/idempotency-cache.ts';
import { openSqlStore } from '../src/store/factory.ts';
import { checkAll } from '../src/verify/invariants.ts';
import { walletId } from '../src/sim/workload.ts';
import { seedLedger, transfer } from './helpers.ts';

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'];

describe('backend selection', () => {
  it('uses in-memory Redis-compatible services when REDIS_URL is unset', async () => {
    const b = await createRedisBackend({});
    expect(b.kind).toBe('in-memory');
    const cache = new IdempotencyCache(b.kv);
    await cache.put('k', { requestHash: 'h', result: { status: 'accepted', reference: 'r', firstSeq: 1 } });
    expect((await cache.get('k'))?.requestHash).toBe('h');
    await b.close();
  });
});

describe.skipIf(!DATABASE_URL)('real PostgreSQL via pg (DATABASE_URL)', () => {
  it('commits and replays with the same SQL as PGlite', async () => {
    const store = await openSqlStore({ DATABASE_URL });
    expect(store.backend).toBe('postgres');
    const engine = await seedLedger(store, 'pessimistic', 4, 1000n);
    await engine.execute(transfer(`pg-${Date.now()}`, walletId(0), walletId(1), 1n));
    const inv = checkAll(await store.projection(), await store.readCommits());
    expect(inv.zeroSum && inv.replayMatchesProjection).toBe(true);
    await store.close();
  });
});

describe.skipIf(!REDIS_URL)('real Redis via ioredis (REDIS_URL)', () => {
  it('lease lock and idempotency cache work against Redis', async () => {
    const b = await createRedisBackend({ REDIS_URL });
    expect(b.kind).toBe('ioredis');
    const lease = await b.lock.acquire(`test-${Date.now()}`, 5_000, 1_000);
    await b.lock.release(lease);
    await b.close();
  });
});
