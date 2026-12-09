# Financial Transaction Engine

A double-entry, event-sourced transaction engine in TypeScript, with a from-scratch
write-ahead-log storage engine (group commit, snapshots, crash recovery), a PostgreSQL
backend via PGlite (real Postgres compiled to WASM, in-process) or `pg`, optimistic vs
pessimistic concurrency control, multilateral settlement netting, and crash-injection
fault tolerance testing — all benchmarked with real measured numbers in `results/`.

- **Money**: integer minor units in `bigint` only; floats never touch money.
- **Double entry**: every journal entry has ≥ 2 postings summing to zero per currency, enforced by `assertBalanced` on every `Posted` event.
- **Event sourcing**: append-only commit log (`TransferRequested`, `Posted`, `HoldPlaced`, `HoldCaptured`, `HoldReleased`, `Refunded`, `CommandRejected`, `Settled`) is the system of record; account/hold/transfer tables are projections; aggregates rebuild by replay; WAL store snapshots every N events.
- **Idempotency**: every command carries a client key; the store enforces a unique constraint atomically with the write (a `IdempotencyCache` over the Redis interface short-circuits retries); rejected outcomes are idempotent too.
- **Concurrency control**:
  - *Optimistic (OCC)*: read committed state, decide, validate account versions atomically at commit, retry with full-jitter exponential backoff.
  - *Pessimistic*: per-account locks acquired in sorted id order (no deadlocks), held across validation + append.
  - *WAL-only variants*: `visibility: 'sequenced'` — early visibility for OCC reads and early lock release (locks dropped once the commit is sequenced in the log; clients are still acknowledged only after durability, and dependent commits are always later in the log, so a crash can never keep a child while losing its parent).
- **Settlement**: end-of-cycle multilateral netting of obligations across participants; net positions posted through the ledger as a single balanced multi-leg entry.
- **Failure recovery**: fault-injection harness kills the WAL writer at 7 distinct points (before write, torn write, before fsync, before apply, mid-apply, snapshot before/after rename) under two crash semantics (`process` = written bytes survive; `power` = only fsynced bytes + random torn prefix survive), then re-opens and verifies invariants.

## Architecture

```mermaid
flowchart LR
    subgraph clients["N concurrent async clients"]
        C1[client 1] --- C2[...] --- Cn[client N]
    end
    clients --> E[LedgerEngine]
    E -- idempotency cache --> K[(Redis interface\nInMemoryRedis or ioredis)]
    E -- decide + commit --> SI{{LedgerStore interface}}
    SI --> WS[WAL store\nfrom scratch]
    SI --> SS[SQL store\nsame SQL for both]
    WS --> WAL[(segment files\nfsync group commit)]
    WS --> SN[(snapshots\n+ rotation)]
    WS --> LK[FIFO lease lock\nin-memory or Redis]
    SS --> PGlite[(PGlite WASM\nin-process)]
    SS -. DATABASE_URL .-> PG[(real Postgres via pg)]
    WAL -. crash+restart .-> RC[recovery:\nsnapshot + tail replay\ntruncate torn tail]
```

The engine is a pure decision core (`src/domain/decide.ts`, no I/O): commands are validated
against a state view and produce events; stores validate versions + dedupe idempotency keys
atomically, assign sequence numbers and apply the event fold (`src/domain/evolve.ts`) — so
the live projection and a replay-from-scratch are the same code path.

## Invariants checked (every benchmark point, every test, every crash trial)

1. `sum(balances) = 0` per currency
2. no overdraft on accounts that forbid it (funds − holds ≥ 0)
3. each account's `held` = sum of its open holds
4. no idempotency key committed more than once (no double-apply)
5. projection == replay(events) exactly, including versions
6. every command acknowledged before a crash is present after recovery with the same result
7. after retrying unacknowledged commands with the same keys: exactly-once for every issued command
8. snapshot + tail replay == full replay

## Method

Simulated payment workload on 1,000 wallet accounts (+ one cash settlement asset): 70%
transfers, 12% holds, 8% captures, 4% releases, 6% refunds, amounts 1.00–100.00 USD minor
units, accounts drawn Zipf(s) over a shuffled permutation. Clients are concurrent async
loops (closed loop: one outstanding command each). Every measured point is a fresh store
with `warmup 500 ms`, measured `3,000 ms` split into **three 1 s windows — throughput =
median window** (the machine is shared with other CPU-heavy jobs). Seeds fixed
(`seed=20261210`). Full bench wall time: 635 s.

