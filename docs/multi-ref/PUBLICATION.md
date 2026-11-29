# Atomic publication of cross-database transactions (#31)

Phase 4 (#25), fourth slice, on top of custom refs (#27), the shared cache
(#28), typed multi-ref conflicts and refresh (#29) and transaction staging
(#30). `transactAcross` now publishes a staged transaction for real: every
participant candidate in **one** `git push --atomic`, with an explicit
expected-old lease per ref, through the only transport whose all-or-nothing
behavior GitDB can establish. Everywhere else, including GitHub, it fails
closed before the callback runs.

**Durable group recording and recovery after a restart** is #32
([RECOVERY.md](RECOVERY.md)): the default recorder of the seam below is now
the durable group journal. Lifecycle moves and deletions (#39) use this
same publication with a push fence, see [LIFECYCLE.md](LIFECYCLE.md).
**Not here:** Phase 5 journals. No live GitHub publication: GitHub
is refused (see the provider blocker below).

## Supported transport (the certified path)

The publisher (`src/native-git/native-git-group-publication.ts`,
`certifyGroupTransport`) checks every requirement **twice**: in its
admission check, before anything is claimed or the callback runs, and again
under every participant's publication guard right before the push. Any
failure is `GitDbGroupTransportUnsupportedError` (a
`GitDbRevisionWriteUnavailableError`) with a `requirement`; nothing is
claimed, executed, staged, recorded or pushed, and no participant is ever
published on its own instead. All checks are local (Git configuration and
the repository on disk): no network operation.

| # | Requirement | Refused as | Why it matters |
| --- | --- | --- | --- |
| 1 | The participants' remote resolves (named remote, `insteadOf`/`pushInsteadOf`, through the #29 resolver `resolveRemoteRepository`) to exactly one fetch and push endpoint | `unverifiedRepository` | A fetch/push split or several URLs could send the group elsewhere |
| 2 | That endpoint is not rewritten again, and resolves to the same repository at the push as at admission | `endpoint` | The push is sent to the resolved endpoint itself, so neither a remote name nor a rewrite can route a validated group to another repository |
| 3 | Git's local transport: a path or `file://` URL, which runs the stock `git receive-pack` of the same Git installation (`--receive-pack=git-receive-pack` explicitly) | `provider` | Hosted providers are not verified to apply every update or none; GitHub is known not to (below) |
| 4 | A bare repository with **reftable** ref storage | `repository`, `refStorage` | One reftable transaction is one table appended atomically. The files backend renames ref locks one after another, so an interrupted commit or a concurrent reader sees part of the group (the existing note on `updateRefsAtomically` says the same for local ref transactions) |
| 5 | No `receive.hideRefs` / `transfer.hideRefs` | `hiddenRefs` | **Reproduced locally** (test "stock receive-pack applies part of an atomic push with a hidden ref"): stock Git 2.54 refuses the hidden ref and applies the other update of the same `--atomic` push, exactly GitHub's probe 11 |
| 6 | No `receive.procReceiveRefs`; atomic pushes advertised | `procReceive`, `atomicDisabled` | A proc-receive hook updates refs outside the atomic transaction |
| 7 | Neither cache nor repository shallow; no participant is a symbolic ref there, **reachable or dangling** | `shallow`, `symbolicRef` | receive-pack refuses shallow and aliased updates one by one before its atomic transaction. A *dangling* symbolic ref (referent absent) is omitted by `for-each-ref`, and stock Git 2.54 then "creates" it by writing the undeclared referent while reporting the alias created (reproduced, #31 review). Every participant the batch `for-each-ref` does not list (normally only the absent refs of create-only leases) is therefore read raw with `git symbolic-ref --quiet --no-recurse`: exit 0 is refused as `symbolicRef`, any lookup failure other than "not a symbolic ref" as `repository`. Listed (existing) refs cost no extra process |
| 8 | No nondefault `GIT_NAMESPACE` in this process's environment | `namespace` | Git's local transport passes `GIT_NAMESPACE` to receive-pack, which then writes `refs/namespaces/<ns>/refs/...` while reporting the plain names created (reproduced with stock Git 2.54, #31 review); the certified ref set and the attempt's repository key do not name a namespace. The push itself is run with `GIT_NAMESPACE` removed, so a namespace that appears after the check under the guards is not passed on: receive-pack writes exactly the verified names |
| 9 | A direct path or canonical `file://` URL with no parent components or tilde expansion, and no nested `.git` at the bare endpoint | `endpoint` | Git may follow a parent component after a symlink differently from Node's path or URL normalization, and receive-pack checks `<path>/.git` before `<path>`. The guard refuses both layouts and rechecks the resolved physical path before sending |

**The environment receive-pack sees.** Git's local transport clears its
repository-local variables (`local_repo_env`: `GIT_CONFIG`,
`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`, `GIT_DIR`, `GIT_COMMON_DIR`,
`GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, …) before it
runs receive-pack. Requirements 4–7 inspect the repository with exactly
those variables removed, so the inspection reads the configuration
receive-pack reads (the repository's own file plus global/system files,
`GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM`/`GIT_CONFIG_NOSYSTEM`/`HOME`, which
receive-pack inherits too). Reproduced with stock Git 2.54 (#31 review):
with an ambient `GIT_CONFIG=/dev/null`, `git config --get-regexp` on the
repository exits 1 (no configuration) while receive-pack still honors its
`receive.hideRefs` and splits the push; a `GIT_CONFIG_COUNT`/`git -c`
`receive.hideRefs` reaches `git config` but not receive-pack. The cache
side (requirements 1–2) uses the #29 resolver, which now reads
`url.<base>.insteadOf` rules with `GIT_CONFIG` removed: `GIT_CONFIG`
redirects only `git config` itself, so an explicit-URL remote is keyed and
pushed through the rewrite Git really applies (before, the override hid
the rule from the resolver while `git push` still followed it). Named
remotes were already resolved by `git remote get-url`, which ignores
`GIT_CONFIG`. An ambient `GIT_CONFIG` is otherwise harmless and a group
publishes normally under it (tested).

Server hooks (`pre-receive`, `update`, `reference-transaction`) are allowed
and tested: each refusal fails the whole atomic push. A hook that itself
writes refs, a repository reconfigured between the check under the guards
and receive-pack reading its configuration (including a symbolic ref
created there in that window), or a `GIT_EXEC_PATH` pointing at a
non-stock receive-pack, is outside the guarantee. So are other ambient
variables that change what the *cache side* runs (`GIT_DIR`,
`GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_CONFIG_PARAMETERS` and the
like): they apply equally to the stores' own Git commands and to the group
push, and were not reviewed as group-specific mismatches beyond
`GIT_CONFIG`. A `GIT_NAMESPACE` introduced after a refused push could
skew the #29 conflict *observation* (an ordinary fetch), never the push. A re-pointed remote
is detected between admission and the push; one re-pointed between opening
the handles and the transaction is not (as for single-ref writes), but the
leases are exact SHAs.

### Provider blocker: GitHub

Follow-up live evidence (research only, no admission change):
[GITHUB-ATOMIC.md](GITHUB-ATOMIC.md). Fenced custom-ref groups, including
lifecycle groups, did not partially publish under injected races, D/F
collisions or policy refusals. Per-ref ACKs were wrong in every failed
atomic push. Branch protection and rulesets are untestable on this plan.

GitHub is refused (`requirement: "provider"`, message naming #27 probes 11
and 12) for HTTPS, SSH and named-remote spellings. Prior live evidence
([full-ref/README.md](../full-ref/README.md#live-github-capability-probes),
`evidence/full-ref/`, runs 0105Z, 0112Z and 0120Z):

- probe 11: an `--atomic` push of a valid custom-ref advance plus a hidden
  ref **applied the valid advance** while refusing the hidden ref;
- probe 12: in a failed atomic race the loser's second ref was **reported
  updated although it did not land**.

GitDB's client-side refusal of provider namespaces prevents only the observed
case; rulesets, protection or hooks were not probed, and an advertised
`atomic` capability, ref-namespace filtering, a healthy push, an operator
assertion or a read-back do not establish all-or-nothing behavior. A
read-back can diagnose a partial publication but cannot undo it. The unsafe
probe was not repeated. Instead, a **non-mutating guard check** runs the
admission check against the private test repository with zero network
operations and zero pushes:

```sh
corepack pnpm build && node scripts/multi-ref/check-group-transport.mjs
```

Evidence: see "Results" below. Consequently the **live latency target**
(10 small refs ≤ 2× a matched single-ref live publication) **cannot be
measured** on GitHub: no group is ever sent there. Only hermetic numbers
exist.

## Publication

`transactAcross` → admission (above) → claim → readiness → callback →
staging (#30) → `NativeGitGroupPublisher.publish`:

1. **Exact candidates.** Every offered candidate must be the staged group
   participant of its own store (a module-internal registry,
   `nativeGitGroupAccess().candidate`: candidates are never taken from the
   caller), of this transaction, for its ref and prefix; refs are distinct.
   One `git cat-file --batch` (replace objects disabled) checks that each
   candidate commit's only parent is exactly its lease (a root commit for a
   create-only lease) and that it carries exactly one `GitDB-Transaction`
   trailer equal to the group id.
2. **Guards, in group order.** Each participant's same-cache publication
   guard (the Phase 2/3 `#whileLocalRefPublished` boundary, now
   `#acquirePublicationGuard`): local-first commits must be in the base's
   history, no local-first attempt in flight, and the local committed ref
   locked at its verified value. Acquired in ref order (the same total order
   in every process), released in reverse order in `finally`. A single-ref
   publication of a participant on the same cache waits for the group and
   then loses its lease (tested).
3. **Readiness again, under the guards.** More than "no unpublished
   local-first work": no pending remote-authoritative attempt (a lost
   single-ref acknowledgement recorded after the claim refuses the group
   with `GitDbPublicationPendingError`, tested), no unresolved or unpublished
   local-first work (`NativeGitModeConflictError`, tested). Then the
   transport is certified again and compared with the admission.
4. **#32 seam.** `recorder.record(attempt)` (group id, repository key,
   cache, every ref/prefix/lease/candidate), then each candidate is marked
   offered (never offered twice), then the push, then
   `recorder.settle(attempt, outcome)` under the same guards. #31 shipped a
   no-op recorder; #32 makes the durable group journal the default
   ([RECOVERY.md](RECOVERY.md)).
5. **One push:** `git push --atomic --porcelain --no-verify
   --no-follow-tags --no-signed --receive-pack=git-receive-pack
   --force-with-lease=<ref>:<expected or empty>... -- <endpoint>
   <candidate>:<ref>...`. The internal participant list is (ref, expected,
   new) updates, so exact leased deletions and moves (#39) add entries
   without changing this path; none is exposed here.
6. **Classification** (`classifyGroupPush`):

| Report | Outcome |
| --- | --- |
| exit 0, every ref `*` (create-only) or ` ` (fast-forward) | acknowledged |
| nonzero exit, every ref `[rejected]` (client), one `stale info`/`fetch first`/`non-fast-forward`/`already exists` | definite conflict (the client never sent the updates) |
| nonzero exit, every ref `[remote rejected]`, receive-pack's `cannot lock ref '<participant>': is at … but expected …` | definite conflict (certified transport: one transaction or none) |
| nonzero exit, every ref `[remote rejected]`, other reasons (hooks) | definite rejection, `GitDbGroupPublicationRejectedError` with per-ref reasons |
| anything else: lost/incomplete report, `[remote failure]`, mixed (some updated with a nonzero exit, GitHub probes 11/12), `=` up to date, client refusal without a stale lease | **unknown** |

7. **Acknowledged:** each store turns its staged candidate into the
   published pin from the staged view (no fetch, no observation), the #30
   seam verifies every acknowledgement (candidate, manifest, base) and
   promotes all handles in one synchronous step, or invalidates them as a
   group (#30, unchanged).
8. **Definite conflict:** after the guards are released, the #29 seam
   `observeMultiRefConflict` observes the exact participant set once (one
   batched exact-ref fetch) **through the certified endpoint**, if the
   remote still resolves to the repository the push was sent to; otherwise
   nothing is fetched and every participant is `unavailable`. Result:
   `GitDbMultiRefConflictError` (`stale` / `notShownStale` / `unavailable`).
   The caller refreshes with `refreshConflictedHandles`, re-evaluates and
   retries explicitly; the callback is never re-run by GitDB.
9. **Unknown:** `GitDbGroupPublicationUncertainError` with
   `transactionId`, `repository` and every participant's `ref`, `prefix`,
   `expectedRevision` and `candidateRevision`. Nothing is installed or
   confirmed, nothing is retried or observed, and no non-commit is inferred
   from old tips. A stale writer cannot overwrite a landed group (its lease
   is the old base, tested); refreshing with `target: candidateRevision`
   shows whether it landed.

The uncontended success path runs **one network operation** (the push):
no observation, ls-remote or fetch (asserted for 2/5/10 refs).

## Test matrix

[`tests/cross-database-publication.test.ts`](../../tests/cross-database-publication.test.ts)
(real temporary reftable bare remotes over `file://`, the shared #30 fleet in
[`tests/support/group-fleet.ts`](../../tests/support/group-fleet.ts)):

| Area | Covered |
| --- | --- |
| 2 / 5 / 10 refs, success (public `transactAcross`) | exactly 1 network operation (the atomic push); every ref advanced to a direct child of its base with the common trailer; unrelated files byte-identical; handles promoted (`published`), equal to cold opens; other remote refs unchanged; no staging refs left; handles released |
| 2 / 5 / 10 refs, stale lease | another writer advances one participant after the claim: `GitDbMultiRefConflictError` for the exact participant set (1 `stale` with observed revision, n−1 `notShownStale`), repository equal to the handles' identity, 1 push + 1 observation fetch, no ref advanced, no candidate commit on the remote, handles unchanged; `refreshConflictedHandles`, re-evaluation and an explicit retry publish |
| Server-side lease race | the client lease check passes and a `pre-receive` hook moves one ref: `[remote rejected] (atomic transaction failed)` classified as a definite conflict, nothing landed |
| Absent refs | create-only leases create root commits; a create-only lease made stale by another writer refuses the group (`stale`, expected `null`), the other absent ref stays absent |
| Local visibility | held inside the guards before the push: readers and remote unchanged; the recorded attempt carries group id, repository, every exact lease; after the push all handles serve their candidates |
| Contention | overlapping groups ({r0,r1} vs {r1,r2}, private caches, released together) × 3 rounds: exactly one winner, the loser gets the conflict and none of its candidates lands; disjoint groups released together both publish |
| Read dependencies | write skew refused with 0 network operations; a guarded invariant (both writers bump the read participant) gives exactly one claim |
| One update refused | an `update` hook declining one ref and a `pre-receive` refusal: `GitDbGroupPublicationRejectedError` with per-ref reasons, no ref changed, 1 push, handles unchanged |
| Unknown outcomes | lost acknowledgement after a landed push (mixed report), no report with nothing landed, receive-pack dying in `reference-transaction`: all `GitDbGroupPublicationUncertainError`, nothing installed; a stale writer cannot overwrite; report classification unit cases (GitHub probes 11/12 shapes, `[remote failure]`, missing lines, `=`) |
| Same-cache guards | a pending single-ref attempt recorded after the claim; local-first commits after the claim; a concurrent single-ref publication on the same cache serializes and loses its lease |
| Uncertified transports (before the callback, 0 network operations, never claimed) | files backend, `receive.hideRefs`, `transfer.hideRefs`, `receive.procReceiveRefs`, `receive.advertiseAtomic=false`, symbolic participant ref, shallow repository, `pushurl` split; GitHub HTTPS/SSH/scp-like and another hosted URL (admission only, zero Git network operations) |
| Ambient environment and raw symbolic refs (#31 review; every public case writes in its callback, so an admitted group would push) | `GIT_CONFIG=/dev/null` with the repository's `receive.hideRefs` (visible ref at its exact base + create-only hidden ref): `hiddenRefs` at admission, callback never run, 0 network operations, every remote ref unchanged; the same override hiding an explicit-endpoint `insteadOf` that routes a certified decoy to a hiding repository: `hiddenRefs`, both repositories unchanged; `GIT_CONFIG` + `hideRefs` introduced during the callback: `hiddenRefs` under the guards, 0 pushes; a valid group under `GIT_CONFIG` publishes in 1 push. Symbolic participant to an unselected existing ref and a **dangling** one (both participants absent): `symbolicRef` at admission, referent still absent/unchanged, alias still symbolic; a dangling alias created during staging: `symbolicRef`, 0 pushes. Process smoke: 0 `symbolic-ref` processes for existing participants, exactly 2 per absent participant per transaction (admission + guards) with absent refs still created. `GIT_NAMESPACE=fixture` at admission (two create-only refs): `namespace`, no `refs/namespaces/` ref, nothing changed; introduced during the callback: `namespace`, 0 pushes; introduced after the check under the guards (recorder seam): the push writes the exact verified names, no namespaced ref. On `e4310b2` 9 of these 11 fail (split pushes reported uncertain, an undeclared referent or namespaced refs "created" and reported success); the reachable-symref and valid-`GIT_CONFIG` cases already passed. The #29 suite adds: an explicit URL rewritten by `insteadOf` keeps its repository identity (and conflict repository) under `GIT_CONFIG=/dev/null` (fails on `e4310b2`) |
| Endpoint routing | a named remote rewritten by `insteadOf` publishes to the resolved endpoint; re-pointing `origin` to a mirror with identical refs after admission refuses before the push (both repositories unchanged); a rewritten endpoint, parent components after a symlink, and a nested `.git` are refused; re-pointing after a refusal makes every observation `unavailable` with no fetch |
| Candidate integrity | a publisher offering swapped candidates is refused before any network operation |

The #30 staging suite runs unchanged on the shared fleet; its public-entry
test now fails closed on its files-backend remote (`refStorage`).

## Results

### Guard check against the private GitHub test repository (non-mutating)

Evidence:
[`20261129T075723Z-group-transport-guard.json`](../../evidence/multi-ref/20261129T075723Z-group-transport-guard.json)
(build of the #31 working tree, Apple Git 2.54.0, Node 22.12.0). Every
GitHub spelling of `teabone113/gitdb_store` (HTTPS, scp-like SSH, SSH URL,
named remote `origin`) is refused with `provider`; the local files-backend
control is refused with `refStorage`; the local reftable control is
certified. **0 network operations and 0 pushes** in every case (logged Git
processes: `remote get-url` and `config` only, plus local `rev-parse`,
`config` and `for-each-ref` on the local controls). No credential was used,
no GitHub ref, permission or setting was read or changed.

### Benchmark: hermetic publication, 1 vs 2/5/10 refs

```sh
corepack pnpm build && node scripts/multi-ref/bench-group-publication.mjs --samples 21 --warmup 3
```

Evidence:
[`20261129T081057Z-local-group-publication.json`](../../evidence/multi-ref/20261129T081057Z-local-group-publication.json),
revision `083eef0` (clean `src`), Apple M1 Pro (8 cores), darwin 27.2.0,
Apple Git 2.54.0, Node 22.12.0, `file://` reftable bare remote. 21 samples
after 3 warm-ups, group and sequential alternating order per sample; the
fixture is described in the script header (matched refs: 20 seed rows,
`everyMutation` snapshots, one inserted row per ref per sample, 200
untouched refs). Every group sample was confirmed (each group ref advanced
by exactly one commit per sample), 0 candidate staging refs left.

*Publication* is the publisher's `publish` (group: candidate validation,
guards, readiness and transport recheck, push, acknowledgement) or the
staged `publish()` of an ordinary write (single/sequential: guard, durable
attempt record, push, settlement). *Total* is the whole transaction
(claim, callback, staging, publication, promotion). *Admission* (group only,
before the callback) is not part of publication.

| Refs | Path | Publication median / p95 (ms) | Total median / p95 (ms) | Admission median (ms) | Pushes | Other network ops | Git processes | Remote growth (KiB) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | group | 382.2 / 420.6 | 1256.5 / 1318.5 | 160.7 | 1 | 0 | 46 | 44 |
| 1 | single write (matched) | 618.6 / 642.0 | 1226.8 / 1256.7 | — | 1 | 0 | 43 | 44 |
| 2 | group | 498.1 / 516.9 | 1417.4 / 1461.9 | 162.5 | 1 | 0 | 76 | 88 |
| 2 | sequential | 1236.6 / 1268.6 | 2434.8 / 2510.1 | — | 2 | 0 | 86 | 96 |
| 5 | group | 822.6 / 845.3 | 1915.5 / 2005.3 | 163.2 | 1 | 0 | 166 | 184 |
| 5 | sequential | 3133.2 / 3204.2 | 6099.9 / 6229.2 | — | 5 | 0 | 215 | 188 |
| 10 | group | 1364.8 / 1391.0 | 3047.8 / 3130.9 | 162.8 | 1 | 0 | 316 | 340 |
| 10 | sequential | 6312.7 / 6412.8 | 12237.1 / 12332.2 | — | 10 | 0 | 430 | 344 |

Network operations were constant in every sample (max = median).

| Target | Result |
| --- | --- |
| 1 atomic push per successful 2/5/10-ref transaction (mandatory) | **met**: 1 push, 0 other network operations, every sample |
| No extra round trip on the uncontended path for conflict reporting | **met**: no fetch, observation or ls-remote |
| 10 small refs ≤ 2× matched single-ref **live** publication | **not measurable**: GitHub is refused, no live group publication exists. Hermetic proxy: 10-ref group publication is **2.21×** the matched single-ref publication (1364.8 vs 618.6 ms; missed), 2.48× in total transaction time (3047.8 vs 1226.8 ms), and 3.57× the 1-ref group publication |
| Materially faster than sequential pushes | **met** (hermetic): 2.5× (2 refs), 3.8× (5), 4.6× (10) faster publication; 4.0× faster total at 10 refs |

Confirmed throughput (one writer, from median totals): 1 ref 0.80 tx/s
(group) vs 0.82 (single); 10 refs 0.33 tx/s = 3.3 confirmed refs/s (group)
vs 0.08 tx/s = 0.82 refs/s (sequential).

Readings and limits:

- The single-ref publication includes a durable attempt record and its
  settlement (fsynced ref updates); the group publication records nothing
  durable yet (#32). The 1-ref comparison therefore flatters the group
  path; #32 will add its own record cost.
- The transport certification costs about 160 ms of local Git processes
  per check (two `resolveRemoteRepository` resolutions, `rev-parse`,
  `config` and `for-each-ref` on the repository) and runs twice per
  transaction (admission and under the guards). **Changed by the #31
  review fixes:** the inspection now runs with receive-pack's environment
  (no extra process), and every participant absent from the `for-each-ref`
  listing adds one local `git symbolic-ref` process per check. The
  benchmark's refs all exist, so its group path runs the same Git
  processes as measured above; the timings above remain the `083eef0`
  measurement and were not rerun. Create-only groups (not benchmarked) pay
  two extra local processes per absent participant per transaction
  (asserted by the process smoke test). The guard-check evidence above
  predates the fixes as well: its certified local control (two absent
  refs) would now also log two `symbolic-ref` processes; the GitHub
  spellings are refused before any of them. It was not cached on
  purpose: it must reflect the configuration at the push. Group publication
  grows by about 109 ms per additional ref (guards, readiness and the
  larger pack), mostly per-participant Git processes (≈30 per ref, total).
- Bytes: no wire byte counter exists for Git's local push transport; the
  remote's object storage grew by about 34 KiB per ref and sample (loose
  objects: journal segment, manifest, the due visible snapshot, trees and
  the commit), the same for group and sequential paths. Limits: at most
  100 participants (#30); every lease and refspec is a command-line
  argument (about 130 bytes per ref), far below `ARG_MAX`.
- Local hermetic numbers only; no live run (provider blocker above).

## Verification

On `083eef0` plus the comment fix in the follow-up commit: `corepack pnpm
check` and `corepack pnpm build` pass. `corepack pnpm test -- --maxWorkers=4`
on `083eef0`: 65 files, 940 tests, 939 passed; the one failure was the
browser import-graph check (`package-metadata.test.ts`) matching the text
`native-git` in a doc comment of the browser-reachable
`src/gitdb/cross-database.ts` (no import). After rewording that comment,
`package-metadata`, `cross-database-staging` (21) and
`cross-database-publication` (33) pass: 64 tests.

### #31 review fixes

On the review-fix commits (on top of `e4310b2`; fix commit `18b9cba`):
`corepack pnpm check` and `corepack pnpm build` pass; focused
`cross-database-publication`, `cross-database-staging`, `package-metadata`
and `multi-ref-conflict-refresh` (#29): 4 files, 89 tests, all passed;
`corepack pnpm test -- --maxWorkers=4`: 65 files, 952 tests, all passed
(Apple Git 2.54.0). The 12 new regressions were run against the `e4310b2`
sources (`git checkout e4310b2 -- src/`): 10 fail there, the 2 expected
(reachable symbolic ref, valid group under `GIT_CONFIG`) pass. No
benchmark was rerun.

## Follow-ups

- **#32 (done, [RECOVERY.md](RECOVERY.md)):** implement `NativeGitGroupAttemptRecorder` durably (record before
  the push under the guards, pin every candidate, settle under the guards),
  block participants of an unresolved group, and resolve
  `GitDbGroupPublicationUncertainError` from its fields (`transactionId`,
  `repository`, every `ref`/`prefix`/`expectedRevision`/`candidateRevision`)
  by candidate ancestry, never by tips. Until then an unknown outcome is not
  remembered across a restart, and candidate staging refs are released
  after the call (landed candidates live on the remote).
- **#39:** add leased deletions and moves to the (ref, expected, new)
  participant list; the classifier needs `-` (deleted) statuses.
- **Providers:** a hosted provider can be enabled only with evidence of
  all-or-nothing behavior for every update it may refuse; none exists for
  GitHub.
