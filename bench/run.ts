/**
 * Benchmark entry point: `npm run bench` (full) or `npm run bench -- --quick`.
 * Writes results/metrics.json (all raw measurements + environment) and
 * results/chart_data.json (6 dashboard panels). Progress goes to stdout.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { loadavg } from 'node:os';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { encodeJson } from '../src/state/codec.ts';
import { buildChartData } from './charts.ts';
import { ENGINE_CONFIGS, FULL_PLAN, QUICK_PLAN, type BenchPlan, type EngineConfig } from './configs.ts';
import { crashTrials } from './crash.ts';
import { environment, fsyncProbe } from './env.ts';
import { summarizeCrash, type BenchMetrics, type TaggedRun } from './metrics.ts';
import { replayPoint, type ReplayPoint } from './replay.ts';
import { generatePaymentLog, nettingPoint, type NettingPoint } from './settlement.ts';
import { runPoint } from './throughput.ts';

const { values: args } = parseArgs({ options: { quick: { type: 'boolean', default: false }, seed: { type: 'string', default: '20261210' } } });
const plan: BenchPlan = args.quick ? QUICK_PLAN : FULL_PLAN;
const seed = Number(args.seed);
const t0 = performance.now();
const log = (msg: string): void => {
  process.stdout.write(`[${((performance.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${msg}\n`);
};

async function point(c: EngineConfig, clients: number, zipfS: number, fsync = true): Promise<TaggedRun> {
  const m = await runPoint({
    backend: c.backend, mode: c.mode, visibility: c.visibility, clients, zipfS,
    accounts: plan.accounts, warmupMs: plan.warmupMs, durationMs: plan.durationMs, windows: plan.windows, seed, fsync,
  });
  log(`${c.id.padEnd(13)} clients=${String(clients).padStart(3)} s=${zipfS} fsync=${fsync} -> ${m.throughputTps.toFixed(0)} tx/s, p50 ${m.latencyMs.p50.toFixed(2)} ms, p99 ${m.latencyMs.p99.toFixed(2)} ms, aborts ${(100 * m.conflictRate).toFixed(1)}%, inv=${m.invariantsOk}`);
  if (!m.invariantsOk) throw new Error(`invariant violation in ${c.id}`);
  return { ...m, configId: c.id, configLabel: c.label };
}

async function sweep<T>(items: readonly T[], f: (x: T) => Promise<TaggedRun>): Promise<TaggedRun[]> {
  const out: TaggedRun[] = [];
  for (const x of items) out.push(await f(x));
  return out;
}

const env = environment();
log(`environment: ${JSON.stringify(env)}`);
const probe = await fsyncProbe(plan.fsyncProbeSamples);
log(`fsync probe: median ${probe.medianMs.toFixed(3)} ms, p99 ${probe.p99Ms.toFixed(3)} ms`);

log('--- throughput vs clients ---');
const throughputSweep = await sweep(ENGINE_CONFIGS.flatMap((c) => plan.clientSweep.map((n) => [c, n] as const)), ([c, n]) => point(c, n, plan.sweepZipfS));
log('--- latency / aborts vs skew ---');
const skewSweep = await sweep(ENGINE_CONFIGS.flatMap((c) => plan.skewSweep.map((s) => [c, s] as const)), ([c, s]) => point(c, plan.skewClients, s));
log('--- WAL without fsync (reference vs. non-durable PGlite) ---');
const ref = ENGINE_CONFIGS.filter((c) => c.id === 'wal-pess-elr');
const noFsyncReference = await sweep(ref.flatMap((c) => plan.noFsyncClients.map((n) => [c, n] as const)), ([c, n]) => point(c, n, plan.sweepZipfS, false));

log('--- recovery replay vs log size ---');
const replay: ReplayPoint[] = [];
for (const target of plan.replayTargets) {
  const r = await replayPoint(target, { accounts: plan.accounts, reps: plan.replayReps, seed, snapshotEvery: plan.snapshotEvery });
  log(`events=${r.events} wal=${(r.walBytes / 2 ** 20).toFixed(1)} MiB full=${r.fullReplayMedianMs.toFixed(1)} ms snapshot+tail=${r.snapshotReplayMedianMs.toFixed(1)} ms match=${r.statesMatch}`);
  replay.push(r);
}

log(`--- crash injection: ${plan.crashTrials} trials ---`);
const trials = await crashTrials(plan.crashTrials, seed, plan.crashFsync);
const crashSummary = summarizeCrash(trials);
log(`crash trials: ${crashSummary.crashed}/${crashSummary.trials} crashed, violations=${crashSummary.totalViolations}, torn tails=${crashSummary.tornTailTrials}`);

log('--- settlement netting ---');
const payments = await generatePaymentLog(plan.accounts, plan.settlementClients, plan.settlementPerClient, seed);
const settlement: NettingPoint[] = [];
for (const p of plan.settlementParticipants) {
  const n = await nettingPoint(payments, p, plan.settlementCycleSize);
  log(`participants=${p} cycles=${n.cycles} gross=${n.grossMinor} multilateral=${n.multilateralMinor} (-${n.multilateralReductionPct.toFixed(1)}%) ledgerOk=${n.ledgerSettlementOk}`);
  settlement.push(n);
}

const eventTypeMix: Record<string, number> = {};
[...throughputSweep, ...skewSweep].forEach((r) => Object.entries(r.eventTypeCounts).forEach(([k, v]) => (eventTypeMix[k] = (eventTypeMix[k] ?? 0) + v)));

const metrics: BenchMetrics = {
  project: 'financial-transaction-engine',
  generatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  mode: args.quick ? 'quick' : 'full',
  seed,
  wallTimeSec: Number(((performance.now() - t0) / 1000).toFixed(1)),
  environment: { ...env, loadAvgAtEnd: loadavg() },
  backends: {
    walStore: 'wal-file: from-scratch WAL on local APFS, group commit, FileHandle.datasync() per batch (fsync=true unless noted)',
    sqlStore: 'pglite: @electric-sql/pglite 0.6.1 in-memory (PostgreSQL compiled to WASM, single connection, no fsync); pg adapter NOT used',
    redis: 'InMemoryRedis (in-process Redis-interface adapter): FIFO lease lock for WAL pessimistic mode, idempotency cache in crash trials; ioredis NOT used',
  },
  fsyncProbe: probe,
  plan,
  throughputSweep,
  skewSweep,
  noFsyncReference,
  replay,
  crash: { summary: crashSummary, trials },
  settlement,
  eventTypeMix,
};

await mkdir(new URL('../results/', import.meta.url), { recursive: true });
const pretty = (v: unknown): string => JSON.stringify(JSON.parse(encodeJson(v)), null, 1);
await writeFile(new URL('../results/metrics.json', import.meta.url), pretty(metrics));
await writeFile(new URL('../results/chart_data.json', import.meta.url), JSON.stringify(buildChartData(metrics), null, 1));
log(`wrote results/metrics.json and results/chart_data.json (wall ${metrics.wallTimeSec}s)`);
