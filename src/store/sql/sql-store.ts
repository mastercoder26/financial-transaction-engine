import type { ReadRefs } from '../../domain/commands.ts';
import { ConcurrencyConflictError, IdempotencyConflictError } from '../../domain/errors.ts';
import type { LedgerEvent } from '../../domain/events.ts';
import { applyCommit } from '../../domain/evolve.ts';
import { viewLookup, type StatePatch, type StateView } from '../../domain/state.ts';
import { decodeJson, encodeJson } from '../../state/codec.ts';
import { resultFor, type CommitOutcome, type CommitRecord, type CommitRequest } from '../../state/commit.ts';
import type { StateSnapshot } from '../../state/ledger-state.ts';
import { lockOrder, type LedgerStore, type LockedSession } from '../store.ts';
import { RETRYABLE_SQLSTATES, sqlState, type SqlDatabase, type SqlExecutor } from './executor.ts';
import {
  ACCOUNT_COLS,
  HOLD_COLS,
  TRANSFER_COLS,
  toAccount,
  toHold,
  toIdempotency,
  toTransfer,
  type AccountRow,
  type CommitRow,
  type HoldRow,
  type TransferRow,
} from './rows.ts';
import { SCHEMA_SQL } from './schema.ts';

/** Accounts a commit's events touch (beyond its read set). */
function eventAccounts(events: readonly LedgerEvent[]): readonly string[] {
  return events.flatMap((e) => {
    if (e.type === 'Posted') return e.postings.map((p) => p.accountId);
    if (e.type === 'HoldPlaced') return [e.payer];
    return [];
  });
}

function eventHolds(events: readonly LedgerEvent[]): readonly string[] {
  return events.flatMap((e) =>
    e.type === 'HoldCaptured' || e.type === 'HoldReleased' || e.type === 'HoldPlaced' ? [e.holdId] : [],
  );
}

function eventTransfers(events: readonly LedgerEvent[]): readonly string[] {
  return events.flatMap((e) => (e.type === 'Refunded' || e.type === 'TransferRequested' ? [e.transferId] : []));
}

/** Read entities by id inside the given executor. */
async function readView(x: SqlExecutor, refs: ReadRefs, lockAccounts = false): Promise<StateView> {
  const accounts = refs.accounts.length
    ? (
        await x.query<AccountRow>(
          `SELECT ${ACCOUNT_COLS} FROM accounts WHERE id = ANY($1) ORDER BY id${lockAccounts ? ' FOR UPDATE' : ''}`,
          [lockOrder(refs.accounts)],
        )
      ).rows
    : [];
  const holds = refs.holds.length
    ? (await x.query<HoldRow>(`SELECT ${HOLD_COLS} FROM holds WHERE hold_id = ANY($1)`, [[...refs.holds]])).rows
    : [];
  const transfers = refs.transfers.length
    ? (await x.query<TransferRow>(`SELECT ${TRANSFER_COLS} FROM transfers WHERE transfer_id = ANY($1)`, [[...refs.transfers]])).rows
    : [];
  const idem =
    refs.idempotencyKey === undefined
      ? []
      : (await x.query<CommitRow>('SELECT * FROM commits WHERE idempotency_key = $1', [refs.idempotencyKey])).rows;
  const view: StateView = {
    accounts: new Map(accounts.map((r) => [r.id, toAccount(r)])),
    holds: new Map(holds.map((r) => [r.hold_id, toHold(r)])),
    transfers: new Map(transfers.map((r) => [r.transfer_id, toTransfer(r)])),
  };
  const first = idem[0];
  return first && first.result !== '' ? { ...view, idempotency: toIdempotency(first) } : view;
}

