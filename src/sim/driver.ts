import { performance } from 'node:perf_hooks';
import type { Command, CommandKind, CommandResult } from '../domain/commands.ts';
import { RetryExhaustedError } from '../domain/errors.ts';
import type { LedgerEngine } from '../engine/ledger-engine.ts';

/** A command source for one client (e.g. `PaymentWorkload`). */
export interface CommandSource {
  next(): Command;
  observe(cmd: Command, result: CommandResult): void;
}

export interface DriveOptions {
  readonly engine: LedgerEngine;
  readonly sources: readonly CommandSource[];
  /** Stop issuing new commands after this many ms. */
  readonly durationMs: number;
  /** Optional cap on commands per client. */
  readonly maxPerClient?: number;
}

/** Raw measurements of a closed-loop run. */
export interface DriveResult {
  readonly elapsedMs: number;
  readonly completed: number;
  readonly accepted: number;
  readonly rejected: number;
  /** Commands that exhausted OCC retries (counted as aborted). */
  readonly exhausted: number;
  /** Total commit attempts (completed + conflicts). */
  readonly attempts: number;
  /** End-to-end latency (ms) of every completed command, including retries. */
  readonly latenciesMs: readonly number[];
  readonly byKind: Readonly<Record<string, number>>;
}

interface ClientTally {
  readonly latencies: number[];
  accepted: number;
  rejected: number;
  exhausted: number;
  attempts: number;
  readonly byKind: Map<CommandKind, number>;
}

async function runClient(engine: LedgerEngine, src: CommandSource, deadline: number, max: number): Promise<ClientTally> {
  const tally: ClientTally = { latencies: [], accepted: 0, rejected: 0, exhausted: 0, attempts: 0, byKind: new Map() };
  for (let i = 0; i < max && performance.now() < deadline; i += 1) {
    const cmd = src.next();
    const t0 = performance.now();
    try {
      const r = await engine.execute(cmd);
      tally.latencies.push(performance.now() - t0);
      tally.attempts += r.attempts;
      if (r.result.status === 'accepted') tally.accepted += 1;
      else tally.rejected += 1;
      tally.byKind.set(cmd.kind, (tally.byKind.get(cmd.kind) ?? 0) + 1);
      src.observe(cmd, r.result);
    } catch (err) {
      if (!(err instanceof RetryExhaustedError)) throw err;
      tally.exhausted += 1;
      tally.attempts += err.attempts;
    }
  }
  return tally;
}

/** Run every source as a concurrent closed-loop async client against one engine. */
export async function drive(opts: DriveOptions): Promise<DriveResult> {
  const t0 = performance.now();
  const deadline = t0 + opts.durationMs;
  const tallies = await Promise.all(
    opts.sources.map((s) => runClient(opts.engine, s, deadline, opts.maxPerClient ?? Number.POSITIVE_INFINITY)),
  );
  const elapsedMs = performance.now() - t0;
  const byKind: Record<string, number> = {};
  tallies.forEach((t) => t.byKind.forEach((v, k) => (byKind[k] = (byKind[k] ?? 0) + v)));
  const sum = (f: (t: ClientTally) => number): number => tallies.reduce((a, t) => a + f(t), 0);
  return {
    elapsedMs,
    completed: sum((t) => t.latencies.length),
    accepted: sum((t) => t.accepted),
    rejected: sum((t) => t.rejected),
    exhausted: sum((t) => t.exhausted),
    attempts: sum((t) => t.attempts),
    latenciesMs: tallies.flatMap((t) => t.latencies),
    byKind,
  };
}
