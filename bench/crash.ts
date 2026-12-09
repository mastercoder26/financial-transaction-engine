import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCrashTrial, type CrashTrialResult } from '../src/sim/crash-trial.ts';
import { mulberry32, randInt } from '../src/sim/rng.ts';
import { CRASH_POINTS, type CrashPoint } from '../src/store/wal/faults.ts';

/** Upper bound for the `nth` hit per crash point, sized to the trial workload (4 clients x 40 commands). */
const MAX_NTH: Readonly<Record<CrashPoint, number>> = {
  beforeWalWrite: 45,
  tornWalWrite: 45,
  afterWalWriteBeforeFsync: 45,
  afterFsyncBeforeApply: 45,
  midApply: 140,
  snapshotBeforeRename: 8,
  snapshotAfterRename: 8,
};

/** Run `n` crash trials cycling through crash points, crash modes, concurrency modes and visibility. */
export async function crashTrials(n: number, seed: number, fsync: boolean): Promise<readonly CrashTrialResult[]> {
  const root = await mkdtemp(join(tmpdir(), 'fte-crash-'));
  const random = mulberry32(seed);
  const out: CrashTrialResult[] = [];
  try {
    for (let i = 0; i < n; i += 1) {
      const point = CRASH_POINTS[i % CRASH_POINTS.length] as CrashPoint;
      out.push(await runCrashTrial({
        dir: join(root, `t${i}`),
        seed: seed + i,
        point,
        nth: randInt(random, 1, MAX_NTH[point]),
        crashMode: i % 2 === 0 ? 'process' : 'power',
        concurrency: Math.floor(i / 2) % 2 === 0 ? 'optimistic' : 'pessimistic',
        visibility: Math.floor(i / 4) % 2 === 0 ? 'durable' : 'sequenced',
        fsync,
      }));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  return out;
}
