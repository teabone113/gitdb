# Phase 4 verification: parity, atomicity and scaling (#33)

Verification of Phase 4 (#25) children #27–#32 on the phase-4/multi-ref
line, base `3752cdc`. This page records the applicability and results
matrix, the gate verdict, every target of #25/#27–#32 with the evidence
used, and the commands to reproduce it. Phase 5 (#26) and lifecycle work
(#39) are out of scope. #39 depends on this verification.

**Gate verdict after retest: PASS for the supported scope.** Commit
`f34a48f` fixes the read-confirmation race found in the original run and
adds a deterministic regression test. The confirmation retries the full
compare-and-swap for the transient directory error on that ref's group
block. Every retry still verifies that both pending refs are absent.

- `check` and `build` passed. All 36 affected tests passed on the fix,
  including the fresh shared-cache regression, the existing lock-race
  tests, and group recovery isolation. The full 1,015-test run below was
  measured before the fix.
- The same local reproducer opened all 400 selected refs at their tips,
  with no remote changes. [Raw retest](../../evidence/verification/repro-batch-open-group-block-race-f34a48f.json)
- The read-only GitHub retest reused the existing five #28 refs across
  five fresh batches, and all 25 opens returned the expected revision.
  The refs were unchanged and the probe sent zero pushes. [Raw retest](../../evidence/verification/20261129T1620Z-f1-retest-github-probe.json)

The original findings and performance measurements follow. The 10-ref
latency target was missed on the hermetic proxy. The original gate
refused atomic multi-ref publication on GitHub before sending a push.

## Follow-up live GitHub capability evidence

The [GitHub probe](GITHUB-ATOMIC.md) exercised exact-lease, fenced atomic
publication under a fresh custom-ref namespace in the private test
repository. Across 67 fenced scenarios that reached GitHub, including
nine with two competing pushes, every audited outcome was a whole group
or no group. The audited outcomes include lifecycle deletes and moves,
external writers, out-of-group ref name collisions, and GitHub's file
size and ref name limits. REST and authenticated Git readback agreed.

| Observed behavior | Deployment implication |
| --- | --- |
| 45 scenarios with misleading per-ref success flags on failed pushes | A failed or ambiguous server report requires durable recovery. Confirm clean success against every participant. |
| Six unfenced controls with leases skipped by Git | Require the pre-push fence for all GitHub groups. |
| Earlier hidden-ref probe partially applied an atomic push | Scope group publication to an explicitly controlled, writable custom namespace. Managed namespaces are excluded. |
| Ruleset and protection APIs returned HTTP 403 | The private test plan could not exercise protected-branch or push-ruleset behavior. The hermetic hook refusal is a separate control. |

Raw evidence is in [`20261129T2026Z-atomic-github.json`](../../evidence/multi-ref/20261129T2026Z-atomic-github.json).

The [live lifecycle API smoke run](../../evidence/multi-ref/github-atomic-live/20261129t224532z-lifecycle.json)
used two fresh synthetic refs on the private test repository. A transaction
inserted a row and moved the database into the archive. Reopening the archive
verified the row. Restoring preserved the exact archived commit, and an
exact-lease deletion left the namespace empty. Each operation issued one
atomic push. Archive and restore each used a collision listing and read-back.
Deletion used one read-back. All 167 out-of-scope refs were unchanged, and
the cache held no pending groups.

### Live benchmarks with the GitHub opt-in (`b334a51`, 2026-11-29 UTC)

These runs used the production publisher and the guarded harness against
private `teabone113/gitdb_store`, with synthetic data under fresh run
namespaces. They ran sequentially and created 20 + 33 = 53 refs, which is
the authorized budget. The full tables, commands and provenance are in
[LIVE-GITHUB-BENCH.md § Live GitHub results](LIVE-GITHUB-BENCH.md#live-github-results-b334a51-2026-11-29-utc).
The raw files are in
[`evidence/multi-ref/github-atomic-live/`](../../evidence/multi-ref/github-atomic-live/).

**Provenance.** The samples are small: publication used 3 measured samples
after 1 warm-up (p95 = max), and the factory ran once per worker count with
4 tasks. The machine was an M1 Pro shared with other work, with load
averages up to 172. `packBytes` is the rebuilt thin pack, not wire bytes.
Wire bytes were not measured.

| Measurement | Result |
| --- | --- |
| Publication run `20261130t0915z-ghpub` | `completed`. Audit healthy: 16 groups each on exactly their N refs, 0 pending, 0 leftover. Final check healthy: 0 of 114 outside refs changed, and REST agreed with `ls-remote` |
| Group publication median / p95 (ms) | 1 ref 3,692.9 / 4,021.7 (single-ref control 2,592.3 / 2,919.5); 2 refs 4,155.6 / 4,267.5; 5 refs 4,196.9 / 4,272.2; 10 refs 5,513.1 / 5,848.0 |
| Sequential control median (ms) | 2 refs 5,068.3; 5 refs 11,686.1; 10 refs 23,936.4. The group is 1.22× / 2.78× / 4.34× faster |
| Network per group | 1 push plus 1 read-back `ls-remote` (2 operations), against N pushes for the sequential control |
| 10 refs ≤ 2× matched 1-ref **live** publication (#25, #31) | **Missed, narrowly**: 2.13× by median (2.00× by p95), and 1.49× against the 1-ref group. Three samples on a loaded machine, so the ratio is within rerun noise |
| Factory run `20261129t2225z-ghfac` | **`auditFailed`** (exit 1). 1 worker: healthy, 24/24 transitions, 0.172/s, 5,533 / 6,690 ms. 16 workers: healthy, 24/24, 0.197/s, 11,252 / 17,158 ms, 60 conflicts (= explicit retries), 24 uncertain pushes all recovered as `excluded`. 4 workers: 23/24, 0.258/s, 10 conflicts, **1 unknown outcome** |
| The 4-worker unknown outcome | Group `9476788548a802acdd6966cb3413cfde` (`w4/runs/w03` and `w4/tasks/t1`) got GitHub exit 1 after the fence passed. Recovery returned `unknown`: neither ref had moved and refusals are never trusted. **A read-only check shows that neither ref carries the transaction**, so the outcome is no group applied and there was **no partial publication**. Not retried: the cache holding the pending record was removed and the ref budget was used. The cause (a transient or concurrent-push refusal from GitHub) is unverified |
| Outside-ref audits | Both final checks were healthy, with 0 changed outside refs (114, then 134). REST agreed with `ls-remote` |

The [four-worker rerun](../../evidence/multi-ref/github-atomic-live/20261129224610-ghfac4-github-factory.json)
passed its audit on four tasks and eight fresh refs. It completed 24/24
transitions, including two groups settled after an explicit exact retry
request, with no missing group commits, unknown outcomes or pending records.
The harness now preserves unresolved caches by default. With the CLI
opt-in, it requests one exact retry only when recovery has verified every
participant at its expected revision. GitDB checks the leases again before
sending and does not rerun callbacks. The original failed audit remains in
the evidence. Actual wire bytes and the larger 16-task workload were not
measured live.

## Original gate verdict on `3752cdc`

The original run was red on one mandatory availability gate, the
#32 regression documented in [finding F1](#f1-red-concurrent-read-confirmations-race-on-the-group-block-namespace).
The other mandatory gates passed within the supported scope.

| Gate | Kind | Verdict | Where |
| --- | --- | --- | --- |
| Healthy read-only opens never fail spuriously (batched and concurrent opens on one cache) | correctness/availability (mandatory) | **RED: F1** (41 failed ref opens in the hermetic matrix, 6/400 in the repro; live: 3 refs failed in 2 of 5 fresh batches, attributed by inference) | [F1](#f1-red-concurrent-read-confirmations-race-on-the-group-block-namespace) |
| Complete regression: check, test, build; encrypted backends; browser import graph | mandatory | **pass**: check, build, and 68 files / 1,015 tests | [Check, test and build](#check-test-and-build) |
| Existing branch refs, SQL journals and single-ref APIs remain compatible; branch and custom refs run the same fixtures | mandatory | **pass** | [matrix](#applicability-and-results-matrix-functional) |
| A 2/5/10-ref group advances every candidate or none, exactly once; a refused group affects none; overlapping → one winner; disjoint → no logical conflict; read dependencies guarded or refused | mandatory | **pass** | #33 suite, `cross-database-*` |
| Lost ACK, restart, ancestry recovery; unknown stays unknown | mandatory | **pass** | `cross-database-recovery`, #33 factory lost-ACK test |
| Factory lease/step/run: no duplicate claim, orphaned lease or run, silent overwrite, or pending record after completion; explicit refresh/retry | mandatory | **pass** (tests, and the benchmark audit at 1/4/16 workers) | §6 |
| Local-first single-owner operation and handover contract unchanged | mandatory | **pass** | §7 |
| Zero network on the local-first transaction path and on explicit cached opens | mandatory | **pass** | §1, §2, §7 |
| 1 atomic push per successful 2/5/10-ref group | mandatory | **pass** | §4 |
| Provider capability: atomic multi-ref publication on GitHub | mandatory | **unsupported, fails closed** (0 network, 0 pushes); no live group attempted | [provider gate](#github-provider-gate) |
| Provisional targets | provisional | met: discovery, warm batch ≥3×, 16-writer ≥4×, branch/custom ≤10%. Missed: 10-ref ≤2× (hermetic proxy 3.62×; live not measurable). Not measured: live 1k discovery | [target audit](#target-audit-25-and-2732) |

## F1 (RED): concurrent read confirmations race on the group block namespace

Since #32 (`27947b8`), every confirmation of a remote-authoritative read is
one cache ref transaction that also runs `verify
refs/gitdb/groups/blocks/<ref key> 0000`
(`src/native-git/native-git-plaintext-store.ts`, the confirmation loop near
line 2029). With the files ref backend of the local cache, verifying an
**absent** loose ref creates its lock file. That creates the shared
`refs/gitdb/groups/blocks/` directory, which is removed again once empty.
Concurrent confirmations of *different* refs on one cache (a batched open
verifies up to 8 at once; separate processes do the same) race on that
directory. Git then fails with `cannot lock ref
'refs/gitdb/groups/blocks/<key>': unable to create directory for …`. The
error is neither a value mismatch nor `isRefLockContention` (which matches
only `File exists`), so the store throws `GitDbStorageError` instead of
retrying.

- **Effect.** A healthy, read-only open of an existing database fails. It
  fails closed: nothing is written remotely, the cache's confirmed refs are
  unchanged and a retry succeeds. It is the absent-ref lock race of the
  #13 finding (`scripts/revision-aware/repro-absent-ref-lock-race.mjs`).
  #32 made it reachable from every read confirmation, because all refs
  share one block directory.
- **Reproduction** (public API only, real file:// bare remote, default batch
  settings): `corepack pnpm build && node
  scripts/multi-ref/repro-batch-open-group-block-race.mjs [--refs 10]
  [--rounds 40]`. It exits 1 while the finding is open.

| Revision | Attempts (10 refs × rounds) | Failed healthy opens | Exit |
| --- | ---: | ---: | --- |
| `3752cdc` (base), first run | 200 | 1 | 1 (red) |
| `6dbc2bc` (#33 harness, `src` identical to `3752cdc`), evidence [`repro-batch-open-group-block-race.json`](../../evidence/verification/repro-batch-open-group-block-race.json) | 400 | 6 | 1 (red) |
| `9271bcb` (#31 head, before #32), the same script in a clean detached worktree, evidence [`repro-batch-open-group-block-race-9271bcb.json`](../../evidence/verification/repro-batch-open-group-block-race-9271bcb.json) (a second run; the first was also 0/400) | 400 | 0 | 0 (green) |

Where it showed up during #33 (every failure recorded as raw evidence, never
hidden):

- **Hermetic matrix (§2):** 41 failed selected-ref opens in 33 attempts.
  Every one was a *batched* open of a *fresh* cache (sample fresh opens,
  the advertisement trace and the batch priming), at every population, in
  K = 10 and K = 100 cells (2/1/1 at K = 10 and 24/8/5 at K = 100, for
  N = 100/1k/10k). Sequential, warm and cached opens never failed. In a
  warm or cached open the confirmed ref is usually already at the revision,
  and the transaction is skipped.
- **Live GitHub (§8, read-only):** fresh batched opens of the 5 probe refs
  failed 2 refs in sample 2 and 1 ref in sample 3. The probe records entry
  statuses but not error messages, so attributing these failures to F1 is
  an inference: same path (fresh cache, batched confirmations), same
  symptom, none in warm or cached opens. The remote was unchanged.
- **The first #33 matrix run** aborted when it hit the old 5-attempt limit
  per sample. The harness now repeats only the failed measurement and
  records it (`14f9687`).

Not fixed here: #33 is verification only. A fix belongs in a #32 follow-up.
The likely shape is to treat `unable to create directory` and `Unable to
create '…lock': No such file or directory` on these verify-absent entries
as lock contention and retry, or to keep the block directory in existence.
It should come with a test that runs concurrent confirmations on one cache.


## Revisions, environment and evidence

| Item | Value |
| --- | --- |
| Base (production code verified) | `3752cdc` (phase-4/multi-ref head: #27–#32 merged and reviewed). No file under `src/` changed in #33 |
| #33 harness commits | `6dbc2bc` (tests, harness, repro, runner) and `14f9687` (matrix retries only the failed open) |
| Evidence revision per workload | `6dbc2bc`: F1 repro and #27 branch/custom; `14f9687`: everything else. `src/` is byte-identical in `3752cdc`, `6dbc2bc` and `14f9687` (`git diff 3752cdc 14f9687 -- src` is empty). The evidence files' `worktreeDirty: true` comes only from the untracked `evidence/verification/` outputs being written during the run |
| Machine | Apple M1 Pro, 8 cores, 16 GiB, macOS (Darwin 27.2.0) |
| Runtime | Node 22.12.0, Apple Git 2.54.0 (`git` from PATH, the `xcrun` shim: see docs/local-first on its ~10 ms per process) |
| Hermetic transport | temporary bare remotes over `file://`; reftable ref storage wherever a group is published (the only certified group transport, #31) |
| Raw evidence | [`evidence/verification/`](../../evidence/verification/) (JSON samples and per-step console logs, `runner.log` with the revision and UTC time of every step) |
| Runner | [`scripts/verification/run-phase4-verification.sh`](../../scripts/verification/run-phase4-verification.sh): all hermetic steps, strictly sequential (no two benchmarks run at once) |

**Hermetic and live are separate.** Everything measured today is hermetic
(local `file://` remotes) except the read-only live GitHub re-check below.
Prior live GitHub evidence from #13, #20, #27, #28 and #31 is reused and
labelled with its run ID and revision. It is never mixed into a hermetic
table.

## Applicability and results matrix (functional)

Every suite runs through the public entry points (`GitDb.open`, table and
SQL APIs, transactions, `transactAcross`, `openNativeGitDatabases`,
`discoverNativeGitRefs`, `refreshConflictedHandles`, the recovery API)
against real temporary bare remotes. P = passes, n/a = not applicable to
that store or mode by design.

| Area | Legacy REST / browser | Encrypted (REST, browser, local) | Native sync (Phase 1) | Local-first (Phase 2) | Remote-authoritative (Phase 3) | Phase 4 groups | Suites |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Complete regression (check, test, build) | P | P | P | P | P | P | all 68 test files: [results](#check-test-and-build) |
| Browser import graph (no Node-only module reachable from `./browser`) | P | P | n/a | n/a | n/a | n/a | `package-metadata` (browser entry), `browser-github-store` |
| Encrypted legacy backends, cross-adapter readback | n/a | P | n/a | n/a | n/a | n/a | `encrypted-adapter-parity`, `github-encrypted-store`, `local-encrypted-store` |
| Branch API and journal/manifest format unchanged | P (reference) | P | P | P | P | n/a | `store-contract`, `plaintext-codec`, `migration`, `publication-mode-parity*` (byte-equal journals and files across modes) |
| Same fixtures on **branch and custom refs** | branch only (reaches a custom ref through the fixture alias, #27 limit) | n/a | P | P | P | custom refs | `publication-mode-parity` (core), **`publication-mode-parity-sql` (now both refs, #33)**, `revision-aware-{initialization,transactions,snapshots,recovery}`, `native-git-full-ref` |
| Ref validation, cache isolation, nested/legacy caches | n/a | n/a | P | P | P | P | `native-git-full-ref` |
| Discovery 100/1k/10k, selective open 1/10/100, shared cache, processes | n/a | n/a | P | P (cached) | P | n/a | `native-git-multi-ref` (passes; see F1 for the race it does not hit) |
| Typed multi-ref conflict, same-handle refresh, explicit retry | n/a | n/a | n/a | n/a | P | P | `multi-ref-conflict-refresh` |
| Staging 2/5/10, isolation, read-dependency refusal, preparation failures | n/a | n/a | n/a | refused (unsupported) | P | P | `cross-database-staging` |
| One atomic push, stale/absent/hook refusals, unknown outcomes, uncertified transports incl. GitHub | n/a | n/a | n/a | refused | n/a | P | `cross-database-publication` |
| Durable group recording, lost ACK, SIGKILL at every step, ancestry after later advances, blocking, gc | n/a | n/a | n/a | blocked while pending | P | P | `cross-database-recovery` (2/5/10 refs), `cross-database-recovery-isolation` |
| **2/5/10 overlapping vs disjoint groups from independent caches; exactly-once audit; explicit retry** | n/a | n/a | n/a | n/a | n/a | P | **`multi-database-verification` (#33)** |
| **Guarded read dependency at 2/5/10 refs; write skew refused, 0 network** | n/a | n/a | n/a | n/a | n/a | P | **`multi-database-verification` (#33)** |
| **Factory: task/step/run databases, lease claim/step/completion, refresh/re-evaluate/retry, exactly-once audit** | n/a | n/a | n/a | n/a | n/a | P | **`multi-database-verification` (#33)**; benchmark below |
| **Factory: lost ACK of a completion, restart on the same cache, later advance, ancestry resolution** | n/a | n/a | n/a | n/a | n/a | P | **`multi-database-verification` (#33)** |
| Local-first single-owner operation and ownership handover contract | n/a | n/a | n/a | P (unchanged) | n/a | refused as participant | `native-git-reconciliation` (ownership handover), `native-git-local-first`, `local-first-durability`; Phase 2 factory benchmark rerun below |
| Concurrent read confirmations on one cache (healthy opens never fail) | n/a | n/a | not hit | not hit | **RED (F1)** | **RED (F1)** | `scripts/multi-ref/repro-batch-open-group-block-race.mjs` |

What the new #33 tests check
([`tests/multi-database-verification.test.ts`](../../tests/multi-database-verification.test.ts),
reftable bare remote, every participant on its own independent cache):

- **Overlapping groups** (`refs[0..n)` against `refs[1..n]`, released
  together through `Promise.allSettled`), at 2, 5 and 10 refs. Exactly one
  winner. The loser gets `GitDbMultiRefConflictError`. Each winner ref
  gained exactly one commit carrying the winner's transaction id, and the
  ref the winner did not touch gained none. Cold opens show each winner row
  exactly once and no loser row. The loser then calls
  `refreshConflictedHandles` on the **same** handles: every participant is
  `installed`, and the result is `snapshot: "independent"`. It re-evaluates
  and retries explicitly; the retry lands exactly once on its participants.
  The callback count equals the explicit attempts (3), so nothing re-ran
  implicitly. No pending group record is left.
- **Disjoint groups** (`refs[0..n)` against `refs[n..2n)`): both publish,
  each exactly once, with no logical conflict and exactly one push per
  group.
- **Guarded read dependency.** A quota on r0 is guarded by a real write
  (`qty + 1`), and claims go to r1..r(n−1). Two claimants from independent
  caches give exactly one winner; the quota is 2 and every claim ref holds
  one claim. Write skew (reading r0 without writing it) is refused with
  `GitDbReadDependencyUnsupportedError`, 0 network operations and no ref
  changed.
- **Factory.** 3 workers, 4 task databases `refs/gitdb-factory/tasks/t<i>`
  and one run database per worker `refs/gitdb-factory/runs/<w>`. Each worker
  holds handles for every task plus its own run database, all opened before
  any claim. The transitions are claim (`queued` → `claimed`, lease version
  1, run row), four steps and the completion (`done`, lease released, run
  `completed`). Each is one `transactAcross` over the task and run
  databases, re-evaluated inside the transaction against the installed
  revisions: a step needs the worker's own holder and lease version. On a
  conflict the worker refreshes the same two handles, re-reads, re-evaluates
  and retries explicitly. The audit:
  - every task ends `done`, `holder = ''`, `lease = 1`, `step = 6`;
  - six events in state order, all by one worker under lease 1;
  - exactly one run per task, by that worker, `completed`, six run steps;
  - no orphaned or `running` run;
  - six group commits per task ref, no merges;
  - every transaction id on exactly one task ref and one run ref (6 × tasks
    in total);
  - callbacks = attempts and explicit retries = conflicts;
  - no pending group record in any cache.
- **Factory lost ACK.** A completion whose acknowledgement is lost after the
  push landed (the Git wrapper exits 128 after the real push) raises
  `GitDbGroupPublicationUncertainError` for both participants. A restarted
  handle on the same cache is refused with `GitDbGroupPublicationPendingError`,
  and `readPendingGroupPublications` lists exactly that group. Another
  worker sees the completion and advances the task ref with a single-ref
  write. `resolveGroupPublication` then returns `committed` (`remoteHistory`,
  by candidate ancestry, not tip equality) and the pending list is empty.
  The completion is one commit on each participant (never replayed). The
  restarted handle refreshes to `done`, lease 1, step 6.

## Hermetic measurements (today, `file://`)

Every table below is computed from the raw samples in
`evidence/verification/`. A p95 over fewer than 20 samples is the worst
sample.

### 1. Branch versus custom ref (#27), 31 samples after 3 warm-ups

Evidence [`20261129T1217Z-local-bench.json`](../../evidence/verification/20261129T1217Z-local-bench.json),
`6dbc2bc`. Primed cache, 100 rows in 10 commits, default snapshot policy,
branch and custom ref interleaved.

| Mode | Operation | Branch median / p95 (ms) | Custom ref median / p95 (ms) | Median overhead | Network ops (max) branch / custom | Git processes branch / custom |
| --- | --- | ---: | ---: | ---: | --- | --- |
| sync | open | 335.5 / 359.6 | 340.0 / 364.5 | +1.34% | 1 / 1 | 12 / 12 |
| sync | one-row write | 863.9 / 919.5 | 863.7 / 915.4 | −0.03% | 2 / 2 | 29 / 29 |
| localFirst | open | 233.6 / 255.0 | 234.7 / 250.7 | +0.47% | **0 / 0** | 9 / 9 |
| localFirst | one-row write | 299.4 / 332.8 | 298.1 / 322.6 | −0.44% | **0 / 0** | 9 / 9 |
| remoteAuthoritative | open (validate) | 462.0 / 488.1 | 461.7 / 523.9 | −0.05% | 1 / 1 | 17 / 17 |
| remoteAuthoritative | one-row write | 1302.8 / 1348.2 | 1311.9 / 1510.5 | +0.70% | 1 / 1 | 45 / 45 |
| remoteAuthoritative | open (cached) | 331.6 / 352.0 | 333.8 / 347.0 | +0.66% | **0 / 0** | 13 / 13 |

Every median overhead is within ≤10%, and the custom-ref p95 is up to +12%
on the remote-authoritative write. Compared with the #27 rerun on `4e91876`
(same machine and command, separate run): the sync one-row write went from
25 to **29** Git processes and from 757.5 to 863.9 ms median. The
remote-authoritative write went from 43 to 45 processes and from 1240.5 to
1302.8 ms. Phase 4 added processes to single-ref paths. See the matched
before/after in section 7.

### 2. Discovery and selective open (#28)

Evidence (one file per population, same command apart from
`--populations`, `14f9687`):
[`20261129T150614Z`](../../evidence/verification/20261129T150614Z-local-bench.json) (N = 100),
[`20261129T152450Z`](../../evidence/verification/20261129T152450Z-local-bench.json) (N = 1,000),
[`20261129T154330Z`](../../evidence/verification/20261129T154330Z-local-bench.json) (N = 10,000).
The fixture and paths are those of the #28 harness
([README.md](README.md#benchmark-hermetic-local)): a template GitDB
database of 20 rows in 4 commits; N refs, each one distinct commit on it;
N/10 sibling-namespace refs and a tail-match decoy; remote-authoritative
opens of K refs spread evenly. Each cell has 5 samples after 1 warm-up,
with batched and sequential alternating order and matched freshness:

- *fresh*: a new empty cache;
- *warm validated*: a primed cache, validating;
- *cached*: `freshness: "cached"`.

New in #33:

- `confirmedSelected` / `revisionsMatched`: every selected ref opened, and
  `GitDb.getRevision()` equals the remote tip.
- The benchmark process's peak RSS during each open, sampled every 5 ms
  (Git subprocesses excluded), and its rise over the RSS just before.
- The warm cache footprint.
- Every failed open, recorded (F1).

21 discovery samples per population.

| Refs under prefix | Remote refs | Median / p95 (ms) | First run (ms) | Listings | Advertised refs / bytes | Listed / outside prefix / ignored | Heap delta median (KiB) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 113 | 36.5 / 39.9 | 600.5 | 1 | 113 / 8080 | 100 / 1 / 0 | 27.4 |
| 1000 | 1103 | 39.5 / 42.7 | 362.1 | 1 | 1103 / 78280 | 1000 / 1 / 0 | 189.1 |
| 10000 | 11003 | 61.9 / 63.6 | 611.9 | 1 | 11003 / 781180 | 10000 / 1 / 0 | 1781.2 |

| N | K | Path | Fresh median / p95 (ms) | Warm validated median / p95 (ms) | Cached median / p95 (ms) | Network ops fresh / warm / cached | Fresh ms per ref | Fresh pack bytes / objects | Fetch advertisement refs / bytes | Cache after fresh (objects / KiB) | Unselected tips hydrated |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 1 | batch | 485.4 / 519.0 | 490.5 / 514.1 | 320.0 / 330.8 | 1 / 1 / 0 | 485.4 | 9799 / 112 | 1 / 71 | 112 / 108 | 0 |
| 100 | 1 | sequential | 448.6 / 456.3 | 440.3 / 466.3 | 309.6 / 323.2 | 1 / 1 / 0 | 448.6 | - | - | 112 / 108 | 0 |
| 100 | 10 | batch | 998.6 / 1016.2 | 1010.5 / 1018.7 | 729.7 / 745.1 | 1 / 1 / 0 | 99.9 | 12906 / 148 | 10 / 710 | 148 / 148 | 0 |
| 100 | 10 | sequential | 4361.3 / 4429.0 | 4443.7 / 4511.9 | 3176.2 / 3197.7 | 10 / 10 / 0 | 436.1 | - | - | 148 / 288 | 0 |
| 100 | 100 | batch | 6768.4 / 6975.6 | 7163.1 / 7189.8 | 5532.1 / 5653.9 | 1 / 1 / 0 | 67.7 | 42252 / 508 | 100 / 7100 | 508 / 544 | 0 |
| 100 | 100 | sequential | 45406.3 / 45950.8 | 46278.7 / 46781.4 | 32303.2 / 32860.2 | 100 / 100 / 0 | 454.1 | - | - | 508 / 2088 | 0 |
| 1000 | 1 | batch | 495.9 / 530.1 | 493.0 / 501.5 | 319.5 / 364.4 | 1 / 1 / 0 | 495.9 | 9797 / 112 | 1 / 71 | 112 / 108 | 0 |
| 1000 | 1 | sequential | 442.2 / 469.0 | 437.7 / 468.5 | 321.6 / 324.6 | 1 / 1 / 0 | 442.2 | - | - | 112 / 108 | 0 |
| 1000 | 10 | batch | 1006.4 / 1082.6 | 1050.2 / 1077.5 | 758.2 / 775.0 | 1 / 1 / 0 | 100.6 | 12915 / 148 | 10 / 710 | 148 / 148 | 0 |
| 1000 | 10 | sequential | 4429.7 / 4560.1 | 4384.4 / 4500.3 | 3189.2 / 3233.1 | 10 / 10 / 0 | 443.0 | - | - | 148 / 288 | 0 |
| 1000 | 100 | batch | 6803.7 / 6975.3 | 7051.3 / 7179.5 | 5491.5 / 5559.9 | 1 / 1 / 0 | 68.0 | 44086 / 508 | 100 / 7100 | 508 / 544 | 0 |
| 1000 | 100 | sequential | 45618.1 / 46847.5 | 46488.8 / 46742.7 | 32060.9 / 32401.5 | 100 / 100 / 0 | 456.2 | - | - | 508 / 2088 | 0 |
| 10000 | 1 | batch | 491.5 / 611.4 | 493.6 / 507.5 | 321.8 / 438.2 | 1 / 1 / 0 | 491.5 | 9585 / 112 | 1 / 71 | 112 / 108 | 0 |
| 10000 | 1 | sequential | 449.7 / 465.8 | 443.3 / 444.7 | 325.5 / 335.5 | 1 / 1 / 0 | 449.7 | - | - | 112 / 108 | 0 |
| 10000 | 10 | batch | 1020.9 / 1066.1 | 1051.9 / 1095.6 | 787.1 / 802.6 | 1 / 1 / 0 | 102.1 | 12710 / 148 | 10 / 710 | 148 / 148 | 0 |
| 10000 | 10 | sequential | 4437.4 / 4695.7 | 4537.5 / 5070.6 | 3297.3 / 3406.6 | 10 / 10 / 0 | 443.7 | - | - | 148 / 288 | 0 |
| 10000 | 100 | batch | 6784.1 / 6977.5 | 7091.5 / 7618.7 | 5551.2 / 5739.2 | 1 / 1 / 0 | 67.8 | 44025 / 508 | 100 / 7100 | 508 / 544 | 0 |
| 10000 | 100 | sequential | 45622.3 / 46383.5 | 46633.0 / 46911.7 | 32171.6 / 32536.7 | 100 / 100 / 0 | 456.2 | - | - | 508 / 2088 | 0 |

| N | K | Speedup fresh | Speedup warm validated | Speedup cached |
| --- | --- | --- | --- | --- |
| 100 | 1 | 0.92× | 0.90× | 0.97× |
| 100 | 10 | 4.37× | 4.40× | 4.35× |
| 100 | 100 | 6.71× | 6.46× | 5.84× |
| 1000 | 1 | 0.89× | 0.89× | 1.01× |
| 1000 | 10 | 4.40× | 4.17× | 4.21× |
| 1000 | 100 | 6.70× | 6.59× | 5.84× |
| 10000 | 1 | 0.92× | 0.90× | 1.01× |
| 10000 | 10 | 4.35× | 4.31× | 4.19× |
| 10000 | 100 | 6.72× | 6.58× | 5.80× |

| N | K | Path | Confirmed selected / at tip (min, every phase) | Peak RSS fresh / warm / cached, median (MiB) | Peak RSS rise fresh / warm / cached, max (MiB) | Warm cache (objects / KiB) | Failed attempts of the cell (ref opens) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 1 | batch | 1 / 1 | 128.7 / 128.9 / 129.1 | 0.9 / 2.4 / 0.1 | 112 / 108 | 0 (0) |
| 100 | 1 | sequential | 1 / 1 | 128.5 / 128.6 / 128.6 | 0.2 / 0.1 / 2.1 | 112 / 108 | (same cell) |
| 100 | 10 | batch | 10 / 10 | 151.1 / 152.1 / 153.8 | 0.8 / 1.6 / 1.0 | 148 / 148 | 2 (2) |
| 100 | 10 | sequential | 10 / 10 | 149.2 / 149.8 / 151.5 | 0.3 / 0.5 / 0.4 | 148 / 288 | (same cell) |
| 100 | 100 | batch | 100 / 100 | 434.4 / 446.5 / 466.5 | 27.3 / 11.9 / 10.9 | 508 / 544 | 17 (24) |
| 100 | 100 | sequential | 100 / 100 | 340.9 / 345.0 / 363.5 | 19.3 / 17.1 / 7.8 | 508 / 2088 | (same cell) |
| 1000 | 1 | batch | 1 / 1 | 135.5 / 135.3 / 135.5 | 0.5 / 2.0 / 0.1 | 112 / 108 | 0 (0) |
| 1000 | 1 | sequential | 1 / 1 | 135.2 / 135.5 / 135.6 | 0.1 / 0.1 / 0.5 | 112 / 108 | (same cell) |
| 1000 | 10 | batch | 10 / 10 | 154.8 / 157.1 / 158.8 | 0.8 / 4.1 / 0.3 | 148 / 148 | 1 (1) |
| 1000 | 10 | sequential | 10 / 10 | 150.8 / 150.9 / 152.4 | 0.3 / 0.5 / 0.3 | 148 / 288 | (same cell) |
| 1000 | 100 | batch | 100 / 100 | 368.0 / 376.3 / 403.4 | 23.9 / 17.9 / 13.9 | 508 / 544 | 7 (8) |
| 1000 | 100 | sequential | 100 / 100 | 332.2 / 332.5 / 352.0 | 16.2 / 15.2 / 10.3 | 508 / 2088 | (same cell) |
| 10000 | 1 | batch | 1 / 1 | 171.8 / 172.0 / 172.4 | 1.3 / 0.0 / 0.3 | 112 / 108 | 0 (0) |
| 10000 | 1 | sequential | 1 / 1 | 170.7 / 170.7 / 170.8 | 0.1 / 0.1 / 0.4 | 112 / 108 | (same cell) |
| 10000 | 10 | batch | 10 / 10 | 169.3 / 169.6 / 171.2 | 2.5 / 2.8 / 3.1 | 148 / 148 | 1 (1) |
| 10000 | 10 | sequential | 10 / 10 | 171.8 / 171.6 / 169.0 | 1.3 / 6.8 / 6.9 | 148 / 288 | (same cell) |
| 10000 | 100 | batch | 100 / 100 | 377.1 / 387.8 / 408.7 | 25.1 / 15.6 / 10.7 | 508 / 544 | 5 (5) |
| 10000 | 100 | sequential | 100 / 100 | 346.5 / 357.1 / 369.8 | 13.9 / 16.4 / 8.5 | 508 / 2088 | (same cell) |

- **Discovery of 10,000 refs: 61.9 ms median** (63.6 p95), with exactly one
  `ls-remote` and no fetch. The listing receives the whole advertisement
  (11,003 refs, 781 KB).
- **Selected counts confirmed**: every selected ref opened at the remote tip
  in every reported sample and phase (K / K). **Unselected tips hydrated: 0**
  of 20 sampled per cell. Objects after a fresh open are the template plus
  4 per selected ref (112 / 148 / 508), the same for both paths. The cache
  footprint is 544 KiB batched against 2,088 KiB sequential at K = 100
  (loose objects).
- **Warm batched open of 100 refs: 6.46–6.59× faster** than sequential
  validated opens. One network operation per batch, K per sequential run,
  0 for every cached open.
- **Peak memory** (benchmark process RSS, cumulative baseline included):
  about 130–172 MiB for 1 and 10 refs. At K = 100 it is 368–434 MiB
  batched fresh (376–447 warm) against 332–347 MiB sequential fresh. The handles of a batch stay materialized together. The rise
  during one open is at most 27 MiB.
- Same as in #28: a 1-ref batch is 8–11% slower than one `GitDb.open`.
  Population size does not change selective opens: exact refspecs mean
  71 bytes of advertisement per selected ref at every N.

### 3. 1/4/16 writers: one shared database versus independent refs

The #13 coordination workload (`task-worker.mjs`, one independent Node
process per writer) on **custom refs** (`--task-refs custom`, new in #33).
Evidence: [`20261129T124100Z-local-tasks.json`](../../evidence/verification/20261129T124100Z-local-tasks.json),
`14f9687`. Each writer cycles:

1. refresh;
2. read the lowest pending task;
3. conditionally claim it (`UPDATE` plus `INSERT INTO claims`, one
   transaction);
4. complete it (`UPDATE` plus `INSERT INTO completions`).

On a typed conflict the writer refreshes the same handle to the observed
revision, re-reads and re-evaluates, then explicitly retries or declines.

The workload is matched: every scenario does the same logical work per
writer (2 tasks, each a claim and a completion, so 4 confirmed writes per
writer). Durability is remote-authoritative: a write is acknowledged only
after its push was acknowledged, so **acknowledgement is remote
confirmation**; this mode has no separate confirmation phase. Throughput
counts only writes that the worker saw confirmed *and* that a cold open of
the committed state contains.

| Layout | Writers | Refs | Cache | Verified writes | Elapsed (ms) | Verified writes/s | Attempts | Conflict rate | Unknown | Failed (nothing published) | Audit (one claim per task) |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| shared ref | 1 | 1 | separate | 4 | 6,319 | 0.63 | 4 | 0.0% | 0 | 0 | 2/2 |
| independent refs | 1 | 1 | separate | 4 | 6,263 | 0.64 | 4 | 0.0% | 0 | 0 | 2/2 |
| shared ref | 4 | 1 | separate | 16 | 28,332 | 0.56 | 56 | 71.4% | 0 | 0 | 8/8 |
| shared ref | 4 | 1 | shared | 16 | 28,632 | 0.56 | 52 | 69.2% | 0 | 0 | 8/8 |
| independent refs | 4 | 4 | separate | 16 | 7,611 | **2.10** | 16 | **0.0%** | 0 | 0 | 8/8 |
| shared ref | 16 | 1 | separate | 64 | 292,225 | 0.22 | 819 | 92.2% | 0 | 0 | 32/32 |
| shared ref | 16 | 1 | shared | 64 | 152,807 | 0.42 | 283 | 76.0% | 0 | 4 (60 s same-cache lock timeout, `NativeGitModeConflictError`) | 32/32 |
| independent refs | 16 | 16 | separate | 64 | 22,908 | **2.79** | 64 | **0.0%** | 0 | 0 | 32/32 |

| Layout | Writers | Successful write median / p95 (ms), network ops | Conflict detection median / p95 (ms), network ops | Conflict refresh median / p95 (ms), network ops | Successes with extra network |
| --- | ---: | --- | --- | --- | ---: |
| shared, separate caches | 1 | 1,343 / 1,357, 1 | — | — | 0 |
| independent | 1 | 1,311 / 1,383, 1 | — | — | 0 |
| shared, separate caches | 4 | 1,525 / 1,839, 1 | 1,412 / 1,862, 2 | 445 / 517, 1 | 0 |
| shared, shared cache | 4 | 1,395 / 1,894, 1 | 1,284 / 4,088, 2 | 302 / 334, 1 | 0 |
| independent | 4 | 1,611 / 1,730, 1 | — | — | 0 |
| shared, separate caches | 16 | 4,420 / 4,906, 1 | 4,178 / 4,714, 2 | 1,383 / 1,679, 1 | 0 |
| shared, shared cache | 16 | 1,842 / 2,493, 1 | 3,359 / 32,181, 2 | 337 / 385, 1 | 0 |
| independent | 16 | 4,632 / 5,807, 1 | — | — | 0 |

- **Independent refs: zero logical conflicts** at 4 and 16 writers.
- **16 writers: 12.7×** the confirmed throughput of one shared ref with
  separate caches (2.79 vs 0.22/s) and **6.6×** with a shared cache
  (0.42/s). The ≥4× target is met.
- One push per successful write and no fetch: **0 extra network operations
  on success**. A conflict costs the failed push plus one observation fetch;
  a refresh is one fetch.
- Unknown outcomes 0. Every audit is healthy: exactly one claim and one
  completion per task, every confirmed write committed, nothing committed
  that no worker reported, remote commits equal to confirmed writes, no
  merges.
- The 4 failures at 16 writers on one shared cache are the known #13
  same-cache lock-wait limit. Each is a definite refusal with nothing
  published.
- Independent-ref latency rises with writers (1.3 s → 4.6 s median) because
  16 processes × about 45 Git processes per write saturate 8 cores. It is
  CPU-bound on the client, not contention.
- **Bytes**: no wire byte counter exists for Git's local transport
  (limitation). The #31/#32 benchmarks below report the remote's object
  growth per publication instead.

### 4. Atomic group publication 1/2/5/10 refs (#31, with #32's durable record)

Evidence: [`20261129T132145Z-local-group-publication.json`](../../evidence/verification/20261129T132145Z-local-group-publication.json),
`14f9687`. 21 samples after 3 warm-ups. Each ref has 20 seed rows,
`everyMutation` snapshots, one row per participant per sample, and there
are 200 untouched refs. *Publication* is the publisher's `publish` for a
group, or the staged `publish()` of an ordinary write. *Total* is the whole
transaction.

| Refs | Path | Publication median / p95 (ms) | Total median / p95 (ms) | Admission median (ms) | Pushes | Other network ops | Git processes | Remote growth (KiB) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | group | 935.1 / 999.2 | 1,747.4 / 1,839.0 | 168.6 | 1 | 0 | 63 | 44 |
| 1 | single write (matched) | 691.3 / 741.8 | 1,311.0 / 1,384.3 | — | 1 | 0 | 45 | 52 |
| 2 | group | 1,109.5 / 1,170.6 | 1,982.2 / 2,022.1 | 169.1 | 1 | 0 | 92 | 88 |
| 2 | sequential | 1,385.9 / 1,451.2 | 2,639.8 / 2,721.4 | — | 2 | 0 | 90 | 88 |
| 5 | group | 1,601.9 / 1,642.2 | 2,626.0 / 2,681.6 | 164.3 | 1 | 0 | 179 | 184 |
| 5 | sequential | 3,395.4 / 3,460.8 | 6,383.5 / 6,536.0 | — | 5 | 0 | 225 | 196 |
| 10 | group | 2,501.2 / 2,592.5 | 4,071.9 / 4,188.9 | 168.1 | 1 | 0 | 324 | 336 |
| 10 | sequential | 6,997.3 / 7,309.0 | 12,992.2 / 13,513.0 | — | 10 | 0 | 450 | 344 |

- **One atomic push per 2/5/10-ref group, 0 other network operations, in
  every sample** (mandatory: met). No candidate staging ref is left.
- Hermetic proxy for the live target (10 refs ≤ 2× a matched single-ref
  publication): **3.62×** (2,501 vs 691 ms; missed). In total transaction
  time it is 3.11×.
- On `083eef0` (#31, no durable record) the same ratio was 2.21×. The #32
  record, pins and settlement add about 550 ms to a 1-ref group
  (935 vs 382 ms). Compared with sequential pushes, groups are 1.25× faster
  at 2 refs, 2.1× at 5 and 2.8× at 10, and 3.2× faster in total at 10 refs.
- Confirmed throughput with one writer, from median totals: 10 refs is
  0.25 tx/s = 2.5 refs/s (group) against 0.08 tx/s = 0.77 refs/s
  (sequential).

### 5. Group recovery (#32): 2/5/10 refs, healthy and unavailable transport

Evidence: [`20261129T134051Z-local-group-recovery.json`](../../evidence/verification/20261129T134051Z-local-group-recovery.json),
`14f9687`. 15 samples after 2 warm-ups. *healthy*: resolution after a lost
acknowledgement of a group that landed. *unavailable*: the same resolution
while every fetch fails.

| Refs | Path | Median / p95 (ms) | Fetches | Pushes | Network ops (max) | Git processes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 2 | healthy resolution | 1,094.5 / 1,209.3 | 1 | 0 | 1 | 41 |
| 2 | unavailable resolution | 641.2 / 761.5 | 1 | 0 | 1 | 26 |
| 2 | publish (durable) | 2,044.5 / 2,150.5 | 0 | 1 | 1 | 92 |
| 2 | publish (no record, #31 baseline) | 1,604.1 / 1,705.5 | 0 | 1 | 1 | 80 |
| 5 | healthy resolution | 1,114.6 / 1,136.7 | 1 | 0 | 1 | 41 |
| 5 | unavailable resolution | 637.7 / 679.1 | 1 | 0 | 1 | 26 |
| 5 | publish (durable) | 2,753.2 / 2,933.0 | 0 | 1 | 1 | 179 |
| 5 | publish (no record) | 2,306.4 / 2,417.5 | 0 | 1 | 1 | 176 |
| 10 | healthy resolution | 1,167.6 / 1,192.7 | 1 | 0 | 1 | 41 |
| 10 | unavailable resolution | 635.7 / 647.2 | 1 | 0 | 1 | 26 |
| 10 | publish (durable) | 4,173.1 / 4,331.1 | 0 | 1 | 1 | 324 |
| 10 | publish (no record) | 3,753.4 / 3,874.7 | 0 | 1 | 1 | 336 |

- **Batched reconciliation**: one fetch for 2, 5 and 10 refs, healthy and
  unavailable (met).
- No partial retry and idempotency are covered by tests. Healthy resolution
  is flat in the participant count (1.09 → 1.17 s). It is about 230 ms and
  9 Git processes more than at `27947b8` (866 ms, 32 processes), the cost of
  the #32 review fixes (physical repository attribution).

### 6. Multi-database factory workload (new in #33)

[`scripts/multi-ref/bench-factory.mjs`](../../scripts/multi-ref/bench-factory.mjs)
runs the same workload as the test, at scale: 16 task databases and one run
database per worker, each transition one `transactAcross` over the task and
the worker's run database, with explicit refresh, re-evaluation and retry.
Every worker count completes the same 16 tasks (96 transitions), so the
logical work is matched. Durability is remote-authoritative (acknowledgement
= remote confirmation); snapshots are `everyMutation`. Workers are
concurrent async loops in one Node process, each with its own cache and Git
wrapper. Evidence:
[`20261129T130632Z-local-factory.json`](../../evidence/verification/20261129T130632Z-local-factory.json),
`14f9687`.

| Workers | Confirmed transitions | Elapsed (s) | Confirmed transitions/s | Confirmed transition median / p95 (ms) | Conflict median / p95 (ms) | Refresh median / p95 (ms) | Attempts | Conflict rate | Explicit retries (then claim abandoned) | Unknown / failed | Callbacks | Pushes / other network | Audit |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | --- | --- |
| 1 | 96 | 206.4 | 0.47 | 2,145.7 / 2,227.8 | — | — | 96 | 0.0% | 0 | 0 / 0 | 96 | 96 / 0 | healthy, 0 pending |
| 4 | 96 | 106.4 | 0.90 | 2,586.5 / 2,732.1 | 2,692.7 / 3,046.6 | 765.1 / 830.2 | 192 | 25.0% | 48 | 0 / 0 | 192 | 144 / 96 | healthy, 0 pending |
| 16 | 96 | 219.3 | 0.44 | 7,757.2 / 8,835.6 | 8,522.0 / 9,516.0 | 2,274.4 / 2,768.3 | 576 | 41.7% | 240 | 0 / 0 | 576 | 336 / 480 | healthy, 0 pending |

Every audit is healthy. Every task is done exactly once under one lease,
there is no orphaned run, no merge, each transaction id is on exactly one
task ref and one run ref, and no group record is left pending. Every
conflict was a claim lost to another worker. After the explicit refresh,
the re-evaluation found the task taken, and the worker moved on. No step or
completion ever conflicted, because the lease protects the rest of the
task's transitions. Callbacks equal attempts, so nothing was re-run
implicitly.

Throughput peaks at 4 workers. At 16, every worker races for the lowest
queued task (240 lost claims), and 16 concurrent loops saturate the client
(7.8 s median per transition). A claim policy that spreads workers over
tasks would avoid the races; it is not part of GitDB. Remote growth
(object storage) is not comparable between runs, because the remote's
automatic `gc` repacked during the 4-worker run.

### 7. Phase 2 local-first factory and ownership handover (unchanged contract)

The Phase 2 factory section, rerun locally (4 workflows × 6 transitions,
p1-small, PATH `git`). Evidence:
[`20261129T134053Z-local-p1-small.json`](../../evidence/verification/20261129T134053Z-local-p1-small.json),
`14f9687`. **Local acknowledgement and remote confirmation are separate
phases** in this mode.

| Measure | syncPerTransition | flushPerTransition | automaticBatched | manualHandover |
| --- | ---: | ---: | ---: | ---: |
| Local acknowledgement per transition, median / p95 (ms) | 695.3 / 733.1 | 276.1 / 295.4 | 276.9 / 289.7 | 276.9 / 295.4 |
| Time to remote confirmation per transition, median / p95 (ms) | 695.3 / 733.1 | 963.0 / 1,031.3 | 961.6 / 1,245.4 | 5,180.2 / 8,903.1 |
| All 24 confirmed after (ms) | 17,715 | 23,633 | 9,535 | 9,486 |
| Confirmed transitions/s | 1.35 | 1.02 | 2.52 | 2.53 |
| Pushes | 48 | 24 | 11 | 1 |
| Network operations on the transaction path | 48 | **0** | **0** | **0** |
| Remote commits gained (merges) | 48 (0) | 24 (0) | 24 (0) | 24 (0) |
| Pending at handover / conflicted / failed | 0 / 0 / 0 | 0 / 0 / 0 | 2 / 0 / 0 | 24 / 0 / 0 |
| Handover verified; new owner state complete; new owner published | yes; 4/24; yes | yes; 4/24; yes | yes; 4/24; yes | yes; 4/24; yes |

The handover contract is unchanged and verified in every variant:

1. stop the old writer;
2. `flush()` returns `confirmed`;
3. the tip is verified upstream, and `readSyncStatus()` shows nothing
   pending, in flight or failed;
4. a new owner bootstraps from that revision with the complete state and
   publishes.

Local-first transactions run **0 network operations**. Latency drift
against the original Phase 2 evidence (run `20261128T0908Z`, separate
run): local ack 239.5 → 276.1 ms, sync per transition 519.7 → 695.3 ms.
Matched before/after on the same machine:

| Revision | Sync per transition, median / p95 (ms) | Local ack: flushPerTransition | automaticBatched | manualHandover | flushPerTransition time to confirmation, median (ms) | Handover verified, all 4 variants | Network ops on local-first transaction paths |
| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| `c259cfa` (Phase 3 merged, before Phase 4) | 632.9 / 655.2 | 273.5 / 284.6 | 272.1 / 300.1 | 277.6 / 293.4 | 916.4 | yes | 0 |
| `9271bcb` (#31, before #32) | 634.7 / 668.7 | 273.9 / 306.5 | 274.6 / 295.2 | 281.5 / 304.5 | 914.6 | yes | 0 |
| `14f9687` (production = `3752cdc`) | 705.5 / 738.0 | 275.4 / 291.0 | 274.7 / 288.2 | 275.5 / 295.0 | 963.3 | yes | 0 |

Evidence: [`evidence/verification/before-after/`](../../evidence/verification/before-after/).
These three runs were back to back on the same machine and settings.
`c259cfa` and `9271bcb` ran from clean detached worktrees of those revisions,
each with its own `dist`; `14f9687` ran from this worktree (clean `src`).

- **The Phase 2 local acknowledgement is unchanged by Phase 4** (±1%). The
  difference from the original Phase 2 evidence (240 ms) is not a Phase 4
  effect: `c259cfa` measures the same as HEAD today.
- **The Phase 1 sync write is about 11% slower since #32** (634.7 →
  705.5 ms median). #27–#31 did not change it. It matches the extra Git
  processes on the publication path in §1 (25 → 29 for a sync write since
  #27); the individual processes were not broken down. Phase 1 has no
  explicit latency target here, so it is recorded as a regression, not a
  gate failure.

## 8. Live GitHub (separate from everything above)

### Today: read-only re-check of the #28 probe refs

```sh
corepack pnpm build && GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
  node scripts/multi-ref/probe-github-multi-ref.mjs --run-id 20261129T1545Z-verify33 \
    --reuse-run 20261129T0330Z-multiref --refs 5 --samples 5 --out evidence/verification
```

Evidence: [`20261129T1545Z-verify33-github-probe.json`](../../evidence/verification/20261129T1545Z-verify33-github-probe.json)
(`14f9687`, Apple Git 2.54.0, HTTPS, credential from `gh auth token` held in
process; the evidence was scanned for it).

Guards:

- Through REST, before and after: `teabone113/gitdb_store`, `private: true`.
- The namespace `refs/gitdb-multiref-probe/20261129T0330Z-multiref/` held
  exactly the five #28 refs `db-0`…`db-4`, identical through `ls-remote` and
  REST `matching-refs` and identical to the SHAs acknowledged in the #28
  run. `never-created` was absent.
- **0 pushes** (from the Git process log), and the namespace was unchanged
  afterwards.
- No ref was created, modified or deleted, and no setting or permission was
  read beyond the repository identity.
- No new live refs were needed.

| Measurement (5 refs, 5 samples) | Median / p95 (ms) | Network ops |
| --- | --- | --- |
| Discovery of the namespace | 852.3 / 1,165.1 | 1 (each sample) |
| Batched open, fresh cache | 1,618.3 / 1,687.7 | 1 |
| Sequential open, fresh cache | 8,388.4 / 8,503.2 | 5 |
| Batched open, warm validated | 1,318.0 / 1,463.4 | 1 |
| Sequential open, warm validated | 6,130.7 / 6,222.4 | 5 |
| Batched open, cached | 347.4 / 356.8 | 0 |
| Sequential open, cached | 1,580.5 / 1,598.9 | 0 |

- Discovery returned exactly the five refs at the acknowledged SHAs, with
  0 outside the prefix and 0 ignored. The repository advertisement each
  listing receives was 114 refs, 12,733 bytes; the #28 run's parser could
  not read it over HTTPS, and this run could.
- A batch of the five refs plus the absent ref ran three remote operations:
  a failed fetch (`missingRefs`), one listing and one refetch of five. The
  five opened and the absent ref was `missing` (`absent`).
- **F1 (inferred) live:** the fresh batched opens of samples 2 and 3 failed 2 and 1
  refs respectively (`opened` at the tip: 3/5 and 4/5). The other three
  fresh, and all warm and cached batched opens, opened 5/5 at the tip. The
  fresh batched median includes those two samples.
- Not measured live: discovery of 1,000 refs (it needs live seeding at a
  scale no one approved), provider limits on refspecs per fetch (none hit at
  5), and live group latency (provider gate).

### Prior live evidence reused (labelled, not re-run)

| Issue | Run | Revision | What it shows |
| --- | --- | --- | --- |
| #27 | `20261129T0053Z`, `0105Z`, `0112Z`, `0120Z-fullref` | `a612e79` era | custom ref round trip, discovery, leased advance and stale refusals on GitHub; **probes 11/12: `--atomic` is not all-or-nothing** |
| #28 | `20261129T0330Z-multiref` | `66e5d41` | five refs created by conditional initialization; live discovery 917.5 ms; batched versus sequential opens |
| #31 | `20261129T075723Z-group-transport-guard` | #31 working tree | GitHub refused with 0 network; re-run today on `14f9687` (provider gate) |
| #13 | `20261128T2102Z`, `2314Z` | `023844b`, `bce4768` | live 1/4/16-writer coordination on branches: one shared ref 0.19–0.27/s against independent refs 0.21 → 0.88 → 1.95/s (16 writers: 7.2×), 0 indeterminate, every audit healthy |
| #20 | `20261128T0929Z` | Phase 2 | live single-owner factory and handover |

The 1/4/16-writer scaling and the factory workload were **not** run live
today. A live run would create about 50 new refs, which is more than the
"strictly bounded" allowance. The #13 live evidence above answers the same
shared-versus-independent question on GitHub branches.

## Target audit: #25 and #27–#32

Status words:

- **met** / **missed**: measured.
- **met (prior)**: from earlier pinned evidence, not re-measured today. The
  code changed since; the revision is named.
- **not measurable**: blocked by a gate or provider.
- **n/a**: belongs to another issue.

"Today" means `6dbc2bc`/`14f9687` (production `src` = `3752cdc`).

| Target (source) | Kind | Status | Evidence |
| --- | --- | --- | --- |
| Custom-ref local operations ≤10% median overhead versus branch (#25, #27) | provisional | **met** today: −0.44% … +1.34% in every mode and operation | §1, `20261129T1217Z-local-bench.json` |
| No new network operation on the Phase 2 local transaction path (#27) | mandatory | **met** today: 0 for local-first open and write, and for cached opens | §1, §7 |
| Live custom-ref round trip, discovery, atomic publication/rejection probed (#27) | mandatory gate | **met (prior)**: probes 1–12, runs `20261129T0053Z`…`0120Z-fullref`, `a612e79`; probes 11/12 prove that GitHub's `--atomic` is not all-or-nothing (hard blocker, see the provider gate) | `evidence/full-ref/` |
| Local discovery of 10,000 refs < 250 ms median (#25, #28) | provisional | **met** today: 61.9 ms median at 10,000 refs | §2 |
| One listing, no per-ref network listing (#28) | mandatory | **met**: exactly 1 `ls-remote` per discovery, 0 fetches | §2 |
| One fetch per bounded batch; no hydration of unselected databases (#28) | mandatory | **met**: 1 fetch per batch for 1/10/100 refs; 0 unselected tips hydrated; objects = template + 4 × K | §2 |
| Warm batched open of 100 refs ≥ 3× sequential remote-validated (#25, #28) | provisional | **met** today: 6.46× / 6.59× / 6.58× (N = 100 / 1k / 10k) | §2 |
| Explicit cached open: 0 network operations (#25, #28) | mandatory | **met**: 0 in every cached sample, hermetic and live | §2 |
| Bounded resources (#28) | mandatory | **met**: `batchSize` ≤ 1000, `concurrency` ≤ 64; peak RSS per open is reported in §2 | §2 |
| Live discovery of 1,000 refs < 2 s (#25, #28) | provisional | **not measured**: it needs 1,000 live refs, a large live seeding that no one approved; only the 5 existing probe refs were re-read (§8) | §8 |
| Healthy batched open of every selected ref (#28 functional) | mandatory | **missed (F1, RED)** | F1, §2 failed-attempt counts |
| Multi-ref conflicts: Phase 3 typed info per ref, same-handle refresh, explicit re-evaluation (#29) | mandatory | **met** (tests today, `multi-ref-conflict-refresh` and #33 suite); no implicit callback retry (callbacks = attempts in every #33 workload) | tests, §3, §6 |
| Zero extra remote requests on successful uncontended transactions for conflict reporting (#29) | provisional | **met** today: 1 push and 0 fetch per success (§3: 0 successes with extra network; §4: 0 other network operations) | §3, §4 |
| Multi-ref conflict detection and refresh at 1/4/16 writers (#29) | benchmark | **met (prior)**: `20261129T065952Z-conflict-refresh-local.json`, `d6863e3` (not rerun; the group-level contention is measured today in §3 and §6) | CONFLICT-REFRESH.md |
| Preparation ≤10% one-ref regression, proportional to touched refs and data (#30) | provisional | **met (prior)**: `20261129T064010Z`/`064154Z-local-group-staging.json`, `c6f81b7` (not rerun) | STAGING.md |
| 2/5/10 stage, publish all or none; overlapping → exactly one winner; disjoint → no logical conflict; read dependencies guarded or refused (#25, #30, #31) | mandatory | **met** today (tests, independent caches, exactly-once audit) | #33 suite, `cross-database-*` |
| 1 atomic push per successful 2/5/10-ref transaction (#25, #31) | mandatory | **met** today: 1 push, 0 other network operations in every sample | §4 |
| 10 small refs ≤ 2× a matched 1-ref **live** publication (#25, #31) | provisional | **not measurable** at this gate: GitHub is refused (provider gate). Hermetic proxy: **missed**, 3.62× (was 2.21× before the #32 durable record). Follow-up live with the opt-in on `b334a51`: **missed, narrowly**, 2.13× by median from 3 samples ([follow-up](#live-benchmarks-with-the-github-opt-in-b334a51-2026-11-29-utc)) | §4 |
| Group materially faster than sequential pushes (#31) | provisional | **met** (hermetic): 2.8× at 10 refs | §4 |
| Recovery: batched reconciliation, no per-ref fetch; idempotent; no partial retry (#32) | mandatory | **met** today: 1 fetch for 2/5/10 refs, healthy and unavailable; tests | §5 |
| Lost ACK, restart, ancestry recovery after later advances; unknown stays unknown (#32) | mandatory | **met** today (tests at 2/5/10 refs plus the factory lost-ACK case) | tests |
| 16 independent workers ≥ 4× confirmed throughput versus one shared ref (#25, #33) | provisional | **met** today: 12.7× with separate caches, 6.6× with a shared cache | §3 |
| Zero logical ref conflicts under healthy disjoint workloads (#33) | mandatory | **met** today: 0 conflicts at 4 and 16 writers; disjoint groups both publish | §3, tests |
| Factory lease/step/run, explicit refresh/retry; no duplicate claim, orphan or silent overwrite (#33) | mandatory | **met** today: tests and the 1/4/16-worker benchmark audit | §6 |
| Local-first single-owner operation and handover contract unchanged (#25, #33) | mandatory | **met** today | §7, tests |
| Phase 2 local latency targets (warm reopen < 100 ms, single local transaction < 200 ms; met only with the real Git binary in Phase 2) | provisional (Phase 2) | **not re-measured** with the Phase 2 profile. The factory ack drifted 240 → 276 ms with PATH `git`; see §7 | §7 |
| Conditional deletion / archive / restore; mixed active/archive population (#25) | — | **n/a** here: #39, which depends on #33 (since delivered after this gate on the same line) | [LIFECYCLE.md](LIFECYCLE.md) |

## GitHub provider gate

- **Atomic multi-ref publication on GitHub: unsupported, fail closed.** #27
  probes 11 and 12 (prior, `20261129T0105Z`/`0112Z`/`0120Z-fullref`) proved
  two things. An `--atomic` push applied a valid update while refusing a
  hidden ref, and a lost atomic race reported an update that did not land.
  #31 refuses GitHub for every spelling before anything is claimed.
- Today's non-mutating re-check
  ([`20261129T134053Z-group-transport-guard.json`](../../evidence/verification/20261129T134053Z-group-transport-guard.json),
  `14f9687`): GitHub HTTPS, scp-like SSH, SSH URL and a named remote are all
  `provider`-refused, with **0 network operations and 0 pushes**. The local
  files-backend control is refused with `refStorage`; the local reftable
  control is certified.
- No new live group was attempted, no restriction was weakened, and no live
  group latency is claimed.
- **Custom refs and discovery on GitHub: supported** (#27 probes 1–6, 9;
  #28 live run; today's read-only re-check in §8).


## Reproduce

```sh
corepack pnpm build
# All hermetic evidence, sequentially, into evidence/verification/ (about 3 h on the reference machine):
sh scripts/verification/run-phase4-verification.sh
# Or single steps: repro full-ref matrix tasks factory publication recovery transport localfirst
sh scripts/verification/run-phase4-verification.sh matrix
# Tables
node scripts/multi-ref/summarize-multi-ref.mjs evidence/verification/<stamp>-local-bench.json
node scripts/revision-aware/summarize.mjs --in <dir with the tasks JSON> --out <file>
# The F1 reproducer alone (exit 1 while open)
node scripts/multi-ref/repro-batch-open-group-block-race.mjs --refs 10 --rounds 40
# Live, read-only, opt-in (see §8)
GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
  node scripts/multi-ref/probe-github-multi-ref.mjs --run-id <id> --reuse-run 20261129T0330Z-multiref \
    --refs 5 --samples 5 --out evidence/verification
# Matched before/after of the Phase 2 factory: in a clean detached worktree of each revision, built
node scripts/local-first/run-local-first.mjs --target local --profiles p1-small --sections factory --out <dir>
```

Repetitions:

| Benchmark | Repetitions |
| --- | --- |
| #27 | 31 samples after 3 warm-ups |
| Matrix | 5 samples after 1 warm-up per cell, 21 discovery samples |
| Tasks | 1 run per scenario, 2 tasks per writer |
| Factory | 1 run per worker count, 96 transitions each |
| Publication | 21 samples after 3 warm-ups |
| Recovery | 15 samples after 2 warm-ups |
| Local-first factory | 24 transitions per variant, 1 run per revision |
| Live | 5 samples |

How the evidence was produced: the runner first ran `repro` and `full-ref`
on `6dbc2bc`. Its first matrix run was stopped (the harness limits are
explained above, and `matrix-aborted-6dbc2bc.log` records it). The runner
then ran `tasks` through `localfirst` on `14f9687`. The matrix run in that
second pass was stopped by the agent harness's 2-hour limit for background
commands, before it wrote its JSON (`matrix-killed-14f9687.log`). The
matrix was then rerun detached, one population per process
(`matrix-<N>.log`). `runner.log` has the UTC time and revision of every
step.

## Check, test and build

On `ee6a309` (`src` identical to `3752cdc`), Apple Git 2.54.0, Node
22.12.0:

| Command | Result |
| --- | --- |
| `corepack pnpm check` (Biome + `tsc --noEmit`) | pass: 232 files, no fixes |
| `corepack pnpm test -- --maxWorkers=4` | **68 files, 1,015 tests, all passed** (1,173.6 s). This includes `package-metadata` (browser-safe entry and import graph), `browser-github-store`, `encrypted-adapter-parity`, `github-encrypted-store`, `local-encrypted-store`, `multi-database-verification` (11, new) and `publication-mode-parity-sql` (32: 16 scenarios × branch and custom ref) |
| `corepack pnpm build` | pass |

Workers were bounded to 4, as in the #31/#32 verification, so that the
multi-process Git suites do not starve each other. On its own,
`multi-database-verification` takes about 6 minutes (11 tests).

The suite passes although F1 is real. No existing test opens several fresh
refs concurrently through one cache under load, which is exactly the path
the repro exercises. No failing test was added to the suite: the red result
is kept as a reproducible script (exit 1) and raw evidence, so the
regression gate stays green for everything else. A fix for F1 should add
the repro as a regression test.

## Limits of this verification

- **F1 affected the original measurements.** Every hermetic latency in §2 excludes failed
  measurements. Each failure is recorded and the measurement repeated. The
  live fresh batched median includes two partly failed samples.
- One machine, one vantage point, `git` from PATH (the macOS `xcrun` shim
  adds about 10 ms per Git process; see docs/local-first). p95 over fewer
  than 20 samples is the worst sample.
- No wire byte counter exists for Git's local transport. Bytes are reported
  as received pack bytes (fetch) and remote object growth (push).
- The 1/4/16-writer workload is #13's claim/complete cycle on custom refs
  (one process per writer). The factory benchmark runs its workers as async
  loops in one Node process, with Git in child processes.
- #29 and #30 benchmarks were not rerun. Their prior pinned evidence is
  labelled in the audit. The group paths they measure ran in §3–§6 today.
- No live group publication, no live 1/4/16 writers or factory run, and no
  live 1,000-ref discovery (see §8 and the provider gate).



