# Phase 5 verification: structured journal equivalence, portability and performance (#38)

Final verification of Phase 5 (#26), children #34–#37, on the integrated tip
`d5766b7` (#37 migration fixes merged onto the Phase 5 line). This page gives
the gate verdict for each #38 acceptance criterion, the
backend × publication × journal-mode applicability matrix, the new focused
tests, the benchmark against matched SQL mode, findings, and the commands to
reproduce everything. Format: [SPEC.md](SPEC.md). Capture:
[CAPTURE.md](CAPTURE.md). Replay: [REPLAY.md](REPLAY.md). Migration:
[MIGRATION.md](MIGRATION.md). Python reader: [READER.md](READER.md). SQL
baseline: [BASELINE.md](BASELINE.md).

**Verdict: PASS for the supported scope, with one provisional-target miss
under the default snapshot policy.** No correctness, durability or portability
gate is red, and no file under `src/` changed during #38
(`git diff d5766b7 HEAD -- src` is empty). Missed: the single-row local-ack
target (≤ 25 % slower than SQL mode) fails at 10k rows under the store default
`everyMutation` policy (+29.6 %), and is borderline at 100 rows (+24.6 % with
PATH Git, +24.8 % with direct Git). In both cases the cost is the checkpoint
written on every transaction. The target is met with a checkpoint-free policy
at every size. See [Performance targets](#performance-targets).

## Revisions, environment and evidence

| Item | Value |
| --- | --- |
| Production code verified | `d5766b7` (unchanged; `src/` is byte-identical at every #38 commit) |
| #38 commits | `82d6938` (focused tests, support-worker `GITDB_TEST_JOURNAL`, harness options), `c4ecf8a` (runner, gate logs), `f52a84f` (load average in the runner log); then this page, the lifecycle case and the summarizer |
| Evidence revision | full test run on `82d6938`; every benchmark, Python conformance, gate and pack on `f52a84f` |
| Machine | Apple M1 Pro, 8 cores, 16 GiB, macOS (Darwin 27.2.0), Node v22.12.0, Python 3.14.5, Apple Git 2.54.0 (Apple Git-157) |
| Machine load | **shared and heavily loaded**: 1-minute load averages of 17–34 during the benchmarks (`runner.log`). The SQL and structured cells of each comparison ran back to back under the same conditions. Absolute latencies are therefore pessimistic, and the ratios are the meaningful figures |
| Transport | temporary bare remotes over `file://`, reftable wherever a group is published; the GitHub-shaped shim for the GitHub group path; **no live GitHub traffic, no network remote, no credentials** |
| Raw evidence | [`evidence/structured-journal/verification/`](../../evidence/structured-journal/verification/) (JSON samples, console logs, `runner.log`) |
| Runner | [`scripts/structured-journal/run-verification.sh`](../../scripts/structured-journal/run-verification.sh), strictly sequential; tables from [`summarize-verification.mjs`](../../scripts/structured-journal/summarize-verification.mjs) |

## Verdict by acceptance criterion

| # | Criterion (#38) | Verdict | Evidence |
| --- | --- | --- | --- |
| 1 | Lint, type check, complete tests and build, all original backends and browser compatibility; applicability matrix | **PASS** | `check` and `build` exit 0. **82 files / 1,413 tests passed** on `82d6938` (`--maxWorkers=4`, 1,281 s). The one case added after it (lifecycle) passes in the focused rerun (`focused-tests.log`, 26/26). The browser import graph test (`package-metadata`) and the encrypted adapter suites are included. `benchmark:gate` (250 rows) passed, and `pack:dry-run` exit 0. [Matrix](#applicability-matrix) |
| 2 | Shared schema, CRUD, joins, indexes, constraints, generated values, rollback, snapshots, reopen, incremental refresh vs equivalent SQL histories; unsupported operations fail before publication | **PASS** (existing coverage suffices; one new refusal case) | `structured-journal-parity` (all shared constraint cases and CRUD, before and after reopen, SQL twin), `-capture`, `-reopen` (every mode × 3 policies, refresh, corruption). New: refusals of compaction, `RENAME/DROP COLUMN`, `DROP INDEX`, views and `SELECT … INTO`, with nothing published and state unchanged. Batched open is SQL-only and refuses a structured ref, as a single SQL-mode open does |
| 3 | Phase 2 offline durability and sync, Phase 3 exact-base conflicts and restart recovery, Phase 4 multi-ref publication/recovery in structured mode; no duplicate or partial transaction | **PASS** (new focused suite) | [`tests/structured-journal-verification.test.ts`](../../tests/structured-journal-verification.test.ts), 26 cases, all green; [below](#new-focused-cases) |
| 4 | Bidirectional migration, non-destructive source retention, independent non-TypeScript readback with matching digests; unknown versions, malformed and interrupted data | **PASS** | `structured-journal-migration` (existing). New: the Python reader replays **actual `migrateSqlToStructured` output** (exported with `git archive`) to the migration digest. The reverse migration cold-opens through a plain SQL `sync` store to the same digest. A post-migration write keeps the origin, and both readers agree. Six tamperings are refused by both readers with nothing written. Python suite **55 tests OK** and CLI conformance (11 examples, 29 invalid cases, 21 vectors) run from a build |
| 5 | Capture, replay and end-to-end transaction/open vs Phase 4 SQL mode with matched fixtures, policy, Git, cache, durability; 100/10k/100k rows, 10/100/1,000 segments, 1/10/100 rows per tx; raw samples, median/p95, throughput, bytes, memory, Git/network ops, commands | **PASS** (measured; limits listed) | [Benchmarks](#benchmarks). Full 3 × 3 replay matrix with 4 journal/policy variants, and the full 3 × 3 write matrix (policy never). Direct-Git and `everyMutation` cells at 100 rows; `everyMutation` at 10k rows. Not measured: `everyMutation` writes at 100k rows, live GitHub, Git pack sizes |
| 6 | Provisional targets: ≥ 2× replay on the 1,000-segment fixture; ≤ 25 % single-row local-ack regression; Phase 2 < 200 ms direct-Git 100-row ack where practical; zero network on local-first (mandatory) | **Replay MET, zero network MET, Phase 2 context MET; local ack MET (never policy) / MISSED at 10k rows with `everyMutation`** | [Performance targets](#performance-targets) |
| 7 | Document format/API, migration/reader compatibility, performance tradeoffs and limits; sign off after the gates | **PASS** | SPEC/CAPTURE/REPLAY/MIGRATION/READER (existing) and this page. Findings and limits are [below](#findings) |

## Applicability matrix

`P` = passes; the suite is named. `new` = covered by the #38 focused suite.
`n/a` = not applicable by design. `refused` = fails closed before anything is
written (tested). SQL = SQL-text journal (default); STR = structured journal
(`journal: "structured"`, opt-in). Structured mode exists only on
`NativeGitPlaintextStore`.

| Store / path | SQL | STR | Notes and suites |
| --- | --- | --- | --- |
| `LocalPlaintextStore`, `LocalEncryptedStore` | P | n/a (no `structuredJournal` capability) | Encrypted stays SQL by spec (PG-15). Pre-Phase-5 readers on a structured layout: `structured-journal-legacy-readers` (SPEC §17) |
| GitHub REST (plaintext, encrypted), browser fetch stores | P | n/a | Same; browser entry builds with no Node-only module (`package-metadata`) |
| Native `sync` | P | P | `structured-journal-publication`, `-reopen`, `-parity` |
| Native `localFirst` manual: offline writes, restart, killed publisher before/after the push landed, flush exactly once | P (`local-first-durability`) | P **new** | Zero network on every write |
| Native `localFirst` automatic: background publication after reconnecting | P | P **new** | |
| Native `localFirst`: diverged remote (rejected flush, kept history, restart, manual resolution) | P | P **new** | |
| Native `localFirst`: bootstrap and adoption by full replay; corrupt advance refused | P | P (`structured-journal-reopen`) | |
| Native `remoteAuthoritative`: exact-base race from independent caches, typed conflict, refresh, explicit retry | P (`revision-aware-transactions`) | P **new** (incremental refresh) | |
| Native `remoteAuthoritative`: SIGKILL before the candidate, after the record (exact retry), after acceptance (ancestry) | P (`revision-aware-recovery`) | P **new** | Branch ref only; the SQL suite also runs a custom ref |
| Native `remoteAuthoritative`: `cached` freshness, refresh (incremental/full), refused refresh keeps state | P | P (`structured-journal-reopen`) | |
| Phase 4 groups, local reftable: 2/5-ref overlap from independent caches, lost ACK, unknown with nothing sent then exact retry, SIGKILL after the atomic push | P (`multi-database-verification`, `cross-database-recovery`) | P **new** | 10-ref groups are SQL-only (the group journal is journal-agnostic) |
| Phase 4 group with mixed SQL and structured participants | — | P **new** | One atomic push; the SQL ref keeps a version 2 manifest |
| Phase 4 groups on the GitHub transport (shim, opted-in namespace): fenced push and read-back, lost report recovered | P (`github-atomic-groups`) | P **new** | No live GitHub run in #38 |
| Lifecycle `moveDatabase` / `deleteDatabase` | P (`database-lifecycle*`) | P **new** (move keeps the identical commit and reopens with its digest; delete under lease) | Ref-level, journal-agnostic |
| Batched open (`openNativeGitDatabases`) | P | **refused** | No `journal` option. A structured ref is refused exactly like a single SQL-mode open: `GitDbDatabaseLayoutError` (remote-authoritative) or `ZodError` (sync), SPEC §17 |
| Compaction | P | **refused** (`capture`, **new**) | |
| Statements outside the structured subset (SPEC §14) | P | **refused**, nothing published (`capture`, **new**) | |
| SQL ⇄ structured migration (remote-authoritative) | P | P (`structured-journal-migration`, **new** Python readback) | `sync`/`localFirst` stores cannot be migration source or target (`unsupportedStore`) |
| SQL default unchanged | P **new** | — | A store without `journal` writes manifest version 2 and `log/*.json` only |

## New focused cases

All in [`tests/structured-journal-verification.test.ts`](../../tests/structured-journal-verification.test.ts).
Each case mirrors the named SQL-mode case with the same fixture shape and the
same visible assertions. The exactly-once check is structured-specific
(`expectExactHistory`). At the remote tip:

- the stored envelopes form one contiguous chain from sequence 1, with distinct envelope ids;
- the chain replays (reference reader) to the writer's or cold reader's logical-state digest;
- every inserted key appears exactly once.

The independent Python reader then replays the `git archive` export of the
same tip to the same digest. Fault injection uses only the existing
mechanisms: the logging `gitBinary` wrapper (exit or SIGKILL of the parent at
an exact Git command), renaming the bare remote away (offline), independent
child processes, and the GitHub shim's `lostAck`. The four child workers gain
`GITDB_TEST_JOURNAL=structured`; their default (SQL) is unchanged.

- **Phase 2.**
  - Offline single statements and a transaction run, and a separate process acknowledges a commit and is SIGKILLed. A restarted handle sees every acknowledged row, with 3 pending commits.
  - An offline flush is `indeterminate` and its attempt is retained.
  - After reconnecting, a publisher process is killed before or after its push lands. The restarted flush then pushes 2 or 1 times: the landed candidate is confirmed by identity, never pushed twice.
  - The remote then equals the local tip and gained exactly the local commits with no merge, and t1–t5 are each inserted once.
  - Automatic mode publishes the offline work after reconnecting, with no rejected or failed cycle.
  - When another writer advances the ref, the flush is `rejected` with both tips, and so is the flush after a restart, with no push. Manual re-application on a fresh cache appends exactly once.
- **Phase 3.**
  - Two caches race one claim: exactly one commit and envelope land. The loser gets `GitDbRevisionConflictError` and keeps its revision and rows. Its refresh is **incremental**, with 1 envelope replayed, and its explicit retry lands once.
  - SIGKILL before the candidate: nothing is recorded or pushed, and the repeated write appears once.
  - SIGKILL after the durable record, before the push: the attempt is pending. Reads are served, while writes and refresh raise `GitDbPublicationPendingError`. Resolution reports `remoteAtExpected` (unknown). `retry: true` publishes the exact candidate (2 pushes in total) and the row appears once.
  - SIGKILL after acceptance, followed by a later writer: the attempt settles `committed` by remote ancestry, and only the candidate is confirmed.
- **Phase 4.**
  - Overlapping 2- and 5-ref groups from independent caches: one winner gets one commit per participant with its trailer and one envelope carrying `group.id`. The untouched ref and every loser row are absent. The loser's `refreshConflictedHandles` and its explicit retry land once.
  - Lost ACK: a restarted handle is blocked (`GitDbGroupPublicationPendingError`), then `resolveGroupPublication` settles `committed` (`remoteHistory`), with one envelope per participant.
  - Nothing sent: `unknown`, then the exact retry commits once.
  - A publisher process SIGKILLed after the atomic push: the restart resolves it `committed`, and writes continue.
  - A mixed SQL + structured group publishes in one push.
  - On the GitHub shim: one fenced push plus one read-back, and a lost report is recovered `committed`.
  - Lifecycle: a structured database is moved and then deleted.
- **Migration and refusals.**
  - A SQL source with a keyed table, a `UNIQUE` column, identity, a foreign key, a default, a `CHECK`, an index, keyless duplicates, updates and deletes migrates to structured. Python reports `ok`, the `migrated`/`checkpoint` origin, the source sequence and **the migration digest**.
  - The reverse migration cold-opens via SQL `sync` to the same digest. Python refuses the SQL target (exit 2).
  - Six tamperings are refused by both readers, and the open writes nothing: unknown `formatVersion`, unknown `op`, non-canonical bytes, an altered checkpoint page, a missing envelope, and a truncated envelope.
- **SQL default.** A store with no `journal` option writes only manifest version 2 and SQL segments.

## Benchmarks

Matched as in BASELINE/CAPTURE/REPLAY: the same #34 fixtures (#3 commit plan,
keyless `items`), state digests checked against the engine-free plan digest
(the harness aborts on a mismatch, and none occurred), the same Git binary per
comparison, the same snapshot policy in both modes, store-default durability
(local-first `core.fsync=committed`), a primed cache for opens, a fresh process
per open sample or write cell, and one discarded warm-up. p95 over fewer than
20 samples is the worst sample. Harness changes in #38 add measurement only:
Git process counts by command, network process counts on opens, and the
checkpoint/envelope byte split. Two options were added with unchanged
defaults: `--git-binary exec-path` and `--policy everyMutation`.

### Replay: warm open (end-to-end) and isolated replay

`replay-local.json`, rev `f52a84f`, policy `never` for SQL. Open = native `sync` store over a primed
`file://` cache (it fetches once: 1 network process, 9–11 Git processes);
*isolated* = the stored bytes replayed in memory with no Git or store.
Speed-ups are SQL median / structured median for the same rows × segments.

| Rows | Segments | Journal / policy | n | Open ms (median / p95) | Engine ms | Isolated ms | Rows restored/s (isolated) | Engine × | Isolated × | Open × | Bytes read¹ | Git procs | Peak RSS MiB |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 10 | sql | 7 | 195.0 / 198.0 | 21.8 / 22.9 | 8.5 / 9.4 | 11,762 | — | — | — | 4,339 | 9 | 104.8 |
| 100 | 10 | str never | 7 | 186.0 / 202.0 | 13.9 / 14.5 | 1.4 / 2.0 | 70,311 | 1.57× | 5.98× | 1.05× | 12,872 | 9 | 104.5 |
| 100 | 10 | str checkpoint | 7 | 208.1 / 218.7 | 16.1 / 22.8 | 1.7 / 2.3 | 59,490 | 1.35× | 5.06× | 0.94× | 8,195 | 10 | 104.0 |
| 100 | 10 | str tail | 7 | 230.1 / 241.4 | 16.5 / 17.2 | 1.8 / 2.5 | 54,306 | 1.32× | 4.62× | 0.85× | 8,521 | 11 | 106.0 |
| 100 | 100 | sql | 7 | 214.5 / 226.1 | 34.7 / 37.7 | 15.2 / 19.7 | 6,563 | — | — | — | 16,298 | 9 | 113.3 |
| 100 | 100 | str never | 7 | 189.6 / 193.2 | 15.8 / 16.5 | 2.4 / 2.8 | 41,674 | 2.19× | 6.35× | 1.13× | 36,027 | 9 | 105.1 |
| 100 | 100 | str checkpoint | 7 | 205.8 / 209.1 | 16.2 / 17.5 | 1.7 / 2.3 | 58,541 | 2.13× | 8.92× | 1.04× | 8,236 | 10 | 104.9 |
| 100 | 100 | str tail | 7 | 228.0 / 234.3 | 17.1 / 17.7 | 1.8 / 2.3 | 54,060 | 2.03× | 8.24× | 0.94× | 11,207 | 11 | 104.4 |
| **100** | **1,000** | **sql** | 7 | **324.5 / 348.6** | **140.1 / 145.1** | **101.3 / 117.9** | 987 | — | — | — | 146,320 | 9 | 134.7 |
| **100** | **1,000** | **str never** | 7 | **213.3 / 216.1** | **26.8 / 28.0** | **7.2 / 11.5** | 13,802 | **5.23×** | **13.98×** | **1.52×** | 303,805 | 9 | 115.9 |
| 100 | 1,000 | str checkpoint | 7 | 210.8 / 230.0 | 16.7 / 18.2 | 1.6 / 3.5 | 61,851 | 8.40× | 62.65× | 1.54× | 8,397 | 10 | 106.9 |
| 100 | 1,000 | str tail | 7 | 230.9 / 237.6 | 19.0 / 20.8 | 2.9 / 4.3 | 35,035 | 7.39× | 35.49× | 1.41× | 38,690 | 11 | 106.4 |
| 10,000 | 10 | sql | 7 | 850.6 / 890.5 | 677.2 / 710.7 | 631.4 / 640.7 | 15,838 | — | — | — | 329,239 | 9 | 151.8 |
| 10,000 | 10 | str never | 7 | 239.1 / 241.6 | 60.8 / 62.4 | 30.4 / 32.0 | 328,727 | 11.13× | 20.76× | 3.56× | 1,109,074 | 9 | 130.2 |
| 10,000 | 10 | str checkpoint | 7 | 272.8 / 281.5 | 80.9 / 82.8 | 39.0 / 44.1 | 256,722 | 8.37× | 16.21× | 3.12× | 808,796 | 10 | 129.0 |
| 10,000 | 10 | str tail | 7 | 291.3 / 304.6 | 79.8 / 89.2 | 39.2 / 42.1 | 255,192 | 8.48× | 16.11× | 2.92× | 841,967 | 11 | 128.0 |
| 10,000 | 100 | sql | 7 | 836.3 / 843.4 | 659.1 / 669.4 | 630.3 / 646.1 | 15,865 | — | — | — | 340,041 | 9 | 146.9 |
| 10,000 | 100 | str never | 7 | 242.7 / 255.8 | 64.9 / 66.0 | 31.9 / 33.7 | 313,005 | 10.15× | 19.73× | 3.45× | 1,127,886 | 9 | 130.1 |
| 10,000 | 100 | str checkpoint | 7 | 273.8 / 282.2 | 78.5 / 81.5 | 38.9 / 44.8 | 256,814 | 8.40× | 16.19× | 3.05× | 808,797 | 10 | 129.0 |
| 10,000 | 100 | str tail | 7 | 296.9 / 303.1 | 76.8 / 81.6 | 39.7 / 45.3 | 251,621 | 8.59× | 15.86× | 2.82× | 838,546 | 11 | 128.1 |
| 10,000 | 1,000 | sql | 7 | 978.2 / 985.0 | 790.4 / 798.6 | 717.1 / 749.3 | 13,945 | — | — | — | 451,060 | 9 | 150.0 |
| 10,000 | 1,000 | str never | 7 | 258.3 / 274.1 | 69.1 / 79.3 | 35.8 / 37.6 | 279,373 | 11.43× | 20.03× | 3.79× | 1,325,691 | 9 | 130.6 |
| 10,000 | 1,000 | str checkpoint | 7 | 276.4 / 288.3 | 79.0 / 92.0 | 39.0 / 46.7 | 256,399 | 10.00× | 18.39× | 3.54× | 808,878 | 10 | 128.4 |
| 10,000 | 1,000 | str tail | 7 | 293.3 / 298.9 | 77.3 / 82.4 | 41.1 / 44.0 | 243,256 | 10.22× | 17.44× | 3.34× | 841,130 | 11 | 128.6 |
| 100,000 | 10 | sql | 5 | 6,618.4 / 6,700.4 | 6,433.7 / 6,516.3 | 6,303.7 / 6,315.0 | 15,864 | — | — | — | 3,479,239 | 9 | 375.0 |
| 100,000 | 10 | str never | 5 | 666.4 / 673.3 | 465.9 / 470.8 | 321.4 / 324.9 | 311,125 | 13.81× | 19.61× | 9.93× | 11,369,075 | 9 | 283.2 |
| 100,000 | 10 | str checkpoint | 5 | 803.1 / 814.4 | 588.5 / 600.5 | 439.9 / 449.1 | 227,307 | 10.93× | 14.33× | 8.24× | 8,382,749 | 10 | 279.3 |
| 100,000 | 10 | str tail | 5 | 818.1 / 827.0 | 577.5 / 587.1 | 433.5 / 441.1 | 230,656 | 11.14× | 14.54× | 8.09× | 8,714,370 | 11 | 278.7 |
| 100,000 | 100 | sql | 5 | 6,560.1 / 7,112.5 | 6,368.7 / 6,918.2 | 6,226.5 / 6,302.5 | 16,060 | — | — | — | 3,490,041 | 9 | 356.1 |
| 100,000 | 100 | str never | 5 | 649.6 / 654.9 | 443.5 / 446.9 | 322.4 / 334.2 | 310,176 | 14.36× | 19.31× | 10.10× | 11,387,887 | 9 | 240.8 |
| 100,000 | 100 | str checkpoint | 5 | 813.9 / 830.7 | 597.6 / 609.8 | 448.8 / 454.6 | 222,830 | 10.66× | 13.87× | 8.06× | 8,382,750 | 10 | 277.9 |
| 100,000 | 100 | str tail | 5 | 817.5 / 836.7 | 583.5 / 598.7 | 453.4 / 457.1 | 220,538 | 10.91× | 13.73× | 8.02× | 8,683,919 | 11 | 279.3 |
| 100,000 | 1,000 | sql | 5 | 6,617.0 / 6,648.4 | 6,407.4 / 6,450.2 | 6,222.9 / 6,359.9 | 16,070 | — | — | — | 3,599,119 | 9 | 349.0 |
| 100,000 | 1,000 | str never | 5 | 682.1 / 686.5 | 451.8 / 458.8 | 325.4 / 332.2 | 307,300 | 14.18× | 19.12× | 9.70× | 11,578,485 | 9 | 239.1 |
| 100,000 | 1,000 | str checkpoint | 5 | 802.7 / 835.7 | 584.7 / 607.3 | 433.4 / 446.7 | 230,718 | 10.96× | 14.36× | 8.24× | 8,382,751 | 10 | 278.0 |
| 100,000 | 1,000 | str tail | 5 | 837.0 / 1,004.3 | 597.0 / 662.0 | 455.1 / 486.6 | 219,724 | 10.73× | 13.67× | 7.91× | 8,679,181 | 11 | 274.7 |

¹ SQL: every stored journal and manifest byte. Structured: bytes the open
actually read (`structuredBytes`: the listed envelopes, or the checkpoint and
its tail). Phases (layout, retrieval, decode, replay, index, digest) are in the
evidence and in `replay.log`; layout is about 155–161 ms in every cell, a fixed
cost of the `sync` open path.

Raw 100 × 1,000 samples (ms):

- SQL open: 320.2 336.1 326.4 348.6 322.7 324.5 318.8; engine 140.1 143.8 142.0 145.1 137.5 139.5 139.5.
- Structured `never` open: 209.7 211.7 213.5 214.0 216.1 213.3 212.5; engine 27.4 26.8 26.2 26.3 27.1 26.7 28.0.

This run reproduces REPLAY.md's #36 numbers (`baf8d67`) within a few per cent
in every cell, at the integrated tip.

### Writes: local acknowledgement (end-to-end transaction)

Native Git local-first store (manual synchronization), the #3 workload of 1/10/100
single-row `UPDATE`s per transaction on the 10-commit fixture. Both modes
build the fixture through `GitDb` in the measured mode. *Capture-only* is the
in-process cost structured capture adds over SQL execution with no Git, which
is the capture benchmark. CPU is process user+system time during the call.
Bytes: SQL = the *k* journal segments; structured = the one envelope, plus the
checkpoint documents when one is due. Git processes are per transaction.
**Network processes were 0 in every sample of every cell.**

**PATH `git`, snapshot policy never** (`capture-path-never-local.json`, n = 9):

| Rows | Rows/tx | SQL ack ms | Structured ack ms | Δ median | CPU ms SQL / str. | Journal B SQL / str. | Git procs | Peak RSS MiB SQL / str. | Capture +ms (median / p95) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 1 | 203.1 / 219.0 | 206.4 / 507.4² | **+1.6 %** | 19.2 / 17.6 | 121 / 303 | 9 / 9 | 118 / 128 | 0.211 / 0.827 |
| 100 | 10 | 250.0 / 255.4 | 211.4 / 294.8 | −15.5 % | 25.5 / 23.3 | 1,210 / 1,200 | 9 / 9 | 130 / 127 | 1.216 / 2.315 |
| 100 | 100 | 771.7 / 813.7 | 235.0 / 238.7 | −69.5 % | 74.5 / 52.6 | 12,190 / 10,203 | 9 / 9 | 133 / 137 | 9.735 / 11.091 |
| 10,000 | 1 | 216.6 / 223.3 | 208.0 / 219.6 | **−3.9 %** | 37.0 / 34.9 | 121 / 303 | 9 / 9 | 195 / 236 | 1.046 / 4.828 |
| 10,000 | 10 | 269.9 / 279.9 | 244.4 / 274.7 | −9.5 % | 58.8 / 61.7 | 1,220 / 1,159 | 9 / 9 | 210 / 233 | 2.098 / 3.129 |
| 10,000 | 100 | 951.8 / 1,023.4 | 331.5 / 340.0 | −65.2 % | 256.3 / 224.9 | 12,400 / 9,811 | 9 / 9 | 211 / 233 | 13.053 / 16.299 |
| 100,000 | 1 | 376.4 / 398.8 | 375.8 / 421.7 | **−0.2 %** | 251.2 / 277.5 | 121 / 303 | 9 / 9 | 871 / 860 | 15.379 / 29.331 |
| 100,000 | 10 | 461.2 / 485.6 | 390.1 / 481.5 | −15.4 % | 312.2 / 273.0 | 1,220 / 1,159 | 9 / 9 | 858 / 1,131 | 18.296 / 25.368 |
| 100,000 | 100 | 1,290.4 / 1,404.9 | 693.9 / 765.3 | −46.2 % | 731.9 / 646.7 | 12,400 / 9,811 | 9 / 9 | 986 / 826 | 33.123 / 47.721 |

² One slow sample (507 ms) out of 9; the others are 199–214 ms.

**Direct Git (`git --exec-path` binary, the Phase 2 "real Git binary"), 100 rows, n = 15**:

| Policy | Rows/tx | SQL ack ms | Structured ack ms | Δ median | Envelope / checkpoint B | Git procs SQL / str. |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| never | 1 | 93.8 / 96.2 | 94.0 / 97.0 | **+0.2 %** | 303 / 0 | 9 / 9 |
| never | 10 | 142.0 / 148.2 | 97.8 / 101.1 | −31.1 % | 1,209 / 0 | 9 / 9 |
| never | 100 | 712.9 / 820.1 | 129.1 / 132.9 | −81.9 % | 10,203 / 0 | 9 / 9 |
| everyMutation | 1 | 120.0 / 124.5 | 149.8 / 155.3 | **+24.8 %** | 303 / 8,249 | 9 / 11 |
| everyMutation | 10 | 170.9 / 192.7 | 152.0 / 156.6 | −11.1 % | 1,209 / 8,496 | 9 / 11 |
| everyMutation | 100 | 763.5 / 965.2 | 183.1 / 188.3 | −76.0 % | 10,203 / 8,796 | 9 / 11 |

Raw single-row samples (ms, direct Git):

- `never`, SQL: 87.7 91.1 96.0 95.5 95.0 91.3 93.8 94.7 93.9 92.0 91.1 96.0 90.7 96.2 93.7.
- `never`, structured: 95.5 94.8 95.0 94.0 94.7 94.0 94.1 92.9 91.0 93.8 92.8 92.3 95.9 92.0 97.0.
- `everyMutation`, SQL: 118.8 118.1 120.4 120.1 118.9 124.5 119.1 118.0 118.0 120.9 117.1 121.0 120.0 120.7 123.8.
- `everyMutation`, structured: 149.8 144.1 149.6 152.2 149.7 152.1 147.7 153.3 155.3 143.1 150.3 151.9 145.8 154.2 148.8.

Git processes per single-row transaction:

- SQL: `cat-file` 1, `hash-object` 1, `ls-tree` 2, `read-tree` 1, `update-index` 1, `write-tree` 1, `commit-tree` 1, `update-ref` 1.
- Structured with a checkpoint: 2 more `cat-file`.

**PATH `git`, `everyMutation` (store default)** (`capture-path-everymutation-local.json`, n = 9):

| Rows | Rows/tx | SQL ack ms | Structured ack ms | Δ median | CPU ms SQL / str. | Checkpoint B | Peak RSS MiB SQL / str. |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 1 | 224.9 / 240.3 | 280.2 / 292.0 | **+24.6 %** | 19.9 / 24.6 | 8,231 | 119 / 127 |
| 100 | 10 | 277.9 / 288.6 | 286.4 / 313.9 | +3.1 % | 29.0 / 29.3 | 8,495 | 132 / 132 |
| 100 | 100 | 882.4 / 953.1 | 314.5 / 318.6 | −64.4 % | 90.0 / 62.0 | 8,796 | 137 / 138 |
| 10,000 | 1 | 270.3 / 288.5 | 350.3 / 362.6 | **+29.6 %** | 57.3 / 91.7 | 79,039 | 276 / 283 |
| 10,000 | 10 | 328.6 / 339.6 | 357.4 / 373.5 | +8.8 % | 80.6 / 104.3 | 79,363 | 267 / 261 |
| 10,000 | 100 | 1,031.7 / 1,057.8 | 481.3 / 495.2 | −53.4 % | 271.5 / 282.1 | 82,931 | 245 / 246 |

Under `everyMutation`, SQL mode writes its visible snapshot on every
transaction. Structured mode writes the same visible snapshot and also a
checkpoint: the head plus the changed pages, and an O(n log n) logical-state
digest of the whole state. That is +80 ms of CPU at 10k rows on a single-row
write, and 2 extra Git reads.

### Independent reader, migration (reused, not rerun)

The Python reader benchmark (READER.md, `08ade2c` ≡ `94f1ba2` reader sources)
and the migration benchmark (MIGRATION.md, `a7982ea`) were not rerun. Their
code is unchanged at the tip, except for the post-`a7982ea` migration fixes
MIGRATION.md describes as not on the measured path. Their tables stand with
that provenance. #38 reran the Python **conformance** (55 unit tests and the
CLI conformance, `python.log`) and added the readback of actual migration
output to the test suite.

## Performance targets

| Target | Fixture and cell | Measured (median) | Verdict |
| --- | --- | --- | --- |
| ≥ 2× faster replay on the representative 1,000-segment replay-heavy fixture | 100 rows × 1,000 segments, policy never both sides | engine 140.1 → 26.8 ms (**5.23×**); isolated 101.3 → 7.2 ms (**13.98×**, 13,802 vs 987 rows restored/s); end-to-end warm open 324.5 → 213.3 ms (**1.52×**; ~160 ms of it is fixed layout cost) | **MET** (replay and engine); end-to-end open is 1.5× |
| ≤ 25 % median local-ack regression, small single-row transaction | policy never: 100 / 10k / 100k rows, PATH Git | +1.6 % / −3.9 % / −0.2 % (direct Git, 100 rows: +0.2 %) | **MET** |
| same | store default `everyMutation` | 100 rows: +24.6 % (PATH), +24.8 % (direct Git); 10k rows: **+29.6 %**; 100k rows: not measured | **MISSED at 10k rows; borderline at 100** (cause: the per-transaction checkpoint, see F-1) |
| Retain the Phase 2 < 200 ms median local ack on its direct-Git 100-row fixture | 100 rows × 10 commits, 1-row tx, `git --exec-path` binary, local-first manual | structured 94.0 ms (`never`), **149.8 ms** (`everyMutation`, the Phase 2 policy); SQL 93.8 / 120.0 ms | **MET** (Phase 2 recorded 114.7 ms for SQL at `e28923f`, run `20261128T0908Z`, `evidence/local-first/20261128T0908Z-local-execpath-p1-small.json`; today's SQL figure with the same policy is 120.0 ms on a loaded machine) |
| Zero network on the local-first transaction path (mandatory) | every write cell, both modes, both Git binaries, both policies (450 measured transactions) | 0 network processes in every sample; the new offline tests acknowledge with the remote renamed away | **MET** |

The PATH-`git` single-row ack (~200–225 ms at 100 rows in both modes) is above
200 ms, as in Phase 2. There the cause was attributed to the macOS `xcrun` shim
(~10 ms per process × 9 processes). It is the same in both journal modes.

## Findings

No correctness, durability, atomicity or portability defect was found. The
production code was not changed.

- **F-1 (performance, provisional target missed): the default snapshot
  policy makes every structured write pay a checkpoint.** With `everyMutation`
  (the store default), a single-row structured transaction is 24.6–24.8 %
  slower than SQL at 100 rows and 29.6 % slower at 10k rows. The extra time is
  structured CPU (91.7 vs 57.3 ms at 10k) and 2 more Git processes. With a
  checkpoint-free policy the overhead disappears at every size: +1.6 %, −3.9 %,
  −0.2 %. Multi-row transactions are faster than SQL in both policies. This was
  not changed (#38 forbids changing durability, fixtures or snapshot policy to
  meet a target). Options for a follow-up: a structured-mode default interval,
  an incremental state digest, or reusing unchanged pages' digests. Evidence:
  `capture-path-everymutation-local.json`, `capture-execpath-everymutation-100-local.json`.
- **F-2 (diagnostics, fails closed): two runtime refusals are layout errors
  rather than SPEC §12 categories.** A cold structured open reports an unknown
  `journal.formatVersion` as `GitDbDatabaseLayoutError` (`manifestMalformed`),
  where SPEC §12 and the Python reader say `unsupportedVersion`. It reports a
  listed envelope missing from the tree as `GitDbDatabaseLayoutError`
  (`journalIncomplete`), where the Python reader says `sequence`. Both refuse
  before anything is installed or written. The other four tamperings carry the
  same category in both readers. Red: [`red-run-before-expectations.log`](../../evidence/structured-journal/verification/red-run-before-expectations.log)
  (the suite expecting the SPEC categories). Green: the suite pins the observed
  mapping (`RUNTIME_CATEGORY`). The fix is a small mapping in the structured
  layout check, if the coordinator wants the categories aligned.
- **Batched open refuses structured databases** (no `journal` option on
  `openNativeGitDatabases`), with the same error a single SQL-mode open gives
  (SPEC §17). This is an unsupported combination, not a defect. Open structured
  databases singly.

## Limits of this verification

- One machine, one run, heavily loaded (load 17–34 on 8 cores). Ratios are
  within-run and back to back; absolute numbers are pessimistic. 5–15 samples
  per cell, so p95 is close to the slowest sample.
- Local and hermetic only. No live GitHub run was made. The GitHub path was
  exercised through the test shim, and earlier live Phase 4 evidence (SQL
  mode) is in docs/multi-ref.
- One fixture shape for benchmarks (keyless `items`, no NULLs, keys or
  indexes). Keyed, NULL and index-heavy states are covered by tests only.
- Not measured: `everyMutation` writes at 100k rows, incremental refresh
  latency, migration and Python reader timings at the tip (reused above, with
  provenance), Git pack and wire bytes.
- Phase 4 structured groups were verified with 2-, 3- and 5-ref groups (fleets of up to 6 refs). 10-ref groups
  ran in SQL mode only; the group journal is journal-agnostic.
- Phase 3 structured recovery cases run on the branch ref. Custom-ref parity is
  covered for SQL mode and for structured publication and migration.

## Reproduce

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm check && corepack pnpm build
corepack pnpm test -- --maxWorkers=4
corepack pnpm exec vitest run tests/structured-journal-verification.test.ts
corepack pnpm build && sh scripts/structured-journal/run-verification.sh   # every benchmark, Python conformance, gate, pack
node scripts/structured-journal/summarize-verification.mjs                 # tables above
```

Single steps, for example the target cells only:

```bash
node scripts/structured-journal/run-replay.mjs --rev "$(git rev-parse HEAD)" --rows 100 --segments 1000 \
  --open-samples 7 --isolated-iterations 9 --policies never --out /tmp/replay.json
node scripts/structured-journal/run-capture.mjs --rev "$(git rev-parse HEAD)" --rows 100 --mutations 1 \
  --write-samples 15 --git-binary exec-path --policy everyMutation --out /tmp/capture.json
```
