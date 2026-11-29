# Live GitHub atomic publication and factory benchmarks: harness

This is the harness for the Phase 4 GitHub atomic follow-up. It lets the
existing benchmarks run against the private test repository
`teabone113/gitdb_store`:

- [`bench-group-publication.mjs`](../../scripts/multi-ref/bench-group-publication.mjs)
  (#31): 2-, 5- and 10-ref atomic publication against matched single-ref and
  sequential controls;
- [`bench-factory.mjs`](../../scripts/multi-ref/bench-factory.mjs) (#33):
  the 1/4/16-worker factory workload.

Both benchmarks share their target and safety plumbing in
[`live-target.mjs`](../../scripts/multi-ref/live-target.mjs).

The GitHub target opts in to the production publisher with the benchmark's
own custom-ref namespace. Admission runs before credentials are read. A
refusal records `status: "blocked"` and exits 2 with no network operations.

## Targets

| `--target` | Remote | What runs |
| --- | --- | --- |
| `local` (default) | A temporary reftable bare remote per run (file://) | The historical hermetic benchmark. Its workload, fixture, timers and existing output fields are unchanged |
| `rehearsal` | A temporary reftable bare remote (file://) with a default branch and 20 unrelated refs | The full live pipeline below, with no credential and no REST |
| `github` | `https://github.com/teabone113/gitdb_store.git` only | The full live pipeline |

Compared with `local`, the live-shaped targets (`rehearsal`, `github`) have
these differences. Each one is recorded in the evidence.

- Refs are created under `refs/gitdb-bench-live/<run id>/publication/` or
  `.../factory/w<n>/{tasks,runs}/`.
- Publication refs are created by GitDB's conditional initialization (a
  create-only lease, `--force-with-lease=<ref>:`). In `local` they are created
  by `update-ref` to the default-branch commit.
- The local run's "200 untouched refs" become the remote's own refs outside
  the namespace, which the final check verifies are unchanged.
- The factory uses one sub-namespace per worker count on one remote. In
  `local` it uses one remote per worker count.
- Remote object growth (`remoteKiB`, `remoteGrowthKiB`) is `null`, because
  nobody has access to GitHub's object storage.

## Live pipeline (`rehearsal`, `github`)

1. **Arguments.** For `github`, all of these are required:
   `GITDB_BASELINE_OWNER=teabone113`, `GITDB_BASELINE_REPO=gitdb_store`,
   `--run-id <id>` (one ref component) and `--max-live-refs <n>`. The run
   refuses if it would create more refs than `--max-live-refs` allows. Every
   ref it will create is computed up front, and each one must lie inside the
   run namespace.
2. **Gate.** `NativeGitGroupPublisher.admit` runs for two refs of the run
   namespace and its opt-in. It is local only: a logging Git wrapper
   counts 0 network operations and 0 pushes. If the gate refuses, the run
   stops and nothing is read or written.
3. **Credential** (`github` only). The token comes from `GITDB_GITHUB_TOKEN`
   or from `gh auth token`, and is held in the process. Git receives it only
   through the environment-reading credential helper in
   `scripts/compare/native-env.mjs`, which is the existing pattern. It never
   appears in a URL, a process argument or the evidence. Evidence is scanned
   with `assertNoSecrets` before it is written.
4. **Preflight.** For `github`, REST must report the identity as exactly
   `teabone113/gitdb_store` with `private: true`. The namespace
   `refs/gitdb-bench-live/<run id>/` must be empty through `ls-remote` (and
   also through REST `matching-refs` for `github`). Every remote ref outside
   the namespace is snapshotted, including the default branch.
   `--preflight-only` stops here and writes nothing to the remote.
5. **Benchmark.** Only refs in the namespace are named. They are created
   create-only and then advanced only by leased GitDB writes or atomic
   groups. Nothing is deleted or forced. No cleanup is needed, because the
   refs are disposable synthetic fixtures.
6. **Final check.** Identity and privacy are checked again (`github`). Every
   ref outside the namespace must be unchanged. The namespace must hold exactly
   the planned refs. `ls-remote` and REST must agree (`github`). Any failure sets
   `status: "auditFailed"` and exit code 1.

## GitHub opt-in

The harness supplies `githubAtomicRefPrefix` to the native stores and to
group recovery on GitHub. The value is the benchmark's per-run custom
namespace. The local and rehearsal targets use the local publisher.

## Audit coverage

| Benchmark | Measured per sample/run | Audited (fails the run) |
| --- | --- | --- |
| Publication: N ∈ {1, 2, 5, 10} | Group versus matched single-ref (N = 1) or sequential N-push control, alternating order. Measures publication ms, total ms, admit ms, Git processes, network operations, pushes and transactions (1 versus N), plus `packBytes` (reconstructed thin pack: one per group, one per control push), and `remoteKiB` in `local` only. Median and p95 per metric; every raw sample is kept, including the group transaction id | Each group's transaction id is on exactly its N participant refs (no split refs). Each group ref gained exactly the group commits it joined. No control ref carries a group id. No pending group record and no leftover candidate ref in the group cache. Final check (live) |
| Factory: workers ∈ {1, 4, 16} | Latency of confirmed transitions, claims, steps, completions, conflicts and refreshes (median/p95). Also confirmed transitions per second, conflicts, explicit retries (refresh then re-evaluation), abandoned claims, unknown outcomes, pushes and other network operations, Git processes and group transactions. Every attempt is kept per worker | Every task is `done` exactly once, with one lease and one owner. Six events per task. One completed run per task, by the lease holder, with six steps (no orphaned run). No merge. Every transaction id is on exactly one task ref and one run ref (no split refs). `6 × tasks` group commits. No pending group record in any worker cache. No worker failure. Final check (live) |

Wire bytes are not measured. File:// has no wire counter, and counting live
HTTPS bytes would require packet or curl tracing, which risks capturing
authorization material. `packBytes` is the closest local proxy: it rebuilds
the thin pack each push would send, but it excludes protocol framing,
negotiation and HTTP overhead. Network operations are counted from GitDB's
`gitBinary` invocations (`fetch`, `push` and `ls-remote`). Git's internal
`git-remote-https` helper processes are not logged separately.

If a factory push has an uncertain result, the harness asks durable group
recovery to classify it from remote history. A committed group is counted
once after refreshing both handles. An excluded group is counted as a
conflict and the worker explicitly refreshes and re-evaluates its claim.
An unresolved outcome stops the worker, fails the audit, and retains the
cache. The console identifies the pending transaction and its cache path
for explicit recovery. The default recovery only observes. With
`--retry-unchanged-once`, the harness explicitly requests one retry of the
recorded group after recovery reports every ref at its expected revision.
Recovery rechecks those leases before sending and never reruns the
transaction callback. The harness records recovery latency and exact retry
requests separately.

## Commands

Build first: `corepack pnpm build`.

```sh
# Hermetic (unchanged defaults; historical sample sizes are in VERIFICATION.md)
node scripts/multi-ref/bench-group-publication.mjs --refs 1,2,5,10 --samples 21 --warmup 3
node scripts/multi-ref/bench-factory.mjs --workers 1,4,16 --tasks 16

# Rehearsal of the live pipeline against a local reftable remote
node scripts/multi-ref/bench-group-publication.mjs --target rehearsal --run-id <id> \
  --refs 1,2,5,10 --samples 5 --warmup 1 --max-live-refs 20
node scripts/multi-ref/bench-factory.mjs --target rehearsal --run-id <id> \
  --workers 1,4,16 --tasks 4 --max-live-refs 33

# Live, read-only preflight (no remote writes)
GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
  node scripts/multi-ref/bench-group-publication.mjs --target github --run-id <fresh id> \
    --max-live-refs 20 --preflight-only

# Live runs with explicit per-run ref budgets
GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
  node scripts/multi-ref/bench-group-publication.mjs --target github --run-id <fresh id> \
    --refs 1,2,5,10 --samples 5 --warmup 1 --max-live-refs 20
GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
  node scripts/multi-ref/bench-factory.mjs --target github --run-id <fresh id> \
    --workers 1,4,16 --tasks <t> --max-live-refs <3t + 21>
```

Use a different run id for each live invocation. The namespace is per run
id, and a used namespace is refused.

Live ref budget:

- Publication creates `2 × max(--refs)` refs: 20 for `1,2,5,10`.
- The factory creates `Σ(tasks + workers)` refs: 69 for 16 tasks, 33 for
  4 tasks.

Evidence is written to `--out` (default `evidence/multi-ref/`):

- `<stamp>-local-<bench>.json` for `local`;
- `<run id>-<target>-<bench>.json` for `rehearsal` and `github`.

Every file carries the exact command, the revision, whether the worktree was
dirty, the environment, the gate result, the preflight, the final check and
every raw sample.

## Harness verification (this change)

The harness was verified locally only, with modest samples. The large
historical samples were not rerun. The runs used base `6f33cf2` plus the
uncommitted harness changes, with no `src` change, on Apple Git 2.54.0,
Node 22.12.0 and an M1 Pro. The commands are those in
`evidence/multi-ref/github-atomic-harness/*.json`.

These are harness checks, not performance claims. Five samples on a machine
that was also running other work are noisy: the 1-ref single control is
867 ms here against 618.6 ms in the 21-sample historical run.

Publication: 5 samples after 1 warm-up. Times are median / p95 publication
ms. Network operations are per sample.

| N | local group | local control | rehearsal group | rehearsal control | network (group / control) | `packBytes` median (group / control) |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 1259 / 1351 | 867 / 878 | 1619 / 2128 | 1145 / 1299 | 1 / 1 | 1223 / 1198 |
| 2 | 1483 / 1722 | 1742 / 2474 | 1576 / 1768 | 1907 / 2344 | 1 / 2 | 2318 / 2394 |
| 5 | 2381 / 3502 | 4924 / 5614 | 2087 / 2407 | 4203 / 4887 | 1 / 5 | 4706 / 5999 |
| 10 | 4421 / 5250 | 12927 / 13492 | 4729 / 5125 | 12430 / 13159 | 1 / 10 | 13617 / 12033 |

Both publication audits were healthy: no split group, no pending record and
no leftover candidate. The rehearsal final check was healthy too: 20 planned
refs and 21 outside refs, none of them changed.

Factory: 4 tasks, 24 confirmed transitions per worker count. Latency is the
median / p95 of confirmed transitions in ms.

| Workers | local | rehearsal | per second (local / rehearsal) | conflicts = explicit retries = abandoned claims | pushes | group transactions |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 4025 / 4649 | 4276 / 4580 | 0.24 / 0.23 | 0 | 24 | 24 |
| 4 | 5379 / 5566 | 5182 / 5482 | 0.44 / 0.44 | 12 | 36 | 24 |
| 16 | 8145 / 9049 | 10431 / 12785 | 0.31 / 0.25 | 60 | 84 | 24 |

All six factory audits were healthy: 0 unknown outcomes, 0 failures,
0 pending records, 0 misplaced transactions and 0 merges. The rehearsal
final check was healthy: 33 planned refs, none outside the namespace
changed.

GitHub gate check: `--target github` for both benchmarks, with 20 and 69
planned refs. Both returned `status: "blocked"` (`provider`) and exit 2, with
0 network operations, 0 pushes, no credential read and no REST call.
(That gate check predates the opt-in wiring in `9d4c1fb`/`b334a51`. On
`b334a51`, the gate certifies the run namespace. See below.)

## Live GitHub results (`b334a51`, 2026-11-29 UTC)

Raw files are in
[`evidence/multi-ref/github-atomic-live/`](../../evidence/multi-ref/github-atomic-live/).
For each run there is the JSON evidence, the console log, the exact command
(`*.command.txt`), and the start/end timestamps with load averages
(`*.env.txt`).

**Provenance.**

- **Code.** Revision `b334a51` (clean `src`, built with `corepack pnpm build`).
  The factory JSON records `worktreeDirty: true` only because the publication
  run's evidence files were untracked at that point.
- **Environment.** Apple M1 Pro (8 cores, 16 GB), Node 22.12.0, Apple Git
  2.54.0, HTTPS to `https://github.com/teabone113/gitdb_store.git`. The
  credential came from `gh auth token`, was held in the process, and every
  evidence file was scanned for it.
- **Machine load.** The machine was shared with other work and heavily
  loaded. Load averages were 86/121/172 at the start of the publication run,
  8/56/117 at its end, 35/58/116 at the start of the factory run and 80/63/74
  at its end.
- **Sample size.** The sample is small. Publication used 3 measured samples
  per side after 1 warm-up, so its "p95" is the maximum of 3. The factory ran
  once per worker count, with 4 tasks.
- **Bytes.** `packBytes` is the reconstructed thin pack. It is not wire bytes:
  live HTTPS bytes were not measured.
- **Comparability.** Live numbers include GitHub round trips and are not
  comparable with the hermetic tables.
- **Run order.** The runs were sequential, so each outside-ref audit saw only
  its own writes. The publication run created 20 refs and the factory run 33,
  which uses the whole authorized budget of 53. No ref was deleted or forced,
  and no setting was read or changed.

### Group publication: run `20261130t0915z-ghpub`

The run id was stamped with local time (UTC+11). The run itself took place
22:13–22:22 UTC.

```sh
GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
  node scripts/multi-ref/bench-group-publication.mjs --target github --run-id 20261130t0915z-ghpub \
    --refs 1,2,5,10 --samples 3 --warmup 1 --max-live-refs 20 --out evidence/multi-ref/github-atomic-live
```

The run reported `status: "completed"` and exited 0.

| Check | Result |
| --- | --- |
| Gate | Certified for `refs/gitdb-bench-live/20261130t0915z-ghpub/publication/`, with 0 network operations and 0 pushes |
| Preflight | `teabone113/gitdb_store` is `private: true`. The namespace was empty and 114 refs were outside it |
| Audit | Healthy: 16 group transactions, each on exactly its N refs. 0 control refs carry a group id, 0 group records are pending and 0 candidate refs were left over |
| Final check | Healthy: still private, 20 refs created, 0 missing, 0 unexpected, 0 of the 114 outside refs changed, and `ls-remote` agreed with REST |

Publication times are in ms: median / p95 (p95 = max of 3).

| N | Group publication | Control publication | Group total | Control total | Network ops: group / control | Pushes: group / control | Git processes: group / control | `packBytes` median: group / control |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 3,692.9 / 4,021.7 | 2,592.3 / 2,919.5 (single) | 4,702.1 | 3,453.0 | 2 / 1 | 1 / 1 | 66 / 45 | 1,203 / 1,171 |
| 2 | 4,155.6 / 4,267.5 | 5,068.3 / 5,176.8 (sequential) | 5,212.1 | 6,419.5 | 2 / 2 | 1 / 2 | 95 / 90 | 2,312 / 2,358 |
| 5 | 4,196.9 / 4,272.2 | 11,686.1 / 11,845.6 | 5,184.7 | 14,315.7 | 2 / 5 | 1 / 5 | 182 / 225 | 4,530 / 5,908 |
| 10 | 5,513.1 / 5,848.0 | 23,936.4 / 24,625.4 | 7,019.0 | 29,991.5 | 2 / 10 | 1 / 10 | 327 / 450 | 12,131 / 11,899 |

- **Network operations.** A GitHub group makes 2 network operations: one
  fenced atomic push and one exact `ls-remote` read-back. No collision listing
  is needed, because publication groups create no refs. Admission took
  133–209 ms per group, with no network.
- **10-ref ≤ 2× target (#25/#31). Missed, narrowly.** The 10-ref group
  median is 2.13× the matched 1-ref single-ref median (p95/p95: 2.00×). It is
  1.49× the 1-ref *group* median. The fixed group overhead at N = 1 (read-back
  plus admission) is 1.42× the single push.
- **Group versus sequential.** The group is 1.22× faster at 2 refs, 2.78× at
  5 and 4.34× at 10.
- **Confidence.** Three samples on a loaded machine. The 2.13× ratio is within
  the noise of a rerun.

### Factory: run `20261129t2225z-ghfac` (22:22–22:38 UTC)

```sh
GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
  node scripts/multi-ref/bench-factory.mjs --target github --run-id 20261129t2225z-ghfac \
    --workers 1,4,16 --tasks 4 --max-live-refs 33 --out evidence/multi-ref/github-atomic-live
```

The run reported **`status: "auditFailed"` and exited 1**, because the
4-worker sub-run hit one unknown outcome (details below).

- **Gate.** Certified for the run's `factory/` namespace, with 0 network
  operations and 0 pushes.
- **Preflight.** The repository was private and the namespace empty. 134 refs
  were outside it: the earlier 114 plus the publication run's 20.
- **Final check.** Healthy: 33 refs created, 0 missing, 0 unexpected, 0 of
  the 134 outside refs changed, and `ls-remote` agreed with REST.

Latencies are in ms: median / p95.

| Workers | Confirmed transitions | Elapsed | Per second | Confirmed latency | Claim | Step | Completion | Conflicts = explicit retries = abandoned claims | Conflict latency | Refresh | Uncertain pushes resolved by recovery | Unknown | Pushes / other network ops | Git processes | Audit |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 24 / 24 | 139.9 s | 0.172 | 5,533 / 6,690 | 5,404 / 6,282 | 5,837 / 7,873 | 5,708 / 6,690 | 0 | — | — | 0 | 0 | 24 / 24 | 2,525 | **healthy** |
| 4 | 23 / 24 | 89.1 s | 0.258 | 6,930 / 7,841 | 7,392 / 7,841 | 6,887 / 8,031 | 6,929 / 7,157 (n = 3) | 10 | 8,863 / 21,322 | 2,308 / 2,701 | 6 calls: 5 `excluded`, 1 `unknown` (median 5,688 ms) | **1** | 34 / 54 | 4,254 | **failed** (unknown outcome) |
| 16 | 24 / 24 | 122.0 s | 0.197 | 11,252 / 17,158 | 14,122 / 17,945 | 10,809 / 17,158 | 7,438 / 14,128 | 60 | 17,082 / 27,209 | 3,668 / 4,504 | 24 calls: 24 `excluded`, 0 committed (median 12,536 ms) | 0 | 84 / 192 | 12,572 | **healthy** |

Healthy audits (1 and 16 workers) found:

- every task `done` exactly once, with one lease, one owner and six events;
- one completed run per task, with six steps;
- 24 group transactions, 0 misplaced and 0 merges;
- 0 pending records and 0 worker failures.

At 16 workers, GitHub refused 24 pushes on the server after the fence passed
(the expected lease races). All 24 came back as unknown outcomes. Recovery
then classified each one `excluded` from remote history, and the worker
refreshed and re-evaluated its claim. None was taken as a commit.

**The 4-worker unknown outcome.** Worker `w03` sent its final completion of
`t1`, the group `9476788548a802acdd6966cb3413cfde` over
`factory/w4/runs/w03` and `factory/w4/tasks/t1`.

- **The failure.** The fence passed and GitHub answered with exit 1 (`failed
  to push some refs`). Durable recovery (`resolveGroupPublication`, 2,141 ms)
  returned `unknown`, as specified: neither participant had moved, so no
  exclusion could be proven and a GitHub refusal is never taken as proof. The
  worker stopped and the audit failed closed.
- **No partial publication.** A later read-only check is in
  [`20261129t2225z-ghfac-unknown-group-verification.txt`](../../evidence/multi-ref/github-atomic-live/20261129t2225z-ghfac-unknown-group-verification.txt).
  It used `ls-remote` and REST `matching-refs`, which agree on all 8 `w4`
  refs, and a fresh fetch with a scan of the transaction trailers. **Neither
  ref carries the transaction.** Both tips still carry the previous group
  `d831f242…` together (`t1` at step 5, `w03:t1` running with 5 steps). The
  group applied to neither ref, and the harness audit agrees (23 group
  commits, 0 misplaced).
- **Cause not determined.** The other three workers were pushing to disjoint
  refs at the same moment. A concurrent-push or transient GitHub refusal is
  the leading hypothesis but is unverified, because only the summary line of
  Git's stderr is kept.
- **Not retried.** The worker cache holding the pending record was removed
  with the harness scratch directory, so the recorded group cannot be resent
  with `retry: true`. The whole 53-ref budget was also used. No fallback was
  attempted.
- **Valid results.** The 4-worker throughput and latency are reported only as
  partial (23/24). The 1- and 16-worker results are valid.

### Four-worker recovery rerun

Run `20261129224610-ghfac4` at `7b41942` used four tasks, four workers and
eight fresh synthetic refs. The runner opted into
`--retry-unchanged-once`. It completed **24/24** transitions in 64.5 s
(0.372/s), with median/p95 latency of 5,006/12,649 ms. Recovery excluded six
races and committed both groups for which the runner requested an exact
retry. In total the run made 38 pushes and 70 other network operations,
with 12 conflicts followed by explicit re-evaluation, zero unknown
outcomes at the end, zero pending groups and zero changed outside refs.
The [raw run](../../evidence/multi-ref/github-atomic-live/20261129224610-ghfac4-github-factory.json)
includes each recovery decision.

A separate [live lifecycle smoke run](../../evidence/multi-ref/github-atomic-live/20261129t224532z-lifecycle.json)
used two fresh refs and verified write-and-archive, restore and exact
deletion. Each used one atomic push. The namespace was empty at the end.

## Known limits

- Repository rulesets and branch protection are outside the verified custom-ref scope.
- Live latencies include GitHub's network round trip. They are a different
  quantity from the hermetic numbers and must be reported separately.
- The factory's 16 workers run as async loops in one Node process, as they do
  hermetically.
- Factory measurements cover four tasks. Only the four-worker case was
  repeated, with an explicit recovery policy. Actual wire bytes were not measured.
