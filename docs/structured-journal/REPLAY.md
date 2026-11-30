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

`refresh()` on a structured remote-authoritative handle pins the new revision (append-only ancestry as for SQL) and replays incrementally when the revision keeps the installed checkpoint (same manifest entry **and** the same files: the head and every page the installed state was built from keep their immutable content identity, `GitDbStructuredRevisionView.fileIdentity`, the Git blob id on the native store) and its listed journal extends the installed one with the same segment content identities: only the new envelopes run, on a `stageDatabase` copy of the installed state (row ids carried). Otherwise (a newer checkpoint, a compaction, no installed database, a checkpoint head or page that was rewritten, removed or cannot be identified, for example by a store without `fileIdentity`) it materializes in full, which verifies the checkpoint from its bytes, and reports `fallbackReason`. A manifest entry equal to the installed one is therefore never enough on its own: a descendant that rewrites `log/checkpoint.structured.json` or a page while keeping the manifest and every segment is replayed in full and refused (`digest`, or `sequence` for a missing page) exactly as a cold open refuses it. Identities are compared by lookup in the pinned trees' listings, so an incremental refresh reads no checkpoint row. `materialization` reports `incremental`/`full`, `replayedMutations` (envelopes), `replayed` (sequences) and, for a checkpoint, `checkpoint: { sequence, trust }` (`restored` at the manifest sequence, `verified` with a tail). The installed database is never modified, so a refused revision leaves the previous revision, rows, indexes and journal state installed.

### Where replay is used

| Path | Behaviour |
| --- | --- |
| `GitDb.open`, `sync`/`localFirst` | `readStructuredLayout()` pins one tree; its `readFiles` batch-reads that tree (`cat-file --batch`, strict UTF-8, BOM kept) |
| `GitDb.open`, `remoteAuthoritative` (`validate`, `cached`) | replays `GitDbPinnedRevision.structured` before confirm; `cached` runs no network operation |
| `localFirst` reopen on an existing cache | local committed state only; no network operation |
| `localFirst` bootstrap (`bootstrap: "remote"`) | layout check **and full replay** of the fetched tree before any local ref is created |
| `localFirst` `sync()` adoption | the fetched revision is validated by a full replay (`#validateFetched`); refused as `invalidRemote` otherwise, nothing adopted |
| `refresh()` | incremental or full, as above |

Store seam (additive): `GitDbStructuredLayout.readFiles?`, `GitDbStructuredRevisionView.readFiles?` (batched, falls back to `readFile`), `GitDbStructuredRevisionView.fileIdentity?` (checkpoint reuse on incremental refresh; without it a checkpoint-backed refresh is always full). Error: `GitDbJournalFormatError.reason` gains `invalidJournal` and `category` (`GitDbStructuredJournalErrorCategory`). Diagnostics: `GitDbEngine.structuredReplayDiagnostics()` (`GitDbStructuredReplayDiagnostics`).

### Added column types (writer normalization)

AlaSQL 4.17.3 stores a `CREATE TABLE` column type upper-cased but an `ALTER TABLE … ADD COLUMN` type exactly as written (`payload int` keeps `int`), and its `INSERT … VALUES` compilation coerces a value with `+value` only when the stored type is exactly `INT`, `FLOAT`, `NUMBER` or `MONEY` (case-sensitive; positional and column-list inserts alike; `UPDATE` never coerces). The journal records the normalized type (`INT`, SPEC.md §6) and replay materializes it, so before this fix a reopened structured database coerced later inserts into such a column (`12`) while its writer had not (`'12'`). The structured writer now upper-cases the engine type of the column it adds once capture has reconciled the `addColumn` (`StructuredCapture`), and a staged copy keeps the column types its source holds (`stageDatabase`; the recorded schema text still says `int`). Inserts after the `ALTER` therefore coerce as for a `CREATE TABLE` column, identically on the writer, after a reopen with no checkpoint, from a checkpoint, and after an incremental refresh. The journal bytes are unchanged (the `addColumn` operation already carried `INT`; only the recorded row values of later inserts differ, now `12` instead of `'12'`). **SQL mode is unchanged and keeps the AlaSQL quirk**: its journal replays the original statement text, so a lower-case `ADD COLUMN` type does not coerce there, and a structured database and its SQL-mode twin differ for such columns (tested; the shared parity suite uses upper-case types). Journals written before this fix replay unchanged: their rows hold the uncoerced values the writer recorded.