**Hardware/software of the committed results** (also in `results/metrics.json`): Apple M3
Pro, 11 logical cores, 18 GB, macOS darwin 27.2.0 arm64, Node v26.13.0,
`@electric-sql/pglite` 0.6.1, typescript 6.0.3, tsx 4.23.15, vitest 5.1.2. Durability
floor measured on the bench filesystem: write+`fdatasync` median **2.97 ms**, p99 4.13 ms
(libuv issues F_FULLFSYNC on macOS — a real flush, not just page-cache ordering).
**Machine load during the run: 1-min load average 11–25 on 11 cores** (other GPU/CPU jobs
running concurrently), so absolute latencies/throughputs are noisy; relative comparisons
and all correctness results are unaffected by definition of the checks.

**Backends that produced the benchmark numbers** (exactly):

- `wal-file`: the from-scratch WAL store on local APFS, group commit, `FileHandle.datasync()` per batch, snapshots every 10–20k events.
- `pglite`: **in-memory** `@electric-sql/pglite` 0.6.1 — PostgreSQL compiled to WASM, single connection, serialized transactions, **no fsync**. PGlite numbers are CPU-bound upper bounds, *not* durable commits.
- `InMemoryRedis`: in-process implementation of the Redis subset used — FIFO lease lock (WAL pessimistic mode) + idempotency cache (crash trials).
- The `pg` (real Postgres server) and `ioredis` adapters exist and are covered by tests that only run when `DATABASE_URL` / `REDIS_URL` are set; **neither was used in the benchmark** because no servers are installed.

One fairness fix: PGlite settles its promises from microtasks, which starved retry timers
in-process; the adapter yields one macrotask per transaction (emulating the scheduling a
network round trip would provide). A WAL-without-fsync reference row is included so the
PGlite comparison is like-for-like.

## Results

![benchmark dashboard](results/dashboard.png)

### Throughput vs concurrent clients (committed tx/s, Zipf s=0.8, median of 3 windows)

| clients | WAL OCC | WAL pessimistic | WAL OCC + early visibility | WAL pess + early lock release | PGlite OCC | PGlite pessimistic |
|---:|---:|---:|---:|---:|---:|---:|
| 1   | 309 | 349 | 277 | 334 | 977 | 554 |
| 4   | 519 | 670 | 537 | 693 | 1,054 | 280 |
| 8   | 960 | 1,285 | 1,107 | 1,016 | 805 | 493 |
| 16  | 1,461 | 1,336 | 2,137 | 2,535 | 887 | 214 |
| 32  | 1,867 | 1,317 | 4,125 | 5,162 | 742 | 285 |
| 64  | 2,286 | 987 | 7,657 | 8,607 | 418 | 1,178 |
| 128 | 2,417 | 1,261 | 11,459 | 13,986 | 306 | 1,132 |

Reference (WAL, `fsync=false`, not durable): 17,933 / 26,253 / 30,062 tx/s at 1/8/64 clients.

Key findings: single-client throughput is fsync-bound (~1/2.97 ms ≈ 336 tx/s for all WAL
rows). Classic pessimistic locking collapses under hot-account contention because lock
holders wait out the fsync (p99 up to 742 ms at 128 clients); early lock release removes
that convoy and scales to ~14k durable tx/s (batch size ≈ 32/group-commit fsync). Classic
OCC aborts 90%+ of attempts at 64–128 clients because reads see only fsynced state (the
conflict window spans a whole batch); early visibility cuts that to 32%. PGlite is flat
(~1k tx/s) — single connection, everything serializes — and its OCC path degrades under
retries. PGlite-pessimistic points at 4–32 clients (280/493/214/285) are visibly depressed
by host-load noise (machine was at load 11–25); medians of three 1 s windows could not
fully absorb it.

### Skew sweep at 64 clients (tx/s · p99 ms)

| Zipf s | WAL pess+ELR | WAL pessimistic | WAL OCC (abort %) | WAL OCC+EV (abort %) |
|---:|---:|---:|---:|---:|
| 0   | 5,924 · 33 | 6,963 · 26 | 7,870 (41.8%) | 6,247 (8.9%) |
| 0.7 | 6,825 · 19 | 2,038 · 303 | 3,395 (79.3%) | 6,347 (21.8%) |
| 1.1 | 7,771 · 21 | 545 · 647 | 928 (94.1%) | 5,849 (38.8%) |
| 1.3 | 8,222 · 24 | 387 · 686 | 621 (96.2%) | 5,803 (43.4%) |

