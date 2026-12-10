import { describe, expect, it } from 'vitest';
import { LedgerEngine } from '../src/engine/ledger-engine.ts';
import type { Account } from '../src/domain/types.ts';
import { bilateralNet, netCycle, netPositions, settlementInstructions, type Obligation } from '../src/settlement/netting.ts';
import { mulberry32, randInt } from '../src/sim/rng.ts';
import { zeroSum } from '../src/verify/invariants.ts';
import { openWal, tempDir } from './helpers.ts';

function randomObligations(seed: number, participants: number, n: number): Obligation[] {
  const r = mulberry32(seed);
  return Array.from({ length: n }, () => {
    const payer = `P${randInt(r, 0, participants - 1)}`;
    let payee = `P${randInt(r, 0, participants - 1)}`;
    if (payee === payer) payee = `P${(Number(payer.slice(1)) + 1) % participants}`;
    return { payer, payee, amount: BigInt(randInt(r, 1, 10_000)) };
  });
}

describe('multilateral netting', () => {
  it('worked example: A->B 100, B->C 80, C->A 50', () => {
    const s = netCycle([
      { payer: 'A', payee: 'B', amount: 100n },
      { payer: 'B', payee: 'C', amount: 80n },
      { payer: 'C', payee: 'A', amount: 50n },
    ]);
    expect(s.gross).toBe(230n);
    expect(Object.fromEntries(s.positions)).toEqual({ A: -50n, B: 20n, C: 30n });
    expect(s.multilateralNet).toBe(50n);
    expect(s.instructions).toEqual([
      { payer: 'A', payee: 'C', amount: 30n },
      { payer: 'A', payee: 'B', amount: 20n },
    ]);
  });

  it('property: positions sum to zero, instructions reproduce positions, net <= bilateral <= gross', () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const participants = 2 + (seed % 15);
      const obligations = randomObligations(seed, participants, 5 + (seed % 60));
      const s = netCycle(obligations);
      const total = [...s.positions.values()].reduce((a, b) => a + b, 0n);
      expect(total).toBe(0n);
      const replayed = netPositions(s.instructions.length ? s.instructions : []);
      for (const [p, v] of s.positions) expect(replayed.get(p) ?? 0n).toBe(v);
      expect(s.instructions.length).toBeLessThanOrEqual(Math.max(0, s.participants - 1));
      expect(s.instructions.reduce((a, i) => a + i.amount, 0n)).toBe(s.multilateralNet);
      expect(s.multilateralNet <= bilateralNet(obligations)).toBe(true);
      expect(bilateralNet(obligations) <= s.gross).toBe(true);
    }
  });

  it('settle command posts net positions to participant settlement accounts', async () => {
    const { dir, cleanup } = await tempDir();
    const store = await openWal(dir);
    const engine = new LedgerEngine(store, { mode: 'optimistic' });
    const parts = ['P0', 'P1', 'P2', 'P3'];
    const accounts: Account[] = parts.map((p) => ({ id: `settle-${p}`, type: 'liability', currency: 'USD', allowNegative: true }));
    await engine.openAccounts(accounts);
    const summary = netCycle(randomObligations(42, 4, 50));
    const positions = parts.map((p) => ({ participant: p, accountId: `settle-${p}`, net: summary.positions.get(p) ?? 0n }));
    const r = await engine.execute({ kind: 'settle', idempotencyKey: 'cycle-1', cycleId: 'cycle-1', grossTotal: summary.gross, positions });
    expect(r.result.status).toBe('accepted');
    for (const p of positions) expect(-store.state.account(p.accountId)!.balance).toBe(p.net);
    expect(zeroSum(await store.projection())).toBe(true);
    const settled = (await store.readCommits()).flatMap((c) => c.events).find((e) => e.type === 'Settled');
    expect(settled?.type === 'Settled' && settled.netTotal).toBe(summary.multilateralNet);
    expect(settlementInstructions(new Map())).toEqual([]);
    await store.close();
    await cleanup();
  });
});
