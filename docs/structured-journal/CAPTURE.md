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
| Reopen of a non-empty structured database, `refresh()`, local-first adoption of a remote structured revision, batched opens, compaction | refused with `GitDbJournalFormatError` (`structuredReplayUnavailable`) or `ConfigError`, nothing written: replay is #36 |
| Lifecycle operations (`deleteDatabase`, moves) on a structured database | not tested in #35; no claim is made |

A structured store opens a prefix holding no file by publishing the canonical version 3 manifest alone (its first visible state), opens an existing structured database only while it is empty (sequence 0, no checkpoint), and refuses a SQL-journal database (`sqlJournal`), malformed documents (`malformed`, or `GitDbDatabaseLayoutError`), a prefix with files but no manifest, and every SQL-journal store method. A SQL-mode store keeps refusing version 3 manifests (SPEC.md §17).

## How capture works

Writes are classified before anything runs exactly as on a revision-aware database (`classifyPinnedSql`: nondeterministic, external, parameterized and unparseable SQL is refused). Every structured write, in every publication mode, then runs on an isolated staged copy of the committed state (`stageDatabase`), through a `StructuredCapture` session (`src/sql/structured/capture.ts`):

1. **Plan.** AlaSQL's own parse of the call decides, per statement, whether it is in the supported subset and which kind of effect it may have; a schema statement's definition (types, `NOT NULL`, constant defaults, identity, keys, uniques, `CHECK` text, foreign keys) is read here. Unsupported statements are refused before they execute.
2. **Execute and record.** The call runs through the engine exactly as in SQL mode (`execOn`). The staged tables' own row methods (`insert`, `update`, `delete`, `deleteall`) are wrapped for the session and record each row the engine actually changed, in the order it changed it, with the stored values: defaults, identities and `INSERT OR REPLACE` replacements resolved. Updates record only the columns whose values changed (an update that changes nothing records nothing); key changes are addressed by the key before the update. Keyless tables get writer-assigned row ids (`RowIds`), carried across staged copies, moved to the replacement object AlaSQL stores on update, and restarted by an independent creation of the same table name.
3. **Reconcile each statement.** After every statement (single-statement calls after the call; multi-statement calls at each per-statement result AlaSQL assigns), the engine state is checked against what was recorded: row counts must equal recorded inserts minus deletes, table sets, column lists and index sets must change exactly as the statement declares, and the catalog must match the engine's tables. Schema effects (`createTable`, `dropTable`, `addColumn`, `createIndex`) and identity counter moves (`setIdentity`, after every statement that moved a counter) are recorded here. `TRUNCATE` and an unconditional `DELETE`, which empty a table without row hooks, are recorded from the statement's pre-image as one `delete` per row in physical order.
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

## What #36 must close

- **Replay into the engine**: materialize a verified checkpoint plus envelopes into AlaSQL tables (DDL from `TableSchema`, re-parsing `CHECK` text and constant defaults; identity counters; indexes), with row ids registered in `RowIds` and the catalog in `StructuredJournalState`, rejecting PG-9 key/unique collisions; then lift the `structuredReplayUnavailable` refusals in `openStructuredManifest`/`openStructuredRevision` (`src/sql/engine.ts`), `refresh()`, local-first adoption (`#validateFetched`), batched opens (`preload`) and compaction.
- **Readers of the production bytes**: #35 verifies the writer's bytes only through the independent test-only reference reader (`tests/structured-journal-reference.ts`) and the logical-state digest; the runtime has no structured reader yet (`classifyManifest` validates only the manifest).
- **Result-shape parity for NULL columns** (PG-6) and the engine behaviors above, which a replayed state must reproduce exactly (NaN versus NULL, physical row order).
- The seam #36 can build on: `src/sql/structured/format.ts` (document types, canonical JSON, value encoding, `classifyManifest`, state digest), `journal.ts` (`StructuredJournalState`, `journalPosition`, `buildCheckpoint`, `logicalTables`, `catalogOfSqlDatabase`), `capture.ts` (`StructuredCatalog`, `RowIds`), the store's `GitDbRevisionView.structured.readFile`, and `GitDbEngine.logicalStateDigest()` for SQL/structured parity.

## Verification

- `tests/structured-journal-capture.test.ts`: the normative examples 01–04, 06–08 (operations, sequences, manifest and expected state digest), the supported prefix of 05 and refusal of the rest, composite keys, key changes, NULLs, defaults, repeated same-row effects, no-op updates, keyless row ids across transactions and re-creation, `TRUNCATE`/unconditional `DELETE`, `INSERT OR REPLACE`, `INSERT … SELECT`, binary64 values, identity jumps, every schema operation, the refusal list, no publication or state change after statement failures, caught constraint violations, aborts, refused captures and nondeterministic SQL, transaction boundaries and sequence parity with SQL mode, PG-12, the CRUD API, the first visible state, reopen and mixed-history refusals.
- `tests/structured-journal-publication.test.ts`: physically exact commits on the bare remote and local cache in `sync`, `localFirst` and `remoteAuthoritative` (one commit per transaction, changed paths, canonical bytes, checkpoint and visible snapshot in the same commit, superseded pages removed, local-first zero network and identical commits after `flush()`), conflicts, an unverifiable candidate, creation with the first transaction, and cross-database transactions (one atomic push, one envelope per participant with the group identity, aborts and refusals publishing nothing).
- `tests/structured-journal-parity.test.ts`: the shared constraint cases (`tests/sql-constraint-cases.ts`) and a CRUD flow against SQL and structured native databases with identical fixtures; every step's outcome must match, and the reopened SQL database's logical state (schemas, keys, constraints, identity counters, indexes, rows) must equal the structured handle's and the reference reader's replay of the structured bytes, before and after the after-reopen steps.
- Every test replays the published bytes with the independent reference reader and requires its digest to equal the writing handle's.

## Benchmarks

See [Capture benchmark](#capture-benchmark) below.
