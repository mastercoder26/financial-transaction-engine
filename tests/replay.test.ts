import { appendFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listSegments } from '../src/store/wal/segments.ts';
import { recover } from '../src/store/wal/recovery.ts';
import { LedgerState } from '../src/state/ledger-state.ts';
import { drive } from '../src/sim/driver.ts';
import { mulberry32 } from '../src/sim/rng.ts';
import { PaymentWorkload } from '../src/sim/workload.ts';
import { checkAll, replayMatches, sameEntities } from '../src/verify/invariants.ts';
import type { LedgerEngine } from '../src/engine/ledger-engine.ts';
import { openWal, seedLedger, tempDir } from './helpers.ts';

async function load(engine: LedgerEngine, accounts: number, perClient: number, seed = 7): Promise<void> {
  const perm = PaymentWorkload.permutation(accounts, mulberry32(seed));
  const sources = Array.from({ length: 4 }, (_, c) =>
    new PaymentWorkload({ accounts, zipfS: 0.9, minAmount: 1, maxAmount: 500 }, `c${c}`, mulberry32(seed + c + 1), perm));
  await drive({ engine, sources, durationMs: 60_000, maxPerClient: perClient });
}

describe('event sourcing: replay, snapshots, recovery', () => {
  it('folding the event log reproduces the projection exactly (incl. versions)', async () => {
    const { dir, cleanup } = await tempDir();
    const store = await openWal(dir, { snapshotEvery: 0 });
    const engine = await seedLedger(store, 'optimistic', 20, 50_000n);
    await load(engine, 20, 150);
    const commits = await store.readCommits();
    const projection = await store.projection();
    expect(replayMatches(commits, projection)).toBe(true);
    const types = new Set(commits.flatMap((c) => c.events.map((e) => e.type)));
    for (const t of ['AccountOpened', 'TransferRequested', 'Posted', 'HoldPlaced', 'HoldCaptured', 'HoldReleased', 'Refunded']) {
      expect(types.has(t as never)).toBe(true);
    }
    expect(Object.values(checkAll(projection, commits)).every(Boolean)).toBe(true);
    await store.close();
    await cleanup();
  });

  it('snapshot + tail replay equals full replay, and re-opening restores identical state', async () => {
    const { dir, cleanup } = await tempDir();
    const store = await openWal(dir, { snapshotEvery: 100 });
    const engine = await seedLedger(store, 'pessimistic', 16, 50_000n);
    await load(engine, 16, 120);
    const before = await store.projection();
    await store.close();

    const names = await readdir(dir);
    expect(names.some((n) => n.startsWith('snapshot-'))).toBe(true);
    expect((await listSegments(dir)).length).toBeGreaterThan(1);

    const viaSnap = await recover(dir, { useSnapshot: true });
    const full = await recover(dir, { useSnapshot: false });
    expect(viaSnap.snapshotCommitSeq).toBeGreaterThan(0);
    expect(viaSnap.recordsReplayed).toBeLessThan(full.recordsReplayed);
    expect(sameEntities(viaSnap.state.snapshot(), full.state.snapshot())).toBe(true);
    expect(sameEntities(full.state.snapshot(), before)).toBe(true);

    const reopened = await openWal(dir, { snapshotEvery: 100 });
    expect(sameEntities(await reopened.projection(), before)).toBe(true);
    expect(reopened.state.lastCommitSeq).toBe(LedgerState.replay(await reopened.readCommits()).lastCommitSeq);
    await reopened.close();
    await cleanup();
  });

  it('a torn tail is truncated on recovery and the store keeps working', async () => {
    const { dir, cleanup } = await tempDir();
    const store = await openWal(dir, { snapshotEvery: 0 });
    const engine = await seedLedger(store, 'optimistic', 4, 1000n);
    await load(engine, 4, 10);
    const before = await store.projection();
    await store.close();
    const seg = (await listSegments(dir)).at(-1)!;
    const size = (await stat(seg.path)).size;
    await appendFile(seg.path, Buffer.from([0x20, 0x00, 0x00, 0x00, 0xde, 0xad, 0xbe]));

    const reopened = await openWal(dir, { snapshotEvery: 0 });
    expect(reopened.recovery.tornBytes).toBe(7);
    expect((await stat(seg.path)).size).toBe(size);
    expect(sameEntities(await reopened.projection(), before)).toBe(true);
    await reopened.close();
    await cleanup();
  });

  it('a corrupt newest snapshot falls back to an older snapshot or the full log', async () => {
    const { dir, cleanup } = await tempDir();
    const store = await openWal(dir, { snapshotEvery: 60 });
    const engine = await seedLedger(store, 'optimistic', 8, 10_000n);
    await load(engine, 8, 60);
    const before = await store.projection();
    await store.close();
    const snaps = (await readdir(dir)).filter((n) => n.startsWith('snapshot-')).sort();
    await writeFile(join(dir, snaps.at(-1)!), '{"truncated":');
    const reopened = await openWal(dir);
    expect(sameEntities(await reopened.projection(), before)).toBe(true);
    await reopened.close();
    await cleanup();
  });
});
