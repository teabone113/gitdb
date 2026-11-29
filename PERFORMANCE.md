# Performance

Measured on 29 November 2026 against GitDB revision
`c259cfaf311b7cea3da9aa6a9a64f75bbc8654f4` (Phase 3).
Each cell shows **median / p95 in milliseconds**. Sample counts are per backend.

| Operation | n per backend | GitDB local ACK | SQLite WAL + FULL | Convex local | Convex hosted |
| --- | ---: | ---: | ---: | ---: | ---: |
| Indexed primary read, one row | 400 | 0.0031 / 0.0055 | 0.0075 / 0.0105 | 0.4874 / 0.9490 | 249.8132 / 275.0880 |
| Indexed secondary read, eight rows | 400 | 0.0033 / 0.0055 | 0.0146 / 0.0201 | 0.4317 / 0.8215 | 243.8318 / 271.3212 |
| Process-cold open / client first lookup | 20 | 164.1562 / 237.1992 | 0.7915 / 1.0894 | 20.1969 / 28.0280 | 323.6986 / 354.5115 |
| Process-warm open / client lookup | 20 | 128.1669 / 137.2144 | 0.5775 / 0.9132 | 1.0546 / 1.6100 | 244.2870 / 324.0247 |
| Single-update transaction | 40 | 141.6800 / 211.1344 | 0.2394 / 1.4762 | 19.1441 / 60.3381 | 260.1809 / 307.7940 |
| 16-update transaction | 30 | 306.4786 / 450.1954 | 0.3415 / 1.3358 | 87.0252 / 263.5087 | 307.0965 / 359.2630 |
| Factory claim | 30 | 388.5716 / 541.6918 | 0.5960 / 6.1701 | 4.7856 / 58.5583 | 262.2119 / 307.6672 |
| Factory complete | 30 | 383.0535 / 499.9210 | 0.5962 / 4.7316 | 4.5981 / 92.9086 | 262.6899 / 317.2118 |
| Factory claim + complete | 30 | 785.5769 / 981.4546 | 1.7764 / 10.9017 | 9.5837 / 133.7100 | 524.2944 / 613.5680 |

## Results in context

- GitDB's hydrated equality indexes served the tested lookups in about 3 µs.
  The SQLite comparison uses prepare-per-call queries. Reopening GitDB took
  about 128 ms warm, including the first lookup, so handle reuse matters.
- The median 16-update transaction took 306 ms at GitDB's local ACK and 307 ms
  at hosted Convex's HTTPS response. Single-update medians were 142 and 260 ms,
  respectively. For the two-transaction factory workflow, the medians were
  786 and 524 ms.
- Batching reduced the median time per update to about 19 ms for both GitDB and
  hosted Convex. SQLite WAL + FULL had the lowest median write latency across
  the tested operations.

The GitDB column measures **local acknowledgement**. A fresh matched
remote-confirmed GitDB measurement is still open. Earlier GitHub timings use
different revisions, fixture histories, and transport. See the
[Phase 3 historical results](docs/revision-aware/RESULTS.md) for those runs.

## Test setup

- **Host.** Apple M1 Pro with 8 logical CPUs and 16 GiB of RAM, macOS 27.2
  (Darwin 27.2.0, arm64), Node 22.12.0, and a shared internal APFS SSD. The
  runner issued requests serially in bounded groups at different times on
  the same host. GitDB used Apple Git 2.54.0.
- **Fixture.** 256 items with string IDs, 32 groups of eight, a 95-byte
  synthetic payload per item, and an integer quantity. There were also 40
  queued workflows and an initially empty audit-event table. All four
  paths used the same lookup keys and update values in the same order.
- **Reads.** An equality query returned the whole row by item ID or eight
  rows by group. GitDB used its materialized equality maps. SQLite used
  the primary-key B-tree and an index on `group_id`. Convex used
  `withIndex` for both lookups and stripped system metadata from results.
  Each read case had 40 unmeasured warm-up calls.
- **Writes.** A transaction updated one or 16 items by ID. Each factory
  transition read the workflow, checked its state and version, checked
  ownership on completion, then updated the workflow and inserted an audit
  row atomically. Claim and complete ran as separate transactions. The
  pair measures both transactions with no intervening task execution.
- **Open and first lookup.** GitDB and SQLite opened a new handle on existing
  data and read the same indexed row. Process-cold used a fresh Node process
  and process-warm reused the parent process. The OS page cache was left in
  its ordinary state. Convex measured the first lookup from a fresh Node
  process and a lookup from an already used client, against running servers.
  Process startup and imports were outside timing. Convex queries can use
  connection reuse and server-side query caching.
- **Convex topology.** Both used the Convex 1.51.0 Node HTTP client. The local
  backend build was `2026-11-21-cf39368` over loopback HTTP. The hosted
  deployment was an S16 development instance in US East (N. Virginia),
  accessed from the Mac over HTTPS. Hosted latencies include the network
  round trip, serialization, and server processing.

## Acknowledgement and durability

| Backend | Measured write boundary |
| --- | --- |
| GitDB local-first | The cache-local Git ref advances by compare-and-swap after the objects are written. The API returns after installing the committed state and rebuilding its indexes. The test used manual synchronization and the default every-mutation snapshot policy. |
| SQLite WAL + FULL | In-process `COMMIT` with verified `journal_mode=wal`, `synchronous=2`, `fullfsync=0`, and `checkpoint_fullfsync=0`. The WAL stayed below the 1,000-frame autocheckpoint threshold. |
| Convex local and hosted | The client receives the response to a successful transactional mutation. The exact device-flush and replication guarantees at that boundary remain unverified. |

Two one-row GitDB probes each recorded 13 Apple Git hardware-flush calls
across blob, tree, commit and ref updates. Disassembly identified the
`F_FULLFSYNC` call path. The ref lock file is synced before rename. A
post-rename parent directory flush remains unverified. The SQLite baseline
probe made one plain `fsync` on an already open WAL per commit. A separate
SQLite write run verified `fullfsync=1` and `checkpoint_fullfsync=1` and
observed one `F_FULLFSYNC` on the live WAL per commit. It measured
**4.48 / 5.70 ms** for a single update (40 samples),
**4.89 / 7.89 ms** for 16 updates (30 samples), and
**14.69 / 37.26 ms** for claim plus complete (30 samples).
Power-loss equivalence remains unverified.

## Verification and limits

The tests checked indexed hits and misses, complete row and audit-event
parity, invalid or repeated workflow transitions, and rollback after an
intentional error. GitDB and both SQLite configurations recovered the
expected state after `SIGKILL` immediately after an acknowledged write.
Local Convex recovered the fixture after a backend restart. A fresh
hosted client read back the same final-state digest as the local Convex
run. The hosted server stayed running during this readback.

Both Convex runs passed the host-load checks. The original GitDB and SQLite
read and write groups passed their preflight checks. Their post-run checks
found a disk burst after reads and CPU saturation after writes. Treat those
p95s and exact ratios as provisional. The open runs passed both checks.
These results describe one small fixture with one client and one route to
the hosted region.

Run-specific scripts and raw samples are retained in the original benchmark
worktree. See the [repository benchmark guide](docs/BENCHMARKS.md) for the
checked-in suites and [Convex's transaction documentation](https://docs.convex.dev/functions/mutation-functions#transactions)
for its mutation semantics.
