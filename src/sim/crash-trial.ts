import { rm } from 'node:fs/promises';
import type { Command, CommandResult } from '../domain/commands.ts';
import { StoreCrashedError } from '../domain/errors.ts';
import { LedgerEngine, type ConcurrencyMode } from '../engine/ledger-engine.ts';
import { IdempotencyCache } from '../cache/idempotency-cache.ts';
import { InMemoryRedis } from '../cache/memory-redis.ts';
import { encodeJson } from '../state/codec.ts';
import { plannedCrash, type CrashMode, type CrashPoint } from '../store/wal/faults.ts';
import { recover } from '../store/wal/recovery.ts';
import { WalLedgerStore, type Visibility } from '../store/wal/wal-store.ts';
import { checkAll, sameEntities, type InvariantResults } from '../verify/invariants.ts';
import { deriveSeed, mulberry32 } from './rng.ts';
import { fundingCommands, PaymentWorkload, simulationAccounts } from './workload.ts';

export interface CrashTrialConfig {
  readonly dir: string;
  readonly seed: number;
  readonly point: CrashPoint;
  readonly nth: number;
  readonly crashMode: CrashMode;
  readonly concurrency: ConcurrencyMode;
  readonly visibility?: Visibility;
  readonly accounts?: number;
  readonly clients?: number;
  readonly commandsPerClient?: number;
  readonly snapshotEvery?: number;
  readonly fsync?: boolean;
}

/** Invariants checked after every crash + recovery (+ client retries). */
export interface TrialInvariants extends InvariantResults {
  /** Every command acknowledged before the crash is present after recovery with the same result. */
  readonly ackedDurable: boolean;
  /** After retrying unacknowledged commands, every issued key is committed exactly once. */
  readonly exactlyOnceAfterRetry: boolean;
  /** Snapshot + tail replay yields the same state as full log replay. */
  readonly snapshotMatchesFullReplay: boolean;
}

export interface CrashTrialResult {
  readonly seed: number;
  readonly point: CrashPoint;
  readonly nth: number;
  readonly crashMode: CrashMode;
  readonly concurrency: ConcurrencyMode;
  readonly visibility: Visibility;
  readonly crashed: boolean;
  readonly issued: number;
  readonly acked: number;
  readonly retried: number;
  readonly tornBytes: number;
  readonly recoveryMs: number;
  readonly invariants: TrialInvariants;
}

interface Issued {
  readonly cmd: Command;
  result?: CommandResult;
}

async function runUntilCrash(engine: LedgerEngine, workloads: readonly PaymentWorkload[], perClient: number): Promise<Issued[][]> {
  return Promise.all(
    workloads.map(async (w) => {
      const log: Issued[] = [];
      for (let i = 0; i < perClient; i += 1) {
        const entry: Issued = { cmd: w.next() };
        log.push(entry);
        try {
          const r = await engine.execute(entry.cmd);
          entry.result = r.result;
          w.observe(entry.cmd, r.result);
        } catch (err) {
          if (err instanceof StoreCrashedError) return log;
          throw err;
        }
      }
      return log;
    }),
  );
}

const AND = (a: InvariantResults, b: InvariantResults): InvariantResults => ({
  zeroSum: a.zeroSum && b.zeroSum,
  noOverdraft: a.noOverdraft && b.noOverdraft,
  holdsConsistent: a.holdsConsistent && b.holdsConsistent,
  uniqueIdempotency: a.uniqueIdempotency && b.uniqueIdempotency,
  replayMatchesProjection: a.replayMatchesProjection && b.replayMatchesProjection,
});

/**
 * One crash-injection trial: fund accounts, run concurrent clients against a WAL store
 * armed with a single planned crash, "restart" by re-opening the directory (recovery),
 * check invariants, retry unacknowledged commands with their original idempotency keys
 * and check again.
 */
export async function runCrashTrial(cfg: CrashTrialConfig): Promise<CrashTrialResult> {
  const nAccounts = cfg.accounts ?? 16;
  const clients = cfg.clients ?? 4;
  const perClient = cfg.commandsPerClient ?? 40;
  const visibility = cfg.visibility ?? 'durable';
  const base = { dir: cfg.dir, fsync: cfg.fsync ?? false, snapshotEvery: cfg.snapshotEvery ?? 30, visibility };
  const random = mulberry32(cfg.seed);
  await rm(cfg.dir, { recursive: true, force: true });

  const setup = await WalLedgerStore.open(base);
  const setupEngine = new LedgerEngine(setup, { mode: cfg.concurrency, random });
  await setupEngine.openAccounts(simulationAccounts(nAccounts));
  await Promise.all(fundingCommands(nAccounts, 20_000n).map((c) => setupEngine.execute(c)));
  await setup.close();

  const faults = plannedCrash({ point: cfg.point, nth: cfg.nth }, random);
  const armed = await WalLedgerStore.open({ ...base, faults, crashMode: cfg.crashMode });
  const engine = new LedgerEngine(armed, { mode: cfg.concurrency, random, cache: new IdempotencyCache(new InMemoryRedis()) });
  const perm = PaymentWorkload.permutation(nAccounts, random);
  const workloads = Array.from(
    { length: clients },
    (_, c) => new PaymentWorkload({ accounts: nAccounts, zipfS: 1.1, minAmount: 1, maxAmount: 3000 }, `c${c}`, mulberry32(deriveSeed(cfg.seed, c)), perm),
  );
  const logs = await runUntilCrash(engine, workloads, perClient);
  await armed.close();

  const restarted = await WalLedgerStore.open(base);
  const afterRecovery = checkAll(await restarted.projection(), await restarted.readCommits());
  const acked = logs.flat().filter((e) => e.result !== undefined);
  const ackedDurable = acked.every((e) => {
    const rec = restarted.state.idempotency(e.cmd.idempotencyKey);
    return rec !== undefined && encodeJson(rec.result) === encodeJson(e.result);
  });

  const retryEngine = new LedgerEngine(restarted, { mode: cfg.concurrency, random });
  const pending = logs.map((l) => l.filter((e) => e.result === undefined));
  await Promise.all(pending.map(async (l) => {
    for (const e of l) await retryEngine.execute(e.cmd);
  }));
  const commits = await restarted.readCommits();
  const afterRetry = checkAll(await restarted.projection(), commits);
  const committedKeys = new Set(commits.map((c) => c.idempotencyKey));
  const exactlyOnceAfterRetry = afterRetry.uniqueIdempotency && logs.flat().every((e) => committedKeys.has(e.cmd.idempotencyKey));
  await restarted.close();

  const [viaSnapshot, full] = await Promise.all([recover(cfg.dir, { useSnapshot: true }), recover(cfg.dir, { useSnapshot: false })]);
  const snapshotMatchesFullReplay = sameEntities(viaSnapshot.state.snapshot(), full.state.snapshot());
  await rm(cfg.dir, { recursive: true, force: true });

  return {
    seed: cfg.seed,
    point: cfg.point,
    nth: cfg.nth,
    crashMode: cfg.crashMode,
    concurrency: cfg.concurrency,
    visibility,
    crashed: faults.fired(),
    issued: logs.flat().length,
    acked: acked.length,
    retried: pending.flat().length,
    tornBytes: restarted.recovery.tornBytes,
    recoveryMs: restarted.recovery.elapsedMs,
    invariants: { ...AND(afterRecovery, afterRetry), ackedDurable, exactlyOnceAfterRetry, snapshotMatchesFullReplay },
  };
}
