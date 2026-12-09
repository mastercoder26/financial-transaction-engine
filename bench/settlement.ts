import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Account } from '../src/domain/types.ts';
import { LedgerEngine } from '../src/engine/ledger-engine.ts';
import { netCycle, type Obligation } from '../src/settlement/netting.ts';
import { drive } from '../src/sim/driver.ts';
import { deriveSeed, mulberry32 } from '../src/sim/rng.ts';
import { fundingCommands, PaymentWorkload, simulationAccounts } from '../src/sim/workload.ts';
import { WalLedgerStore } from '../src/store/wal/wal-store.ts';
import type { CommitRecord } from '../src/state/commit.ts';
import { zeroSum } from '../src/verify/invariants.ts';

export interface NettingPoint {
  readonly participants: number;
  readonly cycles: number;
  readonly payments: number;
  readonly grossMinor: string;
  readonly bilateralMinor: string;
  readonly multilateralMinor: string;
  readonly bilateralReductionPct: number;
  readonly multilateralReductionPct: number;
  readonly instructions: number;
  readonly nettingMsPerCycle: number;
  readonly ledgerSettlementOk: boolean;
}

/** Wallet-to-wallet payments (transfers, captures, refunds) in commit order, from the event log. */
function paymentsFrom(commits: readonly CommitRecord[]): readonly { from: number; to: number; amount: bigint }[] {
  return commits.flatMap((c) => c.events.flatMap((e) => {
    if (e.type !== 'Posted' || e.cause === 'settlement') return [];
    const debit = e.postings.find((p) => p.amount > 0n);
    const credit = e.postings.find((p) => p.amount < 0n);
    if (!debit || !credit || !debit.accountId.startsWith('w') || !credit.accountId.startsWith('w')) return [];
    return [{ from: Number(debit.accountId.slice(1)), to: Number(credit.accountId.slice(1)), amount: debit.amount }];
  }));
}

/** Generate a payment log by running the benchmark workload on a WAL store. */
export async function generatePaymentLog(accounts: number, clients: number, perClient: number, seed: number): Promise<readonly CommitRecord[]> {
  const dir = await mkdtemp(join(tmpdir(), 'fte-settle-'));
  try {
    const store = await WalLedgerStore.open({ dir, fsync: false, snapshotEvery: 0, visibility: 'sequenced' });
    const setup = new LedgerEngine(store, { mode: 'pessimistic' });
    await setup.openAccounts(simulationAccounts(accounts));
    await Promise.all(fundingCommands(accounts, 1_000_000_000n).map((c) => setup.execute(c)));
    const perm = PaymentWorkload.permutation(accounts, mulberry32(seed));
    const sources = Array.from({ length: clients }, (_, c) =>
      new PaymentWorkload({ accounts, zipfS: 0.8, minAmount: 100, maxAmount: 10_000 }, `s${c}`, mulberry32(deriveSeed(seed, c)), perm));
    await drive({ engine: setup, sources, durationMs: 600_000, maxPerClient: perClient });
    const commits = await store.readCommits();
    await store.close();
    return commits;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Post every cycle's net positions through the ledger and check balances == cumulative nets. */
async function settleThroughLedger(cycles: readonly ReturnType<typeof netCycle>[], participants: number): Promise<boolean> {
  const dir = await mkdtemp(join(tmpdir(), 'fte-settle-ledger-'));
  try {
    const store = await WalLedgerStore.open({ dir, fsync: false, snapshotEvery: 0 });
    const engine = new LedgerEngine(store, { mode: 'pessimistic' });
    const parts = Array.from({ length: participants }, (_, p) => `P${p}`);
    const accounts: Account[] = parts.map((p) => ({ id: `settle-${p}`, type: 'liability', currency: 'USD', allowNegative: true }));
    await engine.openAccounts(accounts);
    const expected = new Map<string, bigint>();
    for (const [i, c] of cycles.entries()) {
      const positions = parts.map((p) => ({ participant: p, accountId: `settle-${p}`, net: c.positions.get(p) ?? 0n }));
      positions.forEach((p) => expected.set(p.participant, (expected.get(p.participant) ?? 0n) + p.net));
      const r = await engine.execute({ kind: 'settle', idempotencyKey: `cycle-${i}`, cycleId: `cycle-${i}`, grossTotal: c.gross, positions });
      if (r.result.status !== 'accepted') return false;
    }
    const ok = parts.every((p) => -(store.state.account(`settle-${p}`)?.balance ?? 0n) === (expected.get(p) ?? 0n))
      && zeroSum(await store.projection());
    await store.close();
    return ok;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const pct = (part: bigint, whole: bigint): number => (whole === 0n ? 0 : 100 * (1 - Number(part) / Number(whole)));

/**
 * Multilateral netting of the benchmark's own payment log: wallets are assigned to
 * `participants` banks round-robin; each block of `cycleSize` payments is one settlement cycle.
 */
export async function nettingPoint(commits: readonly CommitRecord[], participants: number, cycleSize: number): Promise<NettingPoint> {
  const payments = paymentsFrom(commits);
  const obligations: Obligation[] = payments.map((p) => ({ payer: `P${p.from % participants}`, payee: `P${p.to % participants}`, amount: p.amount }));
  const blocks = Array.from({ length: Math.floor(obligations.length / cycleSize) }, (_, i) => obligations.slice(i * cycleSize, (i + 1) * cycleSize));
  const t0 = performance.now();
  const cycles = blocks.map(netCycle);
  const elapsed = performance.now() - t0;
  const sum = (f: (c: (typeof cycles)[number]) => bigint): bigint => cycles.reduce((a, c) => a + f(c), 0n);
  const gross = sum((c) => c.gross);
  const bilateral = sum((c) => c.bilateralNet);
  const multilateral = sum((c) => c.multilateralNet);
  return {
    participants,
    cycles: cycles.length,
    payments: blocks.length * cycleSize,
    grossMinor: gross.toString(),
    bilateralMinor: bilateral.toString(),
    multilateralMinor: multilateral.toString(),
    bilateralReductionPct: pct(bilateral, gross),
    multilateralReductionPct: pct(multilateral, gross),
    instructions: cycles.reduce((a, c) => a + c.instructions.length, 0),
    nettingMsPerCycle: cycles.length ? elapsed / cycles.length : 0,
    ledgerSettlementOk: await settleThroughLedger(cycles, participants),
  };
}
