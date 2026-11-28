# Local-first verification and publication benchmarks (#20)

This page covers Phase 2 (#14) verification: functional regression and
equivalence across publication modes, the new durability and synchronization
guarantees, and performance. Performance compares the Phase 1 synchronous
native Git store with local-first manual and automatic publication.

- Test matrix, release gates and final-tree results: [TEST_MATRIX.md](TEST_MATRIX.md)
- Generated per-profile tables: [RESULTS.md](RESULTS.md)
- Raw evidence (every sample, Git process and background cycle):
  [`evidence/local-first/`](../../evidence/local-first/)
- Harness: [`scripts/local-first/`](../../scripts/local-first/). It reuses the
  #3 profiles, fixtures and workloads (`scripts/baseline/`), the #7 Git spawn
  recorder and live-remote guards (`scripts/compare/`) and the existing store
  API. Focused harness tests: [`tests/local-first-harness.test.ts`](../../tests/local-first-harness.test.ts).
- Independent #22 and #23 gains: [below](#independent-gains-from-22-and-23).

Contents: [What is compared](#what-is-compared) ·
[Results: local bare remote](#results-local-bare-remote-control) ·
[Results: live GitHub](#results-live-github) · [Phase 2 targets](#phase-2-targets) ·
[Factory workload and handover](#factory-workload-and-handover) ·
[#22/#23](#independent-gains-from-22-and-23) · [Modes, ownership and limits](#supported-modes-ownership-and-limits) ·
[Reproducing](#reproducing) · [Gaps](#gaps-and-limits) · [Verification](#verification)

## What is compared

| Mode | Store configuration | Acknowledged when | Publication |
| --- | --- | --- | --- |
| `sync` (Phase 1) | `NativeGitPlaintextStore`, default `publication: "sync"` | both pushes (data commit, then visible-snapshot commit) are accepted | synchronous, on the transaction path |
| `manual` | `publication: "localFirst"`, `synchronization: { mode: "manual" }` | the local committed ref advanced (fsynced) | explicit `flush()`, timed separately |
| `automatic` | `publication: "localFirst"`, `synchronization: { mode: "automatic" }` (default 100 ms delay, default backoff) | same as manual | background loop; confirmation observed through `onCycle` |

What is held equal across modes for every profile (recorded under `equality`):

- **Data and history.** Every mode gets its own fresh branch at the same fixture
  commit. Live runs reuse the exact #3 fixture commit (as #7 did) and verify its
  commit count, manifest sequence and synthetic author. Local runs seed the same
  #3 commit plan into a temporary bare remote over `file://`.
- **Snapshot policy and page size.** `{ mode: "everyMutation" }`, the Phase 1
  benchmark policy, and the default 4 MiB page.
- **Durability.** Store defaults are unchanged. Local-first objects and refs are
  written with the store's fixed `core.fsync=committed`, `core.fsyncMethod=fsync`.
  Sync acknowledges only after the remote accepted both pushes. Nothing was
  relaxed for the benchmark.
- **Statements.** The same `UPDATE` statements and revisions per sample index,
  with sample order rotated across modes.
- **Git environment.** No user or system config, `gc.auto=0`,
  `maintenance.auto=false`, and HTTPS with a credential helper for live runs
  (`scripts/compare/native-env.mjs`). The same `git` binary in every mode, see
  [Git binary](#git-binary-a-localized-cost-on-this-machine).

The workloads (per mode, per profile):

| Workload | What is timed | Samples (local / live) |
| --- | --- | ---: |
| Prime | `sync`: first open (fills the reader cache). Local-first: `bootstrap: "remote"` (the one fetch). | 1 |
| Warm reopen | New store instance on the primed cache, `GitDb.open` + `COUNT(*)`. Sync fetches the ref. Local-first opens the local committed ref. | 20 / 10 |
| Hot queries | Point lookup, indexed filter, `GROUP BY` on the open writer database, after 20 warm-ups | 200 each |
| Write 1 / 10 / 100 | The transaction through its acknowledgement. Then, separately: `flush()` (manual) or the confirming background cycle (automatic), then an independent upstream check (`git ls-remote` and the REST ref live, the bare repository locally). | 15/7/7 local, 7/5/3 live |
| Burst | 20 (live 10) back-to-back single-row transactions, then until the last one is confirmed upstream: confirmed transactions/s, pushes, fetches, network time, remote commits gained and an estimated pack for the range | 1 |
| Restart | A new Node process reopens the primed store. Local-first reopens with one pending, unpublished commit; automatic mode then resumes publishing it. | 5 / 3 |
| Offline | Remote made unreachable (local: bare repository renamed away; live: `git` routed to a closed proxy port), then reopen and 10 (live 5) writes. Automatic stays offline until a background cycle has failed. Reconnect, then flush or wait for the background retry. | 1 reopen, 10 / 5 writes |
| Post-run | A fresh Phase 1 reader verifies every acknowledged revision. The remote audit counts commits gained since the fixture (no merges, fixture is an ancestor). | 1 |

**Instrumentation.** The #7 `GitSpawnRecorder` records every Git process the
store starts: subcommand, exit code, duration, stdout bytes and store method.
It never records arguments, environment or URLs. For #20 it can also tag each
process with the code path that spawned it (`origin`). The tag is
`publication` when the spawn stack passes through `native-git-synchronizer`
(background cycles, `flush()` and `sync()`) and `store` otherwise (open, query,
commit). A network process (`fetch`, `push`, `ls-remote`, `clone`) tagged
`store` is a network operation on the transaction or open path, and must be
zero for local-first. `tests/local-first-harness.test.ts` checks the tagging
against a real automatic store. The offline runs are the second, independent
proof. Background publication work (network and local) that overlaps a
transaction is reported separately as `background` and `localBackground`.

## Results: local bare-remote control

Run `20261128T0908Z`, Apple M1 Pro (8 cores, 16 GiB), macOS (Darwin 27.2.0),
Node v22.12.0, git 2.54.0 (Apple Git-157), harness revision `e28923f` with
production code unchanged from the reviewed head `63a161f`. Median / p95 (n)
in ms. Full tables are in [RESULTS.md](RESULTS.md).

### p1-small (100 rows, 10 commits): the target profile

| Measure | git binary | sync (Phase 1) | local-first manual | local-first automatic |
| --- | --- | ---: | ---: | ---: |
| Warm reopen | PATH `git` | 195.9 / 205.4 (20) | 148.0 / 162.8 (20) | 149.0 / 157.0 (20) |
| | exec-path | 80.3 / 84.1 (20) | **55.8** / 60.5 (20) | **56.4** / 59.4 (20) |
| Network processes per reopen | both | 1 (fetch) | **0** | **0** |
| Restart reopen (new process, open only) | PATH / exec-path | 220.9 / 106.3 | 175.3 / 82.8 | 172.8 / 79.6 |
| Write 1: local acknowledgement | PATH `git` | 477.2 / 512.8 (15) | 208.8 / 213.1 (15) | 208.6 / 218.0 (15) |
| | exec-path | 226.4 / 239.9 (15) | **114.7** / 126.2 (15) | **114.1** / 120.2 (15) |
| Write 1: network processes on the transaction path | both | 2 (pushes) | **0** | **0** |
| Write 1: flush (manual) | PATH / exec-path | — | 454.0 / 191.4 | — |
| Write 1: time to remote confirmation | PATH `git` | 477.2 | 720.1 | 634.3 |
| | exec-path | 226.4 | 325.1 | 367.6 |
| Write 10: local acknowledgement | PATH / exec-path | 512.4 / 251.0 | 257.3 / 165.6 | 254.5 / 165.0 |
| Write 100: local acknowledgement | PATH / exec-path | 589.1 / 321.0 | 826.2 / 758.4 | 844.2 / 776.2 |
| Hot queries (worst median of 3) | both | 0.022 | 0.014 | 0.013 |
| Burst of 20: confirmed transactions/s | PATH / exec-path | 2.01 / 4.13 | 4.11 / 7.34 | 4.19 / 7.36 |
| Burst of 20: pushes | both | 40 | 1 | 9–10 |
| Offline: reopen and 10 writes | PATH `git` | **fails** (open needs the fetch) | 148.5; 10/10 at 216.5 / 226.9; 0 network | 149.3; 10/10 at 214.9 / 227.7; 0 network |
| Offline: reconnect → confirmed | PATH / exec-path | — | 509 / 233 (flush) | 2,361 / 490 (next backoff retry) |
| Post-run rows verified / mismatches | both | 100 / 0 | 100 / 0 | 100 / 0 |

Every write in every mode was verified upstream independently (15/15, 7/7,
7/7). Every published tip matched. Remote commits gained: 2 per sync
transaction and 1 per local-first transaction, with no merges.

### p2-rows (10,000 rows, 100 commits) and p3-history (100 rows, 1,000 commits)

| Measure (exec-path binary) | sync | manual | automatic |
| --- | ---: | ---: | ---: |
| p2 warm reopen | 1,272.2 | 1,247.9 | 1,249.2 |
| p2 write 1 / 10 / 100 acknowledgement | 320.2 / 1,599.7 / 1,791.9 | 173.7 / 230.7 / 921.0 | 173.6 / 230.7 / 866.1 |
| p2 burst of 20, confirmed tx/s | 2.83 | 3.85 | 4.77 |
| p3 warm reopen | 85.5 | 58.9 | 59.0 |
| p3 write 1 acknowledgement | 235.0 | 120.1 | 120.0 |
| p3 burst of 20, confirmed tx/s | 3.36 | 7.05 | 6.54 |

At 10,000 rows, reopen is dominated by engine restore and index build (about
1.2 s in every mode, as in #7), so removing the fetch changes it little. The
PATH-`git` figures are in [RESULTS.md](RESULTS.md) and show the same pattern.

## Results: live GitHub

Private `teabone113/gitdb_store`, HTTPS, the #3 p1-small fixture commit
`cb5b31ed4bce` on fresh refs. Run `20261128T0929Z` (PATH `git`, every section)
created `gitdb-local-first/20261128T0929Z/p1-small/{sync,manual,automatic,factory-syncPerTransition,factory-flushPerTransition,factory-automaticBatched,factory-manualHandover}`.
Run `20261128T0938Z` (exec-path binary, publication modes only) created
`gitdb-local-first/20261128T0938Z/p1-small/{sync,manual,automatic}`; the
factory variants' refs from that run exist but stayed at the fixture commit.
All refs are kept for inspection, none were deleted. Same machine, harness
revision `e28923f`. Writes are paced 5 s apart per mode (pacing excluded).

| Measure | git binary | sync (Phase 1) | local-first manual | local-first automatic |
| --- | --- | ---: | ---: | ---: |
| Warm reopen | PATH `git` | 956.4 / 996.4 (10) | 149.7 / 167.8 (10) | 149.4 / 164.1 (10) |
| | exec-path | 860.1 / 935.7 (10) | **57.7** / 60.7 (10) | **57.5** / 60.5 (10) |
| Network processes per reopen | both | 1 | **0** | **0** |
| Restart reopen (new process) | PATH / exec-path | 1,098.0 / 919.6 | 175.3 / 79.5 | 175.4 / 79.5 |
| Write 1: local acknowledgement | PATH `git` | 4,033.8 / 4,309.5 (7) | 240.5 / 247.2 (7) | 235.0 / 247.9 (7) |
| | exec-path | 3,714.5 / 3,791.3 (7) | **153.6** / 155.9 (7) | **153.6** / 157.4 (7) |
| Write 1: network processes on the transaction path | both | 2 | **0** | **0** |
| Write 1: flush (manual) | PATH / exec-path | — | 2,219.2 / 1,909.4 | — |
| Write 1: time to remote confirmation | PATH / exec-path | 4,033.8 / 3,714.5 | 2,521.1 / 2,082.1 | 2,394.0 / 2,109.3 |
| Write 10 / 100: local acknowledgement | PATH `git` | 4,086.4 / 4,144.5 | 286.8 / 889.9 | 286.7 / 847.2 |
| Write 10 / 100: time to remote confirmation | PATH `git` | 4,086.4 / 4,144.5 | 2,660.8 / 3,256.0 | 2,491.5 / 3,082.4 |
| Hot queries (worst median) | both | 0.022–0.023 | 0.015 | 0.012–0.013 |
| Burst of 10: first write → all confirmed | PATH / exec-path | 40,767 / 37,938 | 4,413 / 3,287 | 4,821 / 4,087 |
| Burst of 10: confirmed transactions/s | PATH / exec-path | 0.25 / 0.26 | 2.27 / 3.04 | 2.07 / 2.45 |
| Burst of 10: pushes; network process time (PATH) | | 20; 36,716 ms | 1; 1,838 ms | 2; 3,826 ms |
| Burst of 10: estimated pack objects / bytes (PATH) | | 160 / 25,963 | 120 / 21,491 | 120 / 21,565 |
| Offline (closed proxy): reopen; 5 writes | PATH `git` | **fails** to open | 185.1; 5/5 at 244.3, 0 network | 205.8; 5/5 at 240.2, 0 network |
| Offline: reconnect → confirmed | PATH `git` | — | 3,217 (flush) | 5,686 (next backoff retry) |
| Restart: automatic resumes pending work | PATH `git` | — | — | 3/3 confirmed, 2,050 ms after open |
| Post-run rows verified / mismatches; tips verified | both | 100 / 0; all | 100 / 0; all | 100 / 0; all |

Sync reproduces the Phase 1 reference on the same fixture (#7: 933 ms reopen,
3,948 ms write; here 956 and 4,034 ms). Local-first removes both pushes from
the transaction (0 network processes in every transaction, instrumented, and
5/5 writes acknowledged with HTTPS refused). It cuts warm reopen 6–15× and the
single-row transaction 17–24×. Publication still costs about 2 s per flush
(two round trips, attempt bookkeeping), so time to remote confirmation drops
only 1.6–1.8×. The large gain is throughput: one push carries many commits,
so a burst of 10 confirms 9–12× faster.

The live local-first acknowledgements (153.6 ms exec-path, 240.5 ms PATH) are
higher than the local-control ones (114.7 / 208.8 ms), although no network
process ran in their windows. In the instrumented samples every local Git
process was uniformly slower (for example `cat-file` median 4.8 → 13.8 ms,
`hash-object` 30.0 → 39.7 ms). The cause was not isolated. The 5 s pacing
between live samples, which leaves the machine idle, is a plausible
contributor, but it is unverified.

## Phase 2 targets

| Target (median, 100-row fixture, primed local store) | Phase 1 measured (live) | Local, PATH `git` | Local, exec-path | Live, PATH `git` | Live, exec-path | Verdict |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| Warm local reopen < 100 ms | 933 | 148.0 / 149.0 | **55.8 / 56.4** | 149.7 / 149.4 | **57.7 / 57.5** | **met** with the real Git binary; **missed** with the PATH `xcrun` shim (localized below) |
| Single local transaction < 200 ms | 3,948 | 208.8 / 208.6 | **114.7 / 114.1** | 240.5 / 235.0 | **153.6 / 153.6** | **met** with the real Git binary; **missed** with the PATH shim (by 9 ms locally, 35–41 ms live) |
| Hot queries sub-millisecond | sub-ms | 0.013–0.014 | 0.013–0.014 | 0.013–0.015 | 0.012–0.015 | **maintained** |
| Network operations per local transaction = 0 (mandatory) | 2 | 0 | 0 | 0 | 0 | **met** in every transaction (instrumented) and in the offline runs |

Each pair is manual / automatic. Sync is not a local-first mode; its rows in
RESULTS.md (2 network operations per transaction) are the Phase 1 contrast.
The release decision on the latency targets is therefore conditional: they are
met on this machine when the store runs the real Git binary (the supported
`gitBinary` option), and missed with the default `git` from PATH, because of
the macOS shim. The mandatory zero-network target is met unconditionally.

### Git binary: a localized cost on this machine

On this machine, `git` on `PATH` is `/usr/bin/git`, Apple's `xcrun` shim. It
locates the developer toolchain on every invocation. A process start costs
13.6 ms there, against 3.7 ms for the same Git 2.54.0 binary that
`git --exec-path` reports (30 sequential `git --version` runs, median). A
local-first single-row transaction runs 9 Git processes, all sequential, and a
warm reopen 15, some of them concurrent. The shim adds about 10 ms to each
process, so about 90 ms to each operation. This is the whole gap between the two
local rows: 208.8 → 114.7 ms per transaction and 148.0 → 55.8 ms per reopen.
The exec-path runs use the store's existing `gitBinary` option, applied to
every mode in the run. Nothing else changes: same durability, snapshot policy,
fixtures and code. On Linux, and with Homebrew or other directly installed
Git, there is no shim. Configure `gitBinary` to the real binary on macOS when
local latency matters. We made no product change: whether GitDB should resolve
the binary itself is a follow-up decision, not part of this verification.

### Other measured regressions and costs

- **Large local-first transactions are slower to acknowledge than sync on a
  local remote.** At 100 mutations: 758–776 ms local-first against 321 ms sync
  (exec-path, p1). The cause is localized. `git hash-object` writes every
  journal segment as a loose object with `core.fsync=committed`, so it fsyncs
  about 100 objects one by one: a median 620 ms of the 747 ms `commitBatch`,
  against 59 ms for the sync store's `hash-object`, which runs without the
  durable-write configuration. This is
  the local durability guarantee, so it was kept. Git's
  `core.fsyncMethod=batch` might reduce it without weakening durability, but
  that is a product change and was not evaluated here. Against GitHub,
  sync's two pushes dominate instead: live, 100 mutations acknowledge in
  730–890 ms local-first against 3,897–4,145 ms sync.
- **Time to remote confirmation is longer for local-first than for sync on a
  local remote** (325–368 ms vs 226 ms, exec-path). Flush performs the same
  push plus durable attempt bookkeeping (capture and confirm records). Automatic
  mode adds its 100 ms default delay. This is the price of acknowledging
  locally first. Over HTTPS the pushes dominate.
- **Automatic reconnect waits for the backoff timer** (about 2.0–2.4 s with
  PATH `git`). After the remote returns, nothing is published until the next
  scheduled retry: the default backoff starts at 1 s and doubles. An explicit
  `flush()` publishes at once.

## Factory workload and handover

This is a synthetic single-owner software factory: 4 workflows (3 live), each
taken through 6 state transitions (`queued → claimed → planning → implementing
→ testing → review → done`), round-robin. Each transition is one transaction:
an `UPDATE` of the workflow row and an `INSERT` of its event row. All four
variants run on their own fresh branch from the same p1 fixture commit:

- `syncPerTransition`: Phase 1. Every transition is published synchronously.
- `flushPerTransition`: local-first, `flush()` after every transition.
- `automaticBatched`: local-first automatic. Background batching, then a flush
  at handover.
- `manualHandover`: local-first manual. Nothing is published until the flush
  at handover.

Handover, as documented in [API.md](../API.md#local-first-single-owner-operation-handover-and-conflict-resolution):

1. Stop the old writer and `stopSynchronization()`.
2. Read the pending count.
3. `flush()`, which must return `confirmed`.
4. Verify the final tip upstream independently: `git ls-remote`, the REST ref
   live, and `readSyncStatus()` with `pending: false`, `inFlight: null` and
   `lastError: null`.
5. Bootstrap a new owner on a fresh cache from that revision.
6. Verify every workflow's final state and version, and exactly one event per
   transition.
7. Have the new owner write and publish once more.

Local, p1-small, PATH `git` (exec-path in RESULTS.md shows the same shape,
with every latency about half):

| Measure | syncPerTransition | flushPerTransition | automaticBatched | manualHandover |
| --- | ---: | ---: | ---: | ---: |
| Local acknowledgement per transition | 519.7 / 542.0 | 239.5 / 246.6 | 244.3 / 260.7 | 239.6 / 258.0 |
| Time to remote confirmation per transition | 519.7 / 542.0 | 758.6 / 771.4 | 843.6 / 1,005.3 | 4,447.8 / 7,600.5 |
| All 24 confirmed upstream after (ms) | 13,236 | 18,567 | 7,954 | 8,082 |
| Confirmed transitions/s | 1.81 | 1.29 | 3.02 | 2.97 |
| Pushes | 48 | 24 | 14 | 1 |
| Network processes on the transaction path | 48 | 0 | 0 | 0 |
| Remote commits gained (merges) | 48 (0) | 24 (0) | 24 (0) | 24 (0) |
| Pending at handover / conflicted / failed | 0 / 0 / 0 | 0 / 0 / 0 | 2 / 0 / 0 | 24 / 0 / 0 |
| Handover: stop + flush (ms) | — | 0.0 + 71.6 | 183.8 + 76.0 | 0.0 + 546.0 |
| Tip verified upstream; new owner state complete; new owner published | yes; 4/24; yes | yes; 4/24; yes | yes; 4/24; yes | yes; 4/24; yes |

Live GitHub, run `20261128T0929Z` (3 workflows × 6 transitions, PATH `git`):

| Measure | syncPerTransition | flushPerTransition | automaticBatched | manualHandover |
| --- | ---: | ---: | ---: | ---: |
| Local acknowledgement per transition | 3,978.6 / 4,257.8 | 235.5 / 263.4 | 240.9 / 256.2 | 240.0 / 271.4 |
| Time to remote confirmation per transition | 3,978.6 / 4,257.8 | 2,486.4 / 2,600.1 | 3,413.7 / 4,334.2 | 5,450.2 / 7,949.9 |
| All 18 acknowledged / confirmed upstream after (ms) | 72,510 / 73,783 | 44,855 / 46,509 | 5,390 / 10,283 | 5,372 / 9,376 |
| Confirmed transitions/s | 0.24 | 0.39 | 1.75 | 1.92 |
| Pushes; network process time | 36; 64,349 ms | 18; 32,065 ms | 4; 7,048 ms | 1; 2,064 ms |
| Network processes on the transaction path | 36 | 0 | 0 | 0 |
| Remote commits gained (merges) | 36 (0) | 18 (0) | 18 (0) | 18 (0) |
| Pending at handover / conflicted / failed | 0 / 0 / 0 | 0 / 0 / 0 | 10 / 0 / 0 | 18 / 0 / 0 |
| Handover: stop + flush (ms) | — | 0.0 + 70.9 | 1,061.0 + 2,203.6 | 0.0 + 2,475.9 |
| Tip verified upstream; new owner state complete; new owner published | yes; 3/18; yes | yes; 3/18; yes | yes; 3/18; yes | yes; 3/18; yes |

Local acknowledgements (columns 2–4, about 240 ms) are about half the
synchronous publication cost per transition, and they never touch the network.
Remote confirmation is a separate quantity. Flushing every transition is the
slowest way to reach the remote, because each flush pays a full publication
cycle. Background batching, or a single flush at handover, confirms all transitions
sooner: 8.0 s against 13.2 s locally, and 9.4–10.3 s against 73.8 s live. It
needs 14 pushes or 1 push instead of 48 locally, and 4 or 1 instead of 36
live. The cost is a window in which work is only local: up to 7.6 s locally and
7.9 s live for `manualHandover`. In every variant, the handover verified the exact tip
upstream before the new owner started. The new owner saw every transition
exactly once, and nothing was pending, in flight or conflicted afterwards.

## Independent gains from #22 and #23

These are single-change before/after pairs on top of the Phase 1 merge
`d955a8f`. They are separate from the end-to-end local-first gains above,
which come from removing publication from the transaction path.

| Change | Pair | Profile | Before (median) | After (median) | Evidence |
| --- | --- | --- | ---: | ---: | --- |
| #22 linear page sizing, encoder only | `d955a8f` → `2358d82` | p2-rows (10k rows) | 7,863 ms | 16.2 ms | [linear-page-sizing](../../evidence/linear-page-sizing/README.md) |
| | | p4-large-probe (100k rows) | 338,050 ms (n=3) | 234.6 ms | same |
| #22, whole sync write transaction (added in #20) | `d955a8f` → `2358d82` | p2-rows, single-row `UPDATE`, everyMutation | 8,051.6 ms | 495.5 ms | [transaction-write-local.json](../../evidence/linear-page-sizing/transaction-write-local.json) |
| | | p1-small | 405.0 ms | 416.1 ms (no change) | same |
| #23 batched journal replay | `d955a8f` → `754491c` (same tree as `5197248`) | 100 rows, 100 segments, replay open | 1,800.4 ms | 132.5 ms | [REPLAY.md](../compare/REPLAY.md) |
| | | 1,000 segments | 17,329.9 ms | 232.8 ms | same |

For each pair, the fixture, Git history, cache state (one primed bare cache or
writer cache per build), snapshot cadence and durability settings are the same
on both sides. The #22 and #23 encoder and replay evidence was reused as
recorded. It is auditable from its raw per-sample files and matched commands,
and both were measured on 2026-11-28 on this machine. The transaction-level
#22 pair was added in this issue (the only source difference is
`src/storage/visible-pages.ts`), because the existing #22 evidence timed the
encoder alone. Neither #22 nor #23 changes the number of Git processes or
pushes per write. That is why they are reported apart from local-first, which
does.

## Supported modes, ownership and limits

- **Modes.** The default `publication: "sync"` (Phase 1) is unchanged.
  `publication: "localFirst"` is opt-in, single ref, plaintext only, Node only,
  with `manual` (default) or `automatic` publication. One cache serves one
  publication mode per remote and branch at a time. The [API](../API.md#native-git-store-node-only)
  describes bootstrap, flush/sync, status, divergence and recovery.
- **Single owner.** One process with one cache writes a database at a time. A
  local acknowledgement means durable in that cache only: until it is confirmed
  upstream, other owners and fresh caches cannot see it, and losing the cache
  loses it. GitDB detects a second writer only when histories meet (a rejected
  publication or a divergence). It never merges, rebases or replays SQL.
- **Handover** is safe only after the old owner stopped, flushed to
  `confirmed`, and the tip was verified upstream. The factory workload
  exercises this sequence.
- **No distributed task-claim guarantees.** Phase 2 provides no ownership
  acquisition, lease or claim that would stop two owners from writing the same
  ref, or two agents from taking the same task. Ownership is an application
  precondition. Distributed ownership and the remote-authoritative mode with
  an exact-revision check at transaction start are Phase 3 work and are not
  implemented.
- **Durability limits.** Local acknowledgements rely on Git 2.36+ honoring
  `core.fsync=committed` and on the file system honoring `fsync`.
  Directories are not fsynced. See [API.md](../API.md#local-first-transactions-opt-in).

## Reproducing

```bash
COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm install --frozen-lockfile
COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm build

# Local bare-remote control (hermetic; no network, no credentials), both binaries.
node scripts/local-first/run-local-first.mjs --target local --run-id 20261128T0908Z
node scripts/local-first/run-local-first.mjs --target local --run-id 20261128T0908Z --git-binary exec-path

# Live GitHub (opt-in). Needs an authorized `gh` or GITDB_GITHUB_TOKEN; the token is read
# in-process and never printed. Creates fresh refs gitdb-local-first/<runId>/<profile>/<name>
# in the private repository, refusing a non-private repository, an existing ref or a push URL
# naming another repository. Refs are kept; nothing is deleted.
GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
  node scripts/local-first/run-local-first.mjs --target github --profiles p1-small --run-id 20261128T0929Z

# Regenerate RESULTS.md.
COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm benchmark:local-first:summary
```

Options: `--profiles` (default `p1-small,p2-rows,p3-history` local,
`p1-small` live), `--sections modes,factory`, `--factory-profile`, `--out`,
`--git-binary default|exec-path`. Sample-plan variables: `GITDB_LF_WARM`,
`_HOT`, `_HOT_WARMUP`, `_WRITES_{1,10,100}`, `_BURST`, `_RESTART`,
`_OFFLINE_WRITES`, `_PACE_MS` (live default 5,000, excluded from timings),
`_FACTORY_WORKFLOWS`, `_FACTORY_TRANSITIONS`, `_AUTOMATIC_DELAY_MS`,
`_CONFIRM_TIMEOUT_MS`. A live rerun with the same run ID fails by design.

## Gaps and limits

- One machine and one vantage point. Live p95 values with 3–10 samples are the
  worst sample. Burst, offline reopen and handover have one sample each.
- Pack sizes are estimates: one `git pack-objects` over the published range in
  the writer cache. They are not wire bytes, and sync's separate pushes cannot
  share deltas the way the estimate does. Push uploads and TLS are not
  instrumented. Fetch bytes are not collected in timed samples (the #7
  diagnostics cover them).
- The live offline control routes Git through a closed proxy port. It shows
  that no transaction or open waits on the network and that publication
  recovers, but it is not a physical network loss.
- Restart samples measure a process reopen of an already primed cache. Cold
  caches (a full bootstrap) are the `prime` row and #7's cold open.
- The factory workload is synthetic, with a single owner and no think time
  between transitions. It does not model concurrent agents (out of scope until
  Phase 3).
- Browser adapters run in Node's `fetch`/WebCrypto, not in a browser engine
  ([TEST_MATRIX.md](TEST_MATRIX.md#browser-compatibility)).

## Verification

Final tree: revision `7242acf729a9d15d706a107fe4c1b91417899d87` (tests and
harness), with docs and evidence committed after it. Apple M1 Pro, macOS
Darwin 27.2.0, Node v22.12.0, git 2.54.0. Production code (`src/`) is
unchanged from the reviewed head `63a161f`.

| Gate | Command | Result |
| --- | --- | --- |
| Lint and type check | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm check` | pass (biome, 163 files; `tsc --noEmit`) |
| Build | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm build` | pass |
| Complete suite | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm test` | **48 files, 447 tests, all passed** (the starting tree had 43 files / 407 tests; no existing assertion removed or weakened) |
| Same suite, recorded per test | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm exec vitest run --reporter=json` | 447/447 passed, [`evidence/local-first/test-run-final.json`](../../evidence/local-first/test-run-final.json) |
| Browser entry point graph in `dist/` | walk relative imports from `dist/src/browser.js` | 28 modules, external imports `zod` and `alasql` only, no `node:` and no `native-git` module |

New suites in this issue: `publication-mode-parity` (8 tests),
`publication-mode-parity-sql` (16), `local-first-durability` (6),
`encrypted-adapter-parity` (3) and `local-first-harness` (7). The SQL
constraint cases were moved unchanged into `tests/sql-constraint-cases.ts`, so
`sql-constraint-parity` and the mode-parity suite share them (42 tests, as
before).

During the final verification, two of the new tests failed once under
full-suite load, because they assumed timing. The burst test assumed eight
commits land within a 3 s publication delay. The instrumentation test
assumed no background push overlaps the commit window. They now check the
precondition explicitly (burst duration below a 10 s delay) and count only
store-path network processes. Two complete runs on the final revision then
passed.

Preexisting discrepancies found, not hidden:

- History shape: Phase 1 sync and REST publish a due snapshot as a separate
  commit, while local-first commits it with the transaction. Files, journal and
  snapshot are identical. This is asserted explicitly (`foldSnapshotCommits`).
- The browser plaintext adapter never reads visible snapshots: it always
  replays the journal. It returns the same state.
- The encrypted REST and browser adapters had only store-level suites, with no
  application-level scenario. This issue added `encrypted-adapter-parity`.

