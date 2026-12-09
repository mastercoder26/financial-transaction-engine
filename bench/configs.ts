import type { ConcurrencyMode } from '../src/engine/ledger-engine.ts';
import type { Visibility } from '../src/store/wal/wal-store.ts';
import type { BackendName } from './throughput.ts';

/** A benchmarked engine configuration (backend x concurrency control x visibility). */
export interface EngineConfig {
  readonly id: string;
  readonly label: string;
  readonly backend: BackendName;
  readonly mode: ConcurrencyMode;
  readonly visibility: Visibility;
  readonly color: string;
}

export const ENGINE_CONFIGS: readonly EngineConfig[] = [
  { id: 'wal-occ', label: 'WAL OCC', backend: 'wal', mode: 'optimistic', visibility: 'durable', color: '#C83E4D' },
  { id: 'wal-pess', label: 'WAL pessimistic', backend: 'wal', mode: 'pessimistic', visibility: 'durable', color: '#33658A' },
  { id: 'wal-occ-ev', label: 'WAL OCC + early visibility', backend: 'wal', mode: 'optimistic', visibility: 'sequenced', color: '#E76F51' },
  { id: 'wal-pess-elr', label: 'WAL pessimistic + ELR', backend: 'wal', mode: 'pessimistic', visibility: 'sequenced', color: '#2A9D8F' },
  { id: 'pglite-occ', label: 'PGlite OCC', backend: 'pglite', mode: 'optimistic', visibility: 'durable', color: '#E09F3E' },
  { id: 'pglite-pess', label: 'PGlite pessimistic', backend: 'pglite', mode: 'pessimistic', visibility: 'durable', color: '#5E548E' },
];

/** Full and quick benchmark plans. */
export interface BenchPlan {
  readonly accounts: number;
  readonly warmupMs: number;
  readonly durationMs: number;
  readonly windows: number;
  readonly clientSweep: readonly number[];
  readonly sweepZipfS: number;
  readonly skewSweep: readonly number[];
  readonly skewClients: number;
  readonly noFsyncClients: readonly number[];
  readonly replayTargets: readonly number[];
  readonly replayReps: number;
  readonly snapshotEvery: number;
  readonly crashTrials: number;
  readonly crashFsync: boolean;
  readonly settlementClients: number;
  readonly settlementPerClient: number;
  readonly settlementParticipants: readonly number[];
  readonly settlementCycleSize: number;
  readonly fsyncProbeSamples: number;
}

export const FULL_PLAN: BenchPlan = {
  accounts: 1000,
  warmupMs: 500,
  durationMs: 3000,
  windows: 3,
  clientSweep: [1, 2, 4, 8, 16, 32, 64, 128],
  sweepZipfS: 0.8,
  skewSweep: [0, 0.4, 0.7, 0.9, 1.1, 1.3],
  skewClients: 64,
  noFsyncClients: [1, 8, 64],
  replayTargets: [10_000, 25_000, 50_000, 100_000, 200_000, 400_000],
  replayReps: 3,
  snapshotEvery: 10_000,
  crashTrials: 300,
  crashFsync: true,
  settlementClients: 32,
  settlementPerClient: 1000,
  settlementParticipants: [4, 8, 16, 32, 64],
  settlementCycleSize: 2000,
  fsyncProbeSamples: 300,
};

export const QUICK_PLAN: BenchPlan = {
  accounts: 300,
  warmupMs: 150,
  durationMs: 600,
  windows: 2,
  clientSweep: [1, 8, 32],
  sweepZipfS: 0.8,
  skewSweep: [0, 1.1],
  skewClients: 32,
  noFsyncClients: [8],
  replayTargets: [5_000, 20_000],
  replayReps: 1,
  snapshotEvery: 4_000,
  crashTrials: 28,
  crashFsync: false,
  settlementClients: 8,
  settlementPerClient: 300,
  settlementParticipants: [4, 16],
  settlementCycleSize: 500,
  fsyncProbeSamples: 50,
};