Pessimistic+ELR throughput *rises* with skew because batches get bigger on hot accounts,
while classic pessimistic falls 18× (6,963 → 387 tx/s) — the central comparison of the
benchmark. PGlite OCC falls to 66 tx/s at s=1.3 (88.1% aborts).

### Recovery replay time vs log size

| events | WAL size | full replay | snapshot (10k ev) + tail |
|---:|---:|---:|---:|
| 10,130   | 2.7 MiB  | 51.7 ms | 25.4 ms |
| 50,927   | 13.3 MiB | 242.8 ms | 124.1 ms |
| 101,991  | 26.7 MiB | 528.5 ms | 239.5 ms |
| 204,160  | 53.7 MiB | 1,012 ms | 514.1 ms |
| 408,637  | 107.9 MiB| 2,499 ms | 1,446 ms |

Snapshot recovery still grows with history because snapshots serialize the full
transfers/idempotency tables (see limitations).

### Crash injection — 300 trials, all crashed as planned

`nth`-hit crashes at all 7 injection points, alternating process-kill / power-loss
semantics (64 trials left torn tails), both concurrency modes and both visibilities:
**0 invariant violations across all 300 trials** — all 8 invariants passed every trial;
14,814 pre-crash acknowledgements all durable; 1,198 unacknowledged commands retried with
original keys → exactly-once. A control experiment (temporarily acknowledging commits
before durability) makes the harness fail as expected, so the checks are not vacuous.

### Settlement netting (benchmark payment log, 13 cycles of 2,000 payments each)

| participants | gross ($k) | bilateral net ($k) | multilateral net ($k) | multilateral reduction |
|---:|---:|---:|---:|---:|
| 4  | 902 | 51.9 | 30.3 | −96.6% |
| 16 | 1,132 | 259.5 | 66.6 | −94.1% |
| 32 | 1,167 | 500.5 | 98.9 | −91.5% |
| 64 | 1,185 | 794.9 | 137.8 | −88.4% |

Net positions were additionally posted through the ledger as settlement entries
(`ledgerSettlementOk` for every participant count; balances == cumulative nets, sum zero).

## Reproduce

```bash
npm install
npm test                                  # vitest: 40 passed, 2 skipped (need DATABASE_URL/REDIS_URL)
npm run typecheck && npm run build        # strict TS; emits dist/
npm run bench                             # full run ~10.5 min, writes results/metrics.json + chart_data.json
npm run bench:quick                       # ~45 s smoke-scale run
/tmp/projects1-venv/bin/python scripts/render_dashboard.py   # results/dashboard.png
```

`scripts/render_dashboard.py` is a verbatim copy of the shared renderer. All seeds fixed;
`results/metrics.json` records seed, versions, hardware, load average and wall time.
Optional env vars `DATABASE_URL` / `REDIS_URL` only switch the *tested* adapters
(`pg`/`ioredis`); the benchmark otherwise always uses PGlite + the in-memory Redis interface.

## Limitations

- **PGlite is not durable storage here**: in-memory, single connection, no fsync. Its numbers are CPU upper bounds; real PostgreSQL would pay network + WAL fsync but gain real parallelism. Lock contention in PGlite never materializes because transactions serialize on one connection.
- **The `pg` and `ioredis` adapters are untested with live servers** (no servers installed; tests skip without `DATABASE_URL`/`REDIS_URL`).
- **Shared-machine noise**: the benchmark ran alongside other CPU/GPU jobs (1-min load average 11–25 on 11 cores); absolute numbers vary run to run — medians of three windows damp but don't eliminate this (visible in the erratic PGlite-pessimistic sweep). Relative conclusions (ELR vs classic locking; abort rates; recovery scaling) are consistent across runs.
- **Early-visibility/early-lock-release are WAL-store-specific extensions** beyond the base spec; correctness under them is covered by the same crash-property tests, and clients are never acknowledged before durability.
- **Snapshots scale with history**: they serialize transfers + idempotency tables in full, so snapshot+tail recovery time grows with log size (production systems prune idempotency keys and archive completed transfers).
- **In-process simulation**: clients are async loops in one Node process — no network stack, no TLS, no admission control; hot-account results reflect algorithmic contention, not deployment topology.
- Crash injection is simulated at well-defined points (fail-stop at write/fsync/apply/snapshot boundaries with torn-tail truncation), not real power failures; durability assumes the OS/drive honours `fdatasync` (F_FULLFSYNC).
