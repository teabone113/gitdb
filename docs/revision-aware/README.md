# Phase 3 revision-aware release verification (#13)

This page records the release verification of Phase 3 (#2): the
remote-authoritative native Git store (`publication: "remoteAuthoritative"`)
with exact-base conditional writes, isolated staging, conditional
initialization, atomic visible snapshots, restart-safe recovery and the typed
conflict → refresh → re-read → re-evaluate → explicit retry workflow. It
reruns the Phase 1 profiles (#3/#7) and compares Phase 3 with Phase 1 `sync`
and Phase 2 `localFirst` (#20) on the same fixtures.

- Generated tables, every run: [RESULTS.md](RESULTS.md)
- Raw evidence (every gate check, sample, attempt, Git process count and audit):
  [`evidence/revision-aware/`](../../evidence/revision-aware/)
- Harness: [`scripts/revision-aware/`](../../scripts/revision-aware/). It reuses
  the #3 profiles, fixture commit plan, live fixture commits, workloads and
  guards (`scripts/baseline/`), the #7 Git spawn recorder and HTTPS Git
  environment (`scripts/compare/`), and only the public `GitDb` API.
- Focused tests: [`tests/revision-aware-harness.test.ts`](../../tests/revision-aware-harness.test.ts)
- Reproducers of the findings: [`scripts/revision-aware/repro-*.mjs`](../../scripts/revision-aware/)

Contents: [Runs](#runs-and-environment) · [Release gates](#release-gates) ·
[Profiles](#matched-phase-1-profiles) · [Phase 2 vs Phase 3](#phase-2-local-first-vs-phase-3-remote-confirmed) ·
[Coordination workload](#coordination-workload-1416-writers) ·
[Findings](#findings) · [Regression suites](#regression-suites) ·
[Reproducing](#reproducing) · [Gaps](#gaps-and-limitations) · [Live refs](#live-refs-left-for-inspection)

## Runs and environment

| | Local (hermetic) | Live GitHub |
| --- | --- | --- |
| Run ID | `20261128T2035Z` (all sections); `20261128T2156Z` (tasks with the live plan) | `20261128T2102Z` (gates, tasks, p1); `20261128T2133Z` (p2, p3, p4) |
| Remote | temporary bare repository over `file://` | private `teabone113/gitdb_store` over HTTPS |
| Fixtures | #3 commit plan seeded locally | the exact #3 fixture commits (p1 `cb5b31ed4bce`, as #7 and #20 reused them), verified (commit count, manifest sequence, synthetic author) before use |
| Refs | `ra/<section>/<name>` | fresh `gitdb-revision-aware/20261128T2102Z/<section>/<name>` only |
| Sample plan | warm 20, cold 7, cached 20, refresh 20, writes 15/7/7, advance 5, burst 20, hot 200; 2 tasks per writer | warm 10, cold 5, cached 10, refresh 10, writes 7/5/3, advance 5, burst 10, hot 200, 5 s pacing per mode; 1 task per writer |

Both: Apple M1 Pro, 8 cores, 16 GiB, macOS Darwin 27.2.0, Node v22.12.0,
git 2.54.0 (Apple Git-157), PATH `git` (the `/usr/bin/git` xcrun shim, as in
#7 and the #20 PATH rows) for every store and mode. Production code is the
reviewed base `023844b449d006cc2bbfdeb98ae984c13b526d5e`; every evidence file
records `productionCodeMatchesBase: true` (`src/`, `pnpm-lock.yaml`,
`tsconfig.json` unchanged). The measurements ran from the uncommitted harness
on that base (`environment.gitHead` is the base); the harness is committed
with this page. Only summary code changed after the runs; `summarize.mjs`
recomputes every summary from the raw reports.

Git environment, identical in every mode and both targets
(`scripts/compare/native-env.mjs`): no user or system Git configuration,
`gc.auto=0`, `maintenance.auto=false`, `fetch.writeCommitGraph=false`. Live:
one credential helper scoped to `https://github.com` that prints the token
from the Git process environment; the token comes from `gh auth token`
in-process, is never printed or written, and every evidence file passes the
credential and token-shape guard. Before any write the harness checks the
repository's identity is exactly `teabone113/gitdb_store` and private, and
refuses any other owner/repository or an SSH push URL. Every ref is created
with a create-only lease (`--force-with-lease=<ref>:`) after checking it is
absent through both REST and `git ls-remote`, then read back at the exact
SHA. The conditional-initialization gate's ref is absent-checked the same
way and created by GitDB itself (create-only lease).

## Release gates

Every writer is an independent Node process (`ra-worker.mjs`, a command
server holding one handle); the harness only audits remote refs, commit
graphs and trees, cold-opened committed state, and the caches' refs, lock and
index files. Faults are injected by a `gitBinary` wrapper
(`git-faults.mjs`) that runs the real Git and arms a fault by marker file.

| Gate | What it verifies | Local | Live |
| --- | --- | --- | --- |
| `exact-base-success-and-atomic-snapshot` | An uncontended conditional claim: **one push, zero fetches, nothing else on the network**; one commit whose only parent is the installed revision; journal segments, manifest, `snapshot.json` and table pages in that one commit, checkpoint at the manifest sequence; an independent cold open restores that checkpoint (`trust: "restored"`) | 11/11 | 11/11 |
| `contention-separate-caches` | Two processes, separate caches, same base, same task: exactly one confirmed; loser gets `GitDbRevisionConflictError` with `ref`, `expectedRevision` = base and `observed` = the winner (1 push + 1 fetch); loser handle keeps the base; `refresh({ target })` on the same handle installs the winner incrementally (1 fetch); re-read shows the winner's claim; callback ran once; re-evaluated claim publishes nothing; an explicit new claim of another task is confirmed with one push; remote gains exactly 2 linear commits; one claim per task in committed state; caches hold no staging refs, index or lock files, or pending records | 21/21 | 21/21 |
| `contention-shared-caches` | The same with both processes on one persistent bare cache | 20/20 | 20/20 |
| `unknown-observation` | The post-rejection fetch fails: the conflict reports `observed: { status: "unknown", reason }`, the handle keeps its revision, a later refresh installs the verified winner | 6/6 | 6/6 |
| `newer-revision-and-failed-refresh` | `refresh({ target: observed })` after another advance installs the newer verified revision with `newerThanRequested: true`; a refresh whose fetch fails changes neither the revision, the rows nor the cache's confirmed revision; the next refresh succeeds | 8/8 | 8/8 |
| `cached-open-no-network` | `freshness: "cached"` opens the confirmed revision with **zero network processes** while every fetch fails; a validating open fails and leaves the confirmed revision | 4/4 | 4/4 |
| `conditional-initialization` | Two processes race `initialize: "ifMissing"` on an absent ref: one create-only publication (one push) wins; the loser gets a typed conflict with `expectedRevision: null`; its reopen validates and serves the winner with zero pushes; `cached` + `ifMissing` is refused with zero Git processes; the ref holds one root commit with only `manifest.json` | 8/8 | 8/8 |
| `restart-safe-resolution` | The writer is SIGKILLed right after the remote **accepted** its push. Independent processes on the same cache: one pending attempt with the exact identity (attempt ID also in the candidate's `GitDB-Attempt:` trailer, expected base, candidate SHA, ref), read with zero network; open serves the last confirmed revision with zero network; write and refresh refused with `GitDbPublicationPendingError` before any push; resolution by `attemptId` settles `committed` from the remote tip with zero pushes; a repeated resolution from another process with `retry: true` returns the identical outcome and pushes nothing; the cache confirms exactly the candidate; refresh installs it; the next write is an ordinary exact-base write; the logical write landed exactly once; no pending record, lock, index or violation remains (only the killed process's candidate staging ref, pointing at the landed candidate, which the store prunes after 24 h by design) | 17/17 | 17/17 |
| **Total** | | **8/8 gates, 95/95 checks** | **8/8 gates, 95/95 checks** |

Hermetic coverage of the same guarantees with many more fault points (every
crash point of #12, interrupted settlement, history violations, held pushes,
rejected hooks, unknown outcomes) is in the existing `revision-aware-*`
suites; see [Regression suites](#regression-suites).

## Matched Phase 1 profiles

Same fixture commit, history, snapshot policy (`everyMutation`, the Phase 1
benchmark policy and the revision-aware default), 4 MiB page, Git binary and
environment for all three modes; identical `UPDATE` statements and revisions
per sample index, mode order rotated per sample; every mode on its own fresh
ref. Definitions:

- `sync`: `NativeGitPlaintextStore` default (Phase 1). Acknowledged when both
  pushes (data, then visible snapshot) are accepted.
- `localFirst`: `publication: "localFirst"`, `bootstrap: "remote"`, manual
  synchronization (Phase 2). The acknowledgement is local (fsynced ref); remote
  confirmation is a separate, explicit `flush()`, timed separately.
- `remoteAuthoritative`: Phase 3. Acknowledged only when the one leased push
  is accepted, so acknowledgement **is** remote confirmation.

Warm reopen is a new store on the primed cache (`validate` for Phase 3).
Cold open is a new Node process on an empty cache. "Reader catch-up" is how a
reader sees one new mutation: Phase 1 reopens, Phase 3 refreshes its existing
handle. After every write the upstream tip is checked independently (`git
ls-remote` and the REST ref live, the bare repository locally).

### Live GitHub, p1-small (100 rows, 10 commits), median / p95 (n), ms

| Measure | Phase 1 `sync` | Phase 2 `localFirst` | Phase 3 `remoteAuthoritative` |
| --- | ---: | ---: | ---: |
| Cold open | 1,273.0 / 1,362.1 (5) | 1,330.1 / 1,372.4 (5) | 1,307.4 / 1,346.3 (5) |
| Warm reopen | 966.0 / 995.7 (10) | 144.7 / 169.9 (10) | 1,070.8 / 1,202.6 (10) |
| Cache-only open, 0 network | — | — | 204.4 / 239.5 (10) |
| Refresh, unchanged | — | — | 915.4 / 1,013.7 (10) |
| Reader catch-up after one advance | 1,220.3 (reopen) | — | 1,401.0 (refresh, `full`) |
| Write 1: acknowledgement | 4,092.1 / 4,197.1 (7) | **210.0** / 254.7 (7) | 2,631.3 / 2,657.1 (7) |
| Write 1: remote confirmation | 4,092.1 | 2,468.7 / 2,553.6 (flush 2,242.2) | **2,631.3** |
| Write 10 / 100: remote confirmation | 4,060.3 / 4,126.0 | 2,526.5 / 3,158.5 | 2,630.3 / 3,221.4 |
| Network processes per transaction | 2 pushes | 0 (flush: 1 push) | **1 push, 0 fetches** |
| Local Git processes per transaction | 23 | 9 (flush 25) | 42 |
| Burst of 10: confirmed tx/s (pushes) | 0.25 (20) | 2.26 (1) | 0.38 (10) |
| Hot queries, worst median | 0.018 | 0.014 | 0.013 |
| Upstream verified / post-run mismatches | 15/15, 0 | 15/15, 0 | 15/15, 0 |
| Remote commits gained (merges) | 62 (0): 2 per tx | 26 (0) | 31 (0): 1 per tx |

#### Live p2, p3, p4

Run `20261128T2133Z` (same plan; the first live run was stopped by a tool
time limit during p2, see [Live refs](#live-refs-left-for-inspection)).
Median ms; historical #7 native medians (run `20261128T022454Z`, production
`5530273`, before #22/#23) for reference only, not paired:

| Profile | Measure | `sync` | `localFirst` | `remoteAuthoritative` | #7 native (historical) |
| --- | --- | ---: | ---: | ---: | ---: |
| p2-rows | cold / warm reopen | 2,651 / 2,231 | 2,777 / 1,367 | 2,711 / 2,304 (cached 1,424) | 2,614 / 2,124 |
| | write 1: ack; remote confirmation | 4,300 | 290; 2,666 | 2,752 | 12,049 |
| | write 10 / 100: remote confirmation | 5,738 / 5,771 | 2,776 / 3,352 | 2,887 / 3,627 | 13,220 / 13,539 |
| | burst of 10, confirmed tx/s | 0.23 | 1.66 | 0.35 | — |
| p3-history | cold / warm reopen | 1,467 / 969 | 1,568 / 148 | 1,550 / 1,054 (cached 210) | 1,466 / 972 |
| | write 1: ack; remote confirmation | 3,963 | 241; 2,504 | 2,611 | 3,975 |
| | write 100: remote confirmation | 4,136 | 3,148 | 3,350 | 4,141 |
| | burst of 10, confirmed tx/s | 0.25 | 2.20 | 0.39 | — |
| p4-large-probe | cold / warm open (n=3) | 13,415 / 14,966 | 13,380 / 14,358 | 13,347 / 15,253 (cached 14,429) | 13,151 / 13,241 |

Every write was verified upstream (15/15 per mode and profile) and every
post-run check had 0 mismatches. Phase 1 `sync` today matches #7 at p3
(3,963 vs 3,975 ms) and is about 3× faster at p2 (4,300 vs 12,049 ms) because
of the #22 page-sizing fix; the historical figures are shown only to anchor
the fresh paired numbers.

### Local bare remote, all profiles (median ms)

| Profile | Measure | `sync` | `localFirst` | `remoteAuthoritative` |
| --- | --- | ---: | ---: | ---: |
| p1-small | warm reopen / cached open | 190.1 | 146.0 | 279.2 / 205.5 |
| | write 1 ack (confirmation) | 497.3 | 207.3 (675.7) | 817.3 |
| | write 100 ack (confirmation) | 607.1 | 882.5 (1,359.4) | 1,451.2 |
| | burst of 20, confirmed tx/s | 1.93 | 4.14 | 1.21 |
| p2-rows | warm reopen / cached open | 1,406.0 | 1,338.4 | 1,487.0 / 1,424.6 |
| | write 1 / 10 / 100 confirmation | 598.4 / 1,887.6 / 2,083.2 | 751.4 / 812.6 / 1,519.0 | 926.9 / 979.4 / 1,732.4 |
| p3-history | warm reopen / cached open | 191.7 | 149.0 | 282.6 / 205.9 |
| | write 1 confirmation; first write | 505.0; 522.7 | 680.0; 212.9 (ack) | 819.6; 975.3 |
| p4-large-probe | cold / warm open (n=3) | 12,021 / 14,882 | 12,139 / 14,076 | 12,165 / 14,596 |

p4 is an open-only capability probe (as in #3/#7/#20): all three modes open
100,000 rows in 12–15 s, dominated by engine restore; no relative speed claim
and no p4 writes. (Warm reopen above cold open at p4 was observed in every
mode; the long-lived benchmark process holding earlier handles is a plausible
cause; not isolated.)

### Gains and regressions

1. **Remote-confirmed writes are 1.5–1.6× faster than Phase 1 on GitHub**
   (p1 2,631 vs 4,092 ms; p2 2,752 vs 4,300; p3 2,611 vs 3,963), because the data and the due snapshot travel in
   one push instead of two. The burst confirms 0.38 vs 0.25 tx/s. This
   reproduces the Phase 1 reference (#7: 3,948 ms native single write;
   #20: 4,034 ms) for `sync` within 4 %.
2. **Phase 3 adds local work.** A Phase 3 write runs 42 local Git processes
   (Phase 1: 23), so on the local bare remote, where the push costs about
   60 ms, it is 1.55–1.65× slower than Phase 1 (817 vs 497 ms at p1, 927 vs 598 at p2, 820 vs 505 at p3). The cost
   is localized in the per-command breakdown of the evidence: 7 `update-ref`
   transactions (the durable pending record, settled record, confirmed
   revision compare-and-swap, the held local-ref boundary lock and staging
   refs; about 490 ms locally with the PATH shim) and 10 `cat-file` reads for
   candidate validation (about 140 ms). With the xcrun shim every Git process
   costs about 10 ms extra (#20), so roughly 400 ms of the local write is
   process start-up. Not measured here with the exec-path binary.
3. **Validating opens and refreshes cost one fetch.** Warm reopen is about
   10 % slower than Phase 1 (1,071 vs 966 ms live; 279 vs 190 ms local: 16
   local Git processes instead of 10). An unchanged `refresh()` on an open
   handle is cheaper than any reopen (915 ms live, 147–150 ms local, at every
   profile size), and a cache-only open needs no network at all (204 ms).
4. **Reader catch-up is a full materialization on a snapshot-restored
   reader** (`kind: "full"` in every sample at every profile), as documented
   for handles without a faithful write basis: 1,401 vs 1,220 ms for a Phase 1
   reopen live, 1,732 vs 1,526 ms at p2 locally. Incremental refresh only
   applies on handles that wrote or replayed (the contention losers in the
   gates and the task workload refresh incrementally).
5. **First write on a snapshot-restored handle rebuilds the write basis** once
   (p2 local: 1,630 ms first write vs 927 ms median; p3: 975 vs 820 ms).
6. **Hot queries are unchanged** (0.011–0.018 ms; 0.42 ms at p2 in every mode).

## Phase 2 local-first vs Phase 3 remote-confirmed

These are different durability guarantees and are not interchangeable. A
Phase 2 acknowledgement means durable in one local cache; another machine or
cache cannot see it until a flush is confirmed, and losing the cache loses
it. A Phase 3 acknowledgement means the remote accepted an exact-base
compare-and-swap; every other writer sees it or gets a typed conflict.

| Live p1 (median ms) | Phase 2 local ack | Phase 2 remote confirmation (ack + flush) | Phase 3 remote-confirmed |
| --- | ---: | ---: | ---: |
| Single write, this run | 210.0 | 2,468.7 | 2,631.3 |
| Single write, #20 run `20261128T0929Z` (historical, PATH git) | 240.5 | 2,521.1 | — |
| Burst of 10, confirmed tx/s, this run | — | 2.26 (one push for all 10) | 0.38 (one push each) |
| Network processes on the transaction path | 0 | 1 push (in flush) | 1 push |

Time to remote confirmation of one write is about the same (2.47 vs 2.63 s
live; 0.68 vs 0.82 s local), because both are one push plus bookkeeping.
Phase 2 is 6× faster in confirmed throughput for a single owner because one
flush publishes many commits; Phase 3 publishes and confirms each transaction
separately, which is what makes concurrent writers safe.

## Coordination workload (1/4/16 writers)

`task-worker.mjs`: an independent process per writer, one Phase 3 handle each,
cycling refresh → read the lowest pending task → conditional claim (`UPDATE
tasks` + `INSERT INTO claims` in one transaction, only if still pending) →
completion (`UPDATE` + `INSERT INTO completions`). On a conflict the worker
refreshes the same handle to the observed revision, re-reads, re-evaluates and
decides; any retry is a new, explicit transaction. Same-ref runs put all
writers on one ref (separate caches, and one shared cache); independent runs
give each writer its own ref with its own tasks. Every writer opens a fresh
cache before a barrier; timing starts at the barrier.

Throughput counts only **verified** writes: confirmed to the worker and
present in a cold open of the committed state. The audit (`auditTasks`)
requires every task to be done with exactly one claim row and one completion
row by the claimant, every reported confirmed write committed, nothing
committed that no worker reported, and remote commits gained = confirmed
writes, with no merges. `claims` and `completions` deliberately have no key,
so a duplicate would be visible rather than rejected.

### Live GitHub (1 task per writer)

| Scenario | Writers | Verified writes | Elapsed s | Verified writes/s | Conflict rate | Successful write (median / p95, net) | Conflict detection (median / p95, net) | Conflict refresh (median / p95, net) | Failed (nothing published) | Audit |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- | --- | --- |
| same ref | 1 | 2 | 8.7 | 0.23 | 0 % | 2,927 / 3,015, 1 | — | — | 0 | 1/1 one claim |
| independent | 1 | 2 | 9.3 | 0.21 | 0 % | 3,066 / 3,137, 1 | — | — | 0 | 1/1 |
| same ref | 4 | 8 | 31.6 | 0.25 | 72.4 % | 2,911 / 3,098, 1 | 2,707 / 4,310, 2 | 1,103 / 1,172, 1 | 0 | 4/4 |
| same ref, shared cache | 4 | 8 | 35.0 | 0.23 | 50.0 % | 3,004 / 3,856, 1 | 2,929 / 30,806, 2 | 1,006 / 1,027, 1 | 0 | 4/4 |
| independent | 4 | 8 | 9.1 | 0.88 | 0 % | 3,017 / 3,542, 1 | — | — | 0 | 4/4 |
| same ref | 16 | 32 | 119.3 | 0.27 | 89.7 % | 3,185 / 3,695, 1 | 3,317 / 5,720, 2 | 1,218 / 1,605, 1 | 0 | 16/16 |
| same ref, shared cache | 16 | 32 | 170.9 | 0.19 | 56.4 % | 2,959 / 4,632, 1 | 13,572 / 61,590, 2 | 994 / 1,060, 1 | 9 (8 lock timeouts, 1 lock race) | 16/16 |
| independent | 16 | 32 | 16.4 | 1.95 | 0 % | 3,807 / 6,401, 1 | — | — | 4 (GitHub `[remote rejected] (failed)`) | 16/16 |

### Local bare remote (2 tasks per writer)

| Scenario | Writers | Verified writes | Elapsed s | Verified writes/s | Conflict rate | Successful write | Conflict detection | Conflict refresh | Failed | Audit |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- | --- | --- |
| same ref | 1 | 4 | 5.0 | 0.79 | 0 % | 1,061 / 1,101, 1 | — | — | 0 | 2/2 |
| independent | 1 | 4 | 5.2 | 0.78 | 0 % | 1,083 / 1,161, 1 | — | — | 0 | 2/2 |
| same ref | 4 | 16 | 22.6 | 0.71 | 72.4 % | 1,232 / 1,483, 1 | 1,144 / 1,464, 2 | 367 / 424, 1 | 0 | 8/8 |
| same ref, shared cache | 4 | 16 | 26.7 | 0.60 | 70.2 % | 1,251 / 1,552, 1 | 1,405 / 2,327, 2 | 261 / 282, 1 | 1 (lock race) | 8/8 |
| independent | 4 | 16 | 6.5 | 2.48 | 0 % | 1,325 / 1,561, 1 | — | — | 0 | 8/8 |
| same ref | 16 | 64 | 209.2 | 0.31 | 92.3 % | 3,130 / 3,452, 1 | 2,937 / 3,459, 2 | 968 / 1,181, 1 | 0 | 32/32 |
| same ref, shared cache | 16 | 64 | 144.0 | 0.44 | 79.4 % | 1,526 / 2,099, 1 | 2,675 / 28,144, 2 | 293 / 324, 1 | 2 (lock race) | 32/32 |
| independent | 16 | 64 | 16.4 | 3.90 | 0 % | 3,432 / 4,205, 1 | — | — | 0 | 32/32 |

A local run with exactly the live plan (1 task per writer, run
`20261128T2156Z`) is in RESULTS.md: same shape (for example 16 writers on one
ref: 32 verified writes, 91.3 % conflicts, 0.25/s; shared cache 0.40/s;
independent refs 2.88/s), all audits healthy, 0 indeterminate, 0 failed.

What the workload shows:

- **Exactly one claim per task in every run** (16/16 and 32/32 at 16
  writers), from the committed state, with **0 indeterminate outcomes**, and
  every committed write accounted for by a worker. No implicit retry: one
  callback per attempt in every worker.
- **Zero additional network on success**: every one of the 124 live and 248
  local confirmed writes ran exactly one push and no fetch
  (`successesWithExtraNetwork: 0` everywhere). Conflict *detection* costs the
  failed transaction plus exactly one observation fetch (2 network ops,
  median and p95); conflict *refresh* is exactly one fetch.
- **Same-ref contention does not scale**: verified throughput stays at about
  one write per round trip (0.19–0.27/s live, 0.31–0.79/s local) whatever the
  writer count, while the conflict rate grows to 90 %. Independent refs scale
  with writers (live 0.21 → 0.88 → 1.95/s; local 0.78 → 2.48 → 3.90/s) until
  the client machine saturates (16 processes × 42 Git processes per write on 8
  cores: successful-write latency 1.1 → 3.4 s locally).
- **A shared cache serializes publications** on the same-cache lock: fewer
  conflicts (56 % vs 90 % live at 16) and higher local throughput (0.44 vs
  0.31/s), but waiting writers can queue past the 60 s lock timeout over HTTPS
  (p95 conflict detection 61.6 s; 8 definite lock-timeout failures). See the
  findings.

## Findings

No finding violates a Phase 3 safety guarantee: every committed state audited
healthy, no write was lost, duplicated or applied twice, and every failure
below published nothing and left the handle and cache coherent. Production
code was left unchanged; each has a reproducer or evidence for follow-up.

1. **Untyped `GitDbStorageError` under shared-cache contention (lock race on
   an absent ref).** A Phase 3 publication locks the cache's local-first ref
   `refs/gitdb/local/<remote>/heads/<branch>`, which is absent unless
   local-first work exists. When several processes lock the same absent
   loose ref concurrently, Git fails with `Unable to create '...lock': No such
   file or directory` or `unable to create directory` (an aborting locker
   removed the empty parent directories). `isRefLockContention` recognizes
   only `File exists`, so `lockRefAt` throws `GitDbStorageError` and the write
   fails closed instead of waiting and reaching the typed conflict the docs
   promise for shared caches. Observed in 1/57, 2/320 local and 1/94 live
   shared-cache attempts. Reproducer:
   `node scripts/revision-aware/repro-absent-ref-lock-race.mjs` (Git-level,
   300 lock attempts).
2. **Refresh fails transiently with `GitDbPublicationPendingError` while
   another process publishes through the same cache.** The pending record is
   per cache authority, and `refresh()` does not wait for the same-cache
   publication lock, so a refresh overlapping another handle's in-flight push
   is refused (installs nothing) and names the other handle's attempt.
   `resolvePendingPublication()` waits for that publisher and returns its
   outcome; a later refresh succeeds. 5/26 and 54/136 local, 1/13 and 34/91
   live cycle refreshes on shared caches. Documented behaviour for pending
   attempts, but surprising for a healthy in-flight publication. Reproducer:
   `node scripts/revision-aware/repro-shared-cache-refresh-pending.mjs`.
3. **Same-cache lock timeout at 16 writers over HTTPS.** Publications through
   one cache take turns on the lock and give up after the documented 60 s;
   with 16 queued writers and about 3 s per publication, 8/94 live attempts
   failed with `NativeGitModeConflictError` (nothing published). Expected
   from the documented limit; a shared cache is a poor fit for more than
   about 10 concurrent writers per ref at GitHub latency.
4. **GitHub refused 4 of 36 near-simultaneous pushes to 16 different refs**
   with `[remote rejected] (failed)`. The store reported a definite
   `GitDbPublicationRejectedError`; the workers retried explicitly with new
   transactions, and the committed state shows each of those completions
   exactly once, so in these four cases the refusal was indeed definite. We
   did not establish that GitHub's `(failed)` status is always definite;
   worth reviewing whether it should be classified as uncertain.
5. **Pre-existing test flake** (not Phase 3): `local-encrypted-store.test.ts`
   "does not expose table or row text in checkpoint files" asserts that
   random base64url ciphertext does not contain the substring `Lin`. It failed
   once in the first full run on the base and passed 6/6 reruns.

## Regression suites

Final tree (this commit; `src/` identical to `023844b`), Apple M1 Pro, macOS
Darwin 27.2.0, Node v22.12.0, git 2.54.0:

| Gate | Command | Result |
| --- | --- | --- |
| Lint and type check | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm check` | pass (biome 187 files; `tsc --noEmit`) |
| Build | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm build` | pass |
| Complete suite | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm test` | **56 files, 652 tests, all passed**, twice in a row (base: 55 files, 645 tests) |
| Same suite, per test | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm exec vitest run --reporter=json` | 652/652, [per-test evidence](../../evidence/revision-aware/tests/final.json) |
| Browser entry point graph in `dist/` | walk relative imports from `dist/src/browser.js` | 31 modules, external imports `zod` and `alasql` only, no `node:` and no `native-git` module |

Included, all passing: the store parity suites (`store-contract` 4,
`publication-mode-parity` 8, `publication-mode-parity-sql` 16,
`sql-constraint-parity` 68), the encrypted and browser adapters
(`encrypted-adapter-parity` 3, `browser-github-store` 2 and the encrypted
store suites), Phase 1/2 native suites (`native-git-*`, `local-first-*`), and
the Phase 3 revision-aware suites with their no-network cached reads,
contention, initialization, atomic snapshots and recovery
(`revision-aware-reads` 27, `-transactions` 13, `-initialization` 23,
`-snapshots` 18, `-recovery` 21, `-write-basis` 15).

New in this issue, `revision-aware-harness` (7 tests): the harness's audit,
counting and scenario helpers and fault wrapper, plus the one gate the suites
did not cover: **four independent processes** running the full refresh →
read → claim → complete cycle over four tasks on one ref, with separate caches
and with one shared persistent bare cache. It asserts from the committed state
that every task has exactly one claim and one completion by the same worker,
that the confirmed writes the processes saw are exactly the committed ones in
a linear history, that every confirmed write was exactly one push and every
conflict exactly one push and one fetch, that a definite failure pushed
nothing, that no callback ran twice, and that the caches hold no staging or
pending refs, lock or index files. During the first final run this test hit
finding 1 (a worker exited on the untyped lock-race error); the worker now
records such a definite, nothing-published failure as a failed attempt and
decides again on a refreshed handle, and the test asserts it pushed nothing
(3/3 focused reruns and both full runs passed afterwards).

## Reproducing

```bash
COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm install --frozen-lockfile
COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm check
COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm test
COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm build

# Hermetic: temporary bare remote, no network, no credentials.
node scripts/revision-aware/run-revision-aware.mjs --target local --run-id 20261128T2035Z

# Live (opt-in). Only teabone113/gitdb_store; needs an authorized `gh` (or
# GITDB_GITHUB_TOKEN), read in-process and never printed. Creates fresh refs
# gitdb-revision-aware/<runId>/...; refuses another repository, a non-private
# one, an SSH push URL or an existing ref. Nothing is deleted or force-pushed.
GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store GITDB_RA_TASKS_PER_WRITER=1 \
  node scripts/revision-aware/run-revision-aware.mjs --target github --run-id 20261128T2102Z

# Regenerate RESULTS.md from evidence/revision-aware/*.json.
COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm benchmark:revision-aware:summary

# Findings
node scripts/revision-aware/repro-absent-ref-lock-race.mjs
node scripts/revision-aware/repro-shared-cache-refresh-pending.mjs
```

Options: `--sections gates,tasks,profiles`, `--profiles`, `--writers 1,4,16`,
`--git-binary default|exec-path`, `--out`. Sample plan variables:
`GITDB_RA_WARM`, `_COLD`, `_REFRESH`, `_HOT`, `_HOT_WARMUP`,
`_WRITES_{1,10,100}`, `_ADVANCE`, `_BURST`, `_PROBE_COLD`, `_PROBE_WARM`,
`_PACE_MS` (live 5,000, excluded from timings), `_TASKS_PER_WRITER`,
`_TASK_TIMEOUT_MS`, `_SEED_TASKS`. A live rerun with the same run ID fails by
design (refs exist). Run `20261128T2102Z` (gates, tasks, p1) took about 30 minutes and run `20261128T2133Z` (p2–p4) 23 minutes, with 5 s pacing per mode.

## Gaps and limitations

- **One machine, one vantage point, one run per target.** No cross-day or
  cross-network variance. p95 with fewer than 20 samples is the worst sample;
  burst and first-write figures are single samples; live p4 and p3 history
  scaling have 3–10 samples.
- **PATH `git` only.** Every store ran the macOS `/usr/bin/git` xcrun shim
  (as in #7 and the #20 PATH rows). The #20 exec-path rows show the shim adds
  about 10 ms per Git process; with 42 local processes per Phase 3 write,
  local Phase 3 latencies would drop substantially with `gitBinary` set to
  the real binary. Not measured here (`--git-binary exec-path` is supported).
- **Replay open** (#7's hidden-snapshot workload) was not rerun: Phase 3
  reads the visible snapshot from the pinned tree, not through the store
  method #7 hid. Journal replay on Phase 3 appears in the first-write basis
  rebuild and in full refreshes, which are reported.
- **Transfer bytes** were not collected (no `transferDiagnostics` samples);
  only Git process counts and durations. Push uploads and TLS are not
  instrumented. "Network" time is whole-process time of `fetch`/`push`.
- **Fault injection live** covers a failing fetch and a kill after an
  accepted push. Kills at the other #12 crash points, held pushes, hook
  rejections and history rewrites are covered hermetically only (existing
  `revision-aware-recovery` and `-transactions` suites), not on GitHub.
- **Task workload** is synthetic: no think time, every writer picks the
  lowest pending task (maximal contention), and 1 task per writer live
  (2 locally) to keep the live push count finite (406 live pushes in
  the two 16-writer same-ref scenarios). Writers run on one machine, so
  independent-ref scaling at 16 is limited by local CPU, not by GitHub.
- **Handoff across machines** is an operator precondition (docs/API.md) and
  was not exercised; the local mode-entry boundary is covered by the existing
  `revision-aware-write-basis` and `-initialization` suites.
- **Indeterminate outcomes under real conditions:** none occurred in any run
  (0 in 2,466 coordination write attempts and every profile write), so the restart-safe path was
  exercised by the injected kill only.
- **Browser adapters** run in Node's fetch/WebCrypto in the suites (as in #20).

## Live refs left for inspection

All in private `teabone113/gitdb_store`, synthetic data only (the #3
fixture author `gitdb-baseline`, harness identity
`gitdb-revision-aware@example.invalid`), 50 refs, none deleted or
force-pushed; `main` and every pre-existing ref were never written:

- `gitdb-revision-aware/20261128T2102Z/seed/tasks`: the task seed (p1 fixture
  `cb5b31ed4bce` + task tables and 32 tasks, tip `67b67de05598`).
- `gitdb-revision-aware/20261128T2102Z/gates/{exact,contention-separate,contention-shared,unknown,newer,cached,init,recovery}`:
  the release gates (`init` was created by GitDB's conditional initialization).
- `gitdb-revision-aware/20261128T2102Z/tasks/<scenario>/<n>`: 26 refs of the
  coordination workload.
- `gitdb-revision-aware/20261128T2102Z/profiles/p1-small/{sync,localFirst,remoteAuthoritative}`:
  the live p1 profile.
- `gitdb-revision-aware/20261128T2102Z/profiles/p2-rows/*`: **interrupted**
  (the run was stopped by the tool's 30-minute background limit during p2);
  no evidence was written for them and they are not used.
- `gitdb-revision-aware/20261128T2133Z/profiles/{p2-rows,p3-history,p4-large-probe}/*`:
  the live p2, p3 and p4 profiles.

Delete with `git push https://github.com/teabone113/gitdb_store.git
:refs/heads/<ref>` once no longer needed.
