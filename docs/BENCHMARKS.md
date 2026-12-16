# GitDB Benchmarks

The native Git results cover open and write latency, offline acknowledgement,
remote confirmation, multi-ref scaling, and structured replay. The operation
tables below retain the local filesystem and GitHub REST baselines for common
inserts, queries, joins, and deletes.

## Native Git and local-first evidence

These are median results for the specific fixtures linked below. Remote
confirmation includes the GitHub round trip. A local-first acknowledgement
finishes at the cache, and publication has its own timing.

| Workload | Measured result |
| --- | --- |
| Live GitHub warm reopen and single write, REST vs native Git `sync` (p1) | Warm reopen **1.72 → 0.93 s**. Remote-confirmed write **6.19 → 3.95 s**. [Matched comparison](compare/README.md) |
| Local-first small fixture with direct Git | Single write acknowledged in **154 ms** with zero network operations. Manual flush confirmed a burst of ten in **3.29 s**, down from **37.94 s** in synchronous mode. [Live results](local-first/README.md#results-live-github) |
| Remote-authoritative single write vs native Git `sync` | **1.5–1.6× faster** across three live profiles, with one push carrying the journal, manifest, and due snapshot. Local transport was slower with the extra bookkeeping. [Matched profiles](revision-aware/README.md#matched-phase-1-profiles) |
| Opt-in GitHub smart HTTPS reads (#65), initial trial | Median unchanged refresh **823 → 267 ms** on macOS and **756 → 261 ms** in Linux. Single writes remained above 2 s. [Results, limitations and reproduction](github-transport/RESULTS.md) |
| Live GitHub atomic group, 10 existing refs | **5.51 s** publication versus **23.94 s** sequentially. One push and one verification read versus ten pushes. Three samples. [Group benchmark](multi-ref/LIVE-GITHUB-BENCH.md) |
| Live discovery and batch open, 1,000 → 10,000 synthetic refs | Discovery **0.87 → 1.05 s**. Warm validated batch of 100 **6.80 → 6.81 s** with one fetch. Sequential controls took about **121 s** with one sample at each population. [Run and raw timings](https://github.com/teabone113/gitdb/issues/50#issuecomment-7275661981) |
| Local structured replay, 100 rows × 1,000 segments, snapshots disabled | Engine replay **5.23× faster** and end-to-end warm open **1.52× faster**. The default per-write structured checkpoint incurred **29.6%** higher local acknowledgement time at 10,000 rows in a separate cell. [Matched verification](structured-journal/VERIFICATION.md#performance-targets) |

Discovery reads the full ref advertisement, even for a narrow prefix. In
the live scale run it grew from 118 KB to 1.01 MB with the same 100 active
refs. Exact-ref batch fetches advertised 9.8 KB for the same 100 selected
refs at both populations. Cache-only opens used zero network operations.

- REST vs native Git (Phase 1, live): [compare/README.md](compare/README.md)
- Batched journal replay (#23): [compare/REPLAY.md](compare/REPLAY.md)
- Local-first publication modes, factory handover and the Phase 2 targets
  (#20, local and live): [local-first/README.md](local-first/README.md), with
  the backend and publication-mode test matrix in
  [local-first/TEST_MATRIX.md](local-first/TEST_MATRIX.md)
- Phase 3 revision-aware release gates, the Phase 1 profiles rerun against
  Phase 1 sync and Phase 2 local-first, and the 1/4/16-writer coordination
  workload (#13, local and live): [revision-aware/README.md](revision-aware/README.md)
- Phase 4 benchmarks cover ref discovery, selective opens, contention, and
  atomic publication. [Multi-ref verification](multi-ref/VERIFICATION.md) and
  [live GitHub group benchmarks](multi-ref/LIVE-GITHUB-BENCH.md)
- Phase 5 structured-journal SQL baseline: matched fixtures, journal bytes,
  replay and capture time, peak memory and state digests at 100/10k/100k rows
  and 10/100/1,000 segments (#34, local): [structured-journal/BASELINE.md](structured-journal/BASELINE.md)
- Phase 5 final verification: structured vs SQL replay, warm open and
  local-first write latency (PATH and direct Git, `never` and `everyMutation`),
  provisional targets and the applicability matrix (#38, local):
  [structured-journal/VERIFICATION.md](structured-journal/VERIFICATION.md)

## Commands

Run the current local benchmark:

```bash
GITDB_BENCH_ROWS=250 corepack pnpm benchmark:evaluate
```

Refresh local website JSON and Markdown comparison evidence:

```bash
GITDB_BENCH_ROWS=250 corepack pnpm benchmark:compare
```

Refresh website evidence with live GitHub network timings:

```bash
GITDB_BENCH_ROWS=250 GITDB_BENCH_GITHUB_ROWS=25 corepack pnpm benchmark:compare:github
```

Run release gates:

```bash
GITDB_BENCH_ROWS=250 corepack pnpm benchmark:gate
GITDB_BENCH_ROWS=1000 corepack pnpm benchmark:gate
```

The 10k-row suite is available for manual investigation, but it is not a quick
CI gate because single-row transaction scenarios intentionally take time:

```bash
GITDB_BENCH_ROWS=10000 corepack pnpm benchmark:gate
```

Run the GitHub-profile evidence gate after refreshing live results:

```bash
corepack pnpm benchmark:gate:github
```

## Current Evidence

Captured on 2026-06-15 KST with:

```bash
GITDB_BENCH_ROWS=250 GITDB_BENCH_GITHUB_ROWS=25 corepack pnpm benchmark:compare:github
```

Live GitHub evidence wrote to
[`3x-haust/gitdb-live-benchmark-db`](https://github.com/3x-haust/gitdb-live-benchmark-db)
under `gitdb/live-benchmark-20260615T052802Z/`.

Runtime metadata:

| Field | Value |
| --- | --- |
| Node | v24.11.0 |
| Platform | darwin arm64 |
| CPU | Apple M5 |
| Repeat | 1 |
| Warmup | 0 |
| Local rows | 250 |
| GitHub rows | 25 |

| Scenario | Rows | Write ms | Writes/s | Query ms | Reopen ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| local plaintext transaction batch | 250 | 1052.05 | 237.63 | 2.45 | 32.18 |
| local encrypted transaction batch | 250 | 2049.45 | 121.98 | 0.72 | 38.05 |
| table upsert() single transactions | 250 | 9382.46 | 26.65 | 0.73 | 87.55 |
| table insert() single transactions | 250 | 8189.76 | 30.53 | 0.17 | 47.95 |
| table insertMany bulk transaction | 250 | 1172.61 | 213.20 | 0.06 | 41.14 |
| table upsertMany bulk transaction | 250 | 2216.96 | 112.77 | 0.16 | 86.97 |
| table indexed equality lookup | 250 | 1135.00 | 220.26 | 0.18 | 65.94 |
| local plaintext reopen checkpoint | 250 | 986.52 | 253.42 | 2.80 | 52.79 |
| local plaintext compaction | 250 | 95.07 | 2629.73 | 0.64 | 20.49 |
| github plaintext tree commits | 25 | 5204.18 | 4.80 | 1.53 | 3075.29 |
| github encrypted tree commits | 25 | 2658.97 | 9.40 | 2.05 | 11653.09 |

## Operation Timings

These are the most direct numbers for readers who want to know "how long does
this call take?"

| Mode | Operation | Data rows | Rows returned/changed | Time ms |
| --- | --- | ---: | ---: | ---: |
| github plaintext | insert rows to GitHub | 25 | 25 | 4819.20 |
| github plaintext | select one team's rows from GitHub | 25 | 3 | 2502.74 |
| github plaintext | join rows after GitHub read | 25 | 25 | 2598.04 |
| github plaintext | delete one team's rows on GitHub | 25 | 3 | 7359.05 |
| github encrypted | insert rows to GitHub | 25 | 25 | 2478.51 |
| github encrypted | select one team's rows from GitHub | 25 | 3 | 12698.05 |
| github encrypted | join rows after GitHub read | 25 | 25 | 12338.65 |
| github encrypted | delete one team's rows on GitHub | 25 | 3 | 14208.38 |
| plaintext | insert rows in one transaction | 250 | 250 | 1048.42 |
| plaintext | select one team's rows | 250 | 25 | 0.63 |
| plaintext | join people to teams | 250 | 250 | 1.87 |
| plaintext | delete one team's rows | 250 | 25 | 26.65 |
| encrypted | insert rows in one transaction | 250 | 250 | 2398.01 |
| encrypted | select one team's rows | 250 | 25 | 0.48 |
| encrypted | join people to teams | 250 | 250 | 0.72 |
| encrypted | delete one team's rows | 250 | 25 | 21.54 |

## Previous Baseline Comparison

The same-row previous runtime baseline is stored in
`docs/BENCHMARK_BASELINE.json`. Current comparison:

| Scenario | Previous writes/s | Current writes/s | Change | Write ms change | Query ms change |
| --- | ---: | ---: | ---: | ---: | ---: |
| local plaintext transaction batch | 173.14 | 237.63 | +37.25% | +27.14% | +92.57% |
| local encrypted transaction batch | 328.09 | 121.98 | -62.82% | -168.96% | +83.39% |
| table indexed equality lookup | 46.49 | 220.26 | +373.79% | +78.89% | +86.37% |

The main product takeaway is simple: GitHub is usable as the durable database
for low-frequency app data, but every live GitHub operation pays API and commit
latency. Keep hot UI reads on an opened database and batch writes when possible.

## Bulk API Delta

The single-row APIs remain in the benchmark because they show the cost of
committing every row independently:

| Path | Writes/s | Compared with upsert() |
| --- | ---: | ---: |
| `upsert()` per row | 26.65 | 1.00x |
| `insert()` per row | 30.53 | 1.15x |
| `insertMany()` | 213.20 | 8.00x |
| `upsertMany()` | 112.77 | 4.23x |

For application code, prefer `insertMany()` and `upsertMany()` when a workflow can
commit a logical batch as one transaction.

## How To Read The Numbers

- `Operation Timings` is the human-readable table: one call shape, one time.
- `writeMs` is the time spent on the scenario's write or maintenance operation.
- `writesPerSecond` normalizes `rows / writeMs`.
- `Query ms` is a join for engine scenarios and an indexed equality lookup for
  indexed table API/index scenarios.
- `reopenMs` measures a fresh runtime opening the committed store and running
  the validation query.
- The benchmark runner emits JSON metadata for Node, platform, CPU, repeat
  count, warmup count, and row count.

## Benchmark Gate

`benchmark:gate` validates:

- local plaintext transaction batch
- local encrypted transaction batch
- indexed table API single-row `upsert()`
- indexed table API single-row `insert()`
- indexed table API `insertMany()`
- indexed table API `upsertMany()`
- indexed equality lookup
- reopen checkpoint
- compaction
- plaintext insert, select, join, and delete operation timings
- encrypted insert, select, join, and delete operation timings

`benchmark:gate:github` validates the same local contract plus:

- live GitHub plaintext scenario
- live GitHub encrypted scenario
- live GitHub plaintext insert, select, join, and delete operation timings
- live GitHub encrypted insert, select, join, and delete operation timings

Both gates validate positive finite numeric fields, conservative latency
thresholds, and repeat metadata when a JSON evidence envelope is provided.

## Remote-Authoritative Native Git Compaction (#61)

Repeatable local bare-remote benchmark (`scripts/bench-remote-compaction.mjs`):

```bash
corepack pnpm build
node scripts/bench-remote-compaction.mjs --counts 1000,10000 --samples 5
```

- **Environment:** Apple M1 Pro (`darwin`/`arm64`), Node `v22.12.0`, `git version 2.54.0 (Apple Git-157)`, Git revision `9d8783680bc73bcdb5d85d1ee417c90a6753e53e`, five samples per cell (one compaction each). No other work ran from the benchmarked checkout, but another checkout's test processes were present on the machine (1-minute load average 5–6), so small differences between cells are noise.
- **Fixture & limits:** Local temporary bare Git remote, `gitdb/v1` prefix, `items (id INT PRIMARY KEY, bucket STRING, score INT, note STRING DEFAULT 'init')` + `CREATE INDEX ix_bucket ON items (bucket)`, 200 active rows updated to reach 1,000 and 10,000 total SQL journal segments (`snapshotPolicy: { mode: "interval", mutations: 1_000_000 }`). The live tree, manifest, and segment blobs are seeded directly into the bare remote in one commit outside timed windows; commit-graph depth is shallow, so timings reflect live tree/manifest/journal size rather than multi-thousand-commit graph traversal. All runs are local (no live GitHub network RTT).

| History | State | Manifest bytes | Live tree entries | Log segments | Compact ms | Cold open median / p95 (ms) | Validating refresh median / p95 (ms) | Write median / p95 (ms) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 writes | Before | 28,197 | 1,001 | 1,000 | — | 654.92 / 690.56 | 320.50 / 331.60 | 688.37 / 712.99 |
| 1,000 writes | After | 195 | 6 | 0 | 735.97 | 306.62 / 315.89 | 310.47 / 360.71 | 697.35 / 727.01 |
| 10,000 writes | Before | 280,198 | 10,001 | 10,000 | — | 3,670.40 / 3,986.62 | 367.18 / 442.39 | 756.04 / 888.72 |
| 10,000 writes | After | 196 | 6 | 0 | 762.96 | 409.10 / 1,490.84 | 308.33 / 331.63 | 653.51 / 772.87 |

Notes:
- Cold open uses a fresh empty bare cache per sample (`freshness: "validate"`). Because history stays append-only, a fresh cache still fetches the retained parent history once, while AlaSQL skips replaying 1k/10k SQL statements (9.0× faster median cold open at 10k). With five samples p95 is the maximum; the 1,490.84 ms one at 10k is a single outlier whose cause was not measured.
- Validating refresh measures `refresh({ freshness: "validate" })` on an already-open handle after 1 new remote write.
- Write measures 1 exact-base `UPDATE` publication on a warmed handle.
- Compact is one `compact()` on an open handle, including the proof of its checkpoint. The handle already holds the base state, so the journal is not replayed again. A direct `stage()` caller pays for that replay; it is not measured here.
- Snapshots are disabled for the writes, so they carry no checkpoint. Writes that rewrite the checkpoint of a compacted database (the default policy) are not measured here.
