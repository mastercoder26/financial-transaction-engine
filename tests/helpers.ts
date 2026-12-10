import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Account } from '../src/domain/types.ts';
import { LedgerEngine, type ConcurrencyMode } from '../src/engine/ledger-engine.ts';
import type { LedgerStore } from '../src/store/store.ts';
import { WalLedgerStore, type WalStoreOptions } from '../src/store/wal/wal-store.ts';
import { fundingCommands, simulationAccounts } from '../src/sim/workload.ts';

export async function tempDir(prefix = 'fte-'): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

export async function openWal(dir: string, extra: Partial<WalStoreOptions> = {}): Promise<WalLedgerStore> {
  return WalLedgerStore.open({ dir, fsync: false, ...extra });
}

export const wallet = (id: string): Account => ({ id, type: 'liability', currency: 'USD', allowNegative: false });
export const CASH: Account = { id: 'cash', type: 'asset', currency: 'USD', allowNegative: true };

/** Open `n` simulation wallets + cash and fund each wallet with `amount`. */
export async function seedLedger(store: LedgerStore, mode: ConcurrencyMode, n: number, amount: bigint): Promise<LedgerEngine> {
  const engine = new LedgerEngine(store, { mode });
  await engine.openAccounts(simulationAccounts(n));
  await Promise.all(fundingCommands(n, amount).map((c) => engine.execute(c)));
  return engine;
}

export const transfer = (key: string, from: string, to: string, amount: bigint) =>
  ({ kind: 'transfer', idempotencyKey: key, transferId: `t-${key}`, from, to, amount }) as const;
