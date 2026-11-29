# Structured-journal baseline: SQL journal mode (#34)

These are the "before" numbers. #35–#38 compare structured mode against them using the **same fixtures, digests, snapshot policy, cache state, Git executable and workloads**. Every run is local and hermetic: temporary bare remotes over `file://`, no network remote, no credentials and no user Git configuration.

## Setup

- **Revision:** `6f33cf230b40b7f56841c4382bd8097adcf1a4bf` (Phase 4 merged). The runtime is unchanged by #34.
- **Environment:** Apple M1 Pro (8 cores), 16 GiB, macOS (Darwin 27.2.0), Node v22.12.0, git 2.54.0 (Apple Git-157).
- **Fixtures:** the shared #3 commit plan (`scripts/baseline/profiles.mjs`, `commitPlan({ rows, commits })`, table `items (id STRING, name STRING, team_id STRING, revision INT)`, no key) for each rows × segments pair. Commit 1 creates the table, multi-row INSERTs spread the rows over as many commits as possible, and any remaining commits are single-row UPDATEs. `scripts/structured-journal/fixture.mjs` writes it as GitDB's SQL journal through `LocalPlaintextStore.commitBatch`: one segment per statement, the engine's manifest shape, fixed timestamps (so journal bytes are reproducible), no visible snapshot. The fixture is committed once to a bare remote.
- **State digest:** the canonical logical-state digest (SPEC.md §13) of the plan, computed from the plan **without any SQL engine** (`plannedState`). Every replay sample's `SELECT *` result reproduced it; a mismatch aborts the run.
- **Snapshot policy:** `interval`, 10⁹ mutations (never). Every open replays the whole journal and every write records only its journal, as in the #23 replay benchmark ([docs/compare/REPLAY.md](../compare/REPLAY.md)).
- **Replay:** a native Git `sync` store opens the remote through a cache primed by a discarded warm-up sample. Each sample runs in a fresh process, so peak RSS (`maxRSS` after open) belongs to that sample alone. Time is split as in #23: *object read* is `readMutations` (journal retrieval and JSON decoding), and *engine* is open time outside the store (SQL replay and index build). Samples: 7, 7 and 5 for 100, 10k and 100k rows.
- **Writes:** a native Git local-first store (`bootstrap: "remote"`, manual synchronization) on each row count's 10-segment fixture. Transactions of 1, 10 or 100 single-row UPDATEs (the #3 `writeStatements` workload) are run 9 times after one discarded warm-up, in one process per row count and transaction size. *Local ack* is the API call's latency. *Encoded bytes* are the journal segments the transaction adds, encoded by the plaintext codec. *Capture* is the time to build and encode those entries; this is SQL mode's whole capture cost, because it records statement text. *Network processes* counts `fetch`/`push`/`ls-remote`/`clone` during the call.

```bash
corepack pnpm build
node scripts/structured-journal/run-baseline.mjs --rev 6f33cf230b40b7f56841c4382bd8097adcf1a4bf \
  --rows 100,10000,100000 --segments 10,100,1000 --replay-samples 7,7,5 --write-samples 9 \
  --out evidence/structured-journal/baseline-20261130-local.json
```

Raw samples are in [`evidence/structured-journal/baseline-20261130-local.json`](../../evidence/structured-journal/baseline-20261130-local.json). The run took about 9 minutes.

## Journal size, replay and memory (median / p95)

| Rows | Segments | Journal bytes | gzip bytes¹ | Bytes/segment (median / max) | n | Open ms | Object read ms | Engine ms | Peak RSS MiB | State digest |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 100 | 10 | 3,841 | 1,877 | 439 / 439 | 7 | 201.5 / 212.9 | 18.5 / 19.7 | 22.0 / 23.1 | 103 | `6a496b38fa97…` |
| 100 | 100 | 13,279 | 13,209 | 143 / 150 | 7 | 213.5 / 219.6 | 18.6 / 20.3 | 34.5 / 35.9 | 110 | `5c44d510863a…` |
| 100 | 1,000 | 118,100 | 129,364 | 118 / 141 | 7 | 326.4 / 338.0 | 23.8 / 25.5 | 143.6 / 154.1 | 134 | `aaffdcdf74fb…` |
| 10,000 | 10 | 328,741 | 50,141 | 36,787 / 36,787 | 7 | 874.4 / 892.6 | 20.3 / 20.5 | 693.8 / 709.3 | 152 | `0dc6a905b8a1…` |
| 10,000 | 100 | 337,022 | 60,406 | 3,458 / 3,458 | 7 | 894.6 / 999.5 | 20.6 / 27.4 | 685.5 / 747.7 | 147 | `0dc6a905b8a1…` |
| 10,000 | 1,000 | 422,840 | 192,702 | 456 / 456 | 7 | 977.2 / 1,039.6 | 25.2 / 27.7 | 789.4 / 849.9 | 152 | `0325877ce34a…` |
| 100,000 | 10 | 3,478,741 | 481,476 | 389,011 / 389,011 | 5 | 6,896.2 / 7,145.7 | 28.7 / 29.1 | 6,707.6 / 6,953.5 | 370 | `0a69f0700d53…` |
| 100,000 | 100 | 3,487,022 | 494,974 | 35,477 / 35,477 | 5 | 6,755.8 / 6,779.3 | 29.9 / 31.1 | 6,561.4 / 6,589.2 | 351 | `0a69f0700d53…` |
| 100,000 | 1,000 | 3,570,899 | 598,874 | 3,628 / 3,628 | 5 | 6,994.6 / 7,281.9 | 39.9 / 43.5 | 6,787.5 / 7,074.8 | 349 | `2e306cb455ab…` |

