# Durable recovery of cross-database group publications (#32)

Phase 4 (#25), fifth slice, on top of atomic group publication (#31). Every
`transactAcross` publication is now recorded durably in the participants'
shared cache **before** its one atomic push, its candidates and bases are
pinned against cleanup, its participant refs are blocked on the cache until
the group is resolved, and an unknown outcome (a lost or mixed report, a
crash at any point) is resolved after a restart **as one group** from
verified evidence. It generalizes the single-ref recovery journal of Phase 3
(#12, [revision-aware/README.md](../revision-aware/README.md)).

**Not here:** leased deletions, moves and lifecycle participants (#39; the
record format has a per-participant `operation` field for them), Phase 5
journals, any hosted provider (GitHub groups are still refused before
anything is recorded, #31).

## API (Node entry point)

```ts
import {
  readPendingGroupPublications,
  resolveGroupPublication,
  GitDbGroupPublicationUncertainError,
  GitDbGroupPublicationPendingError,
} from "@3xhaust/gitdb"

try {
  await transactAcross({ run, lease }, async (tx) => { /* ... */ })
} catch (error) {
  if (error instanceof GitDbGroupPublicationUncertainError) {
    // Durably recorded; also discoverable after a restart:
    const pending = await readPendingGroupPublications({ cacheDir })
    const result = await resolveGroupPublication({
      cacheDir,
      remote,                      // must certify to the recorded physical repository
      transactionId: error.transactionId,
      retry: false,                // see "Explicit retry"
    })
  }
}
```

| Single ref (#12) | Group (#32) |
| --- | --- |
| `store.readPendingPublication()` | `readPendingGroupPublications({ cacheDir, gitBinary? })` (every unfinished group of the cache), `store.readPendingGroupPublication()` (the group blocking this store's ref) |
| `store.resolvePendingPublication({ attemptId?, retry? })` | `resolveGroupPublication({ cacheDir, remote, transactionId, retry?, gitBinary? })` |
| `GitDbPublicationPendingError` | `GitDbGroupPublicationPendingError` (a subclass: `transactionId`, `participants`; `attemptId` is the transaction id) |
| outcome `committed` / `notCommitted` / `unknown` / `historyViolation` / `notFound` | the same, for the whole group |

Both read functions are local (no network operation, no change).

### Outcomes

`resolveGroupPublication` returns:

| Result | When | Durable effect |
| --- | --- | --- |
| `committed`, `acknowledgement` | the publisher's push (or an explicit retry) was acknowledged | outcome recorded; every participant's confirmed revision advanced to its candidate; blocks and attempt cleared |
| `committed`, `remoteHistory` | one batched fetch showed **every** candidate at its ref's tip or in its verified history, including after later advances of some or all refs | same; the confirmed revision is the candidate, never a later tip |
| `notCommitted`, `conflict` / `rejected` | the publisher's own push was refused as a whole (definite, certified transport) | outcome recorded (no candidate parents: candidates become reclaimable) |
| `notCommitted`, `excluded` | no candidate on the remote and at least one ref advanced append-only past its lease (the others at their lease or advanced too); decided only under every participant's publication guard on a second observation, and only if no violation is recorded | outcome recorded |
| `notCommitted`, `notSent` | the record was never armed (crash or failure while recording): no push was ever sent; decided under the guards with **no network operation** | outcome recorded |
| `unknown` | every ref at its lease (`remoteAtExpected`: an orphaned push may still land), a ref unobservable (`remoteUnavailable`), incomplete history (`historyIncomplete`, for example a shallow cache), another physical repository (`repositoryChanged`), a refused or uncertain retry (`retryRejected`, `retryUncertain`) | nothing; the group stays recorded, pinned and blocking |
| `historyViolation` | mixed candidate evidence (some candidates landed, others not, which one atomic push never produces), or a participant ref deleted or rewritten without its candidate | the first violation is recorded durably; afterwards the group is **never** settled by exclusion; only every candidate on the remote settles it |
| `notFound` | the transaction id is neither recorded nor settled in this cache | — |

Each result carries per-participant evidence (`ref`, lease, candidate,
`observed`, `state`: `landed`, `atExpected`, `excluded`, `deleted`,
`rewritten`, `unavailable`, `incomplete`). Terminal outcomes are idempotent:
repeating the call (also from another process, or after a crash in the
middle of settling) returns the recorded outcome without a network
operation. Unchanged tips after a lost acknowledgement are **never** read as
a non-commit.

### Explicit retry: exact requirements

`retry: true` pushes again only when all of these hold, all checked while
holding every participant's same-cache publication guard (the guard every
publisher of those refs on the cache holds from its record to its
settlement):

1. the group is recorded, armed and has no recorded outcome;
2. the remote certifies (#31, every requirement, unchanged) to the recorded
   physical repository: same real path, device and inode;
3. a fresh batched observation verified **every** participant ref at exactly
   its recorded lease (absent for a create-only lease).

Then exactly the recorded candidate set is pushed as one `git push
--atomic` with every original `--force-with-lease=<ref>:<expected>`. An
acknowledgement settles `committed`; a stale lease is observed and
classified again without another push; a refusal or a report without a
definite outcome leaves the group `unknown` (an orphaned earlier push may
still land). A group with any ref not at its lease (mixed, excluded,
violation, unavailable) is never retried: Git reports a ref already at its
candidate as up to date without checking its lease, so a partial retry
could not be told apart from a landed one. The SQL, the callback and the
logical mutations are never replayed; individual refs are never pushed.

## Durable journal

Module: `src/native-git/native-git-group-journal.ts`. Every record is a Git
ref under `refs/gitdb/groups/` of the shared cache, written with
`core.fsync=committed` and compare-and-swap ref updates:

| Ref | Points at | Kept |
| --- | --- | --- |
| `attempts/<transaction id>` | the attempt record commit: parents = every candidate and every distinct expected base; tree = transaction id, certified repository key, physical endpoint (real path, device, inode), the participants' remote key, and the ordered participants (`ref`, `prefix`, `expected`, `candidate`, `operation: "update"`) | until the outcome's bookkeeping is finished |
| `blocks/<sha256(ref)[0:32]>` | the same record, one per participant ref | same |
| `settled/<transaction id>` | the outcome (self-contained: participants, repository, evidence, observed tips, any violation); a committed outcome has every candidate as parent | indefinitely (one small commit per group) |
| `violations/<transaction id>` | the first history violation | indefinitely |

**Ordering, no multi-ref crash atomicity assumed.** Git's files backend
installs the writes of a multi-ref transaction one after another, so every
step is either one ref write (with verifies in the same locked transaction)
or a batch whose partial application is a defined, resumable state:

1. *Record* (under every participant's publication guard, after the #31
   readiness and transport checks): the record commit, then the attempt ref
   (create-only).
2. *Arm*: every block in one ref transaction (create-only), each verifying
   that the participant's own authority has no pending single-ref attempt.
   The push runs only after every block exists; a partly armed record (an
   interrupted transaction) is `notSent`.
3. *Push* (one atomic push, #31, unchanged).
4. *Settle* (under the guards for the publisher's own outcome): the outcome
   ref (create-only; an exclusion or `notSent` verifies in the same
   transaction that no violation is recorded), then every participant's
   confirmed revision (batched, each verifying its block; per ref on
   failure; never backwards or across a rewrite), then the blocks
   (batched, conditioned on the record), then the attempt ref.

A crash anywhere leaves a state that `readPendingGroupPublications` reports
and `resolveGroupPublication` finishes: `armed: false` → `notSent`;
`outcome` set → steps of 4 finished locally, no network.

**Pins and cleanup.** The record commit keeps every candidate and base
reachable from a ref while the group is unresolved (staging refs are
released after the call as in #31), so `cleanNativeGitCache` and even `git
gc --prune=now` keep them (tested). A committed outcome keeps the
candidates; a non-commit outcome does not, so they become ordinary
unreachable data.

## Blocking

While a block exists, on that cache, for that ref, **whatever the prefix,
remote spelling or publication mode**:

| Operation | Behavior |
| --- | --- |
| remote-authoritative write, initialization, single-ref `resolvePendingPublication` that needs the publication guard | `GitDbGroupPublicationPendingError` under the publication guard, nothing pushed |
| remote-authoritative open | serves the last confirmed view (no network for the block check), like a single-ref pending attempt |
| `refresh()` / validating re-pin of an installed handle, read confirmation | refused (`GitDbGroupPublicationPendingError`); a read never confirms past an unresolved group (the confirmation verifies the block's absence in its ref transaction) |
| new `transactAcross` including the ref | refused at the claim, before the callback, 0 network operations |
| `sync` publication | refused under the guard |
| `localFirst` | local commits stay allowed (zero network); `flush()`/`sync()` are refused before the push (`rejected`, cause `GitDbGroupPublicationPendingError`) |
| new single-ref record on the ref | refused in the record's ref transaction (`verify` of the block), even through another remote spelling |

Refs outside the group are unaffected (tested from this process and from
another process during an unresolved group). The block is per cache and
ref name: a cache that serves two repositories with the same ref name
blocks that ref for both until the group is resolved (conservative). Other
caches are not blocked; their leases are exact SHAs, so they can never
overwrite a landed candidate (#31).

## Binding to the certified repository

The record holds the repository key **and** the physical endpoint of the
certified #31 transport: the bare repository's real path, device and inode.
Resolution certifies the given `remote` again (every #31 requirement:
local transport, reftable, no hidden refs or proc-receive, no symbolic
participant, not shallow, no `GIT_NAMESPACE`, canonical endpoint) and
refuses to observe (`unknown`, `repositoryChanged`, nothing fetched) unless
it reaches the same physical repository. A remote spelling may differ (for
example a symlink to the recorded repository is accepted); a re-pointed
symlink, a repository replaced at the same path, or another repository's
remote is refused (tested). The device and inode are re-checked after the
fetch; a change makes the observation unattributable (`repositoryChanged`).
The publisher now also compares device and inode between admission and the
push (#31 compared the endpoint and real path). No #31 guard was relaxed;
the observation fetch runs with `GIT_NAMESPACE` removed.

## Observation

One `git fetch` of exactly the participant refs (`+<ref>:<private pin>`
each, no listing, no tags) through the certified endpoint, reusing the #29
observer (`observeRefsPinned`); pins are held while the ancestry is walked
and dropped afterwards. A ref absent on the remote makes Git fail the batch;
the observer then fetches the remaining refs again (one extra fetch per
round of absent refs, so a create-only group that did not land costs two
fetches). Per participant: `landed` when the candidate is the tip or `git
merge-base --is-ancestor candidate tip` succeeds; otherwise the tip must
descend from the lease and from the authority's confirmed revision
(`rewritten` otherwise), and an advance past the lease needs a complete
`rev-list` walk (`incomplete` otherwise). Missing objects or a shallow cache
are `incomplete`/`historyIncomplete`, never a terminal outcome.

## Test matrix

[`tests/cross-database-recovery.test.ts`](../../tests/cross-database-recovery.test.ts)
(real temporary reftable bare remotes over `file://`, the shared #30/#31
fleet, the public `transactAcross` path, crash cases in a separate Node
process killed with SIGKILL by the logging Git wrapper at an exact Git
command: [`tests/support/group-recovery-worker.ts`](../../tests/support/group-recovery-worker.ts)):

| Area | Covered |
| --- | --- |
| Happy path, 2 / 5 / 10 refs | exactly 1 network operation (the atomic push); journal holds only `settled/<id>` (no attempt, block or violation); confirmed revisions at the candidates; the outcome reads back (`acknowledgement`, exact participants) with no network operation |
| Lost acknowledgement after acceptance, 2 / 5 / 10 | `GitDbGroupPublicationUncertainError`; journal: attempt + one block per ref; record fields equal the error's; record parents = candidates + bases; confirmed unchanged; resolution: 1 fetch naming every participant ref, 0 pushes, `committed` (`remoteHistory`), confirmed = candidates, journal cleared, each row once on the remote, one transaction commit per ref; repeated resolution identical with 0 network operations |
| Blocking | same handle, a reopened handle (serves the confirmed view; refresh refused), another prefix (initialization refused), another remote spelling, `sync` mode, an overlapping group (refused before its callback, 0 network operations), another process: all `GitDbGroupPublicationPendingError`; an unrelated ref writes from this and another process; resolution unblocks; `localFirst` commits locally with 0 network operations and its flush is refused with nothing pushed |
| Subsequent advances | a peer advances one ref, then all refs: `committed` (`remoteHistory`), observed tips = later tips, confirmed = candidates |
| Lost report, tips unchanged | `unknown` (`remoteAtExpected`), every ref `atExpected`, twice, still blocked; `retry: true`: exactly 1 push with every original lease and candidate, `committed` (`acknowledgement`), rows once; a further retry is a no-op |
| Exclusion | nothing landed, a peer advances one ref: `notCommitted` (`excluded`) even with `retry: true` (no push, 2 fetches: one under the guards); blocks cleared; the stale handle gets `GitDbRevisionConflictError`; `gc --prune=now` then reclaims the candidates |
| Mixed / rewritten / deleted | one ref reset to its lease after the group landed: `historyViolation` (`mixed`), recorded, no retry push; a later append-only advance still not excluded; the candidate restored: `committed` with the violation kept. Deleted ref: `deleted`; ref set to an unrelated root commit with `retry: true`: `rewritten`, still blocked |
| Unavailable / incomplete | remote directory gone: `remoteUnavailable` with 0 network operations; failing fetch: `remoteUnavailable`, every ref `unavailable`, 1 fetch; shallow cache: `historyIncomplete`; afterwards `committed` |
| Repository binding | repository replaced at the same path (device/inode differ) and a symlink re-pointed to it: `repositoryChanged`, 0 network operations; a symlink to the recorded repository: `committed`; another repository's remote: `repositoryChanged`; unknown id: `notFound` |
| Bookkeeping failure | the outcome ref cannot be written after an acknowledged push: the transaction still succeeds and the handles serve the candidates, the group stays armed without outcome, and resolves `committed` with confirmed = candidates; a definite conflict with the same failure is still `GitDbMultiRefConflictError` |
| GC | unresolved, no staging refs left: `cleanNativeGitCache` and `git gc --prune=now` keep every candidate and base; retry then commits |
| Process termination (SIGKILL) | before the record (nothing recorded, nothing blocked, writes proceed); after the attempt ref and with a partly armed block set (`armed: false`, the remaining block blocks its ref, `notSent` with 0 network operations, writes proceed); armed before the push (`remoteAtExpected`, retry lands once, one commit per ref); during the send (a `pre-receive` hook holds receive-pack, the worker is killed, the orphaned push lands): `committed`; after acceptance before the acknowledgement was processed, resolved concurrently by two processes: both `committed`, one outcome, consistent journal; during local promotion (after the confirmed batch) and cleanup (after the blocks): the recorded outcome is finished locally with 0 network operations and a reopen serves the candidate |

The #30 staging and #31 publication suites run unchanged on top of the
durable recorder (their gated recorders replace it where they gate a push).

## Benchmark (hermetic)

```sh
corepack pnpm build && node scripts/multi-ref/bench-group-recovery.mjs --refs 2,5,10 --samples 15 --warmup 2
```

Evidence:
[`20261129T101806Z-local-group-recovery.json`](../../evidence/multi-ref/20261129T101806Z-local-group-recovery.json),
revision `27947b8` (clean `src`), Apple M1 Pro, darwin 27.2.0, Apple Git
2.54.0, Node 22.12.0, `file://` reftable bare remote with 200 untouched refs,
20 seed rows per ref, one inserted row per participant per sample. 15
samples after 2 warm-ups. Fixture and paths are described in the script
header. *healthy*: resolution after a lost acknowledgement of a landed group
(committed). *unavailable*: the same while every fetch fails (unknown).
*publish*: a successful `transactAcross` with the durable recorder;
*publishUnrecorded*: the same transaction through the same publisher with the
#31 no-op recorder (the matched baseline).

| Refs | Path | Median / p95 (ms) | Fetches | Pushes | Network ops | Git processes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 2 | healthy resolution | 866.5 / 1116.4 | 1 | 0 | 1 | 32 |
| 2 | unavailable resolution | 407.3 / 422.1 | 1 | 0 | 1 | 17 |
| 2 | publish (durable) | 1982.7 / 2076.3 | 0 | 1 | 1 | 90 |
| 2 | publish (unrecorded, #31) | 1547.1 / 1663.9 | 0 | 1 | 1 | 78 |
| 5 | healthy resolution | 899.1 / 1015.4 | 1 | 0 | 1 | 32 |
| 5 | unavailable resolution | 403.8 / 543.1 | 1 | 0 | 1 | 17 |
| 5 | publish (durable) | 2609.2 / 2950.7 | 0 | 1 | 1 | 174 |
| 5 | publish (unrecorded, #31) | 2174.5 / 2208.7 | 0 | 1 | 1 | 171 |
| 10 | healthy resolution | 932.7 / 975.3 | 1 | 0 | 1 | 32 |
| 10 | unavailable resolution | 408.3 / 419.8 | 1 | 0 | 1 | 17 |
| 10 | publish (durable) | 3824.2 / 3854.2 | 0 | 1 | 1 | 314 |
| 10 | publish (unrecorded, #31) | 3375.2 / 3954.7 | 0 | 1 | 1 | 326 |

Network operations were constant in every sample (max = median).

| Target | Result |
| --- | --- |
| Batched reconciliation, no per-ref fetch when one batch suffices | **met**: exactly 1 fetch naming every participant ref for 2/5/10 refs, healthy and unavailable |
| No partial retry; idempotency | **met** (tests): resolution never pushes a subset; a settled group returns its outcome with 0 network operations |
| One atomic push per successful group (kept from #31) | **met**: 1 push, 0 other network operations, with durable recording |

Readings and limits:

- Healthy resolution is nearly flat in the participant count (867 → 933 ms
  median from 2 to 10 refs) and runs the same 32 local Git processes: the
  candidates are at the tips, so no ancestry walk runs, and the confirmed
  revisions and blocks are each one batched ref transaction. Candidates
  deeper in history add one `merge-base` per ref (not benchmarked).
  It includes one #31 transport certification (measured at about 160 ms in
  #31; not broken down here), the fetch and the fsynced settlement.
- Unavailable resolution (≈ 405 ms, 17 processes) is certification plus
  one failing fetch; a remote whose directory is gone is refused by the
  certification with 0 network operations (tested, not benchmarked).
- Durable recording adds about 435–450 ms median per successful group at
  every size (record commit, attempt and block transactions before the
  push; outcome, confirmed batch, block batch and attempt deletion after
  it, all fsynced); it is constant because each step is one batched
  transaction. The Git process counts of the two publish paths differ by
  −12 to +12 between sizes in ways the recorder does not explain (the
  unrecorded path ran second on refreshed handles); they are reported as
  measured.
- Bytes: no wire counter exists for Git's local transport; the observation
  fetches only objects the cache lacks (none in the healthy case).
- Local hermetic numbers only; no live run (GitHub groups are refused).

## Verification

On `27947b8`: `corepack pnpm check` and `corepack pnpm build` pass;
`corepack pnpm test -- --maxWorkers=4`: 66 files, 981 tests, all passed
(Apple Git 2.54.0), including the unchanged #30 staging and #31 publication
suites on top of the durable recorder, and
`tests/cross-database-recovery.test.ts` (26 tests). The benchmark above ran
on the same commit.

## Known gaps and limits

- **Hermetic only.** The only certified group transport is Git's local
  transport; GitHub groups are refused before anything is recorded (#31),
  so no live recovery can exist.
- **Append-only assumption for exclusion,** as in #12: a ref rewritten to a
  descendant of its lease that drops a landed candidate is indistinguishable
  from an advance without it when every other ref also lacks its candidate.
  Mixed evidence (some candidates landed) is always a violation.
- **Same-cache blocking only.** Other caches are not blocked; their exact
  leases prevent overwriting a landed candidate, but they can advance a ref
  of an unresolved group (which then resolves as `excluded`, or `committed`
  if the candidate is in their history).
- **Cross-spelling guards.** The publication guard is per remote spelling
  (as since Phase 2). A writer using another spelling of the same
  repository serializes with the group only through the block itself: its
  check runs under its own guard and its single-ref record verifies the
  block's absence, but a sync- or local-first-mode push through another
  spelling that passed its check just before the group armed can still race
  the group's push; the exact leases decide (one wins, the other is refused).
- **Per-cache, per-ref-name block.** See Blocking.
- **Absent refs** cost one extra observation fetch per round (Git fails a
  fetch naming a missing ref).
- **Settled outcomes are kept indefinitely** (one small commit each); no
  pruning API.
- **Orphaned pushes.** After a crash during the send, receive-pack may still
  complete; while every ref is at its lease the group stays `unknown`, and a
  retry is only as safe as the leases (an orphan that lands first makes the
  retry's leases stale: it is observed again and resolved `committed`).
- **Bookkeeping failures after the push** never change the typed result
  (an acknowledged group still returns its result and promotes its
  handles; a conflict is still `GitDbMultiRefConflictError`; tested), but
  the group then stays recorded and blocking until resolved: an
  acknowledged one resolves `committed`; a refused one resolves `excluded`
  only once a lease is verifiably stale, otherwise it stays `unknown`
  (`remoteAtExpected`), because a refusal is not re-derivable from the
  remote.
- **Recording cost** is local Git processes under the guards (record commit
  and two ref transactions before the push; outcome, confirmed batch, block
  batch and attempt deletion after it), measured below.
