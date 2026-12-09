import { describe, expect, it } from 'vitest';
import { buildChartData } from '../bench/charts.ts';
import { ENGINE_CONFIGS, QUICK_PLAN } from '../bench/configs.ts';
import { crashTrials } from '../bench/crash.ts';
import { summarizeCrash, type BenchMetrics, type TaggedRun } from '../bench/metrics.ts';
import { replayPoint } from '../bench/replay.ts';
import { generatePaymentLog, nettingPoint } from '../bench/settlement.ts';
import { runPoint } from '../bench/throughput.ts';

describe('benchmark pipeline smoke test (tiny sizes, does not touch results/)', () => {
  it('measures every engine config, recovery, crashes and netting, and emits 6 contract panels', async () => {
    const plan = { ...QUICK_PLAN, accounts: 50, clientSweep: [4], skewSweep: [0, 1.1], skewClients: 4 };
    const runs: TaggedRun[] = [];
    for (const c of ENGINE_CONFIGS) {
      for (const s of plan.skewSweep) {
        const m = await runPoint({ backend: c.backend, mode: c.mode, visibility: c.visibility, clients: 4, zipfS: s,
          accounts: plan.accounts, warmupMs: 20, durationMs: 120, windows: 2, seed: 1, fsync: false });
        expect(m.invariantsOk).toBe(true);
        expect(m.completed).toBeGreaterThan(0);
        runs.push({ ...m, configId: c.id, configLabel: c.label });
      }
    }
    const replay = [await replayPoint(1500, { accounts: 50, reps: 1, seed: 1, snapshotEvery: 500 })];
    expect(replay[0]!.statesMatch).toBe(true);
    const trials = await crashTrials(7, 5, false);
    const summary = summarizeCrash(trials);
    expect(summary.totalViolations).toBe(0);
    const payments = await generatePaymentLog(50, 4, 150, 1);
    const settlement = [await nettingPoint(payments, 4, 100)];
    expect(settlement[0]!.ledgerSettlementOk).toBe(true);
    expect(settlement[0]!.multilateralReductionPct).toBeGreaterThan(0);

    const metrics: BenchMetrics = {
      project: 'financial-transaction-engine', generatedAt: '2026-01-01T00:00:00Z', mode: 'quick', seed: 1, wallTimeSec: 0,
      environment: {}, backends: {}, fsyncProbe: { medianMs: 0, p99Ms: 0, samples: 0 }, plan,
      throughputSweep: runs.filter((r) => r.config.zipfS === 0), skewSweep: runs, noFsyncReference: [],
      replay, crash: { summary, trials }, settlement, eventTypeMix: {},
    };
    const chart = buildChartData(metrics) as { panels: { kind: string; title: string }[] };
    expect(chart.panels.map((p) => p.kind)).toEqual(['line', 'line', 'bar', 'bar', 'line', 'bar']);
    expect(chart.panels.map((p) => p.title.slice(0, 3))).toEqual(['(a)', '(b)', '(c)', '(d)', '(e)', '(f)']);
  });
});
