import { sig } from '../src/sim/stats.ts';
import { ENGINE_CONFIGS } from './configs.ts';
import type { BenchMetrics } from './metrics.ts';
import type { RunMetrics } from './throughput.ts';

type Panel = Record<string, unknown>;

const byConfig = (runs: readonly (RunMetrics & { configId: string })[], id: string) => runs.filter((r) => r.configId === id);
const usd = (minor: string): number => Number(BigInt(minor) / 100n) / 1000;

function throughputPanel(m: BenchMetrics): Panel {
  return {
    kind: 'line',
    title: `(a) Throughput vs concurrent clients (Zipf s=${m.plan.sweepZipfS})`,
    x_label: 'Concurrent clients (log scale)',
    y_label: 'Committed tx/s (log scale)',
    x_scale: 'log',
    y_scale: 'log',
    series: ENGINE_CONFIGS.map((c) => {
      const runs = byConfig(m.throughputSweep, c.id);
      return { name: c.label, color: c.color, x: runs.map((r) => r.config.clients), y: runs.map((r) => sig(r.throughputTps)) };
    }),
  };
}

function latencyPanel(m: BenchMetrics): Panel {
  // [config, p99 colour, p50 colour]: the renderer has no dash styles, so p50 gets its own hue.
  const picks = [
    ['wal-pess', '#33658A', '#6C757D'],
    ['wal-pess-elr', '#2A9D8F', '#E09F3E'],
    ['pglite-pess', '#5E548E', '#E76F51'],
  ] as const;
  const series = picks.flatMap(([id, c99, c50]) => {
    const c = ENGINE_CONFIGS.find((x) => x.id === id)!;
    const runs = byConfig(m.skewSweep, id);
    const x = runs.map((r) => r.config.zipfS);
    return [
      { name: `${c.label} p99`, color: c99, x, y: runs.map((r) => sig(r.latencyMs.p99)) },
      { name: `${c.label} p50`, color: c50, x, y: runs.map((r) => sig(r.latencyMs.p50)) },
    ];
  });
  return {
    kind: 'line',
    title: `(b) p50 / p99 latency vs contention skew (${m.plan.skewClients} clients)`,
    x_label: 'Zipf skew s (0 = uniform)',
    y_label: 'Latency (ms, log scale)',
    y_scale: 'log',
    series,
  };
}

function abortPanel(m: BenchMetrics): Panel {
  const ids = ['wal-occ', 'wal-occ-ev', 'pglite-occ'];
  return {
    kind: 'bar',
    title: `(c) OCC abort rate vs contention (${m.plan.skewClients} clients)`,
    x_label: 'Zipf skew s',
    y_label: 'Aborted commit attempts (%)',
    groups: m.plan.skewSweep.map((s) => `s=${s}`),
    series: ids.map((id) => {
      const c = ENGINE_CONFIGS.find((x) => x.id === id)!;
      return { name: c.label, color: c.color, values: byConfig(m.skewSweep, id).map((r) => sig(100 * r.conflictRate)) };
    }),
  };
}

function nettingPanel(m: BenchMetrics): Panel {
  return {
    kind: 'bar',
    title: '(d) Settlement netting: gross vs net obligations',
    x_label: 'Participants (multilateral reduction)',
    y_label: 'Obligations per run ($ thousands)',
    groups: m.settlement.map((p) => `${p.participants} (-${p.multilateralReductionPct.toFixed(1)}%)`),
    series: [
      { name: 'gross', color: '#6C757D', values: m.settlement.map((p) => sig(usd(p.grossMinor))) },
      { name: 'bilateral net', color: '#33658A', values: m.settlement.map((p) => sig(usd(p.bilateralMinor))) },
      { name: 'multilateral net', color: '#2A9D8F', values: m.settlement.map((p) => sig(usd(p.multilateralMinor))) },
    ],
  };
}

function recoveryPanel(m: BenchMetrics): Panel {
  const violations = m.crash.summary.totalViolations;
  const suffix = violations === 0 ? ` — 0 violations / ${m.crash.summary.trials} crash trials` : '';
  return {
    kind: 'line',
    title: `(e) Recovery replay time vs log size${suffix}`,
    x_label: 'Events in log (log scale)',
    y_label: 'Recovery time (ms, log scale)',
    x_scale: 'log',
    y_scale: 'log',
    series: [
      { name: 'full log replay', color: '#C83E4D', x: m.replay.map((r) => r.events), y: m.replay.map((r) => sig(r.fullReplayMedianMs)), annotate_extrema: true },
      { name: `snapshot (every ${m.plan.snapshotEvery / 1000}k ev) + tail`, color: '#2A9D8F', x: m.replay.map((r) => r.events), y: m.replay.map((r) => sig(r.snapshotReplayMedianMs)) },
    ],
  };
}

const INVARIANT_LABELS: Readonly<Record<string, string>> = {
  zeroSum: 'sum of\nbalances=0',
  noOverdraft: 'no\noverdraft',
  holdsConsistent: 'holds\nconsistent',
  uniqueIdempotency: 'unique\nidem. key',
  replayMatchesProjection: 'replay =\nprojection',
  ackedDurable: 'acked\ndurable',
  exactlyOnceAfterRetry: 'exactly\nonce',
  snapshotMatchesFullReplay: 'snapshot\n= full',
};

function invariantPanel(m: BenchMetrics): Panel {
  const s = m.crash.summary;
  const keys = Object.keys(INVARIANT_LABELS);
  return {
    kind: 'bar',
    title: `(f) Invariant checks passed across ${s.trials} crash trials (${s.crashed} crashed)`,
    x_label: 'Invariant',
    y_label: 'Trials passed',
    groups: keys.map((k) => INVARIANT_LABELS[k]),
    series: [
      { name: `process kill (n=${s.byMode['process']?.trials ?? 0})`, color: '#33658A', values: keys.map((k) => s.byMode['process']?.passed[k] ?? 0) },
      { name: `power loss + torn tail (n=${s.byMode['power']?.trials ?? 0})`, color: '#E09F3E', values: keys.map((k) => s.byMode['power']?.passed[k] ?? 0) },
    ],
  };
}

/** Build chart_data.json (6 panels, CHART_CONTRACT schema) from measured metrics. */
export function buildChartData(m: BenchMetrics): Record<string, unknown> {
  return {
    project: 'financial-transaction-engine',
    title: 'Financial Transaction Engine — double-entry, event-sourced, WAL vs PostgreSQL (PGlite)',
    generated_at: m.generatedAt,
    panels: [throughputPanel(m), latencyPanel(m), abortPanel(m), nettingPanel(m), recoveryPanel(m), invariantPanel(m)],
  };
}