async function writePatch(x: SqlExecutor, patch: StatePatch, existing: StateView): Promise<void> {
  const updates = [...patch.accounts.values()].filter((a) => existing.accounts.has(a.account.id));
  const inserts = [...patch.accounts.values()].filter((a) => !existing.accounts.has(a.account.id));
  if (updates.length) {
    await x.query(
      `UPDATE accounts AS a SET balance = v.balance, held = v.held, version = v.version
         FROM (SELECT unnest($1::text[]) AS id, unnest($2::bigint[]) AS balance,
                      unnest($3::bigint[]) AS held, unnest($4::int[]) AS version) AS v
        WHERE a.id = v.id`,
      [
        updates.map((a) => a.account.id),
        updates.map((a) => a.balance.toString()),
        updates.map((a) => a.held.toString()),
        updates.map((a) => a.version),
      ],
    );
  }
  for (const a of inserts) {
    await x.query(`INSERT INTO accounts (${ACCOUNT_COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
      a.account.id, a.account.type, a.account.currency, a.account.allowNegative,
      a.balance.toString(), a.held.toString(), a.version,
    ]);
  }
  for (const h of patch.holds.values()) {
    await x.query(
      `INSERT INTO holds (${HOLD_COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (hold_id) DO UPDATE SET status = EXCLUDED.status, captured = EXCLUDED.captured`,
      [h.holdId, h.payer, h.payee, h.amount.toString(), h.currency, h.status, h.captured.toString()],
    );
  }
  for (const t of patch.transfers.values()) {
    await x.query(
      `INSERT INTO transfers (${TRANSFER_COLS}) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (transfer_id) DO UPDATE SET refunded = EXCLUDED.refunded`,
      [t.transferId, t.from, t.to, t.amount.toString(), t.currency, t.refunded.toString()],
    );
  }
}

/**
 * Commit inside an open transaction: unique-key dedupe, lock + validate the read set
 * (rows locked in id order), apply events to the projection rows and append the events.
 */
async function commitWith(x: SqlExecutor, req: CommitRequest): Promise<CommitOutcome> {
  const ins = await x.query<{ commit_seq: bigint }>(
    `INSERT INTO commits (idempotency_key, request_hash, first_seq, result) VALUES ($1, $2, 0, '')
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING commit_seq`,
    [req.idempotencyKey, req.requestHash],
  );
  const inserted = ins.rows[0];
  if (!inserted) {
    const prior = (await x.query<CommitRow>('SELECT * FROM commits WHERE idempotency_key = $1', [req.idempotencyKey])).rows[0];
    if (!prior || prior.request_hash !== req.requestHash) throw new IdempotencyConflictError(req.idempotencyKey);
    return { result: toIdempotency(prior).result, duplicate: true };
  }
  const refs: ReadRefs = {
    accounts: [...new Set([...req.readSet.keys(), ...eventAccounts(req.events)])],
    holds: eventHolds(req.events),
    transfers: eventTransfers(req.events),
  };
  const current = await readView(x, refs, true);
  for (const [id, version] of req.readSet) {
    const cur = current.accounts.get(id);
    if (!cur || cur.version !== version) throw new ConcurrencyConflictError(id, version, cur?.version ?? -1);
  }
  const patch = applyCommit(viewLookup(current), req.events);
  await writePatch(x, patch, current);
  const ev = await x.query<{ seq: bigint }>(
    `INSERT INTO events (commit_seq, type, payload)
     SELECT $1, t.type, t.payload FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS t(type, payload, ord)
     ORDER BY t.ord RETURNING seq`,
    [inserted.commit_seq.toString(), req.events.map((e) => e.type), req.events.map((e) => encodeJson(e))],
  );
  const firstSeq = Math.min(...ev.rows.map((r) => Number(r.seq)));
  const result = resultFor(req, firstSeq);
  await x.query('UPDATE commits SET first_seq = $1, result = $2 WHERE commit_seq = $3', [
    firstSeq, encodeJson(result), inserted.commit_seq.toString(),
  ]);
  return { result, duplicate: false };
}

/**
 * PostgreSQL-backed store (PGlite in-process, or a real server through `pg`). Same SQL
 * for both. OCC commits run SERIALIZABLE (serialization failures surface as
 * `ConcurrencyConflictError`); pessimistic sections run READ COMMITTED with
 * `SELECT ... ORDER BY id FOR UPDATE` row locks.
 */
export class SqlLedgerStore implements LedgerStore {
  private constructor(private readonly db: SqlDatabase) {}

  get backend(): string {
    return this.db.backend;
  }

  /** Create the schema (idempotent) and return a store. */
  static async open(db: SqlDatabase): Promise<SqlLedgerStore> {
    await db.exec(SCHEMA_SQL);
    return new SqlLedgerStore(db);
  }

  read(refs: ReadRefs): Promise<StateView> {
    return this.db.transaction('REPEATABLE READ', (tx) => readView(tx, refs));
  }

  async commit(req: CommitRequest): Promise<CommitOutcome> {
    try {
      return await this.db.transaction('SERIALIZABLE', (tx) => commitWith(tx, req));
    } catch (err) {
      const code = sqlState(err);
      if (code && RETRYABLE_SQLSTATES.has(code)) throw new ConcurrencyConflictError(`sqlstate:${code}`, -1, -1);
      throw err;
    }
  }

  withLocks<T>(accountIds: readonly string[], fn: (session: LockedSession) => Promise<T>): Promise<T> {
    return this.db.transaction('READ COMMITTED', async (tx) => {
      await readView(tx, { accounts: lockOrder(accountIds), holds: [], transfers: [] }, true);
      return fn({ read: (refs) => readView(tx, refs), commit: (req) => commitWith(tx, req) });
    });
  }

  async readCommits(): Promise<readonly CommitRecord[]> {
    const commits = (await this.db.query<CommitRow>('SELECT * FROM commits ORDER BY commit_seq')).rows;
    const events = (await this.db.query<{ commit_seq: bigint; payload: string }>(
      'SELECT commit_seq, payload FROM events ORDER BY seq',
    )).rows;
    const byCommit = new Map<string, LedgerEvent[]>();
    for (const e of events) {
      const k = e.commit_seq.toString();
      byCommit.set(k, [...(byCommit.get(k) ?? []), decodeJson<LedgerEvent>(e.payload)]);
    }
    let seq = 1;
    return commits.map((c, i) => {
      const evs = byCommit.get(c.commit_seq.toString()) ?? [];
      const rec: CommitRecord = {
        commitSeq: i + 1,
        firstSeq: seq,
        idempotencyKey: c.idempotency_key,
        requestHash: c.request_hash,
        result: decodeJson(c.result),
        events: evs,
      };
      seq += evs.length;
      return rec;
    });
  }

  async projection(): Promise<StateSnapshot> {
    return this.db.transaction('REPEATABLE READ', async (tx) => {
      const accounts = (await tx.query<AccountRow>(`SELECT ${ACCOUNT_COLS} FROM accounts ORDER BY id`)).rows;
      const holds = (await tx.query<HoldRow>(`SELECT ${HOLD_COLS} FROM holds`)).rows;
      const transfers = (await tx.query<TransferRow>(`SELECT ${TRANSFER_COLS} FROM transfers`)).rows;
      const commits = (await tx.query<CommitRow>('SELECT * FROM commits ORDER BY commit_seq')).rows;
      const maxSeq = (await tx.query<{ m: bigint | null }>('SELECT max(seq) AS m FROM events')).rows[0]?.m ?? 0n;
      return {
        lastSeq: Number(maxSeq),
        lastCommitSeq: commits.length,
        accounts: accounts.map(toAccount),
        holds: holds.map(toHold),
        transfers: transfers.map(toTransfer),
        idempotency: commits.map(toIdempotency),
      };
    });
  }

  close(): Promise<void> {
    return this.db.close();
  }
}