¹ Sum of per-segment gzip sizes. This approximates Git's zlib-compressed loose objects; it is not a pack size.

Full digests (the 10- and 100-segment plans at 10k and 100k rows contain only INSERTs, so they reach the same state):

| Fixture | State digest |
| --- | --- |
| 100 × 10 | `sha256:6a496b38fa97855aba736ed13bd69c30eecbfa49be031d8065d8e4e05404abcd` |
| 100 × 100 | `sha256:5c44d510863ac83cecaa1be8555f69868aa9f38db588400ee40de0640cb7dde2` |
| 100 × 1,000 | `sha256:aaffdcdf74fba455fe960cc0ca88ffee1c152fa3ab0ab9cc90e599309b604f36` |
| 10k × 10, 10k × 100 | `sha256:0dc6a905b8a104ae11c9ff7b9784d7587bc7f5eb9560a66ba2c259e3329e1e61` |
| 10k × 1,000 | `sha256:0325877ce34a17a665e3681a70acb1a4202d54456d2dbb84cfc19aab87e4fb88` |
| 100k × 10, 100k × 100 | `sha256:0a69f0700d53a910b38cc899e463d4efc6d47b70e4a34a6728bc29b622987ad7` |
| 100k × 1,000 | `sha256:2e306cb455abfc1063de18e2de078c922af9f0cedb08adf8066813ac3f43ec8d` |

## Writes: capture and local acknowledgement (median / p95, n = 9)

| Stored rows | Rows per transaction | Local ack ms | Journal bytes per transaction | SQL capture ms | Network processes | Peak RSS MiB |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 1 | 197.9 / 204.1 | 126 | 0.019 / 0.108 | 0 | 113 |
| 100 | 10 | 249.9 / 258.7 | 1,260 | 0.022 / 0.036 | 0 | 128 |
| 100 | 100 | 833.1 / 860.8 | 12,590 | 0.044 / 0.093 | 0 | 138 |
| 10,000 | 1 | 214.9 / 220.7 | 126 | 0.020 / 0.146 | 0 | 228 |
| 10,000 | 10 | 272.4 / 280.8 | 1,270 | 0.024 / 0.030 | 0 | 227 |
| 10,000 | 100 | 936.6 / 977.8 | 12,800 | 0.054 / 0.065 | 0 | 229 |
| 100,000 | 1 | 416.2 / 471.8 | 126 | 0.022 / 0.126 | 0 | 845 |
| 100,000 | 10 | 496.3 / 553.7 | 1,270 | 0.026 / 0.069 | 0 | 632 |
| 100,000 | 100 | 1,295.6 / 1,397.9 | 12,800 | 0.059 / 0.066 | 0 | 704 |

In SQL mode a transaction of *k* rows adds *k* segments (one per statement). Structured mode adds one segment per transaction (SPEC.md §9).

## Reading the baseline

- **Replay is engine-bound.** Journal retrieval and decoding stay between 18 and 40 ms at every size, and almost all open time beyond the fixed cost of about 180 ms is the engine re-executing SQL: 0.14 s for 1,000 segments at 100 rows, 0.7 s at 10k rows and 6.6–6.8 s at 100k rows. The #36 target (≥ 2× faster replay on the 1,000-segment replay-heavy fixture) should be judged on the *engine* column of the 100 × 1,000 row and on open time. #23's 1,000-segment row reported 108 ms of engine time for the same plan in a different run and harness; compare structured mode only with runs of this harness on the same machine.
- **Journal size.** SQL text with one pretty-printed JSON envelope per statement costs about 35 bytes per inserted row plus about 120 bytes of overhead per segment. Gzip saves little on small segments.
- **Capture is free in SQL mode** (under 0.15 ms per transaction), so the #35 overhead target (≤ 25 % median local-ack regression for small single-row writes) is measured against local ack, not capture: 197.9 ms at 100 rows, 214.9 ms at 10k and 416.2 ms at 100k. The local-first critical path ran no network process in any sample.
- **Memory** grows with stored rows: replay peaks at about 100 MiB at 100 rows, 150 MiB at 10k and 350 MiB at 100k (99 MiB of it is the process before open). Writes at 100k rows peak at 630–850 MiB because each transaction stages a copy of the database.

## Limits

- Local runs only; no live GitHub run was made for #34.
- One machine, one run; 5–9 samples per cell, so p95 is close to the slowest sample.
- No visible snapshots (by design). Snapshot-plus-tail and checkpoint costs are #36's to measure against this policy and against `everyMutation`.
- The fixture table has no key and holds no NULL (PG-12). Keyed and NULL-bearing fixtures are not part of this baseline.
- Peak RSS includes Node, AlaSQL and the module graph: 99 MiB (median) before open in every replay sample, so replay itself adds about 4 MiB at 100 rows, 50 MiB at 10k and 250–270 MiB at 100k.
