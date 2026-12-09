import type { CrashTrialResult } from '../src/sim/crash-trial.ts';
import type { BenchPlan } from './configs.ts';
import type { ReplayPoint } from './replay.ts';
import type { NettingPoint } from './settlement.ts';
import type { RunMetrics } from './throughput.ts';

export type TaggedRun = RunMetrics & { readonly configId: string; readonly configLabel: string };

export interface CrashSummary {
  readonly trials: number;
  readonly crashed: number;
  readonly totalViolations: number;
  readonly passed: Readonly<Record<string, number>>;
  readonly byMode: Readonly<Record<string, { trials: number; crashed: number; passed: Readonly<Record<string, number>> }>>;
  readonly byPoint: Readonly<Record<string, { trials: number; crashed: number; violations: number }>>;
  readonly meanRecoveryMs: number;
  readonly tornTailTrials: number;
  readonly ackedTotal: number;
  readonly retriedTotal: number;
}

/** Shape of results/metrics.json. */
export interface BenchMetrics {
  readonly project: string;
  readonly generatedAt: string;
  readonly mode: 'full' | 'quick';
  readonly seed: number;
  readonly wallTimeSec: number;
  readonly environment: Record<string, unknown>;
  readonly backends: Record<string, string>;
  readonly fsyncProbe: { medianMs: number; p99Ms: number; samples: number };
  readonly plan: BenchPlan;
  readonly throughputSweep: readonly TaggedRun[];
  readonly skewSweep: readonly TaggedRun[];
  readonly noFsyncReference: readonly TaggedRun[];
  readonly replay: readonly ReplayPoint[];
  readonly crash: { readonly summary: CrashSummary; readonly trials: readonly CrashTrialResult[] };
  readonly settlement: readonly NettingPoint[];
  readonly eventTypeMix: Readonly<Record<string, number>>;
}

/** Aggregate crash-trial outcomes per invariant, crash mode and crash point. */
export function summarizeCrash(trials: readonly CrashTrialResult[]): CrashSummary {
  const keys = trials[0] ? Object.keys(trials[0].invariants) : [];
  const count = (ts: readonly CrashTrialResult[]): Record<string, number> =>
    Object.fromEntries(keys.map((k) => [k, ts.filter((t) => (t.invariants as unknown as Record<string, boolean>)[k]).length]));
  const violations = (t: CrashTrialResult): number => Object.values(t.invariants).filter((ok) => !ok).length;
  const group = <K extends string>(key: (t: CrashTrialResult) => K): Map<K, CrashTrialResult[]> =>
    trials.reduce((m, t) => m.set(key(t), [...(m.get(key(t)) ?? []), t]), new Map<K, CrashTrialResult[]>());
  return {
    trials: trials.length,
    crashed: trials.filter((t) => t.crashed).length,
    totalViolations: trials.reduce((a, t) => a + violations(t), 0),
    passed: count(trials),
    byMode: Object.fromEntries([...group((t) => t.crashMode)].map(([k, ts]) => [k, { trials: ts.length, crashed: ts.filter((t) => t.crashed).length, passed: count(ts) }])),
    byPoint: Object.fromEntries([...group((t) => t.point)].map(([k, ts]) => [k, {
      trials: ts.length,
      crashed: ts.filter((t) => t.crashed).length,
      violations: ts.reduce((a, t) => a + violations(t), 0),
    }])),
    meanRecoveryMs: trials.reduce((a, t) => a + t.recoveryMs, 0) / Math.max(1, trials.length),
    tornTailTrials: trials.filter((t) => t.tornBytes > 0).length,
    ackedTotal: trials.reduce((a, t) => a + t.acked, 0),
    retriedTotal: trials.reduce((a, t) => a + t.retried, 0),
  };
}
