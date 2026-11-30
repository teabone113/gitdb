# Structured journal replay and reopen (#36)

Status: implemented on the native Git store for structured databases (the #35 opt-in preview, `journal: "structured"`). SQL-text journals remain the default and are unchanged. Format: [SPEC.md](SPEC.md) version 1. Capture: [CAPTURE.md](CAPTURE.md). Baseline: [BASELINE.md](BASELINE.md).

## What replay does

`src/sql/structured/replay.ts` builds the engine state of a stored structured database from its recorded effects (SPEC.md §11–§12):

1. **Manifest** (`classifyManifest`): canonical bytes, version 3, `formatVersion` 1, M1–M3. A SQL manifest is refused (`sqlJournal`).
2. **Checkpoint** (if the manifest names one): head bytes against the manifest digest, head shape, its sequence and `stateDigest` against the manifest entry, every page against its SHA-256 name, then the pages are hydrated (below) and the loaded state's logical-state digest must equal `stateDigest`, every `rowCount`, keyless `nextRid` and identity counter must match.
3. **Envelopes** in `logSegments` order, read in one batched pass: canonical bytes, `format`/`kind`/`formatVersion`, every `op` known, exact shape (`src/sql/structured/documents.ts`), segment name equal to `lastSequence`, contiguity from the checkpoint sequence; then the operations in order. The last envelope must end at the manifest sequence.
4. **Promotion** only after everything succeeded; any refusal throws `StructuredFormatError` with its SPEC.md §12 category, the partial database is discarded, and the engine reports `GitDbJournalFormatError` (`reason: "invalidJournal"`, `category`).

### Rows: no SQL

Row operations (`insert`, `update`, `delete`) and checkpoint rows are applied directly to the engine's tables (`table.data`), never through SQL and never through AlaSQL's insert path: defaults, identity generation, `CHECK` expressions and foreign keys are not evaluated (rows carry resolved values; counters move only by `setIdentity`). Inserts append, updates change the row in place (its row id and index entries are kept), deletes remove it, with compaction preserving physical order. The engine's own key and unique indexes (`uniqs`, built by AlaSQL from the materialized schema, `pk.onrightfn`/`uk.onrightfn`) are maintained alongside; an occupied address is a duplicate key when the occupant is value-equal and otherwise a **PG-9 collision** of distinct values in AlaSQL's string-joined keys (`1` vs `'1'`), and both are refused (`integrity`). Non-unique index buckets are rebuilt for every changed table at the end, and `dirty` is set as after the engine's own row changes. NULL is hydrated as `undefined`, which is how AlaSQL stores every NULL the supported subset writes (column-list and positional inserts, `UPDATE … = NULL`, `ADD COLUMN`), so later writes and unique checks behave as on the writer; `-0`, ±∞ and NaN are restored exactly.

Keyless tables: row ids from the journal are registered in the engine's `RowIds`, so writes after reopen address existing rows by their original ids and allocate from `nextRid` (a checkpoint's, or one past the last inserted id).

### Schema: the trusted schema path

Schema operations (`createTable`, `addColumn`, `createIndex`, `dropTable`, and every checkpoint table) are materialized by **generated** DDL (`createTableSql`, quoted identifiers, plain decimal literals). Each statement must classify as one reproducible schema write (`classifyStatement`, the revision-aware policy that refuses nondeterministic, external and JavaScript constructs) with no database qualifier, and is run through the structured capture planner on the replay's private database, which must record **exactly** the journal's operation (`canonicalJson` equality). A definition the engine would read differently — a `CHECK` text that does not round-trip, a `$float` default, a negative identity seed — is refused instead of approximated. The generated DDL is what `stageDatabase` replays for later writes. `CHECK` text from the journal is therefore compiled by AlaSQL exactly as on the writer, but it is never evaluated during replay. Checkpoint tables are created referenced-first (foreign keys).

### Incremental refresh

`refresh()` on a structured remote-authoritative handle pins the new revision (append-only ancestry as for SQL) and replays incrementally when the revision keeps the installed checkpoint (same reference) and its listed journal extends the installed one with the same segment content identities: only the new envelopes run, on a `stageDatabase` copy of the installed state (row ids carried). Otherwise (a newer checkpoint, a compaction, no installed database) it materializes in full and reports `fallbackReason`. `materialization` reports `incremental`/`full`, `replayedMutations` (envelopes), `replayed` (sequences) and, for a checkpoint, `checkpoint: { sequence, trust }` (`restored` at the manifest sequence, `verified` with a tail). The installed database is never modified, so a refused revision leaves the previous revision, rows, indexes and journal state installed.

