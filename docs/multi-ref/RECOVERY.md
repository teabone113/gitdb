# Durable recovery of cross-database group publications (#32)

Phase 4 (#25), fifth slice, on top of atomic group publication (#31). Every
`transactAcross` publication is now recorded durably in the participants'
shared cache **before** its one atomic push, its candidates and bases are
pinned against cleanup, its participant refs are blocked on the cache until
the group is resolved, and an unknown outcome (a lost or mixed report, a
crash at any point) is resolved after a restart **as one group** from
verified evidence. It generalizes the single-ref recovery journal of Phase 3
(#12, [revision-aware/README.md](../revision-aware/README.md)).

Leased deletions, moves and lifecycle participants (#39) extend this
journal (record version 2, joint attribution, absence never settles a
deletion): see [LIFECYCLE.md](LIFECYCLE.md#recording-and-recovery-32-extended).
**Not here:** Phase 5 journals, any other hosted provider. GitHub groups
under the `githubAtomicRefPrefix` opt-in record `{ kind: "github", url,
refPrefix }` as their endpoint and are resolved through the same paths, with
the exact prefix passed to `resolveGroupPublication` (see
[GITHUB-GROUPS.md](GITHUB-GROUPS.md#durable-recovery)); local records are
unchanged.

## API (Node entry point)

```ts
import {
  readPendingGroupPublications,
  resolveGroupPublication,
  GitDbGroupPublicationUncertainError,
  GitDbGroupPublicationPendingError,
} from "@teabone113/gitdb"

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
| `store.resolvePendingPublication({ attemptId?, retry? })` | `resolveGroupPublication({ cacheDir, remote, transactionId, retry?, gitBinary?, lockTimeoutMs?, lockTimeouts? })` |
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
| `historyViolation` | mixed candidate evidence (some candidates landed, others not, which one atomic push never produces), or a participant ref deleted or rewritten without its candidate | the first violation is recorded durably and prevents exclusion and retry, even if the refs return to their original leases. Only verified publication evidence settles the group |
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

1. the group is recorded, armed and has neither a recorded outcome nor a recorded history violation;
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
| remote-authoritative open | serves the last confirmed view of its own authority (no network for the block check), like a single-ref pending attempt; with no confirmed view, the group's recorded base only for the authority that recorded it (same remote spelling and prefix), otherwise refused (`GitDbGroupPublicationPendingError`, also for `freshness: "cached"` and batched opens, 0 network operations) |
| `refresh()` / validating re-pin of an installed handle, read confirmation | refused (`GitDbGroupPublicationPendingError`); a read never confirms past an unresolved group (the confirmation verifies the block's absence in its ref transaction) |
| new `transactAcross` including the ref | refused at the claim, before the callback, 0 network operations |
| `sync` publication | refused under the guard |
| `localFirst` | local commits stay allowed (zero network); `flush()`/`sync()` are refused before the push (`rejected`, cause `GitDbGroupPublicationPendingError`) |
| new single-ref record on the ref | refused in the record's ref transaction (`verify` of the block), even through another remote spelling |

Refs outside the group are unaffected (tested from this process and from
another process during an unresolved group). The block is per cache and
ref name: a cache that serves two repositories with the same ref name
blocks that ref for both until the group is resolved (conservative). The
other repository's authority never sees the group's data: a group's base
is served only for the recorded prefix and physical repository, and only
when the authority has no confirmed view of its own. GitDB checks the
physical repository even when the remote spelling is unchanged, because a
named remote can be re-pointed. The regression uses two real repositories
holding distinct rows. Other caches are not blocked;
their leases are exact SHAs, so they can never overwrite a landed
candidate (#31).

### Publication fence (#32 review)

The publication guard is keyed by the configured remote spelling, so two
spellings of one repository (a path and its `file://` URL, a symlink, a
rewritten name) never share it. The block check therefore needs a second,
spelling-independent lock: the ref's **publication fence**
(`refs/gitdb/groups/fences/<sha256(ref)[0:32]>`, a ref that never exists
and is only locked by a prepared, then aborted `update-ref --stdin`
transaction, like the guard).

| Holder | Held |
| --- | --- |
| every publication through a store's guard (sync and remote-authoritative writes, initialization, single-ref record, Phase 3 retry, each group participant) | right after the guard, from the group block check through the push and its settlement |
| a local-first push (`flush`, `sync`, background) | from the block check through the push; local commits never take it |
| a group publication | each participant's fence after its guard, in ref order, from before the record through the settlement |
| group resolution (`notSent`, exclusion, retry) | the same, under the guards |

Every holder takes guard before fence and refs in ascending order, and a
single-ref publisher holds exactly one fence, so no wait cycle exists. A
writer that passed its block check can therefore never push while a group
armed after that check is unresolved: the group cannot record or arm until
the writer pushed and released the fence, and every later writer sees the
block (tested: sync through a path spelling, local-first `flush` and
remote-authoritative writes through a symlink, each held between its check
and its push while an overlapping group with a lost report starts; the
group waits, an unrelated ref publishes meanwhile, and the group arms only
after the writer's push). The fence is per ref name on one cache: it never
blocks other refs, it is never held across a local commit or a zero-network
read, and a fence wait is bounded (60 s by default, configurable per lock via
`lockTimeoutMs` / `lockTimeouts.groupFenceMs`) and fails closed with nothing
pushed. A process that dies releases it (its `update-ref` child aborts on
end of input); a lock file left by a killed Git child itself is refused like
any stale ref lock. Writers through **other caches** are not fenced (see
limits).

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
remote is refused (tested).

The observation and any retry never go through the given spelling: they
use the canonical `file://` URL of the certified real path (no symlink
component), which must itself not be rewritten by `insteadOf`. After the
fetch, the observation is attributed to the recorded repository only if
(all local, no network operation): the given remote still resolves to the
certified endpoint and real path, device and inode; the physical URL still
resolves to itself and the same real path, device and inode; and every
fetched tip equals the tip read directly from the repository at its real
path (`for-each-ref` with `--git-dir`, receive-pack's scrubbed environment,
no transport or URL involved), checked once more afterwards. Anything else
is `unknown` (`repositoryChanged`) and settles nothing (tested: a symlink
re-pointed, and `insteadOf` rules for the spelling and the physical URL
added, by a Git wrapper exactly before the recovery fetch, to a mirror that
holds every candidate: `repositoryChanged`, blocks, confirmed revisions and
the recorded repository unchanged, no push; restored, `remoteAtExpected`).
An explicit retry certifies again **after** its observation, at the send
boundary (never a transport captured before it), pushes to the physical
URL, and settles an acknowledgement only if the physical location is still
the recorded, unrewritten repository and holds every candidate as its tip
or in its history (read directly there); otherwise `unknown`
(`repositoryChanged`), with no further push.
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
`rev-list` walk (`incomplete` otherwise). Every ancestry check reads the
original objects only (`--no-replace-objects`, no graft file): replace refs
or grafts in the cache never make a candidate look landed (tested: grafts
of every advanced tip onto its candidate still resolve `excluded`). Missing objects or a shallow cache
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

Review regressions (#32 first review),
[`tests/cross-database-recovery-isolation.test.ts`](../../tests/cross-database-recovery-isolation.test.ts),
real repositories A and B with distinct rows, each failing on `d065be5`:

| Area | Covered |
| --- | --- |
| No cross-repository view | an unresolved group on A (lost report); B's remote-authoritative authority on the same cache, ref and prefix with no confirmed revision: `validate` and `cached` opens and batched `validate`/`cached` opens are refused with `GitDbGroupPublicationPendingError`, 0 network operations, no A row served (on `d065be5` they served A's rows); A's own authority with its confirmed ref deleted still serves its verified base, and a symlink spelling of A (proven the same physical repository locally) too; after resolution B opens B's rows |
| Publication fence | a `sync` writer (path spelling), a `localFirst` `flush` and a remote-authoritative write (symlink spellings), each held by its own Git wrapper between its block check and its push, while an overlapping group with a lost report starts: the group neither arms nor finishes within 4 s (on `d065be5` it armed), an unrelated ref publishes meanwhile; after the release the writer's push lands, the group then arms, refuses the same writer, and resolves `excluded` |
| Recovery attribution | an unresolved group on A (nothing pushed), a mirror B holding every candidate: a symlink re-pointed to B, and `insteadOf` rules for the spelling and the physical URL added, by a wrapper exactly before the recovery fetch: `repositoryChanged` (on `d065be5`: `committed`), retry pushes nothing, blocks and confirmed revisions unchanged, A then `remoteAtExpected`; replace-ref grafts of every advanced tip onto its candidate in the cache: `excluded` (on `d065be5`: `committed`) |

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

### After the #32 review fixes

Same command, machine, Git, Node and fixture, on the source of `1e4e023`
(the evidence records `d065be5 (dirty src)`: it ran on the uncommitted
working tree whose `src` is byte-identical to `1e4e023`):
[`20261129T113511Z-local-group-recovery.json`](../../evidence/multi-ref/20261129T113511Z-local-group-recovery.json).
The table above stays the attributed baseline of `27947b8`.

| Refs | Path | Median / p95 (ms) | Δ median vs `27947b8` | Fetches | Pushes | Network ops | Git processes (was) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | healthy resolution | 1089.3 / 1128.8 | +222.8 | 1 | 0 | 1 | 41 (32) |
| 2 | unavailable resolution | 635.9 / 679.1 | +228.6 | 1 | 0 | 1 | 26 (17) |
| 2 | publish (durable) | 2021.8 / 2076.7 | +39.1 | 0 | 1 | 1 | 92 (90) |
| 2 | publish (unrecorded, #31) | 1592.9 / 1646.3 | +45.8 | 0 | 1 | 1 | 80 (78) |
| 5 | healthy resolution | 1106.7 / 1132.5 | +207.6 | 1 | 0 | 1 | 41 (32) |
| 5 | unavailable resolution | 631.6 / 670.2 | +227.8 | 1 | 0 | 1 | 26 (17) |
| 5 | publish (durable) | 2752.1 / 2872.8 | +142.9 | 0 | 1 | 1 | 179 (174) |
| 5 | publish (unrecorded, #31) | 2320.8 / 2530.7 | +146.3 | 0 | 1 | 1 | 176 (171) |
| 10 | healthy resolution | 1135.9 / 1166.8 | +203.2 | 1 | 0 | 1 | 41 (32) |
| 10 | unavailable resolution | 631.1 / 681.0 | +222.8 | 1 | 0 | 1 | 26 (17) |
| 10 | publish (durable) | 4175.1 / 4299.0 | +350.9 | 0 | 1 | 1 | 324 (314) |
| 10 | publish (unrecorded, #31) | 3787.3 / 3864.0 | +412.1 | 0 | 1 | 1 | 336 (326) |

Network operations are unchanged in every sample (still exactly one fetch
per resolution and one push per publication; no per-ref fetch). Readings:

- Resolution costs about 205–230 ms more at every size and 9 more local Git
  processes, constant in the participant count: the physical-URL rewrite
  check before the fetch and, after it, the spelling and physical binding
  checks (each a local `remote get-url`/`config` resolution), one direct
  `for-each-ref` in the recorded repository and the final re-check. The
  fence adds no process to resolution's measured paths (no exclusion or
  retry ran).
- Publication adds one fence lock per participant (`update-ref --stdin`,
  +2/+5/+10 processes in both publish paths, including the #31 matched
  baseline, which takes the same guards). The median deltas (+39 to +412
  ms) grow with the participant count, partly the fences (one locked
  transaction each) and partly run-to-run variance: the unrecorded baseline
  moved by the same amount as the durable path, so the durable recording
  overhead itself is unchanged (≈ 390–430 ms here, ≈ 435–450 ms before).
- Single-ref sync, remote-authoritative and local-first pushes take one
  fence lock each (not benchmarked here).

## Verification

On `27947b8`: `corepack pnpm check` and `corepack pnpm build` pass;
`corepack pnpm test -- --maxWorkers=4`: 66 files, 981 tests, all passed
(Apple Git 2.54.0), including the unchanged #30 staging and #31 publication
suites on top of the durable recorder, and
`tests/cross-database-recovery.test.ts` (26 tests). The benchmark above ran
on the same commit.

After the #32 review fixes, on `1e4e023`: `corepack pnpm check` and
`corepack pnpm build` pass; `corepack pnpm test -- --maxWorkers=4`: 67
files, 988 tests, all passed (Apple Git 2.54.0), including the 7 review
regressions, which all fail on `d065be5`.

## Known gaps and limits

- **Hermetic only.** The only certified group transport is Git's local
  transport; GitHub groups are refused before anything is recorded (#31),
  so no live recovery can exist.
- **Append-only assumption for exclusion,** as in #12: a ref rewritten to a
  descendant of its lease that drops a landed candidate is indistinguishable
  from an advance without it when every other ref also lacks its candidate.
  Mixed evidence (some candidates landed) is always a violation.
- **Same-cache blocking and fencing only.** Other caches (and any Git
  client outside GitDB) are neither blocked nor fenced; their exact leases
  prevent overwriting a landed candidate, but they can advance a ref of an
  unresolved group (which then resolves as `excluded`, or `committed` if
  the candidate is in their history).
- **Fence scope.** The fence is per cache and ref name, like the block: two
  repositories sharing a cache and a ref name serialize their pushes of that
  ref (never of other refs). It is held across the push (a network
  operation of that one ref only), as the guard always was.
- **Single-ref attempts of other spellings.** Arming verifies that the
  group's own authority has no pending single-ref attempt; an unresolved
  single-ref attempt recorded through another spelling of the same cache is
  not detected by the group (its exact lease still decides), as before.
- **Attribution is platform-bounded.** Binding checks run before and after
  the fetch and the direct tip read; a repository swapped away and back, or
  an `insteadOf` rule added and removed, entirely between two of those
  checks, and a Git binary that misreports its own operations, are outside
  what GitDB can observe. Evidence read from any other repository never
  settles a group.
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
