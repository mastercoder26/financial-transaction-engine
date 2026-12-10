import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LedgerEngine } from '../src/engine/ledger-engine.ts';
import { drive } from '../src/sim/driver.ts';
import { deriveSeed, mulberry32 } from '../src/sim/rng.ts';
import { median } from '../src/sim/stats.ts';
import { fundingCommands, PaymentWorkload, simulationAccounts } from '../src/sim/workload.ts';
import { listSegments, listSnapshots } from '../src/store/wal/segments.ts';
import { recover } from '../src/store/wal/recovery.ts';
import { WalLedgerStore } from '../src/store/wal/wal-store.ts';
import { sameEntities } from '../src/verify/invariants.ts';

export interface ReplayPoint {
  readonly targetEvents: number;
  readonly events: number;
  readonly commits: number;
  readonly walBytes: number;
  readonly snapshotBytes: number;
  readonly snapshotEvery: number;
  readonly fullReplayMs: readonly number[];
  readonly snapshotReplayMs: readonly number[];
  readonly fullReplayMedianMs: number;
  readonly snapshotReplayMedianMs: number;
  readonly tailRecordsReplayed: number;
  readonly statesMatch: boolean;
}

async function buildLog(dir: string, targetEvents: number, accounts: number, seed: number, snapshotEvery: number): Promise<void> {
  const store = await WalLedgerStore.open({ dir, fsync: false, snapshotEvery, visibility: 'sequenced' });
  const setup = new LedgerEngine(store, { mode: 'pessimistic' });
  await setup.openAccounts(simulationAccounts(accounts));
  await Promise.all(fundingCommands(accounts, 1_000_000_000n).map((c) => setup.execute(c)));
  const engine = new LedgerEngine(store, { mode: 'pessimistic' });
  const perm = PaymentWorkload.permutation(accounts, mulberry32(seed));
  let round = 0;
  while (store.state.lastSeq < targetEvents) {
    const remainingCommits = Math.ceil((targetEvents - store.state.lastSeq) / 1.8);
    const clients = 32;
    const sources = Array.from({ length: clients }, (_, c) =>
      new PaymentWorkload({ accounts, zipfS: 0.8, minAmount: 100, maxAmount: 10_000 }, `r${round}c${c}`, mulberry32(deriveSeed(seed + round, c)), perm));
    await drive({ engine, sources, durationMs: 600_000, maxPerClient: Math.max(1, Math.ceil(remainingCommits / clients)) });
    round += 1;
  }
  await store.close();
}

async function dirBytes(paths: readonly string[]): Promise<number> {
  const sizes = await Promise.all(paths.map(async (p) => (await stat(p)).size));
  return sizes.reduce((a, b) => a + b, 0);
}

/**
 * Recovery cost vs log size: build a WAL of ~`targetEvents` events, then time
 * (a) full replay of every segment and (b) newest snapshot + tail replay.
 */
export async function replayPoint(targetEvents: number, opts: { accounts: number; reps: number; seed: number; snapshotEvery: number }): Promise<ReplayPoint> {
  const dir = await mkdtemp(join(tmpdir(), 'fte-replay-'));
  try {
    await buildLog(dir, targetEvents, opts.accounts, opts.seed, opts.snapshotEvery);
    const full: number[] = [];
    const snap: number[] = [];
    let statesMatch = true;
    let tail = 0;
    let events = 0;
    let commits = 0;
    for (let i = 0; i < opts.reps; i += 1) {
      const f = await recover(dir, { useSnapshot: false });
      const s = await recover(dir, { useSnapshot: true });
      full.push(f.elapsedMs);
      snap.push(s.elapsedMs);
      statesMatch &&= sameEntities(f.state.snapshot(), s.state.snapshot());
      tail = s.recordsReplayed;
      events = f.state.lastSeq;
      commits = f.state.lastCommitSeq;
    }
    const segs = await listSegments(dir);
    const snaps = await listSnapshots(dir);
    return {
      targetEvents,
      events,
      commits,
      walBytes: await dirBytes(segs.map((s) => s.path)),
      snapshotBytes: snaps[0] ? (await stat(snaps[0].path)).size : 0,
      snapshotEvery: opts.snapshotEvery,
      fullReplayMs: full,
      snapshotReplayMs: snap,
      fullReplayMedianMs: median(full),
      snapshotReplayMedianMs: median(snap),
      tailRecordsReplayed: tail,
      statesMatch,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
