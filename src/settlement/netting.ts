import { ValidationError } from '../domain/errors.ts';

/** A payment obligation between two settlement participants. */
export interface Obligation {
  readonly payer: string;
  readonly payee: string;
  readonly amount: bigint;
}

/** Instruction to move `amount` from `payer` to `payee` at settlement. */
export interface SettlementInstruction {
  readonly payer: string;
  readonly payee: string;
  readonly amount: bigint;
}

/** Summary of one netting cycle (all values in minor units). */
export interface NettingSummary {
  readonly participants: number;
  readonly obligations: number;
  /** Sum of gross inter-participant obligations (on-us payments excluded). */
  readonly gross: bigint;
  /** Sum over participant pairs of |A->B - B->A| (bilateral netting). */
  readonly bilateralNet: bigint;
  /** Sum of positive multilateral net positions (= value that must actually move). */
  readonly multilateralNet: bigint;
  readonly instructions: readonly SettlementInstruction[];
  readonly positions: ReadonlyMap<string, bigint>;
}

/** Multilateral net position per participant: received - paid (sums to zero). */
export function netPositions(obligations: readonly Obligation[]): ReadonlyMap<string, bigint> {
  const pos = new Map<string, bigint>();
  for (const o of obligations) {
    if (o.amount <= 0n) throw new ValidationError(`obligation amount must be > 0 (${o.payer}->${o.payee})`);
    if (o.payer === o.payee) continue;
    pos.set(o.payer, (pos.get(o.payer) ?? 0n) - o.amount);
    pos.set(o.payee, (pos.get(o.payee) ?? 0n) + o.amount);
  }
  return pos;
}

/** Bilateral net: for each unordered pair, the absolute difference of the two directions. */
export function bilateralNet(obligations: readonly Obligation[]): bigint {
  const pair = new Map<string, bigint>();
  for (const o of obligations) {
    if (o.payer === o.payee) continue;
    const [a, b] = o.payer < o.payee ? [o.payer, o.payee] : [o.payee, o.payer];
    const key = `${a}\u0000${b}`;
    const signed = o.payer === a ? o.amount : -o.amount;
    pair.set(key, (pair.get(key) ?? 0n) + signed);
  }
  return [...pair.values()].reduce((s, v) => s + (v < 0n ? -v : v), 0n);
}

/**
 * Greedy settlement plan from net positions: repeatedly match the largest debtor with the
 * largest creditor. Produces at most (participants - 1) instructions and moves exactly
 * the multilateral net value.
 */
export function settlementInstructions(positions: ReadonlyMap<string, bigint>): readonly SettlementInstruction[] {
  const byMagnitude = (a: [string, bigint], b: [string, bigint]): number =>
    a[1] === b[1] ? a[0].localeCompare(b[0]) : a[1] > b[1] ? -1 : 1;
  const debtors = [...positions].filter(([, v]) => v < 0n).map(([k, v]): [string, bigint] => [k, -v]).sort(byMagnitude);
  const creditors = [...positions].filter(([, v]) => v > 0n).sort(byMagnitude);
  const out: SettlementInstruction[] = [];
  let i = 0;
  let j = 0;
  let owe = debtors[0]?.[1] ?? 0n;
  let due = creditors[0]?.[1] ?? 0n;
  while (i < debtors.length && j < creditors.length) {
    const d = debtors[i];
    const c = creditors[j];
    if (!d || !c) break;
    const amount = owe < due ? owe : due;
    out.push({ payer: d[0], payee: c[0], amount });
    owe -= amount;
    due -= amount;
    if (owe === 0n) owe = debtors[++i]?.[1] ?? 0n;
    if (due === 0n) due = creditors[++j]?.[1] ?? 0n;
  }
  return out;
}

/** Net a cycle of obligations: gross, bilateral and multilateral totals plus the instruction list. */
export function netCycle(obligations: readonly Obligation[]): NettingSummary {
  const positions = netPositions(obligations);
  const multilateralNet = [...positions.values()].reduce((s, v) => (v > 0n ? s + v : s), 0n);
  return {
    participants: new Set(obligations.flatMap((o) => [o.payer, o.payee])).size,
    obligations: obligations.length,
    gross: obligations.reduce((s, o) => (o.payer === o.payee ? s : s + o.amount), 0n),
    bilateralNet: bilateralNet(obligations),
    multilateralNet,
    instructions: settlementInstructions(positions),
    positions,
  };
}