## Deferred

- **Format operations the writer refuses** (`renameTable`, `dropColumn`, `renameColumn`, `dropIndex`; SPEC.md §14): the reader does not implement them either and refuses them as `unknownOperation` (SPEC.md §12: an `op` the reader does not implement). Normative example 05 is therefore refused; the invalid case `drop-table-row-count` (built on 05) reports `unknownOperation` first, and its row-count rule is tested separately.
- **Compaction** of a structured database and **batched opens** (`openDatabases`) stay refused (`GitDbRevisionWriteUnavailableError`, `ConfigError`); structured compaction and migration are #37.
- The table order of `db.tables` after a checkpoint load is creation order by foreign-key dependency, not the writer's history order; it is not observable through the API except in the order a later visible snapshot lists table files.

## Verification

- `tests/structured-journal-replay.test.ts`: every normative example (01–04, 06–11) replays through the runtime materializer to its documented digest (the reference reader agrees), example 05 is refused, all 29 invalid cases report their category (the reference reader agrees), `dropTable` row counts, and row operations/checkpoint rows/incremental tails run **no SQL** (`alasql.parse` and `Database.exec` instrumented: only generated `CREATE`/`ALTER`/`DROP`).
- `tests/structured-journal-parity.test.ts` (#35 acceptance, now before **and** after reopen): every shared constraint case and the CRUD flow; the structured database is reopened by replay and must equal the reopened SQL database; the after-reopen steps run on both reopened handles with identical outcomes; a further cold reopen from the remote equals both and the reference reader's replay of the bytes.
- `tests/structured-journal-reopen.test.ts`, on real temporary bare remotes: every mode × snapshot policy (`never`, interval 4 = checkpoint plus tail, `everyMutation` = checkpoint only) reopens cold with the writer's exact query results (physical order included), digest and materialization, matches a SQL-mode twin, keeps identity counters, row ids, keys, uniques, `CHECK` and foreign keys after reopen, and round-trips; exact values (`-0`, ±∞, NaN, NULL vs `''`); keyless identity continuity checked in the envelopes written after reopen; zero-network local-first and `cached` reopens; no SQL on a public reopen; incremental refresh equal to a cold open, full refresh across a newer checkpoint, a refused refresh leaving everything installed and a fixed continuation refreshing incrementally; a descendant that keeps the manifest and segments but corrupts or re-encodes the checkpoint head, removes a page or alters one (checkpoint only and checkpoint plus tail) refused by refresh as by a cold open, leaving the revision, rows and the `cached` view installed, with the untouched checkpoint still refreshing incrementally; a lower-case `ADD COLUMN` type coercing identically on the uninterrupted writer and after reopen in every mode × snapshot policy, and SQL mode keeping the quirk; corrupt journals (before-image, truncation, unknown version, unimplemented op, gap, PG-9 collision, reused rid, tampered page, wrong state digest) refused at open in every mode with refs untouched and no bootstrap state; local-first adoption of a good advance and refusal of a corrupt one; SQL-mode stores still refuse version 3.
- The #35 suites were updated where they asserted the former refusals.

## Replay benchmark

Local and hermetic: temporary bare remotes over `file://`, no network remote, no credentials, no user Git configuration; no live GitHub run. Apple M1 Pro (8 cores), 16 GiB, macOS (Darwin 27.2.0), Node v22.12.0, git 2.54.0 (Apple Git-157). Revision `baf8d67` (the #36 code as first drafted). The later review fixes (checkpoint identity on incremental refresh, added-column type normalization) touch neither the open path nor these fixtures (no `ADD COLUMN`, no refresh), and the benchmark was not rerun after them. One run; 7 open samples per cell at 100 and 10k rows and 5 at 100k (each a fresh process after one discarded warm-up), so p95 is close to the slowest sample; isolated replay 9/7/3 iterations per cell in one process after a warm-up.

```bash
corepack pnpm build
node scripts/structured-journal/run-replay.mjs --rev <sha> --rows 100,10000,100000 \
  --segments 10,100,1000 --open-samples 7,7,5 --isolated-iterations 9,7,3 \
  --out evidence/structured-journal/replay-20261130-local.json
```

Fixtures are #34's: the #3 commit plan (`items`, keyless, no NULL) for every rows × segments pair. The SQL journal is written exactly as BASELINE.md (`seedSqlJournal`, one segment per statement). The structured journal runs the same statements through `GitDb` in structured mode on an in-memory store (`run-replay.mjs`), one write call and so one envelope per statement, covering the same sequences. **Every open and every isolated replay reproduced the plan's engine-free state digest** (BASELINE.md digests), or the run would have aborted. Snapshot policies (structured): `never` (full journal replay, the #34 policy, matched with SQL `never`), `checkpoint` (interval = segments: a checkpoint at the last sequence and no tail, the head `everyMutation` leaves) and `tail` (interval = 0.9 × segments: checkpoint plus a 10 % tail). SQL is measured with `never` only: a SQL visible snapshot has no types, keys or constraints and is not a replay base.

*Open* is an end-to-end warm open of a native Git `sync` store over a primed cache: *layout* is the manifest/tree read (`readManifest` / `readStructuredLayout`), *retrieval* the Git object reads (SQL: all of `readMutations`, which also decodes; structured: `readFiles`), *engine* the open time outside both (SQL: SQL replay and indexes; structured: decoding, replay, index build, checkpoint digests and the equality index). Structured *decode*, *replay*, *index*, *digest* and *eq. index* are its engine phases (`structuredReplayDiagnostics()`). *Isolated* replays the fixture's stored bytes from memory with no Git or store. Raw samples: [`evidence/structured-journal/replay-20261130-local.json`](../../evidence/structured-journal/replay-20261130-local.json).

### Warm open (median / p95, ms; phases are medians)

| Rows | Segments | Journal / policy | Stored bytes¹ | n | Open | Layout | Retrieval | Engine | Decode | Replay | Index | Digest | Eq. index | Peak RSS MiB |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 10 | sql / never | 4,339 | 7 | 200.9 / 207.5 | 159.2 | 18.2 / 24.1 | 22.2 / 22.7 | — | — | — | — | — | 105 |
| 100 | 10 | structured / never | 13,372 | 7 | 191.1 / 197.8 | 158.9 | 17.6 / 23.4 | 14.5 / 15.2 | 1.6 | 11.6 | 0.0 | 0.0 | 0.3 | 104 |
| 100 | 10 | structured / checkpoint | 21,520 | 7 | 211.1 / 219.5 | 161.1 | 34.3 / 35.6 | 16.1 / 17.1 | 1.3 | 11.8 | 0.0 | 1.9 | 0.3 | 105 |
| 100 | 10 | structured / tail | 21,237 | 7 | 231.0 / 235.8 | 162.5 | 51.1 / 53.1 | 17.4 / 19.7 | 1.6 | 12.0 | 0.0 | 1.9 | 0.4 | 106 |
| 100 | 100 | sql / never | 16,298 | 7 | 221.0 / 229.1 | 165.3 | 19.5 / 23.0 | 34.7 / 36.8 | — | — | — | — | — | 112 |
| 100 | 100 | structured / never | 38,598 | 7 | 194.1 / 208.8 | 160.1 | 17.8 / 22.4 | 15.9 / 16.7 | 2.0 | 11.9 | 0.0 | 0.0 | 0.3 | 106 |
| 100 | 100 | structured / checkpoint | 44,718 | 7 | 208.8 / 210.9 | 157.5 | 34.0 / 36.5 | 16.4 / 17.0 | 1.3 | 12.0 | 0.0 | 1.9 | 0.3 | 105 |
| 100 | 100 | structured / tail | 44,935 | 7 | 228.3 / 240.4 | 159.2 | 51.1 / 55.6 | 17.4 / 19.5 | 1.8 | 12.4 | 0.0 | 1.9 | 0.3 | 106 |
| 100 | 1,000 | sql / never | 146,320 | 7 | 332.4 / 336.5 | 162.8 | 24.5 / 26.9 | 144.4 / 148.1 | — | — | — | — | — | 136 |
| 100 | 1,000 | structured / never | 327,077 | 7 | 217.6 / 224.2 | 163.3 | 26.4 / 30.7 | 27.9 / 31.3 | 11.1 | 14.3 | 0.1 | 0.0 | 0.3 | 119 |
| 100 | 1,000 | structured / checkpoint | 312,659 | 7 | 210.9 / 212.4 | 159.5 | 34.2 / 35.1 | 17.0 / 18.0 | 1.4 | 12.2 | 0.0 | 1.9 | 0.3 | 106 |
| 100 | 1,000 | structured / tail | 314,956 | 7 | 234.0 / 240.5 | 161.5 | 52.4 / 54.5 | 19.2 / 20.0 | 2.7 | 12.7 | 0.0 | 1.9 | 0.3 | 108 |
| 10,000 | 10 | sql / never | 329,239 | 7 | 878.9 / 894.8 | 158.6 | 20.8 / 22.8 | 698.6 / 712.9 | — | — | — | — | — | 150 |
| 10,000 | 10 | structured / never | 1,109,574 | 7 | 240.9 / 244.2 | 157.3 | 21.3 / 21.6 | 62.4 / 64.3 | 35.5 | 16.8 | 0.1 | 0.0 | 9.7 | 128 |
| 10,000 | 10 | structured / checkpoint | 1,918,323 | 7 | 279.9 / 280.9 | 161.1 | 36.5 / 37.3 | 82.9 / 84.8 | 25.8 | 17.0 | 0.0 | 23.1 | 15.7 | 128 |
| 10,000 | 10 | structured / tail | 1,828,761 | 7 | 296.9 / 299.7 | 162.6 | 55.3 / 58.7 | 78.8 / 79.8 | 27.1 | 17.3 | 0.0 | 23.0 | 10.3 | 128 |
| 10,000 | 100 | sql / never | 340,041 | 7 | 865.0 / 875.4 | 156.9 | 20.3 / 22.0 | 682.7 / 700.1 | — | — | — | — | — | 146 |
| 10,000 | 100 | structured / never | 1,130,457 | 7 | 244.4 / 252.5 | 157.9 | 22.2 / 24.1 | 64.7 / 67.2 | 35.4 | 16.9 | 0.1 | 0.0 | 10.5 | 129 |
| 10,000 | 100 | structured / checkpoint | 1,937,138 | 7 | 276.8 / 283.3 | 155.9 | 35.7 / 38.9 | 82.8 / 92.0 | 26.1 | 16.8 | 0.0 | 23.1 | 9.8 | 129 |
| 10,000 | 100 | structured / tail | 1,862,680 | 7 | 291.0 / 350.0 | 156.8 | 54.7 / 84.7 | 76.6 / 102.8 | 28.4 | 18.3 | 0.0 | 22.3 | 7.8 | 128 |
| 10,000 | 1,000 | sql / never | 451,060 | 7 | 993.6 / 1018.1 | 156.1 | 25.2 / 29.5 | 808.6 / 837.5 | — | — | — | — | — | 149 |
| 10,000 | 1,000 | structured / never | 1,348,963 | 7 | 260.4 / 279.2 | 159.1 | 30.9 / 33.9 | 70.3 / 80.8 | 39.6 | 19.0 | 0.0 | 0.0 | 9.5 | 130 |
| 10,000 | 1,000 | structured / checkpoint | 2,135,026 | 7 | 273.6 / 289.8 | 159.0 | 35.7 / 36.6 | 80.8 / 91.2 | 26.5 | 17.2 | 0.0 | 23.0 | 9.2 | 128 |
| 10,000 | 1,000 | structured / tail | 2,128,249 | 7 | 292.9 / 312.9 | 157.2 | 54.7 / 61.2 | 78.0 / 94.7 | 27.7 | 17.9 | 0.0 | 23.3 | 7.9 | 128 |
| 100,000 | 10 | sql / never | 3,479,239 | 5 | 6860.6 / 6878.8 | 158.0 | 28.3 / 28.9 | 6669.1 / 6693.8 | — | — | — | — | — | 381 |
| 100,000 | 10 | structured / never | 11,369,575 | 5 | 657.4 / 661.1 | 156.1 | 41.3 / 42.7 | 460.1 / 462.1 | 289.9 | 66.1 | 0.1 | 0.0 | 102.8 | 287 |
| 100,000 | 10 | structured / checkpoint | 19,752,277 | 5 | 806.6 / 818.5 | 159.2 | 60.4 / 62.4 | 585.0 / 594.2 | 189.5 | 88.3 | 0.1 | 183.5 | 121.7 | 276 |
| 100,000 | 10 | structured / tail | 18,817,853 | 5 | 810.8 / 814.4 | 156.1 | 75.4 / 82.9 | 579.4 / 580.1 | 202.7 | 89.1 | 0.1 | 161.9 | 122.8 | 278 |
| 100,000 | 100 | sql / never | 3,490,041 | 5 | 6684.9 / 6723.7 | 157.8 | 35.2 / 40.8 | 6494.4 / 6519.4 | — | — | — | — | — | 357 |
| 100,000 | 100 | structured / never | 11,390,458 | 5 | 646.7 / 647.1 | 154.5 | 51.9 / 54.1 | 438.4 / 440.3 | 267.0 | 70.1 | 0.1 | 0.0 | 100.4 | 232 |
| 100,000 | 100 | structured / checkpoint | 19,771,092 | 5 | 807.1 / 816.3 | 160.1 | 59.3 / 60.2 | 587.6 / 593.0 | 189.8 | 89.9 | 0.0 | 183.4 | 124.9 | 275 |
| 100,000 | 100 | structured / tail | 18,928,002 | 5 | 815.5 / 823.3 | 158.3 | 77.2 / 79.8 | 579.7 / 582.5 | 200.8 | 86.9 | 0.1 | 167.1 | 123.9 | 278 |
| 100,000 | 1,000 | sql / never | 3,599,119 | 5 | 6657.6 / 6819.5 | 159.5 | 38.3 / 40.2 | 6459.3 / 6620.9 | — | — | — | — | — | 345 |
| 100,000 | 1,000 | structured / never | 11,601,757 | 5 | 673.7 / 684.5 | 160.4 | 67.7 / 70.9 | 444.4 / 452.3 | 270.4 | 73.9 | 0.0 | 0.0 | 98.2 | 240 |
| 100,000 | 1,000 | structured / checkpoint | 19,961,693 | 5 | 811.9 / 828.2 | 159.5 | 57.5 / 62.2 | 595.2 / 600.4 | 192.2 | 89.2 | 0.0 | 184.8 | 126.2 | 270 |
| 100,000 | 1,000 | structured / tail | 19,189,708 | 5 | 814.8 / 833.2 | 156.8 | 81.2 / 84.3 | 575.3 / 594.9 | 202.5 | 87.8 | 0.0 | 167.9 | 120.1 | 276 |

¹ All journal, checkpoint and manifest files in the fixture tree (the structured tree keeps envelopes retained at or before a checkpoint, SPEC.md §10). Bytes actually read by an open are in the evidence (`structuredBytes`): the listed envelopes, or the checkpoint and its tail.

### Isolated replay and speed-up versus SQL (median / p95)

| Rows | Segments | Journal / policy | Isolated ms | Rows restored / s | Engine speed-up (open) | Speed-up (isolated) | Open speed-up |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | 10 | never (SQL 8.2 / 9.1) | 1.6 / 2.0 | 62,994 | 1.53× | 5.19× | 1.05× |
| 100 | 10 | checkpoint (SQL 8.2 / 9.1) | 1.8 / 2.4 | 55,918 | 1.37× | 4.61× | 0.95× |
| 100 | 10 | tail (SQL 8.2 / 9.1) | 2.2 / 2.9 | 44,555 | 1.27× | 3.67× | 0.87× |
| 100 | 100 | never (SQL 15.4 / 19.9) | 2.3 / 2.9 | 42,713 | 2.19× | 6.59× | 1.14× |
| 100 | 100 | checkpoint (SQL 15.4 / 19.9) | 1.6 / 2.3 | 60,909 | 2.12× | 9.39× | 1.06× |
| 100 | 100 | tail (SQL 15.4 / 19.9) | 2.5 / 3.0 | 39,430 | 2.00× | 6.08× | 0.97× |
| 100 | 1,000 | never (SQL 104.9 / 119.5) | 7.5 / 11.7 | 13,392 | 5.18× | 14.05× | 1.53× |
| 100 | 1,000 | checkpoint (SQL 104.9 / 119.5) | 1.8 / 3.0 | 56,850 | 8.51× | 59.64× | 1.58× |
| 100 | 1,000 | tail (SQL 104.9 / 119.5) | 3.4 / 4.4 | 29,237 | 7.53× | 30.67× | 1.42× |
| 10,000 | 10 | never (SQL 649.8 / 659.2) | 31.5 / 33.5 | 317,636 | 11.19× | 20.64× | 3.65× |
| 10,000 | 10 | checkpoint (SQL 649.8 / 659.2) | 41.6 / 47.6 | 240,131 | 8.43× | 15.60× | 3.14× |
| 10,000 | 10 | tail (SQL 649.8 / 659.2) | 38.4 / 42.8 | 260,124 | 8.86× | 16.90× | 2.96× |
| 10,000 | 100 | never (SQL 617.6 / 626.6) | 32.7 / 33.7 | 305,915 | 10.55× | 18.89× | 3.54× |
| 10,000 | 100 | checkpoint (SQL 617.6 / 626.6) | 38.9 / 45.1 | 257,159 | 8.25× | 15.88× | 3.13× |
| 10,000 | 100 | tail (SQL 617.6 / 626.6) | 38.0 / 40.5 | 263,329 | 8.91× | 16.26× | 2.97× |
| 10,000 | 1,000 | never (SQL 738.0 / 762.6) | 35.9 / 41.8 | 278,329 | 11.51× | 20.54× | 3.82× |
| 10,000 | 1,000 | checkpoint (SQL 738.0 / 762.6) | 39.6 / 44.6 | 252,245 | 10.01× | 18.62× | 3.63× |
| 10,000 | 1,000 | tail (SQL 738.0 / 762.6) | 40.2 / 46.5 | 248,938 | 10.37× | 18.37× | 3.39× |
| 100,000 | 10 | never (SQL 6431.7 / 6470.9) | 323.0 / 338.1 | 309,562 | 14.49× | 19.91× | 10.44× |
| 100,000 | 10 | checkpoint (SQL 6431.7 / 6470.9) | 427.2 / 449.1 | 234,103 | 11.40× | 15.06× | 8.51× |
| 100,000 | 10 | tail (SQL 6431.7 / 6470.9) | 435.1 / 450.7 | 229,822 | 11.51× | 14.78× | 8.46× |
| 100,000 | 100 | never (SQL 6328.6 / 6338.3) | 318.3 / 334.8 | 314,207 | 14.81× | 19.88× | 10.34× |
| 100,000 | 100 | checkpoint (SQL 6328.6 / 6338.3) | 445.5 / 450.5 | 224,456 | 11.05× | 14.20× | 8.28× |
| 100,000 | 100 | tail (SQL 6328.6 / 6338.3) | 440.2 / 448.0 | 227,147 | 11.20× | 14.38× | 8.20× |
| 100,000 | 1,000 | never (SQL 6271.9 / 6306.2) | 325.3 / 331.1 | 307,450 | 14.53× | 19.28× | 9.88× |
| 100,000 | 1,000 | checkpoint (SQL 6271.9 / 6306.2) | 433.3 / 446.6 | 230,809 | 10.85× | 14.48× | 8.20× |
| 100,000 | 1,000 | tail (SQL 6271.9 / 6306.2) | 438.4 / 439.1 | 228,111 | 11.23× | 14.31× | 8.17× |

### Reading the benchmark

- **Target met on this run.** On the replay-heavy 100 × 1,000 fixture with the same logical state and snapshot policy (`never`), structured replay took 27.9 ms of open engine time versus 144.4 ms for SQL (**5.18×**), 7.5 ms versus 104.9 ms isolated (**14.0×**), and the whole warm open 217.6 versus 332.4 ms (1.53×; both include about 160 ms of fixed layout cost). Engine speed-up is 1.5–2.2× at 100 rows × 10–100 segments, 10–11.5× at 10k rows and 14.5–14.8× at 100k rows (warm open 6.7 s → 0.65–0.67 s).
- **Where the time goes.** SQL replay is engine-bound (statement execution). Structured replay at 100k rows spends most of its engine time decoding (canonical-byte check and shape validation of every envelope, 270–290 ms) and building the equality index (about 100 ms, the same `prepareEqualityIndex` SQL mode builds); applying rows is 66–74 ms. Retrieval grows with bytes (41–68 ms at 100k rows versus 28–38 ms for SQL).
- **Checkpoints are not faster for this plan.** A checkpoint carries every row once with its rid, so for an insert-dominated plan it is more bytes than the envelopes and adds the logical-state digest (about 23 ms at 10k and 165–185 ms at 100k rows) and two more batched reads. It wins where the tail would otherwise be long (100 × 1,000: 17.0 ms engine versus 27.9 ms) and bounds replay for long histories; it does not pay off on these fixtures at 10k–100k rows (open 0.81 s versus 0.65–0.67 s at 100k).
- **Bytes.** Structured journals are larger than SQL text for bulk inserts (every value is stored with its column name: 11.4 MB versus 3.5 MB at 100k rows) and for single-row updates with before-images (100 × 1,000: 327 kB versus 146 kB). Compression and Git pack sizes were not measured.
- **Memory.** Peak RSS after a structured open is at or below SQL mode's at every size (240–287 MiB versus 345–381 MiB at 100k rows; 99–105 MiB is the process before open).
- **Limits.** One machine, one run, local only; 5–9 samples per cell; one keyless table with no NULLs, keys or indexes (the #34 fixture), so key/unique index maintenance cost is not measured here; incremental refresh latency is not benchmarked (it applies only the new envelopes on a staged copy, whose staging cost CAPTURE.md measured); each open ran 9 Git processes for SQL and structured `never`, 10 with a checkpoint and 11 with checkpoint plus tail (one batched read each for the head, the pages and the tail), including the `sync` store's own refresh from the `file://` remote; network processes on the critical path were not separately counted in this run (the zero-network local-first and `cached` reopens are asserted by `tests/structured-journal-reopen.test.ts`). No extrapolation beyond these fixtures is made.
