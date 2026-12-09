import { mkdtemp, rm } from 'node:fs/promises';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { LedgerEngine, type ConcurrencyMode } from '../src/engine/ledger-engine.ts';
import { drive, type DriveResult } from '../src/sim/driver.ts';
import { deriveSeed, mulberry32 } from '../src/sim/rng.ts';
import { mean, median, percentile } from '../src/sim/stats.ts';
import { fundingCommands, PaymentWorkload, simulationAccounts } from '../src/sim/workload.ts';
import { PgliteDatabase } from '../src/store/sql/pglite-db.ts';
import { SqlLedgerStore } from '../src/store/sql/sql-store.ts';
import type { LedgerStore } from '../src/store/store.ts';
import { WalLedgerStore, type Visibility } from '../src/store/wal/wal-store.ts';
import { checkAll } from '../src/verify/invariants.ts';

export type BackendName = 'wal' | 'pglite';

export interface RunConfig {
  readonly backend: BackendName;
  readonly mode: ConcurrencyMode;
  readonly clients: number;
  readonly zipfS: number;
  readonly accounts: number;
  readonly warmupMs: number;
  /** Total measured time, split into `windows` equal windows (throughput = median window). */
  readonly durationMs: number;
  readonly windows: number;
  readonly seed: number;
  readonly fsync: boolean;
  /** WAL only: `durable` (classic) or `sequenced` (early visibility / early lock release). */
  readonly visibility: Visibility;
}

export interface RunMetrics {
  readonly config: RunConfig;
  readonly storeBackend: string;
  /** Median of per-window throughputs (robust to transient interference from other host load). */
  readonly throughputTps: number;
  readonly windowTps: readonly number[];
  /** 1-minute host load average when the point started (other jobs share the machine). */
  readonly hostLoad1m: number;
  readonly completed: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly exhausted: number;
  readonly attempts: number;
  /** Fraction of commit attempts that failed OCC validation. */
  readonly conflictRate: number;
  /** Retries per completed command. */
  readonly retriesPerTx: number;
  readonly latencyMs: { readonly p50: number; readonly p90: number; readonly p99: number; readonly p999: number; readonly mean: number; readonly max: number };
  readonly byKind: Readonly<Record<string, number>>;
  readonly walBatches?: number;
  readonly walMeanBatch?: number;
  readonly invariantsOk: boolean;
  readonly eventTypeCounts: Readonly<Record<string, number>>;
}

interface OpenedStore {
  readonly store: LedgerStore;
  readonly walStats?: () => { batches: number; records: number };
  readonly dispose: () => Promise<void>;
}

