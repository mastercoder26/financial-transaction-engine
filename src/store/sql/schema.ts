/**
 * Relational schema. `commits` + `events` are the append-only system of record
 * (idempotency key is UNIQUE); `accounts`, `holds`, `transfers` are projections
 * updated in the same transaction.
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS commits (
  commit_seq      BIGSERIAL PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  request_hash    TEXT NOT NULL,
  first_seq       BIGINT NOT NULL,
  result          TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  seq        BIGSERIAL PRIMARY KEY,
  commit_seq BIGINT NOT NULL REFERENCES commits(commit_seq),
  type       TEXT NOT NULL,
  payload    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS accounts (
  id             TEXT PRIMARY KEY,
  type           TEXT NOT NULL,
  currency       TEXT NOT NULL,
  allow_negative BOOLEAN NOT NULL,
  balance        BIGINT NOT NULL,
  held           BIGINT NOT NULL CHECK (held >= 0),
  version        INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS holds (
  hold_id  TEXT PRIMARY KEY,
  payer    TEXT NOT NULL REFERENCES accounts(id),
  payee    TEXT NOT NULL REFERENCES accounts(id),
  amount   BIGINT NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL,
  status   TEXT NOT NULL,
  captured BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS transfers (
  transfer_id TEXT PRIMARY KEY,
  from_id     TEXT NOT NULL REFERENCES accounts(id),
  to_id       TEXT NOT NULL REFERENCES accounts(id),
  amount      BIGINT NOT NULL CHECK (amount > 0),
  currency    TEXT NOT NULL,
  refunded    BIGINT NOT NULL
);
`;
