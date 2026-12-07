import type { Command, CommandResult } from '../domain/commands.ts';
import type { Account } from '../domain/types.ts';
import { randInt, shuffled } from './rng.ts';
import { ZipfSampler } from './zipf.ts';

export const CASH_ACCOUNT = 'cash';

/** Wallet id for index i (zero-padded so lexical order == numeric order). */
export const walletId = (i: number): string => `w${String(i).padStart(6, '0')}`;

/** Chart of accounts for the simulation: one cash asset + `n` customer wallets (liabilities). */
export function simulationAccounts(n: number, currency = 'USD'): readonly Account[] {
  return [
    { id: CASH_ACCOUNT, type: 'asset', currency, allowNegative: true },
    ...Array.from({ length: n }, (_, i): Account => ({ id: walletId(i), type: 'liability', currency, allowNegative: false })),
  ];
}

/** Funding transfers: cash -> each wallet (debit cash asset, credit wallet liability). */
export function fundingCommands(n: number, amount: bigint): readonly Command[] {
  return Array.from({ length: n }, (_, i): Command => ({
    kind: 'transfer',
    idempotencyKey: `fund:${i}`,
    transferId: `fund-${i}`,
    from: CASH_ACCOUNT,
    to: walletId(i),
    amount,
  }));
}

/** Workload mix weights (normalised internally). */
export interface WorkloadMix {
  readonly transfer: number;
  readonly placeHold: number;
  readonly captureHold: number;
  readonly releaseHold: number;
  readonly refund: number;
}

export const DEFAULT_MIX: WorkloadMix = { transfer: 0.7, placeHold: 0.12, captureHold: 0.08, releaseHold: 0.04, refund: 0.06 };

export interface WorkloadConfig {
  readonly accounts: number;
  readonly zipfS: number;
  readonly minAmount: number;
  readonly maxAmount: number;
  readonly mix?: WorkloadMix;
}

interface OpenRef {
  readonly id: string;
  readonly amount: number;
}

/** Remove and return a random element: [item, remaining]. */
function takeRandom<T>(items: readonly T[], random: () => number): readonly [T | undefined, readonly T[]] {
  const idx = Math.floor(random() * items.length);
  return [items[idx], items.filter((_, i) => i !== idx)];
}

/**
 * Per-client payment command generator. Payer and payee are drawn from a Zipf(s)
 * distribution over a fixed random permutation of wallets (shared by all clients, so
 * hot accounts are hot for everyone). Holds and transfers created by this client are
 * remembered so that captures/releases/refunds target real objects.
 */
export class PaymentWorkload {
  private readonly zipf: ZipfSampler;
  private openHolds: readonly OpenRef[] = [];
  private refundable: readonly OpenRef[] = [];
  private counter = 0;
  private readonly cumulative: readonly [keyof WorkloadMix, number][];

  constructor(
    private readonly cfg: WorkloadConfig,
    private readonly clientId: string,
    private readonly random: () => number,
    private readonly permutation: readonly number[],
  ) {
    this.zipf = new ZipfSampler(cfg.accounts, cfg.zipfS);
    const mix = cfg.mix ?? DEFAULT_MIX;
    const total = Object.values(mix).reduce((a, b) => a + b, 0);
    let acc = 0;
    this.cumulative = (Object.keys(mix) as (keyof WorkloadMix)[]).map((k) => [k, (acc += mix[k] / total)]);
  }

  /** Shared hot-account permutation for a seed. */
  static permutation(n: number, random: () => number): readonly number[] {
    return shuffled(Array.from({ length: n }, (_, i) => i), random);
  }

  private pickAccount(): string {
    return walletId(this.permutation[this.zipf.sample(this.random())] ?? 0);
  }

  private pickPair(): readonly [string, string] {
    const a = this.pickAccount();
    for (let tries = 0; tries < 16; tries += 1) {
      const b = this.pickAccount();
      if (b !== a) return [a, b];
    }
    return [a, walletId((Number(a.slice(1)) + 1) % this.cfg.accounts)];
  }

  private amount(): number {
    return randInt(this.random, this.cfg.minAmount, this.cfg.maxAmount);
  }

  private kind(): keyof WorkloadMix {
    const u = this.random();
    const k = this.cumulative.find(([, c]) => u < c)?.[0] ?? 'transfer';
    if ((k === 'captureHold' || k === 'releaseHold') && this.openHolds.length === 0) return 'placeHold';
    if (k === 'refund' && this.refundable.length === 0) return 'transfer';
    return k;
  }

  /** Next command for this client. */
  next(): Command {
    const id = `${this.clientId}-${++this.counter}`;
    const key = `k:${id}`;
    switch (this.kind()) {
      case 'transfer': {
        const [from, to] = this.pickPair();
        return { kind: 'transfer', idempotencyKey: key, transferId: `t-${id}`, from, to, amount: BigInt(this.amount()) };
      }
      case 'placeHold': {
        const [payer, payee] = this.pickPair();
        return { kind: 'placeHold', idempotencyKey: key, holdId: `h-${id}`, payer, payee, amount: BigInt(this.amount()) };
      }
      case 'captureHold': {
        const [h, rest] = takeRandom(this.openHolds, this.random);
        if (!h) return this.next();
        this.openHolds = rest;
        const amount = BigInt(randInt(this.random, 1, h.amount));
        return { kind: 'captureHold', idempotencyKey: key, holdId: h.id, amount };
      }
      case 'releaseHold': {
        const [h, rest] = takeRandom(this.openHolds, this.random);
        if (!h) return this.next();
        this.openHolds = rest;
        return { kind: 'releaseHold', idempotencyKey: key, holdId: h.id };
      }
      case 'refund': {
        const [t, rest] = takeRandom(this.refundable, this.random);
        if (!t) return this.next();
        this.refundable = rest;
        const amount = BigInt(randInt(this.random, 1, t.amount));
        return { kind: 'refund', idempotencyKey: key, transferId: t.id, refundId: `r-${id}`, amount };
      }
    }
  }

  /** Feed back an outcome so later commands can reference created holds/transfers. */
  observe(cmd: Command, result: CommandResult): void {
    if (result.status !== 'accepted') return;
    if (cmd.kind === 'placeHold') this.openHolds = [...this.openHolds, { id: cmd.holdId, amount: Number(cmd.amount) }];
    if (cmd.kind === 'transfer') this.refundable = [...this.refundable.slice(-255), { id: cmd.transferId, amount: Number(cmd.amount) }];
  }
}
