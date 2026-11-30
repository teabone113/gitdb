# Structured journal migration (#37)

Status: implemented for the native Git store in `remoteAuthoritative` mode, in both directions, for the supported subset. SQL-text journals stay the default; nothing converts a database implicitly or in place. Format: [SPEC.md](SPEC.md) §18 (and §10 `journal.origin`, §13 digests, §17 isolation). Capture: [CAPTURE.md](CAPTURE.md). Replay: [REPLAY.md](REPLAY.md).

```ts
import { migrateSqlToStructured, migrateStructuredToSql, NativeGitPlaintextStore } from "@teabone113/gitdb"

const store = (ref: string, journal: "sql" | "structured", cacheDir: string) =>
  new NativeGitPlaintextStore({ cacheDir, journal, publication: "remoteAuthoritative", ref, remote })

// SQL → structured: a checkpoint at the source sequence on a new ref.
const forward = await migrateSqlToStructured({
  source: store("refs/heads/main", "sql", ".gitdb/source.git"),
  target: store("refs/gitdb-data/structured", "structured", ".gitdb/target.git"),
})

// Structured → SQL: a SQL journal that reconstructs the state, on a new ref.
const back = await migrateStructuredToSql({
  source: store("refs/gitdb-data/structured", "structured", ".gitdb/s.git"),
  target: store("refs/gitdb-data/sql", "sql", ".gitdb/q.git"),
})
```

## What a migration does

Both functions run the same five steps; nothing is written until step 5.

1. **Pin the source** (`pinRevision({ freshness: "validate", requireVerified: true })`): one freshly verified, immutable source revision. While a publication attempt of the source's authority is pending (or an unresolved cross-database group includes its ref), the pin fails with the store's pending error (`GitDbPublicationPendingError`) and the migration stops before anything is staged: the last confirmed view an ordinary open would serve may lack a write that already landed. The source is only read; its pin is released, never confirmed, and no ref of the source changes.
2. **Materialize it as a reader would.** SQL: the whole SQL journal is replayed through the engine (`materializeJournal`, even when a visible snapshot exists, because a snapshot has no types or keys; SPEC.md §18: the source's logical state is what SQL replay produces). Structured: the checkpoint and envelopes are replayed exactly as a cold open replays them (`replayStructuredRevision`, the #36 path, including the equality index). The source's logical-state digest (SPEC.md §13) is computed.
3. **Build the complete target off to the side.**
   - SQL → structured (`origin.history: "checkpoint"`): the schema is read through structured capture (`catalogOfSqlDatabase`), keyless rows get row ids 1…n in physical order (`nextRid` n + 1), and the target is one checkpoint at the **source sequence** (content-addressed 1,000-row pages, head, digest), a version 3 manifest listing no segment whose `journal.origin` is `{kind: "migrated", history: "checkpoint", source: {format: "sql", revision, sequence, stateDigest}}`, and the visible snapshot at that sequence. At source sequence 0 the target is the manifest alone (M3). Per-statement history stays in the source.
   - Structured → SQL (`reconstruction`): generated statements (`sqlReconstruction`, `src/sql/structured/reconstruction.ts`): `CREATE TABLE` for each table referenced-first (the trusted DDL generator replay uses), multi-row column-list `INSERT`s (1,000 rows each by default, `rowsPerStatement`), identity-counter statements, then `CREATE [UNIQUE] INDEX`. One statement is one SQL journal segment; the target's sequence is the number of statements, not the source's. They are reconstruction, not the source's statements, and the target has no visible snapshot (ordinary SQL readers replay the journal). The statements are first replayed into a scratch database; a digest mismatch is refused before anything is staged.
4. **Stage and verify.** The target is pinned the same verified way (a pending attempt of its authority is its pending error), and its ref must be **absent**: an existing ref is a conflict even with no file under the prefix (SPEC.md §18), because it may be another database's ref (another prefix, possibly the source's). The candidate is staged on the absent revision (the store also refuses a migration candidate on any existing revision, so direct use of the pinned revision cannot bypass this) (`stageStructured` / `stage` with `migration`), then **read back through the store** and verified: structured — manifest and every document byte-equal, visible snapshot equal, then a full structured replay of the staged bytes whose digest must equal the source's; SQL — manifest and every segment equal, then the cold-open materialization (`materializeFull`, journal replay since there is no snapshot) whose digest must equal the source's. A candidate that does not verify is discarded (`GitDbMigrationError`, `verificationFailed`) and never offered.
5. **Publish once.** One conditional publication (`GitDbStagedRevision.publish()`) with a create-if-absent lease, after the store's durable pending record (#12). The published revision is confirmed in the target cache. The result (`GitDbMigrationResult`) reports source and target revisions and sequences, the verified digest, provenance, tables, rows, documents, bytes and phase timings.

