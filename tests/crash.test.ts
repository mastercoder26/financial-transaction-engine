import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCrashTrial } from '../src/sim/crash-trial.ts';
import { mulberry32, randInt } from '../src/sim/rng.ts';
import { CRASH_POINTS } from '../src/store/wal/faults.ts';
import { tempDir } from './helpers.ts';

/** Upper bound of the `nth` hit to target per crash point for the small trial workload. */
const MAX_NTH: Record<string, number> = {
  beforeWalWrite: 40,
  tornWalWrite: 40,
  afterWalWriteBeforeFsync: 40,
  afterFsyncBeforeApply: 40,
  midApply: 120,
  snapshotBeforeRename: 6,
  snapshotAfterRename: 6,
};

describe('crash-injection recovery (property test)', () => {
  it('invariants hold after crashes at many random points, modes and concurrency schemes', async () => {
    const { dir, cleanup } = await tempDir('fte-crash-');
    const random = mulberry32(2026);
    const trials = 140;
    let crashed = 0;
    for (let i = 0; i < trials; i += 1) {
      const point = CRASH_POINTS[i % CRASH_POINTS.length]!;
      const result = await runCrashTrial({
        dir: join(dir, `t${i}`),
        seed: 1000 + i,
        point,
        nth: randInt(random, 1, MAX_NTH[point] ?? 20),
        crashMode: i % 2 ? 'power' : 'process',
        concurrency: i % 3 ? 'optimistic' : 'pessimistic',
        visibility: i % 4 < 2 ? 'durable' : 'sequenced',
      });
      if (result.crashed) crashed += 1;
      const failed = Object.entries(result.invariants).filter(([, ok]) => !ok).map(([k]) => k);
      expect(failed, `trial ${i} (${point}, ${result.crashMode}, ${result.visibility}, nth=${result.nth})`).toEqual([]);
    }
    expect(crashed).toBeGreaterThan(trials * 0.6);
    await cleanup();
  });

  it('a torn write under power-loss semantics loses only unacknowledged commits', async () => {
    const { dir, cleanup } = await tempDir('fte-torn-');
    const r = await runCrashTrial({ dir, seed: 9, point: 'tornWalWrite', nth: 5, crashMode: 'power', concurrency: 'optimistic' });
    expect(r.crashed).toBe(true);
    expect(r.acked).toBeLessThan(r.issued);
    expect(Object.values(r.invariants).every(Boolean)).toBe(true);
    await cleanup();
  });
});
