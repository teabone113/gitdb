# Structured journal capture (#35)

Status: implemented on the native Git store as an **opt-in preview**. SQL-text journals remain the default for every store and are unchanged. Format: [SPEC.md](SPEC.md) version 1. Baseline: [BASELINE.md](BASELINE.md). The #35 latency target (≤ 25 % median small-write local-ack overhead versus SQL mode) is provisional.

## Opt-in and scope

```ts
new NativeGitPlaintextStore({ cacheDir, remote, journal: "structured" })
```

`journal` defaults to `"sql"`. The opt-in lives on the store (it decides what the store reads and writes), and `GitDb` follows the store capability `structuredJournal`. There is no `GitDb.open` option, so no code path can silently start writing structured journals into an existing SQL database or the reverse.

| Store / path | #35 |
| --- | --- |
| Native Git `sync` | supported: one push per logical transaction |
| Native Git `localFirst` | supported: one local commit per logical transaction, no network on the critical path; `flush()`/automatic synchronization publish the same commits |
| Native Git `remoteAuthoritative` | supported: one candidate and one compare-and-swap per logical transaction; create-only initialization (`initialize: "ifMissing"`, `GitDb.create`), or creation together with the first transaction on an uninitialized revision |
| Cross-database transactions (`transactAcross`) | supported: one envelope per participant carrying `group.id` (= the `GitDB-Transaction` trailer), one atomic push |
| `LocalPlaintextStore`, `LocalEncryptedStore`, GitHub REST, browser fetch stores, custom stores | SQL journals only (no `structuredJournal` capability). Encrypted stores stay SQL by specification (PG-15) |
| Reopen of a non-empty structured database, `refresh()`, local-first bootstrap and adoption of a remote structured revision | implemented by structured replay (#36, [REPLAY.md](REPLAY.md)) |
| Batched opens, compaction | still refused (`ConfigError`, `GitDbRevisionWriteUnavailableError`), nothing written; see REPLAY.md "Deferred" |
| Lifecycle operations (`deleteDatabase`, moves) on a structured database | not tested in #35; no claim is made |

A structured store opens a prefix holding no file by publishing the canonical version 3 manifest alone (its first visible state), opens an existing structured database only while it is empty (sequence 0, no checkpoint), and refuses a SQL-journal database (`sqlJournal`), malformed documents (`malformed`, or `GitDbDatabaseLayoutError`), a prefix with files but no manifest, a SQL-journal manifest beside structured artifacts and a version 3 manifest beside SQL-journal segments or `log/` files its journal does not account for (an unlisted envelope not retained at or before its checkpoint, checkpoint documents without a checkpoint, anything else; `GitDbDatabaseLayoutError`, `journalMalformed`, checked before anything is installed, including a local-first bootstrap), and every SQL-journal store method. A SQL-mode store keeps refusing version 3 manifests (SPEC.md §17).

## How capture works

Writes are classified before anything runs exactly as on a revision-aware database (`classifyPinnedSql`: nondeterministic, external, parameterized and unparseable SQL is refused). Every structured write, in every publication mode, then runs on an isolated staged copy of the committed state (`stageDatabase`), through a `StructuredCapture` session (`src/sql/structured/capture.ts`):

1. **Plan.** AlaSQL's own parse of the call decides, per statement, whether it is in the supported subset and which kind of effect it may have; a schema statement's definition (types, `NOT NULL`, constant defaults, identity, keys, uniques, `CHECK` text, foreign keys) is read here. Unsupported statements are refused before they execute.
2. **Execute and record.** The call runs through the engine exactly as in SQL mode (`execOn`). The staged tables' own row methods (`insert`, `update`, `delete`, `deleteall`) are wrapped for the session and record each row the engine actually changed, in the order it changed it, with the stored values: defaults, identities and `INSERT OR REPLACE` replacements resolved. Updates record only the columns whose values changed (an update that changes nothing records nothing); key changes are addressed by the key before the update. Keyless tables get writer-assigned row ids (`RowIds`), carried across staged copies, moved to the replacement object AlaSQL stores on update, and restarted by an independent creation of the same table name.
3. **Reconcile each statement.** After every statement (single-statement calls after the call; multi-statement calls at each per-statement result AlaSQL assigns), the engine state is checked against what was recorded: row counts must equal recorded inserts minus deletes, table sets, column lists and index sets must change exactly as the statement declares, and the catalog must match the engine's tables. Schema effects (`createTable`, `dropTable`, `addColumn`, `createIndex`) and identity counter moves (`setIdentity`, after every statement that moved a counter) are recorded here. An added column's engine type is then upper-cased to the recorded normalized type, as AlaSQL does for `CREATE TABLE` but not for `ADD COLUMN`, so later inserts coerce as after replay ([REPLAY.md](REPLAY.md#added-column-types-writer-normalization), #36). `TRUNCATE` and an unconditional `DELETE`, which empty a table without row hooks, are recorded from the statement's pre-image as one `delete` per row in physical order.
4. **Fail closed.** Anything not captured exactly (an effect outside the hooks, a value or name outside format version 1, a NULL primary-key value, a count that does not reconcile) poisons the session with `SqlExecutionError`; the transaction fails, its staged copy is discarded, and nothing is published or installed.

Nothing is inferred from SQL text or from a net transaction diff. Same-row effects across statements are all recorded in order (example 04).

## Publication

`prepareStructuredPublication` (`src/sql/structured/journal.ts`) turns one finished transaction into one publication: the envelope (`firstSequence`…`lastSequence` in SQL mode's sequence space, one sequence per write call, stored once as segment `lastSequence`, random 128-bit `id`, `group.id` for participants), the new version 3 manifest, and, when the snapshot policy makes a visible snapshot due at `lastSequence`, a checkpoint (content-addressed pages of 1,000 rows in physical order, head, state digest; superseded pages are removed in the same commit; the manifest then lists no segment, M2) together with the visible snapshot in its SQL-mode format. All documents are RFC 8785 bytes.

The store seam (`src/storage/store.ts`, additive):

- `capabilities.structuredJournal`
- `readStructuredLayout()` and `commitStructured(publication)` for `sync`/`localFirst`
- `GitDbPinnedRevision.stageStructured(publication)` for `remoteAuthoritative`, and `GitDbRevisionView.structured` (`manifest` bytes, `readFile`) on every pinned, staged and acknowledged view

The native store checks every structured publication against its base before it writes anything (`#assertNextStructured`): canonical version 3 manifest continuing the base sequence (or creating the database on a prefix without files), exactly one new envelope named by the new sequence, a manifest that lists the base journal followed by it (or nothing, with a checkpoint at the new sequence), only `log/` documents, removals only of checkpoint pages. A remote-authoritative candidate is read back (manifest, every new document, removed pages, due visible snapshot) before it is published; a mismatch discards it.

The PG-12 NULL defect is not inherited: structured visible snapshots and equality indexes are built by `structuredVisibleSnapshot` (an `undefined` NULL is `null`; other values exact), and structured query results read `undefined` as `null` and return non-finite numbers and negative zero as stored (format version 1 values). SQL mode keeps `snapshotFromDatabase` and `toRows` unchanged.

## Engine behaviors that differ from the informative example SQL

Capture records what AlaSQL 4.17.3 stores, so these engine behaviors (pre-existing, identical in SQL mode) show in the journal. The normative example documents are unaffected; their informative SQL needs adjusting (#34 follow-up):

- A **positional** `INSERT … VALUES` compiles a numeric column (`INT`, `FLOAT`, `NUMBER`, `MONEY`) as `+value`, so `NULL` is stored as **NaN** and `'12'` as `12`. A column-list insert (`INSERT INTO t (a, b) VALUES …`) stores NULL, and `UPDATE … SET n = NULL` stores `undefined` (NULL). Example 01's informative SQL (`INSERT INTO people VALUES (…, NULL)` into `age INT`) therefore produces `{"$float":"NaN"}`, not `null`; the conformance test runs the equivalent column-list insert. In SQL mode such a row cannot even be read back (`toRows` rejects NaN).
- `INSERT INTO t VALUES (NULL, …)` into an `INT PRIMARY KEY` stores the key **NaN**, which the engine accepts and capture records as a non-NULL key.
- GitDB's SQL normalizer rewrites the word `TEXT` to `STRING` case-insensitively, column names included, so example 09's column `text` becomes `STRING`.
- `defineTable({ primaryKey })` keys are enforced by the table API and not declared to the engine (`createTableSql`), so CRUD tables are keyless in the journal and their rows are addressed by row id; an upsert of an existing row is a `delete` of its row id and an `insert` of a new one.
- `SELECT … INTO` and `INSERT … DEFAULT VALUES` append rows without AlaSQL's key, unique and identity maintenance; capture refuses them (use `INSERT … SELECT`).
- `ALTER TABLE … RENAME COLUMN / DROP COLUMN / RENAME TO / MODIFY` and `DROP INDEX` are defined by the format but refused until shared-suite cases exist (SPEC.md §14).

## What #36 had to close (done; see [REPLAY.md](REPLAY.md))

- **Replay into the engine**: materialize a verified checkpoint plus envelopes into AlaSQL tables (DDL from `TableSchema`, re-parsing `CHECK` text and constant defaults; identity counters; indexes), with row ids registered in `RowIds` and the catalog in `StructuredJournalState`, rejecting PG-9 key/unique collisions; then lift the `structuredReplayUnavailable` refusals in `openStructuredManifest`/`openStructuredRevision` (`src/sql/engine.ts`), `refresh()`, local-first adoption (`#validateFetched`), batched opens (`preload`) and compaction.
- **Readers of the production bytes**: #35 verifies the writer's bytes only through the independent test-only reference reader (`tests/structured-journal-reference.ts`) and the logical-state digest; the runtime has no structured reader yet (`classifyManifest` validates only the manifest).
- **Result-shape parity for NULL columns** (PG-6) and the engine behaviors above, which a replayed state must reproduce exactly (NaN versus NULL, physical row order).
- The seam #36 can build on: `src/sql/structured/format.ts` (document types, canonical JSON, value encoding, `classifyManifest`, state digest), `journal.ts` (`StructuredJournalState`, `journalPosition`, `buildCheckpoint`, `logicalTables`, `catalogOfSqlDatabase`), `capture.ts` (`StructuredCatalog`, `RowIds`), the store's `GitDbRevisionView.structured.readFile`, and `GitDbEngine.logicalStateDigest()` for SQL/structured parity.

## Verification

- `tests/structured-journal-capture.test.ts`: the normative examples 01–04, 06–08 (operations, sequences, manifest and expected state digest), the supported prefix of 05 and refusal of the rest, composite keys, key changes, NULLs, defaults, repeated same-row effects, no-op updates, keyless row ids across transactions and re-creation, `TRUNCATE`/unconditional `DELETE`, `INSERT OR REPLACE`, `INSERT … SELECT`, binary64 values, identity jumps, every schema operation, the refusal list, no publication or state change after statement failures, caught constraint violations, aborts, refused captures and nondeterministic SQL, transaction boundaries and sequence parity with SQL mode, PG-12, the CRUD API, the first visible state, reopen and mixed-history refusals.
- `tests/structured-journal-publication.test.ts`: physically exact commits on the bare remote and local cache in `sync`, `localFirst` and `remoteAuthoritative` (one commit per transaction, changed paths, canonical bytes, checkpoint and visible snapshot in the same commit, superseded pages removed, local-first zero network and identical commits after `flush()`), conflicts, an unverifiable candidate, creation with the first transaction, and cross-database transactions (one atomic push, one envelope per participant with the group identity, aborts and refusals publishing nothing).
- `tests/structured-journal-parity.test.ts`: the shared constraint cases (`tests/sql-constraint-cases.ts`) and a CRUD flow against SQL and structured native databases with identical fixtures; every step's outcome must match, and the reopened SQL database's logical state (schemas, keys, constraints, identity counters, indexes, rows) must equal the structured handle's and the reference reader's replay of the structured bytes, before and after the after-reopen steps.
- Every test replays the published bytes with the independent reference reader and requires its digest to equal the writing handle's.

## Capture benchmark

Local and hermetic (temporary bare remotes over `file://`, no network remote, no credentials, no user Git configuration); no live GitHub run. Apple M1 Pro (8 cores), 16 GiB, macOS (Darwin 27.2.0), Node v22.12.0, git 2.54.0. Revision `3ed272d` (code identical to the final #35 commit; only documentation changed after it). One run, 9 samples per cell after one discarded warm-up, so p95 is close to the slowest sample.

```bash
corepack pnpm build
node scripts/structured-journal/run-capture.mjs --rev <sha> --rows 100,10000,100000 \
  --mutations 1,10,100 --write-samples 9 --capture-samples 9 \
  --out evidence/structured-journal/capture-20261130-local.json
```

Fixtures and workload are #34's (`scripts/structured-journal/run-baseline.mjs`): the 10-commit plan of the keyless `items` table at 100/10k/100k rows, then transactions of 1/10/100 single-row UPDATEs on a native Git local-first store, snapshot policy never. Unlike #34, **both modes build the fixture through `GitDb` in the measured mode** (a structured database can neither be bootstrapped from the SQL fixture nor reopened before #36), each build is checked against the plan's state digest, and both modes are measured in the same run, one fresh process per cell. Raw samples: [`evidence/structured-journal/capture-20261130-local.json`](../../evidence/structured-journal/capture-20261130-local.json).

### Local acknowledgement and journal bytes (median / p95)

| Rows | Rows/tx | SQL ack ms | Structured ack ms | Δ median | SQL CPU ms | Structured CPU ms | SQL journal B | Structured envelope B | Network processes | Peak RSS MiB (SQL / structured) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 1 | 188.4 / 206.4 | 186.9 / 197.6 | −0.8 % | 16.1 | 16.6 | 121 | 303 | 0 / 0 | 117 / 126 |
| 100 | 10 | 252.4 / 275.3 | 205.7 / 223.4 | −18.5 % | 26.3 | 22.6 | 1,210 | 1,200 | 0 / 0 | 129 / 125 |
| 100 | 100 | 762.8 / 793.8 | 244.4 / 373.0 | −68.0 % | 83.1 | 56.8 | 12,190 | 10,203 | 0 / 0 | 136 / 136 |
| 10,000 | 1 | 220.9 / 242.8 | 213.2 / 238.8 | −3.5 % | 39.2 | 35.9 | 121 | 303 | 0 / 0 | 177 / 239 |
| 10,000 | 10 | 279.4 / 291.3 | 226.1 / 232.0 | −19.1 % | 58.0 | 54.8 | 1,220 | 1,159 | 0 / 0 | 211 / 193 |
| 10,000 | 100 | 892.8 / 962.0 | 354.2 / 370.7 | −60.3 % | 267.8 | 240.1 | 12,400 | 9,811 | 0 / 0 | 229 / 239 |
| 100,000 | 1 | 402.6 / 651.4 | 402.0 / 505.5 | −0.1 % | 269.6 | 307.7 | 121 | 303 | 0 / 0 | 732 / 782 |
| 100,000 | 10 | 488.9 / 519.5 | 386.1 / 508.8 | −21.0 % | 321.6 | 264.0 | 1,220 | 1,159 | 0 / 0 | 940 / 962 |
| 100,000 | 100 | 1,297.8 / 1,364.5 | 771.1 / 863.7 | −40.6 % | 758.8 | 721.4 | 12,400 | 9,811 | 0 / 0 | 814 / 965 |

CPU is process user+system time during the call (median). Journal bytes are what the publication hands the store: SQL mode's *k* pretty-printed segments, structured mode's one canonical envelope; the structured manifest adds about 40 bytes per listed segment per publication (it lists every envelope since the last checkpoint). SQL mode publishes *k* segment blobs per transaction, structured mode one, which is most of the multi-row saving.

### Capture only (median / p95, ms; no Git, no store)

| Rows | Rows/tx | SQL execute + encode | Structured capture + envelope | Capture cost | Stage (SQL / structured) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 1 | 0.165 | 0.355 | +0.179 / 0.424 | 0.20 / 0.20 |
| 100 | 10 | 1.534 | 2.685 | +1.087 / 2.060 | 0.23 / 0.20 |
| 100 | 100 | 11.683 | 22.058 | +10.542 / 11.152 | 0.23 / 0.22 |
| 10,000 | 1 | 1.133 | 2.157 | +0.861 / 6.155 | 0.84 / 3.53 |
| 10,000 | 10 | 15.783 | 18.687 | +3.005 / 6.243 | 1.02 / 3.64 |
| 10,000 | 100 | 107.770 | 119.844 | +15.107 / 18.773 | 0.88 / 2.71 |
| 100,000 | 1 | 9.424 | 23.529 | +12.834 / 24.071 | 8.08 / 36.55 |
| 100,000 | 10 | 38.421 | 57.640 | +15.672 / 158.241 | 7.34 / 46.86 |
| 100,000 | 100 | 336.798 | 375.727 | +34.092 / 74.683 | 8.21 / 42.19 |

### Reading the benchmark

- **Provisional target met on this run**: small single-row local ack is within noise of SQL mode at every size (−0.8 %, −3.5 %, −0.1 % median; target ≤ +25 %), and no measured transaction ran a network process.
- **Capture cost** is 0.2–1 ms per small transaction plus about 0.1–0.3 ms per captured row change, and a fixed per-transaction cost that grows with stored rows: staging a keyless table also carries every row id into the copy (`onRowCopy`, a `WeakMap` set per row), 3.5 ms at 10k and 37–47 ms at 100k rows versus 1 and 8 ms. It is hidden in local ack by the Git commit cost here, but it is the first thing to optimize (keyed tables, which need no row ids, do not pay it).
- **Memory**: peak RSS is similar to SQL mode at 100 and 10k rows and up to about 150 MiB higher at 100k rows (the row-id map and encoded rows of the staged copy). Heap deltas per cell are dominated by garbage collection timing and are recorded only in the evidence.
- **Limits**: one machine, one run, local only; the snapshot policy writes no checkpoint, so checkpoint cost (an O(n log n) state digest and content-addressed pages of the whole state at every due snapshot) is not measured here (#36/#38); the default `everyMutation` policy therefore makes every structured transaction write a checkpoint. Fixtures differ from #34's committed SQL journal in history shape (structured: 10 envelopes; SQL: 10 segments), not in state.