## Provenance

| Target | Where |
| --- | --- |
| structured | `manifest.json` `journal.origin` (SPEC.md §10/§18), carried unchanged by every later write; and the commit trailers below |
| SQL | the commit trailers only; the SQL manifest format is unchanged (version 2, `metadata: {storageEngine: "gitdb"}`) |

The store records the migration candidate's provenance (`GitDbMigrationProvenance`) as trailers of the candidate commit (its summary ends in `(migration)`):

```text
GitDB-Migration-Source-Format: sql | gitdb.structured-journal
GitDB-Migration-Source-Revision: <full object id>
GitDB-Migration-Source-Sequence: <n>
GitDB-Migration-State-Digest: sha256:<hex>
GitDB-Migration-History: checkpoint | reconstruction
```

This is always the target ref's root commit. `git log --format=%B` reads them; GitDB never parses them back.

## Safety guarantees

- **Source untouched.** Only fetched and read; no push from the source store (tested with a logging Git wrapper), every ref other than the new target unchanged.
- **Never in place, never on the source's ref.** The same store, stores resolving to the same repository, ref and prefix, and a target on the source's own ref under another prefix (including a short branch name for the same full ref) are refused (`sameDatabase`) before anything is read. Repository identity is the store's repository key, which is spelling-based: a different spelling of the same repository (a bare path for a `file://` URL) is not recognized as the same, and neither is a store that cannot report its identity; in both cases the target's verified absence below still refuses the existing ref (`GitDbDatabaseExistsError`) and keeps every ref, the source's included, unchanged.
- **Never over an existing ref.** The target ref must be absent when freshly fetched. A structured or SQL database, files under the prefix that do not form one, or a ref with no file under the prefix at all (unrelated files, or another prefix's database) is `GitDbDatabaseExistsError` with nothing written. The store enforces the same for direct use: a migration candidate staged on any existing revision is refused, and a migration-tagged publication through the legacy `commitStructured` path (`sync`, `localFirst`) is refused.
- **Verified source and target.** A pending publication attempt of the source's or the target's authority fails the migration with `GitDbPublicationPendingError` before staging; it never reads the last confirmed view (which may lack a write whose acknowledgement was lost but which landed). After `resolvePendingPublication()`, or from a fresh cache, the migration reads the landed revision.
- **Never partial.** The candidate is complete and verified before the push; the push is one ref update. A refusal anywhere publishes nothing.
- **Competing creation.** Two migrations to one target: exactly one publishes; the other fails with `GitDbRevisionConflictError` (lost the lease) or `GitDbDatabaseExistsError` (pinned after the winner).
- **Interruption and recovery** use the store's existing attempt record (#12): a push with an unknown outcome is `GitDbPublicationUncertainError` and stays pending; while it is pending a retried migration stages and pushes nothing (`GitDbPublicationPendingError`); `resolvePendingPublication()` settles it (`committed` when the candidate landed, after which a retried migration finds the destination and stops with `GitDbDatabaseExistsError`), and `resolvePendingPublication({ retry: true })` re-offers the exact verified candidate when the remote still holds the expected (absent) state. A definite rejection (for example a hook) settles the attempt as not committed and a later migration succeeds.
- **Ordinary readers.** A structured target opens in every publication mode (`remoteAuthoritative`, `sync`, local-first bootstrap) and takes writes that keep its origin; SQL-mode stores refuse it as any version 3 database (SPEC.md §17). A SQL target is a plain SQL-journal database for every SQL reader.

## Supported subset and refusals

Refusals are `GitDbMigrationError` (`reason`) before anything is published:

| Reason | Cases |
| --- | --- |
| `unsupportedStore` | a store that does not serve pinned revisions with conditional and migration publication (anything but native Git `remoteAuthoritative`), or with the wrong `journal` |
| `sameDatabase` | in-place conversion |
| `sourceMissing` | the source ref is absent or holds no database |
| `unsupportedState`, SQL → structured | schema outside the structured subset (views, triggers, referential actions, expression defaults, and every other SPEC.md §14 refusal; read through capture); values outside format version 1; a NULL primary-key value; a compacted or qualified SQL journal (no faithful replay, PG-14); an `ALTER TABLE … ADD COLUMN` with a lower-case coercing type (`int`), which SQL mode does not coerce but a structured database would (REPLAY.md, "Added column types") |
| `unsupportedState`, structured → SQL | NULL anywhere (SQL mode cannot serve it, PG-12); negative zero, ±∞, NaN (PG-7); a non-numeric value in an `INT`/`FLOAT`/`NUMBER`/`MONEY` column, which an `INSERT` would coerce; strings with a backslash before a quote or at their end (AlaSQL's lexer); names or values GitDB's SQL normalizer would rewrite (`"`, type words such as `TEXT`); an identity counter inserts cannot reproduce; foreign-key cycles |
| `verificationFailed` | the local reconstruction or the staged candidate does not replay to the source digest, or does not hold exactly the prepared documents |

Identity counters (structured → SQL): AlaSQL sets the counter after an insert to `value + step` when the inserted value is at least the counter, otherwise advances it by `step`. Rows are inserted in ascending identity order, which reaches the lowest counter; a higher recorded counter (rows deleted at the end, an explicit jump) is reached by one placeholder row at `next − step`, inserted and deleted, only when the placeholder cannot be refused (no `CHECK`, no foreign key, every other column nullable and outside the key and unique constraints). Anything else is refused.

Not supported: history-preserving SQL → structured (`origin.history: "transactions"`, one envelope per SQL statement; SPEC.md §18 allows it, this lane implements the checkpoint form), `sync`/`localFirst` stores as source or target, local and REST stores, encrypted stores (SQL only, PG-15), cross-database participants, and format upgrades (structured → structured).

## Verification

`tests/structured-journal-migration.test.ts`, public API only, real temporary bare remotes:

- every shared constraint case (`tests/sql-constraint-cases.ts`) SQL → structured → SQL: source revision and sequence in the result, trailers and `journal.origin`, checkpoint only (no envelope), the independent test reader (`structured-journal-reference.ts`) and a cold open of each target reproduce the source digest, the SQL target manifest has only version 2 members, only the target refs are created, and the after-reopen steps have identical outcomes on the source and both targets with equal final digests;
- empty databases both ways (sequence 0, manifest only; later writes keep the origin), a SQL source whose tables were all dropped, structured sources with checkpoint plus tail, checkpoint only and journal only, with identity, defaults, `CHECK`, foreign keys, keyless duplicates and a unique index, migrated to SQL (`rowsPerStatement: 2`) and back, then identical write outcomes on all three;
- a raised identity counter reproduced by the placeholder, keyless row ids 1…n with `nextRid` continuing in the next envelope;
- refusals: views, referential actions, lower-case added coercing types; NULL, negative zero, a string in an `INT` column, an unreproducible identity counter; unsupported stores, the same database, a missing source — each with no ref changed;
- a target on the source's own ref under another prefix, both directions, in separate caches and through a short branch name, refused as `sameDatabase`; through a bare-path spelling of the remote, refused as `GitDbDatabaseExistsError` by the absence check; every ref and every file unchanged;
- existing destinations of either format refused with every ref unchanged; an existing target ref holding only unrelated files refused in both directions (`GitDbDatabaseExistsError`, its revision reported) with every ref and file unchanged; a migration candidate staged directly on an existing revision refused while the same candidate stages on an absent ref; a migration-tagged `commitStructured` in `sync` mode refused with nothing written;
- a source (both directions) whose write landed on the remote but lost its acknowledgement: the migration fails with `GitDbPublicationPendingError`, no ref changes and nothing is pushed; a fresh cache, and the original cache after `resolvePendingPublication()`, migrate the landed revision including the landed row; two concurrent migrations with exactly one winner; an unknown outcome (no push) kept pending and published once by the exact retry; a lost acknowledgement whose landed candidate is complete and is settled as committed; a hook rejection publishing nothing, then a successful retry; a store whose staged candidate reads back altered is refused as `verificationFailed` with nothing published;
- the source store pushes nothing; the structured target opens in `sync` and local-first, takes writes, and is refused by a SQL store; the SQL target opens through a `sync` SQL store.

## Migration benchmark

The benchmark predates the create-only target and verified-pin fixes (the merge after `9a81354`); it is kept as recorded. Those fixes do not affect it: every sample migrated to a new (absent) target ref from a source with no pending attempt, so it took exactly the paths that remain, with the same fetches and the same single create-if-absent push; the only added work is one local check for a pending record per pin.

Local and hermetic: temporary bare remotes over `file://`, no network remote, credentials or user Git configuration; no live GitHub run. Apple M1 Pro (8 cores), 16 GiB, macOS (Darwin 27.2.0), Node v22.12.0, git 2.54.0 (Apple Git-157). Code revision `a7982ea` (this lane's code commit; the documentation commit after it changes no code). One run: 3 samples per cell at 100 and 10k rows, 2 at 100k, each a fresh process with fresh caches, so p95 is the slowest sample.

```bash
corepack pnpm build
node scripts/structured-journal/run-migration.mjs --rev a7982ea --rows 100,10000,100000 \
  --segments 10,100,1000 --samples 3,3,2 \
  --out evidence/structured-journal/migration-20261130-local.json
```

Fixture: #34's commit plan (the keyless `items` table, no NULLs, no keys or indexes) as a SQL journal written exactly as BASELINE.md (`seedSqlJournal`, one segment per statement) on `refs/heads/main`. Each sample migrates main to a new structured ref (SQL → structured), then that structured ref to a new SQL ref (structured → SQL). **Every published target was reopened cold by an ordinary reader and reproduced the plan's engine-free state digest** (BASELINE.md digests), and every migration result reported the same digest, or the run would have aborted. Phases are `GitDbMigrationResult.timings`: *source* = fetch, pin and materialize the source (SQL: full journal replay; structured: checkpoint replay), *build* = target documents (structured → SQL also replays the reconstruction locally), *stage* = candidate commit, *verify* = read back and replay the staged candidate, *publish* = the one push and confirmation. Bytes are blob bytes under the prefix (`git ls-tree -l`); Git pack sizes were not measured. Raw samples: [`evidence/structured-journal/migration-20261130-local.json`](../../evidence/structured-journal/migration-20261130-local.json).

### Duration (median / p95, ms), memory and bytes

| Rows | Segments | Direction | Total | Source | Build | Stage | Verify | Publish | Peak RSS MiB | Source B | Target B (by kind) | Docs | Target seq. |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| 100 | 10 | SQL → structured | 1914 / 2008 | 305 / 384 | 11 / 11 | 339 / 371 | 172 / 172 | 720 / 775 | 119 | 4,339 | 29,421 (checkpoint 8,195, visible snapshot 20,567, manifest 659) | 3 | 10 |
| 100 | 10 | structured → SQL | 1754 / 1832 | 300 / 325 | 21 / 24 | 288 / 373 | 69 / 73 | 722 / 742 | 124 | 29,421 | 3,412 (journal 3,162, manifest 250) | 3 | 2 |
| 100 | 100 | SQL → structured | 2067 / 2093 | 371 / 429 | 12 / 16 | 353 / 377 | 191 / 200 | 785 / 796 | 128 | 16,298 | 30,918 (8,236 + 22,020 + 662) | 3 | 100 |
| 100 | 100 | structured → SQL | 1811 / 1899 | 367 / 381 | 16 / 17 | 302 / 304 | 66 / 77 | 734 / 737 | 123 | 30,918 | 3,452 (3,202 + 250) | 3 | 2 |
| 100 | 1,000 | SQL → structured | 2478 / 2647 | 784 / 845 | 12 / 20 | 391 / 611 | 167 / 170 | 739 / 785 | 137 | 146,320 | 32,803 (8,397 + 23,741 + 665) | 3 | 1,000 |
| 100 | 1,000 | structured → SQL | 1795 / 1803 | 318 / 360 | 14 / 16 | 307 / 338 | 72 / 75 | 734 / 757 | 126 | 32,803 | 3,612 (3,362 + 250) | 3 | 2 |
| 10,000 | 10 | SQL → structured | 4172 / 4205 | 2006 / 2050 | 81 / 83 | 513 / 542 | 360 / 368 | 826 / 852 | 163 | 329,239 | 2,961,226 (808,796 + 2,151,771 + 659) | 12 | 10 |
| 10,000 | 10 | structured → SQL | 5054 / 6180 | 576 / 1409 | 935 / 1034 | 401 / 482 | 1963 / 2165 | 810 / 891 | 171 | 2,961,226 | 329,746 (329,243 + 503) | 12 | 11 |
| 10,000 | 100 | SQL → structured | 4022 / 4222 | 1865 / 1938 | 101 / 106 | 494 / 591 | 304 / 308 | 881 / 948 | 179 | 340,041 | 2,961,231 | 12 | 100 |
| 10,000 | 100 | structured → SQL | 4663 / 4907 | 580 / 593 | 886 / 886 | 422 / 423 | 1654 / 1824 | 804 / 854 | 205 | 2,961,231 | 329,746 | 12 | 11 |
| 10,000 | 1,000 | SQL → structured | 4474 / 4804 | 2335 / 2428 | 101 / 154 | 484 / 512 | 354 / 391 | 999 / 1009 | 173 | 451,060 | 2,963,968 | 12 | 1,000 |
| 10,000 | 1,000 | structured → SQL | 4672 / 4686 | 482 / 570 | 834 / 867 | 375 / 377 | 1688 / 1947 | 818 / 974 | 202 | 2,963,968 | 329,826 | 12 | 11 |
| 100,000 | 10 | SQL → structured | 26060 / 28627 | 18292 / 19925 | 691 / 703 | 2241 / 2290 | 2539 / 3197 | 1929 / 2258 | 623 | 3,479,239 | 30,695,223 (8,382,749 + 22,311,815 + 659) | 102 | 10 |
| 100,000 | 10 | structured → SQL | 30475 / 31689 | 1452 / 1564 | 8986 / 9993 | 1032 / 1036 | 17637 / 17945 | 1021 / 1031 | 612 | 30,695,223 | 3,494,149 (3,491,125 + 3,024) | 102 | 101 |
| 100,000 | 100 | SQL → structured | 42747 / 55251 | 33273 / 42879 | 1604 / 2326 | 2454 / 3088 | 2886 / 4052 | 2046 / 2301 | 620 | 3,490,041 | 30,695,228 | 102 | 100 |
| 100,000 | 100 | structured → SQL | 59824 / 70138 | 2761 / 3257 | 17048 / 22993 | 1514 / 1958 | 36399 / 39816 | 1562 / 1641 | 552 | 30,695,228 | 3,494,149 | 102 | 101 |
| 100,000 | 1,000 | SQL → structured | 22892 / 28554 | 17343 / 21798 | 683 / 856 | 1608 / 1870 | 1430 / 1760 | 1499 / 1876 | 730 | 3,599,119 | 30,695,457 | 102 | 1,000 |
| 100,000 | 1,000 | structured → SQL | 32528 / 42007 | 1588 / 2101 | 10298 / 13880 | 911 / 952 | 18543 / 23574 | 836 / 1029 | 546 | 30,695,457 | 3,494,149 | 102 | 101 |

The structured → SQL source is the structured target of the same sample (a checkpoint at the source sequence, no envelope), so its "Source B" is that target's bytes.

### Reading the benchmark

- **Digest parity held everywhere**: 18 cells × 2–3 samples × 2 directions, plus a cold reopen of every target.
- **SQL → structured** is dominated by reading the source: the full SQL journal replay (about 2 s at 10k rows and 17–18 s at 100k rows, against BASELINE.md's 6.5–7 s SQL open, because migration replays the journal even where a visible snapshot would serve an open, and includes the fetch into a fresh cache and the capture-based catalog). Building, staging, verifying (a full structured replay of the staged bytes) and publishing add 3–7 s at 100k rows. The target size is independent of history length (one checkpoint): 0.8 MB of checkpoint at 10k and 8.4 MB at 100k rows, plus the visible snapshot in its SQL-mode page format (2.2 MB / 22.3 MB), which is most of the target bytes.
- **Structured → SQL** is dominated by SQL replay, done twice by design: once locally before staging (*build*, 9–10 s at 100k) and once on the staged bytes through the cold-open path (*verify*, 17.6–18.5 s at 100k; it also reads the 101 segments and builds the snapshot-based equality index). The reconstruction journal is about the size of the plan's SQL journal (3.49 MB at 100k rows in 101 segments of 1,000-row inserts) and does not grow with the source's history.
- **The 100k × 100 cell is about 1.6–2× slower in every phase of both directions** (and its p95 is far from its median); nothing in that fixture differs except the number of updates, and the neighbouring cells with 10 and 1,000 segments agree with each other, so it is treated as machine noise during that cell, not a property of the fixture. It was not rerun.
- **Memory**: peak RSS 120–205 MiB up to 10k rows and 546–730 MiB at 100k rows (the source state, the target documents and the verifying replay are held at the same time).
- **Limits**: one machine, one run, local only, 2–3 samples per cell; one keyless table without NULLs, keys, indexes or identities (the #34 fixture), so key, index and identity reconstruction costs are covered by the tests, not measured; Git pack sizes and network operations per migration were not counted; the shared-constraint and edge-case states in the tests are small. No extrapolation beyond these fixtures is made.