### Where replay is used

| Path | Behaviour |
| --- | --- |
| `GitDb.open`, `sync`/`localFirst` | `readStructuredLayout()` pins one tree; its `readFiles` batch-reads that tree (`cat-file --batch`, strict UTF-8, BOM kept) |
| `GitDb.open`, `remoteAuthoritative` (`validate`, `cached`) | replays `GitDbPinnedRevision.structured` before confirm; `cached` runs no network operation |
| `localFirst` reopen on an existing cache | local committed state only; no network operation |
| `localFirst` bootstrap (`bootstrap: "remote"`) | layout check **and full replay** of the fetched tree before any local ref is created |
| `localFirst` `sync()` adoption | the fetched revision is validated by a full replay (`#validateFetched`); refused as `invalidRemote` otherwise, nothing adopted |
| `refresh()` | incremental or full, as above |

Store seam (additive): `GitDbStructuredLayout.readFiles?`, `GitDbStructuredRevisionView.readFiles?` (batched, falls back to `readFile`). Error: `GitDbJournalFormatError.reason` gains `invalidJournal` and `category` (`GitDbStructuredJournalErrorCategory`). Diagnostics: `GitDbEngine.structuredReplayDiagnostics()` (`GitDbStructuredReplayDiagnostics`).

## Deferred

- **Format operations the writer refuses** (`renameTable`, `dropColumn`, `renameColumn`, `dropIndex`; SPEC.md §14): the reader does not implement them either and refuses them as `unknownOperation` (SPEC.md §12: an `op` the reader does not implement). Normative example 05 is therefore refused; the invalid case `drop-table-row-count` (built on 05) reports `unknownOperation` first, and its row-count rule is tested separately.
- **Compaction** of a structured database and **batched opens** (`openDatabases`) stay refused (`GitDbRevisionWriteUnavailableError`, `ConfigError`); structured compaction and migration are #37.
- `ALTER TABLE … ADD COLUMN` written with a lower-case type: AlaSQL stores the type as written on the writer, while replay materializes the journal's normalized upper-case type, which can change how a later *positional* `INSERT` coerces that column (`+value` for `INT`/`FLOAT`/…). Column-list inserts are unaffected. Not covered by the shared suite.
- The table order of `db.tables` after a checkpoint load is creation order by foreign-key dependency, not the writer's history order; it is not observable through the API except in the order a later visible snapshot lists table files.

## Verification

- `tests/structured-journal-replay.test.ts`: every normative example (01–04, 06–11) replays through the runtime materializer to its documented digest (the reference reader agrees), example 05 is refused, all 29 invalid cases report their category (the reference reader agrees), `dropTable` row counts, and row operations/checkpoint rows/incremental tails run **no SQL** (`alasql.parse` and `Database.exec` instrumented: only generated `CREATE`/`ALTER`/`DROP`).
- `tests/structured-journal-parity.test.ts` (#35 acceptance, now before **and** after reopen): every shared constraint case and the CRUD flow; the structured database is reopened by replay and must equal the reopened SQL database; the after-reopen steps run on both reopened handles with identical outcomes; a further cold reopen from the remote equals both and the reference reader's replay of the bytes.
- `tests/structured-journal-reopen.test.ts`, on real temporary bare remotes: every mode × snapshot policy (`never`, interval 4 = checkpoint plus tail, `everyMutation` = checkpoint only) reopens cold with the writer's exact query results (physical order included), digest and materialization, matches a SQL-mode twin, keeps identity counters, row ids, keys, uniques, `CHECK` and foreign keys after reopen, and round-trips; exact values (`-0`, ±∞, NaN, NULL vs `''`); keyless identity continuity checked in the envelopes written after reopen; zero-network local-first and `cached` reopens; no SQL on a public reopen; incremental refresh equal to a cold open, full refresh across a newer checkpoint, a refused refresh leaving everything installed and a fixed continuation refreshing incrementally; corrupt journals (before-image, truncation, unknown version, unimplemented op, gap, PG-9 collision, reused rid, tampered page, wrong state digest) refused at open in every mode with refs untouched and no bootstrap state; local-first adoption of a good advance and refusal of a corrupt one; SQL-mode stores still refuse version 3.
- The #35 suites were updated where they asserted the former refusals.

## Replay benchmark

RESULTS_PLACEHOLDER
