# Phase 3 revision-aware release verification (#13)

This page records the release verification of Phase 3 (#2): the
remote-authoritative native Git store (`publication: "remoteAuthoritative"`)
with exact-base conditional writes, isolated staging, conditional
initialization, atomic visible snapshots, restart-safe recovery and the typed
conflict → refresh → re-read → re-evaluate → explicit retry workflow. It
reruns the Phase 1 profiles (#3/#7) and compares Phase 3 with Phase 1 `sync`
and Phase 2 `localFirst` (#20) on the same fixtures.

**Review follow-up (this revision).** The first review of this page found
one production blocker and three evidence gaps. Changes since the original
runs, each covered by the reruns labelled below:

1. The absent-ref directory race on the same-cache boundary lock (finding 1)
   is **fixed** (`84aaf84`): a bounded re-acquisition within the one existing
   lock wait. See [Finding 1](#findings).
2. A push whose per-ref report never arrived (`[remote failure] (remote
   failed to report status)`) was misclassified as a definite rejection; it is
   now **uncertain** (`bce4768`). GitHub's `[remote rejected] (failed)` stays
   definite. See [Finding 4](#findings).
3. The coordination workload's recovery attributed any committed pending
   attempt to the worker that saw the error; it now attributes only its own
   attempt by exact ID and candidate (`3f82374`). The recorded samples were
   unaffected; see [Attribution audit](#outcome-attribution-audit).
4. #7's replay open is now measured on matched journal-only refs for both
   Phase 1 and Phase 3 (`33da9f7`). See [Replay open](#replay-open-on-journal-only-refs-7-workload).

Original evidence (`20261128T2035Z`, `20261128T2102Z`, `20261128T2133Z`,
`20261128T2156Z`, production `023844b`) is unchanged. Reruns on production
`bce4768` are `20261128T2259Z` (local) and `20261128T2314Z` (live).

- Generated tables, every run: [RESULTS.md](RESULTS.md)
- Raw evidence (every gate check, sample, attempt, Git process count and audit):
  [`evidence/revision-aware/`](../../evidence/revision-aware/)
- Harness: [`scripts/revision-aware/`](../../scripts/revision-aware/). It reuses
  the #3 profiles, fixture commit plan, live fixture commits, workloads and
  guards (`scripts/baseline/`), the #7 Git spawn recorder and HTTPS Git
  environment (`scripts/compare/`), and only the public `GitDb` API.
- Focused tests: [`tests/revision-aware-harness.test.ts`](../../tests/revision-aware-harness.test.ts), [`-harness-attribution`](../../tests/revision-aware-harness-attribution.test.ts), [`-lock-race`](../../tests/revision-aware-lock-race.test.ts), [`-push-status`](../../tests/revision-aware-push-status.test.ts)
- Reproducers of the findings: [`scripts/revision-aware/repro-*.mjs`](../../scripts/revision-aware/)

Contents: [Runs](#runs-and-environment) · [Release gates](#release-gates) ·
[Profiles](#matched-phase-1-profiles) · [Replay open](#replay-open-on-journal-only-refs-7-workload) ·
[Phase 2 vs Phase 3](#phase-2-local-first-vs-phase-3-remote-confirmed) ·
[Coordination workload](#coordination-workload-1416-writers) ·
[Findings](#findings) · [Regression suites](#regression-suites) ·
[Reproducing](#reproducing) · [Gaps](#gaps-and-limitations) · [Live refs](#live-refs-left-for-inspection)

## Runs and environment

| | Local (hermetic) | Live GitHub |
| --- | --- | --- |
| Run ID, original (production `023844b`) | `20261128T2035Z` (all sections); `20261128T2156Z` (tasks with the live plan) | `20261128T2102Z` (gates, tasks, p1); `20261128T2133Z` (p2, p3, p4) |
| Run ID, review rerun (production `bce4768`, harness `33da9f7`/`67272ab`) | `20261128T2259Z`: gates, all tasks scenarios, replay p1–p3, lock stress, task-recovery check | `20261128T2314Z`: gates, shared-cache tasks (4 and 16 writers), replay p1–p3 |
| Remote | temporary bare repository over `file://` | private `teabone113/gitdb_store` over HTTPS |
| Fixtures | #3 commit plan seeded locally | the exact #3 fixture commits (p1 `cb5b31ed4bce`, as #7 and #20 reused them), verified (commit count, manifest sequence, synthetic author) before use |
| Refs | `ra/<section>/<name>` | fresh `gitdb-revision-aware/<runId>/<section>/<name>` only (`20261128T2102Z`, `20261128T2133Z`, `20261128T2314Z`) |
| Sample plan | warm 20, cold 7, cached 20, refresh 20, writes 15/7/7, advance 5, burst 20, hot 200; 2 tasks per writer | warm 10, cold 5, cached 10, refresh 10, writes 7/5/3, advance 5, burst 10, hot 200, 5 s pacing per mode; 1 task per writer |

Both: Apple M1 Pro, 8 cores, 16 GiB, macOS Darwin 27.2.0, Node v22.12.0,
git 2.54.0 (Apple Git-157), PATH `git` (the `/usr/bin/git` xcrun shim, as in
#7 and the #20 PATH rows) for every store and mode. **Original runs:**
production code is the reviewed base
`023844b449d006cc2bbfdeb98ae984c13b526d5e`; those evidence files record
`productionCodeMatchesBase: true` (`src/`, `pnpm-lock.yaml`, `tsconfig.json`
unchanged) and ran from the uncommitted harness on that base
(`environment.gitHead` is the base). **Reruns:** committed harness
`33da9f7a` (runner) and `67272abc` (task-recovery check, lock stress),
production `bce47680d1c7` (recorded as `environment.productionRevision`,
with `productionCodeMatchesBase: false`). `summarize.mjs` recomputes every
summary from the raw reports; regenerating the original evidence with the
revised summary code reproduces the original tables exactly (the new
counters show 0 there).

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
| **Rerun on `bce4768`** | | `20261128T2259Z`: **8/8, 95/95** | `20261128T2314Z`: **8/8, 95/95** |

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

## Replay open on journal-only refs (#7 workload)

#7's replay open hid `readVisibleSnapshot` through a store proxy to force
journal replay. Phase 3 reads the visible snapshot from its pinned tree, not
through that method, so the same interception would not have been
comparable. The rerun uses **matched journal-only inputs on both sides**:

- **Fixture**: p1–p3 written with the #3 commit plan (same rows, statements
  and one commit per mutation) under a policy that never persists a visible
  snapshot (as #23). Every commit of the history is verified to contain only
  `manifest.json` and `log/*.json`, with as many segments as the profile has
  commits. Fixture commits are recorded in the evidence and RESULTS.md. They
  are new commits, not the #3 fixture commits, because those contain
  snapshots.
- **Refs**: a fresh ref per mode at the same commit (live:
  `gitdb-revision-aware/20261128T2314Z/replay/<profile>/<mode>`, with the
  exact-target, private, create-only and read-back guards).
- **Method (#7)**: the reader cache is primed once, then each sample is a new
  store, `GitDb.open` and `COUNT(*)`, with the #7 open policy
  (`everyMutation`). Modes are rotated per sample. Phase 3 also opens
  cache-only after each pair. No store method is intercepted.
- **Audit (6 checks per profile, all passed on both targets)**: every Phase 3
  sample opened the fixture commit; both sides hold the same rows (sha256 of
  `SELECT * FROM items ORDER BY id`); no open changed its ref (still the
  fixture commit, live through both `ls-remote` and REST); Phase 3 reported
  `kind: "full"`, `source: "journal"`, `replayedMutations` = all segments,
  and no checkpoint; warm opens ran exactly one fetch and no push;
  cache-only opens ran no network process.

Median / p95 (n), ms, open + `COUNT(*)`; network = Git network processes
(median); local = other Git processes:

| Target | Profile (segments) | Phase 1 `sync` | Phase 3 `remoteAuthoritative` | Δ Phase 3 − Phase 1 | Phase 3 cache-only (0 network) | Network ops (both) | Local Git (sync / Phase 3) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| local | p1 (10) | 174.9 / 247.6 (11) | 285.2 / 309.6 (11) | +110 | 191.1 / 201.7 (11) | 1 fetch | 7 / 13 |
| local | p2 (100, 10,000 rows) | 822.4 / 887.6 (11) | 935.0 / 990.3 (11) | +113 | 845.5 / 972.2 (11) | 1 fetch | 7 / 13 |
| local | p3 (1,000) | 283.8 / 306.4 (7) | 397.8 / 411.8 (7) | +114 | 305.8 / 322.9 (7) | 1 fetch | 7 / 13 |
| live | p1 (10) | 941.4 / 1,079.9 (5) | 1,089.7 / 1,253.1 (5) | +148 | 193.4 / 199.8 (5) | 1 fetch (~800 ms) | 7 / 13 |
| live | p2 (100, 10,000 rows) | 1,560.8 / 1,634.4 (5) | 1,717.5 / 1,765.6 (5) | +157 | 844.3 / 849.9 (5) | 1 fetch (~790 ms) | 7 / 13 |
| live | p3 (1,000) | 1,018.5 / 1,169.5 (3) | 1,119.8 / 1,431.2 (3) | +101 | 291.2 / 299.7 (3) | 1 fetch (~765 ms) | 7 / 13 |

- **Replay itself costs the same in both phases.** Phase 3's overhead is a
  constant of about 110 ms locally (100–160 ms live), whether the journal has
  10 or 1,000 segments. It comes from 6 more local Git processes per open:
  3 `rev-parse`, 2 `for-each-ref` and 1 `update-ref` for the confirmed-revision
  and pending-attempt bookkeeping, at about 18 ms each with the PATH shim.
  Journal retrieval is one batched `cat-file` pair on both sides (#23).
- **A Phase 3 cache-only open needs no network** and costs about the same
  as a local Phase 1 open (191 vs 175 ms at p1). Live it removes the
  ~0.8 s fetch (193 vs 941 ms at p1).
- **Historical #7 replay** (live native Phase 1, production `5530273`,
  hidden snapshot, before the #23 batching), for reference only, not paired:
  p1 1,025 / 1,105 (n=3), p2 3,028 / 3,064 (n=3), p3 15,885 (n=1). Today's
  Phase 1 `sync` on journal-only refs is 941 / 1,561 / 1,019 ms. The p3 gap
  is the #23 batching (one `cat-file` per segment before). These figures
  differ in fixture commits and interception, so they are not a measure of
  Phase 3.
- Bytes were not measured (transfer diagnostics off, as in the profiles).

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

### Review rerun on `bce4768` (shared caches, the lock-race scenarios)

| Target, scenario | Run | Attempts | Verified writes | Conflict rate | Lock-race `GitDbStorageError` | 60 s lock timeout (`NativeGitModeConflictError`, nothing published) | Pending refusals of cycle refreshes | Indeterminate | Audit |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| local, 4 writers | original `2035Z` | 57 | 16 | 70.2 % | **1** | 0 | 5 / 26 | 0 | 8/8 one claim |
| local, 4 writers | rerun `2259Z` | 57 | 16 | 71.9 % | **0** | 0 | 4 / 24 | 0 | 8/8 |
| local, 16 writers | original `2035Z` | 320 | 64 | 79.4 % | **2** | 0 | 54 / 136 | 0 | 32/32 |
| local, 16 writers | rerun `2259Z` | 332 | 64 | 80.4 % | **0** | 1 (waited 61.4 s) | 40 / 121 | 0 | 32/32 |
| live, 4 writers | original `2102Z` | 16 | 8 | 50.0 % | 0 | 0 | 1 / 13 | 0 | 4/4 |
| live, 4 writers | rerun `2314Z` | 18 | 8 | 55.6 % | 0 | 0 | 1 / 13 | 0 | 4/4 |
| live, 16 writers | original `2102Z` | 94 | 32 | 56.4 % | **1** | 8 | 34 / 91 | 0 | 16/16 |
| live, 16 writers | rerun `2314Z` | 97 | 32 | 57.7 % | **0** | 9 (waited 61.1–64.1 s each) | 52 / 109 | 0 | 16/16 |

The rerun of all eight local scenarios (`20261128T2259Z`, 2 tasks per
writer) is healthy everywhere, with 0 indeterminate outcomes, 0 lock-race
failures and one callback per attempt. It ran on a busier machine than the
original: for example, 16 writers on one ref with separate caches gave 0.23
vs 0.31 verified writes/s, with a successful-write median of 4.29 vs 3.13 s.
The fix adds no network or Git process to an uncontended publication: the
lock is one `update-ref --stdin` as before. Compare runs only within a run.
Live p95 conflict detection on the shared cache was 49.1 s at 16 writers
(original 61.6 s). Three helper resolutions of another process's attempt
also hit the 60 s lock wait. They were reported and never attributed.

### Outcome attribution audit

`task-worker.mjs` used to call `resolvePendingPublication()` without an
attempt ID after both an uncertain write and a `GitDbPublicationPendingError`,
and counted any committed outcome as its own claim or completion. A pending
error means the call published nothing because *some* attempt was pending,
on a shared cache usually another process's. Each attempt record also
carried a constant `callbacks: 1`.

The fix (`ra-recovery.mjs`):

- An uncertain write of the worker's own is resolved by its own attempt ID.
  The ID comes from the cache's pending attempt only if that attempt carries
  exactly the worker's candidate; otherwise it comes from the candidate's
  `GitDB-Attempt:` trailer. The write is attributed only when the terminal
  outcome names that attempt and candidate. Non-terminal results are observed
  at most 5 times, never retried (`retry` is never passed), and are reported
  as unresolved.
- A pending refusal helps resolve the named attempt, but is attributed only
  if that attempt is one of the worker's own earlier unresolved ones.
- Each attempt records the callbacks it actually counted. Summaries report
  pending refusals, own indeterminate writes (resolved committed or
  unresolved) and confirmed completions separately from confirmed
  throughput.

Coverage: 7 focused tests with fake stores
(`tests/revision-aware-harness-attribution.test.ts`) and an end-to-end check
with real worker processes (`check-task-recovery.mjs`, evidence
`20261128T2259Z-local-task-recovery.json`, 10/10). In that check, (A) a lost
acknowledgement of the worker's own push is one indeterminate write,
resolved committed by its own attempt ID (equal to the candidate's trailer)
with no push retried, and counted outside confirmed writes. (B) A worker
refused while another process's recorded attempt was pending never counts
that attempt. Both committed states are healthy.

**The recorded samples were unaffected.** In every original task evidence
file (`2035Z`, `2102Z`, `2156Z`), no write attempt had an `indeterminate` or
`pending` outcome (0 of 2,466 attempts), so the attribution branch never
ran. Every `resolvePendingPublication()` call followed a refused *refresh*
(5+54, 1+34, 1+28), and its result was logged but never used for `holding`
or `report.indeterminate`. Those results include 5, 5 and 1 `committed`
outcomes of other processes' attempts, which the old code did not count
either. The per-attempt `callbacks: 1` was a constant, but each worker's
real callback counter equals its attempt count in every scenario. GitDB
never runs a callback twice, so that means exactly one callback per attempt.
Summaries now compute callbacks from those real counters. Regenerating
RESULTS.md from the original evidence with the new code reproduces every
original number.

## Findings

No finding violates a Phase 3 safety guarantee in the recorded runs. Every
committed state audited healthy, no write was lost, duplicated or applied
twice, and every failure below published nothing and left the handle and
cache coherent. The review found one classification gap that could
misreport a lost acknowledgement (finding 4b, fixed).

1. **Fixed: untyped `GitDbStorageError` under shared-cache contention
   (absent-ref lock race).** A sync or remote-authoritative publication locks
   the cache's local-first ref `refs/gitdb/local/<remote>/heads/<branch>`.
   That ref is absent unless local-first work exists, and the lock is a
   prepared `git update-ref --stdin` transaction. When several processes
   lock that absent loose ref at once, an aborting locker can remove the
   empty parent directories while another creates its lock file. Git then
   fails with `Unable to create '<cache>/<ref>.lock': No such file or
   directory` or `unable to create directory for <cache>/<ref>`. The lock was
   never held and nothing changed. Originally seen in 1/57 and 2/320 local
   and 1/94 live shared-cache attempts.

   **Fix (`84aaf84`, `lockRefAt`):** for exactly those two messages, for
   exactly the locked ref, and only when it is expected absent, the lock is
   prepared again, at most 8 times, with a short randomized pause. All
   attempts share **one bounded wait** (500 ms sync, 60 s
   remoteAuthoritative): each prepare gets the remaining time as
   `core.filesRefLockTimeout`. Each retry verifies the same expected value,
   so a ref that appears meanwhile (a local-first commit) is the typed
   `NativeGitModeConflictError`. Other Git failures, a persistent race,
   pushes and callbacks are never retried. A persistent race fails closed
   with `GitDbStorageError` ("…persisted after N attempt(s)…"). The Phase 2
   boundary and the modes are unchanged.

   **Coverage:** `tests/revision-aware-lock-race.test.ts` uses the public API
   with a deterministic `gitBinary` wrapper that answers the first N lock
   transactions with Git's exact message for that ref. It was red on the old
   code (6/7) and is green on the fix (7/7):
   - one transient failure (either message), then a real prepared lock and a
     confirmed write with one push;
   - two failures, then the remote's typed `GitDbRevisionConflictError`
     (one push, handle unchanged), then refresh, re-read and an explicit new
     claim;
   - a persistent race fails closed after at most 8 attempts, well within
     the wait, with no push, and the handle stays usable;
   - an unrecognized failure is not retried (1 attempt);
   - a local-first ref appearing during the race is the mode conflict;
   - sync re-acquires within its 500 ms.

   **Probabilistic rerun against the fixed path**
   (`stress-boundary-lock.mjs`, evidence
   `20261128T2259Z-local-lock-stress.json`): 3 runs of 300 calls through the
   production `lockRefAt` (30 concurrent × 10 rounds, 60 s wait) interleaved
   with 3 runs of the raw-Git reproducer. Raw Git still races, with
   **79/900** lock failures (26, 23, 30; the original measurement was
   34/300). `lockRefAt` locked **900/900**. Git emitted 67 race messages
   along the way, all recognized and re-acquired; median 457–473 ms, p95
   1.0–1.1 s per lock. On the public API, shared-cache task runs had **0**
   lock-race failures (see the [rerun table](#review-rerun-on-bce4768-shared-caches-the-lock-race-scenarios)).
   The low-level Git race itself remains and is handled, not removed.
2. **Kept as documented behaviour: refresh is refused with
   `GitDbPublicationPendingError` while another process publishes through
   the same cache.** The pending record is per cache authority, and
   `refresh()` does not wait for the same-cache publication lock, so a
   refresh that overlaps another handle's in-flight push installs nothing
   and names that attempt. Resolving by that attempt ID waits for the
   publisher and returns its outcome, and a later refresh succeeds. The
   counts are in the rerun table: 4/24 and 40/121 local, 1/13 and 52/109
   live. No guarantee is violated: nothing is installed or published by the
   refused call, and the outcome belongs to the other publisher (now
   enforced in the harness too). It is surprising for a healthy in-flight
   publication, so it is worth a follow-up issue. Reproducer:
   `repro-shared-cache-refresh-pending.mjs`.
3. **Kept as documented behaviour: same-cache lock timeout at 16 writers.**
   Publications through one cache take turns on the lock and give up after
   the documented 60 s. The re-acquisition of finding 1 spends from that
   same wait and does not extend it; the observed failures waited 61.1–64.1 s
   including process overhead. Live with 16 queued writers: 8/94
   (original) and 9/97 (rerun) failed with `NativeGitModeConflictError`,
   with nothing published. Locally 1/332 in the rerun (the busier machine),
   0 originally. A shared cache is a poor fit for more than about 10
   concurrent writers per ref at GitHub latency.
4. **`[remote rejected] (failed)` is an explicit per-ref refusal; `[remote
   failure]` is not (fixed).** `git push --porcelain` flags both with `!`:
   - **(a) `[remote rejected] (<reason>)`** is printed only when the
     remote's report-status says `ng <ref> <reason>` for that ref, an
     explicit refusal of that ref. GitHub's `(failed)` is such a reason. The
     4 original live occurrences were then retried explicitly as new
     transactions from the *same* base lease and were confirmed. That is
     possible only if the refused push had not moved the ref, and each
     completion is committed exactly once. **Classification unchanged:
     definite** `GitDbPublicationRejectedError`. None occurred in the rerun.
   - **(b) `[remote failure] (remote failed to report status)`** is printed
     when the remote accepted the commands and the pack (`unpack ok`) but no
     per-ref status arrived. A hermetic probe shows the remote **did update
     the ref** in that case. The probe is a fake `receive-pack` that runs the
     real one and drops only the per-ref report lines
     (`tests/support/report-status-proxy.mjs`). `pushWithLease` treated every
     `!` as definite, so Phase 3 settled such an attempt as not committed and
     reported `GitDbPublicationRejectedError` for a write that had landed.
     **Fix (`bce4768`):** only `[rejected]` (refused client-side before the
     update was sent) and `[remote rejected]` stay definite. Any other `!`
     status is `NativeGitPublicationUncertainError`, as a missing status line
     already was, so the attempt stays pending and resolves `committed` by
     its attempt ID. This applies to all native modes; the REST stores are
     unaffected.
   - Lost connections before any report, a receive-pack killed after the
     ref was committed (via a `reference-transaction` hook), or one aborted
     in `prepared`, print **no** status line. These were and remain
     uncertain.
   - Regression tests: `tests/revision-aware-push-status.test.ts`, red 2/3
     before the fix. They cover a dropped per-ref report (uncertain, then
     resolved committed), an `ng` rewritten to `failed` (definite, nothing
     pending, ref unchanged) and the same two cases through Phase 1 `sync`.
   - **Limits:** the classification trusts the remote's report-status, as
     Git does. A server that reports `ng` and still applies the update would
     be misreported, and no client can detect that. GitHub's internal
     meaning of `failed` is not documented; the evidence for it is the
     protocol semantics and the 4 observed cases.
5. **Pre-existing test flake** (not Phase 3): `local-encrypted-store.test.ts`
   "does not expose table or row text in checkpoint files" asserts that
   random base64url ciphertext does not contain the substring `Lin`. It failed
   once in the first full run on the base and passed 6/6 reruns.

## Regression suites

Final tree (this commit; production `bce4768`), Apple M1 Pro, macOS
Darwin 27.2.0, Node v22.12.0, git 2.54.0:

| Gate | Command | Result |
| --- | --- | --- |
| Lint and type check | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm check` | pass (biome 194 files; `tsc --noEmit`) |
| Build | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm build` | pass |
| Complete suite | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm test` | **59 files, 669 tests, all passed** (original #13 tree: 56 files, 652; base: 55 files, 645) |
| Same suite, per test | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm exec vitest run --reporter=json` | 669/669, [per-test evidence](../../evidence/revision-aware/tests/final.json) |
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

New in the review follow-up (17 tests):
`revision-aware-lock-race` (7, the absent-ref lock race through the public
API, finding 1), `revision-aware-push-status` (3, report-status
classification over a fake `receive-pack`, finding 4) and
`revision-aware-harness-attribution` (7, outcome attribution of the task
workload). `native-git-local-first` passes the lock wait explicitly to the
changed `lockRefAt` signature (`timeoutMs: 0`, as before: no wait).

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

# Review reruns (production bce4768)
node scripts/revision-aware/run-revision-aware.mjs --target local \
  --sections gates,tasks,replay --profiles p1-small,p2-rows,p3-history --run-id 20261128T2259Z
GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store GITDB_RA_TASKS_PER_WRITER=1 \
  node scripts/revision-aware/run-revision-aware.mjs --target github --sections gates,tasks,replay \
  --profiles p1-small,p2-rows,p3-history --scenarios sameRef-shared-w4,sameRef-shared-w16 \
  --writers 4,16 --run-id 20261128T2314Z
node scripts/revision-aware/check-task-recovery.mjs --out evidence/revision-aware/<runId>-local-task-recovery.json
node scripts/revision-aware/stress-boundary-lock.mjs   # fixed path; exits non-zero unless 300/300 locked

# Findings
node scripts/revision-aware/repro-absent-ref-lock-race.mjs   # raw Git: the race itself still occurs
node scripts/revision-aware/repro-shared-cache-refresh-pending.mjs
```

Options: `--sections gates,tasks,profiles,replay`, `--profiles`, `--writers 1,4,16`,
`--scenarios <key,...>`,
`--git-binary default|exec-path`, `--out`. Sample plan variables:
`GITDB_RA_WARM`, `_COLD`, `_REFRESH`, `_HOT`, `_HOT_WARMUP`,
`_WRITES_{1,10,100}`, `_ADVANCE`, `_BURST`, `_PROBE_COLD`, `_PROBE_WARM`,
`_REPLAY` (local 11, live 5), `_REPLAY_LONG` (p3; local 7, live 3),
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
- **Replay open** is measured on new journal-only fixture commits (same #3
  plan), not on the #3 fixture commits #7 used, because those contain
  snapshots. So the #7 figures are historical context, not a paired
  baseline. Live replay has 5 samples (p3: 3).
- **Rerun scope:** after the fixes, the gates (local and live), all local
  task scenarios, the live shared-cache task scenarios, replay, the lock
  stress and the attribution check were rerun. The matched profiles and the
  live separate-cache and independent-ref task scenarios were **not** rerun.
  Their code path changed only by the lock acquisition (the same single
  `update-ref --stdin` when uncontended) and the push-status
  classification, which only changes the `!` statuses other than
  `[rejected]`/`[remote rejected]`; neither occurred in those runs.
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
  (0 in 2,466 original and 0 in 1,448 rerun coordination write attempts (1,333 local, 115 live), and
  every profile write). The restart-safe path was exercised by the injected
  kill (gates), the injected lost acknowledgement (`check-task-recovery.mjs`)
  and the dropped report-status (push-status tests) only, never on GitHub.
- **The absent-ref Git race is handled, not removed.** A race that persisted
  for 8 attempts would still fail closed with `GitDbStorageError`. That never
  happened in 900 stress calls (each lock needed at most a few
  re-acquisitions). Local-first commits (`core.filesRefLockTimeout=0`, no
  wait) are outside this fix: they never wait for the lock by design, and a
  racing locker there is reported as before.
- **Browser adapters** run in Node's fetch/WebCrypto in the suites (as in #20).

## Live refs left for inspection

All in private `teabone113/gitdb_store`, synthetic data only (the #3
fixture author `gitdb-baseline`, harness identity
`gitdb-revision-aware@example.invalid`), 50 refs originally plus 17 in the
review rerun, none deleted or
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
- Review rerun `20261128T2314Z`, 17 refs: `seed/tasks` (the p1 fixture and
  32 tasks, tip `c3f7cee03038`); `gates/{exact,contention-separate,contention-shared,unknown,newer,cached,init,recovery}`;
  `tasks/sameRef-shared-w4/0` and `tasks/sameRef-shared-w16/0`; and
  `replay/{p1-small,p2-rows,p3-history}/{sync,remoteAuthoritative}`, which
  hold the journal-only fixtures `a1733478c826`, `4f916121c2d4` and
  `8b02659a4f2f` and were left unchanged by every open.

Delete with `git push https://github.com/teabone113/gitdb_store.git
:refs/heads/<ref>` once no longer needed.
