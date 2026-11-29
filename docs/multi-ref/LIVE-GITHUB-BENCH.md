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

**Status: prepared, not run live.** The publisher still refuses GitHub
(`requirement: "provider"`, see [PUBLICATION.md](PUBLICATION.md#provider-blocker-github)),
and this harness neither weakens nor bypasses that check. Its gate *is* the
publisher's own admission check. Until the production opt-in is wired into
`GITHUB_GROUP_OPT_IN` in `live-target.mjs`, a `--target github` run stops at
the gate. At that point it has run zero network operations and has not read
a credential. It then records `status: "blocked"` and exits 2.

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
   namespace with the opt-in slots. It is local only: a logging Git wrapper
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

## Wiring the production opt-in

`GITHUB_GROUP_OPT_IN` in `live-target.mjs` has three slots. Fill in the ones
the final API uses:

- `storeOptions` is merged into every `NativeGitPlaintextStore` the live
  benchmarks construct;
- `publisherOptions` is passed to `new NativeGitGroupPublisher(...)`, in the
  publication benchmark and in the gate;
- `transactAcrossOptions` is passed as the third argument of `transactAcross`
  in the factory.

The slots apply only to `--target github`. The test
`tests/multi-ref-live-harness.test.ts` asserts that every slot is currently
unwired and that GitHub is refused at the gate. Update that test together
with the wiring.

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
Any unresolved outcome stops the worker and fails the audit. Recovery does
not re-push the original group, and its latency is recorded separately.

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

# Live, read-only preflight (no remote writes; exits 2 at the gate today)
GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
  node scripts/multi-ref/bench-group-publication.mjs --target github --run-id <fresh id> \
    --max-live-refs 20 --preflight-only

# Live runs (only once the opt-in is wired and the ref budget is approved)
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
- VERIFICATION.md §8 calls about 50 new refs more than the "strictly bounded"
  allowance, so the budget needs explicit approval before a live run.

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

## Known limits

- No live run has been made. Live numbers, GitHub-specific failure modes
  (rulesets, secondary rate limits, refspec limits) and writability of
  `refs/gitdb-bench-live/` are unverified until the opt-in exists and the
  budget is approved. The first create-only seed would fail cleanly if the
  namespace were not writable.
- Live latencies include GitHub's network round trip. They are a different
  quantity from the hermetic numbers and must be reported separately.
- The factory's 16 workers run as async loops in one Node process, as they do
  hermetically.
- The ordinary single-ref and sequential controls would already work on
  GitHub today. They are not run alone, because the matched comparison needs
  the group path.