async function openStore(cfg: RunConfig): Promise<OpenedStore> {
  if (cfg.backend === 'pglite') {
    const store = await SqlLedgerStore.open(await PgliteDatabase.create());
    return { store, dispose: () => store.close() };
  }
  const dir = await mkdtemp(join(tmpdir(), 'fte-bench-'));
  const store = await WalLedgerStore.open({ dir, fsync: cfg.fsync, snapshotEvery: 20_000, visibility: cfg.visibility });
  return {
    store,
    walStats: () => store.walStats,
    dispose: async () => {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function sources(cfg: RunConfig, phase: string): PaymentWorkload[] {
  const perm = PaymentWorkload.permutation(cfg.accounts, mulberry32(cfg.seed));
  return Array.from({ length: cfg.clients }, (_, c) =>
    new PaymentWorkload(
      { accounts: cfg.accounts, zipfS: cfg.zipfS, minAmount: 100, maxAmount: 10_000 },
      `${phase}${c}`,
      mulberry32(deriveSeed(cfg.seed, c + (phase === 'w' ? 10_000 : 0))),
      perm,
    ));
}

/** Merge measurement windows into one result. */
function pool(rs: readonly DriveResult[]): DriveResult {
  const sum = (f: (r: DriveResult) => number): number => rs.reduce((a, r) => a + f(r), 0);
  const byKind: Record<string, number> = {};
  rs.forEach((r) => Object.entries(r.byKind).forEach(([k, v]) => (byKind[k] = (byKind[k] ?? 0) + v)));
  return {
    elapsedMs: sum((r) => r.elapsedMs),
    completed: sum((r) => r.completed),
    accepted: sum((r) => r.accepted),
    rejected: sum((r) => r.rejected),
    exhausted: sum((r) => r.exhausted),
    attempts: sum((r) => r.attempts),
    latenciesMs: rs.flatMap((r) => r.latenciesMs),
    byKind,
  };
}

const tps = (r: DriveResult): number => (r.accepted + r.rejected) / (r.elapsedMs / 1000);

function summarize(
  cfg: RunConfig,
  store: LedgerStore,
  windows: readonly DriveResult[],
  hostLoad1m: number,
): Omit<RunMetrics, 'invariantsOk' | 'eventTypeCounts'> {
  const r = pool(windows);
  const sorted = [...r.latenciesMs].sort((a, b) => a - b);
  const conflicts = r.attempts - r.completed;
  return {
    config: cfg,
    storeBackend: store.backend,
    throughputTps: median(windows.map(tps)),
    windowTps: windows.map(tps),
    hostLoad1m,
    completed: r.completed,
    accepted: r.accepted,
    rejected: r.rejected,
    exhausted: r.exhausted,
    attempts: r.attempts,
    conflictRate: r.attempts > 0 ? conflicts / r.attempts : 0,
    retriesPerTx: r.completed > 0 ? conflicts / r.completed : 0,
    latencyMs: {
      p50: percentile(sorted, 50),
      p90: percentile(sorted, 90),
      p99: percentile(sorted, 99),
      p999: percentile(sorted, 99.9),
      mean: mean(sorted),
      max: sorted.at(-1) ?? Number.NaN,
    },
    byKind: r.byKind,
  };
}

/**
 * One measured point: fresh store, open + fund accounts, warm up, then a timed
 * closed-loop run with `clients` concurrent async clients. Invariants are verified
 * on the final state.
 */
export async function runPoint(cfg: RunConfig): Promise<RunMetrics> {
  const opened = await openStore(cfg);
  try {
    // Setup (not measured): every funding transfer debits the single cash account, so it
    // runs under ordered locks regardless of the mode being measured.
    const setup = new LedgerEngine(opened.store, { mode: 'pessimistic' });
    await setup.openAccounts(simulationAccounts(cfg.accounts));
    await Promise.all(fundingCommands(cfg.accounts, 1_000_000_000n).map((c) => setup.execute(c)));
    const engine = new LedgerEngine(opened.store, { mode: cfg.mode, random: mulberry32(cfg.seed ^ 0x5eed) });
    await drive({ engine, sources: sources(cfg, 'w'), durationMs: cfg.warmupMs });
    const hostLoad1m = loadavg()[0] ?? 0;
    const before = opened.walStats?.();
    const measured = sources(cfg, 'c');
    const windows: DriveResult[] = [];
    for (let w = 0; w < cfg.windows; w += 1) {
      windows.push(await drive({ engine, sources: measured, durationMs: cfg.durationMs / cfg.windows }));
    }
    const after = opened.walStats?.();
    const commits = await opened.store.readCommits();
    const inv = checkAll(await opened.store.projection(), commits);
    const eventTypeCounts: Record<string, number> = {};
    commits.forEach((c) => c.events.forEach((e) => (eventTypeCounts[e.type] = (eventTypeCounts[e.type] ?? 0) + 1)));
    const batches = before && after ? after.batches - before.batches : undefined;
    const records = before && after ? after.records - before.records : undefined;
    return {
      ...summarize(cfg, opened.store, windows, hostLoad1m),
      ...(batches !== undefined && records !== undefined ? { walBatches: batches, walMeanBatch: batches ? records / batches : 0 } : {}),
      invariantsOk: Object.values(inv).every(Boolean),
      eventTypeCounts,
    };
  } finally {
    await opened.dispose();
  }
}
