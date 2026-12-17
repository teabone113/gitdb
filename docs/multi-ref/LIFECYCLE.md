# Database lifecycle: conditional deletion, archive and restore (#39)

Phase 4 (#25), final slice, on top of the verified #27–#33 line (base
`6b28867`, the #33 gate retest). Independent database refs can now be
deleted at an exact revision, moved between application-selected refs (for
example from an active prefix to an archive prefix and back) without
rewriting their history, and do either **inside a cross-database
transaction**, together with ordinary writes, including writes to the very
database being moved. Everything reuses the Phase 4 machinery: #30 staging
and claims, the #31 certified atomic publication, the #29 typed conflict and
refresh, and the #32 durable journal and group recovery. Each operation
uses the group's single atomic push. The API is summarized in
[API.md](../API.md#database-lifecycle-conditional-deletion-archive-and-restore-39).

**Not here:** Phase 5 journals (#26), secure erasure or object purging,
retention scheduling, cross-repository archival, automatic merging, and
distributed ownership beyond the Phase 3/4 contract. GitHub HTTPS supports
these operations in an [opted-in custom namespace](GITHUB-GROUPS.md).
The [live smoke run](VERIFICATION.md#follow-up-live-github-capability-evidence)
verified write-and-archive, restore, and delete.

## API

| Operation | Call | Push |
| --- | --- | --- |
| Conditional deletion | `deleteDatabase(db, { expectedRevision })` | 1 atomic push (one leased deletion) |
| Archive / restore (a move) | `moveDatabase(db, { to, expectedRevision })` | 1 atomic push (leased deletion + create-only creation) |
| Lifecycle participant | `tx.<alias>.delete()` / `tx.<alias>.moveTo(ref)` inside `transactAcross` | none extra: the transaction's one atomic push |
| Lifecycle-aware open | `GitDb.openExisting({ store, ... })` | none (a read) |
| Explicit creation | `GitDb.create({ store, ... })` | 1 (create-only lease) or 2 with `syncSchema` (as `initialize: "ifMissing"`) |

The standalone functions are one-participant `transactAcross` calls, so
they take exactly the same path (admission, claim, readiness, publication,
recording, recovery) as grouped lifecycle operations.

### Contract

- **Exact expected revision.** The lease of a deleted or moved source is
  the handle's installed revision (`base`). `expectedRevision` must be a
  full revision equal to it (standalone calls require it; inside a
  transaction it is optional and checked when given). An abbreviated or
  different revision is a `ConfigError` with nothing sent: refresh the
  handle and evaluate again.
- **Absent destination, exact source, one push.** A move deletes the
  source under `--force-with-lease=<source>:<base>` and creates the
  destination under `--force-with-lease=<destination>:` (absent-only), in
  the same `git push --atomic` as every other participant's leased update.
  Without writes the destination is created at `base` itself, so the
  destination has the identical commit and complete history. With writes in
  the same transaction, the participant's candidate is staged on `base`
  exactly as an ordinary #30 candidate (journal, manifest, due visible
  snapshot, unrelated files preserved, `GitDB-Transaction` trailer) and
  published **directly at the destination**: a direct child of the exact
  source revision. A move keeps the database prefix.
- **A typed conflict changes nothing.** A stale source, an absent
  (deleted) source, an existing destination (also at exactly the moved
  revision) and a stale other participant each refuse the whole push; the
  caller gets the #29 `GitDbMultiRefConflictError` for every participant
  ref, destinations included (observed through one batched fetch), refreshes
  explicitly and re-evaluates. Nothing is retried.
- **Missing and repeated requests.** Not found (`GitDbDatabaseNotFoundError`
  `absent`/`uninitialized`, nothing sent) for a handle that serves an
  absent ref or a ref without a database. Retired (`reason: "retired"`, no
  network) through the handle that already deleted or moved it. A #29
  conflict observed absent through any other stale handle; that handle's
  ordinary write is a `GitDbRevisionConflictError` (its lease is the old
  revision), so **a stale handle never recreates a deleted ref**.
- **Retirement.** After the acknowledgement the participant's handle and
  its store are retired: every query, write, transaction, refresh, re-open
  of the same store and group claim fails with `GitDbDatabaseNotFoundError`
  (`retired`, `movedTo`). A retired handle never writes or synchronizes.
- **Lifecycle-aware open vs legacy open.** `GitDb.openExisting` fails with
  `GitDbDatabaseNotFoundError` for an absent ref, a ref without a database
  (`uninitialized`), and a ref this cache had verified that the remote no
  longer has (`deleted`). It refuses `syncSchema` before contacting the
  remote. `GitDb.create` creates explicitly
  (`GitDbDatabaseExistsError` when a database exists). `GitDb.open` is
  unchanged: an absent ref opens as an empty handle, `initialize:
  "ifMissing"` creates it, and a write through an empty handle creates the
  ref. Intentional recreation of a deleted database is `GitDb.create` (or
  the legacy `initialize: "ifMissing"`), never a stale handle.
  When another cache deleted the ref, `GitDb.create` verifies its absence
  remotely and publishes a new root with a create-only lease. The single-ref
  recovery record keeps the exact prior confirmation pinned until settlement.
  Only a committed recreation replaces it. Legacy validation still reports
  the deletion while that old confirmation exists.
- **Readiness.** The source authority is checked at the claim and again
  under the guards; the destination authority (same cache, remote spelling
  and prefix, destination ref) under the guards: an unresolved single-ref
  attempt (`GitDbPublicationPendingError`), an unresolved group
  (`GitDbGroupPublicationPendingError`) or unpublished or unresolved
  local-first work (`NativeGitModeConflictError`) refuses the transaction
  before anything is recorded or pushed. Across machines the documented
  ownership/handover precondition applies unchanged: an offline owner's
  unpublished local-first work cannot be observed remotely, so hand over
  (publish) before another machine deletes or moves the database.
- **Same-cache readiness of lifecycle refs (review fix).** The guard and
  the #30 check above are keyed by one store's remote spelling and prefix,
  but one cache can reach the same repository through several spellings
  (the `file://` URL, its raw path, a symlink, a rewritten URL), each with
  its own bookkeeping namespace, and hold the same ref under other
  prefixes. For every ref a lifecycle group deletes or creates (deleted
  and moved sources, move destinations) the readiness check therefore
  covers **every authority of the cache for that ref name**: unpublished
  local-first commits or an unresolved local-first attempt under any remote
  key (`NativeGitModeConflictError`) and an unresolved single-ref attempt
  under any remote key and prefix (`GitDbPublicationPendingError`, the
  attempt verified through its own journal) refuse the group with nothing
  recorded or pushed and the work kept. A remote key is a one-way hash of a
  spelling, so the cache cannot prove whether another key reaches the same
  repository: the refusal is conservative per cache and ref name (work on
  the same ref name for another repository sharing the cache refuses too).
  Clean local-first state (everything published), other ref names, ordinary
  writes and archived history are unaffected. The check runs at staging
  (early refusal) and again under every guard, publication fence and the
  ref's **lifecycle fence**: a cache-wide, ref-name-keyed lock taken only by
  lifecycle publications and lifecycle retries, from before the check
  through the push and settlement. Every local-first commit verifies that
  fence absent in its own ref transaction (no extra process), so a
  local-first commit of the ref through any spelling cannot land between the
  check and the push: it is refused at once (`NativeGitLocalRefConflictError`,
  nothing committed). Local-first commits never take the lifecycle fence or
  wait for any push; ordinary pushes never take it, so they never delay a
  local-first commit. An explicit `retry: true` of a lifecycle group takes
  the same fences and runs the same check before it pushes again. Each lifecycle
  fence wait defaults to 60 s and is configurable per lock via `lockTimeoutMs` /
  `lockTimeouts.lifecycleFenceMs` (a move's destination inherits the source
  store's resolved settings). Other
  caches are not covered (see Limits).

## Why a push fence: Git skips refs before checking their leases

Reproduced with stock Git 2.54 on a local reftable bare repository
(`git push --atomic --porcelain --force-with-lease=...`):

| Push | Git's report | Remote afterwards |
| --- | --- | --- |
| move: `:src` (lease S), `S:dst` (lease absent) while `dst` already exists **at S** | `=` dst `[up to date]`, `-` src `[deleted]`, exit 0 | src deleted, dst untouched: the destination lease was never checked |
| `:src` (lease S) plus `O:other` with a **stale** lease while `other` is already at `O` | `=` other `[up to date]`, `-` src `[deleted]`, exit 0 | src deleted although `other`'s lease was stale |
| `:src` with lease S while src is absent | `!` `[rejected] (stale info)` for every ref, exit 1 | unchanged |

Git's client marks a ref whose remote value equals the new value as up to
date **before** it evaluates the ref's lease and drops it from the command
list, and `--atomic` only aborts on rejected refs, so the remaining updates
are sent and applied. A non-atomic preflight cannot close this window, and
Git's "up to date" status verifies nothing. GitDB therefore runs every
lifecycle push behind a **push fence**: a `pre-push` hook (in a private
temporary `core.hooksPath`, used for that push only) that receives exactly
the commands Git is about to send, built on the very advertisement the
push uses, and refuses the push unless the set is exactly every
participant with its expected new value and its exact lease as old value.
A ref Git would skip (already current, already absent) or refuse (stale)
is missing from that set, so the hook refuses and **nothing is sent**
(Git runs `pre-push` before sending any command). When every command is
sent, receive-pack verifies every old value in its one reftable
transaction: the server-side races (source deleted, source moved,
destination created at the same revision between the advertisement and
the transaction) were reproduced with a `pre-receive` hook and each failed
the whole transaction (`cannot lock ref ...: unable to resolve reference`,
`is at ... but expected`, `reference already exists`). The fence must
demonstrably run before the push: GitDB first runs it with `git hook run`
(a probe that pushes nothing); a Git installation that does not execute it
fails closed (`GitDbGroupTransportUnsupportedError`). A push that succeeded
without the fence having run is reported `unknown`, never acknowledged.
Ordinary #31 groups (no lifecycle participant) are pushed exactly as
before, without the hook.

## Recording and recovery (#32, extended)

- **Record format.** A group record with a lifecycle participant is version
  2; ordinary groups stay version 1. Each participant has `operation`
  (`update`, `delete`, `moveFrom`, `moveTo`), the exact lease and the
  candidate (`null` for a deletion), and moves name both refs (`move: {
  from, to }`). The record commit pins every candidate (for a move with
  writes, the **staged destination candidate**, separately from the
  source's expected revision) and every expected base; every participant
  ref, destinations included, is blocked on the cache until the group is
  resolved. Records are validated on read (a deletion has an exact lease and
  no candidate, a destination is create-only with a candidate, every move
  has its counterpart).
- **Evidence per participant.** Ordinary updates and move destinations as
  in #32 (`landed` when the candidate is the tip or in its verified
  history). A deleted source: `absent` (consistent with the deletion,
  never proof of it), `atExpected` (exactly its lease), `excluded`
  (advanced append-only past its lease: the deletion can no longer apply),
  `rewritten`.
- **Sticky absence (review fix).** When a verified observation (the
  certified, physically bound batched fetch) finds a deleted source
  absent, the group journal records it durably
  (`refs/gitdb/groups/absences/<id>`: the attempt record id and, per ref,
  the exact lease it was deleted at and the observation time; only ever
  added to while the group is unresolved, removed on settlement). It is
  exposed as `group.observedAbsent`. Observation and retry share the same
  publication guards so a retry sees any absence already recorded. From
  then on the ref seen **present
  again** (at exactly its lease, past it, or rewritten) cannot be the
  original incarnation still at its lease: the deletion may have landed
  before someone recreated it. That is a recorded `historyViolation`
  (`kind: "recreated"`): never an exact retry (which would delete the new
  incarnation again) and never an exclusion; the group stays pinned and
  blocking. A later positive whole-group attribution still settles it
  (`committed` when a unique candidate landed and every deleted source is
  absent again).
- **Joint attribution.** A lifecycle group is `committed` only when at
  least one participant's candidate is **unique to the transaction** (an
  ordinary candidate or a move destination's staged candidate: both carry
  the group's trailer), every such candidate landed, and every other
  participant is consistent with the group having landed (deleted sources
  absent, an unchanged moved revision at its destination). A unique
  candidate that landed next to an inconsistent participant is a recorded
  `historyViolation` (`mixed`). Every ref at its lease is `unknown`
  (`remoteAtExpected`; `retry: true` then pushes the exact recorded set
  again, fenced). No unique candidate landed and some ref advanced past its
  lease: `notCommitted` (`excluded`, decided under the guards). Anything
  else, in particular **a deletion-only group or a move without writes
  whose refs look applied**, is `unknown` (`lifecycleUnattributed`):
  absence, or a revision anyone could have pushed, is never attributed to
  the group. It stays recorded, pinned and blocking.
- **No automatic retry on recreated refs.** Nothing is retried unless
  `retry: true` is passed and every ref was verified exactly at its lease
  under the guards. A source deleted and recreated by someone else is
  `rewritten` (a new root) or `excluded` (an append-only descendant), never
  retried, and once any resolution verified it absent, a recreation at
  **exactly the same revision** is the `recreated` violation above, never
  retried either. An unknown send whose sources were never observed absent
  (every ref still at its lease, for example a lost report with nothing
  sent) may still be retried explicitly with the original leases. **Unchanged
  caveat:** a source deleted and recreated at exactly the same revision
  **entirely between observations** (after the push, before the first
  resolution observes it, or between two resolutions that both see it at
  its lease) cannot be told apart from one never deleted (Git refs have no
  identity beyond their value): an explicit `retry: true` would then delete
  it again.
- **Settlement and cleanup.** A committed outcome confirms each move
  destination at its candidate and **releases** the deleted source's
  confirmed revision (only if it is still the deleted revision or an
  ancestor), conditioned on the group's block, then clears blocks and the
  attempt as in #32. A committed outcome's record keeps every non-null
  candidate (so archived histories stay reachable from the journal) and no
  deleted revision; a non-commit keeps nothing. Objects stay wherever any
  other ref reaches them: other databases, archive destinations and
  unresolved attempts are never affected. Settled outcomes are kept
  indefinitely (one small commit each). Nothing is erased: the remote,
  other clones and backups may keep the objects.

## Limits (conflict and cache topology)

- **Certified transport only.** Every lifecycle operation is a group
  publication, so it needs the #31 transport (Git's local transport to
  stock receive-pack on a reftable bare repository). GitHub and every other
  hosted provider fail closed before the callback, the standalone
  single-ref deletion included: a standalone deletion's ambiguous outcome is
  resolved by the #32 group recovery, which binds evidence to a certified
  physical repository. No per-ref push and no non-atomic fallback exist.
- **Same-cache blocking and fencing only.** As in #32: other caches and Git
  clients outside GitDB are neither blocked nor fenced. Their exact leases
  make them lose against a landed move (they cannot recreate the source)
  and make a stale lifecycle group lose against their earlier writes, but
  they can delete or advance a ref of an unresolved group (it then resolves
  `excluded` or `lifecycleUnattributed`).
- **Ambiguous deletions can stay unknown.** A lost acknowledgement of a
  deletion-only group or of a move without writes whose refs look applied
  stays `lifecycleUnattributed` indefinitely, blocking those ref names on
  that cache (and only there). Add a written participant (for example an
  archive-index row) to make a lifecycle group attributable.
- **Same-revision identity.** A deleted ref recreated at the same revision
  is indistinguishable from the original unless a resolution observed it
  absent in between (then it is the recorded `recreated` violation, see
  recovery); a destination created by someone else at exactly the moved
  revision refuses the move.
- **Same-cache readiness is per cache.** The cross-spelling, cross-prefix
  readiness and the lifecycle fence cover the one shared cache only: local
  work in another cache (another machine, another cache directory) is never
  observed or fenced, exactly as the ownership/handover precondition above
  states. Within the cache the refusal is per ref name (conservative across
  repositories that share a cache and a ref name). A lifecycle group with
  same-cache local-first work on its ref cannot be retried until that work
  is published, and that work's push is refused while the group is
  unresolved: resolve without `retry` (observation only) or publish the
  local work once the group is settled.
- **Remote maintenance.** Stock receive-pack drops the old-value check of a
  deletion whose old object it cannot read ("deleting a non-existent ref",
  read from Git's `receive-pack` source, not reproduced here). A concurrent
  `git gc --prune=now` on the remote that prunes a deleted source's objects
  between the advertisement and receive-pack's transaction (which needs the
  ref already deleted or rewritten by someone else, and immediate pruning)
  is therefore outside the guarantee, like server hooks that write refs
  (#31). Moves are not affected: the pushed destination needs the source
  revision's objects, so receive-pack's connectivity check refuses the push.
- **Prefix and identity.** A move keeps the database prefix; the
  destination authority is the source's remote spelling and prefix on the
  destination ref. Other authorities of the cache (another prefix or remote
  spelling) keep their own confirmed revisions of the old ref until they
  observe the deletion.
- **Cache footprint.** Releasing pins only makes objects unreachable from
  the cache's refs; `cleanNativeGitCache` reclaims them after Git's usual
  expiry (two weeks), never at once.

## Test matrix

[`tests/database-lifecycle.test.ts`](../../tests/database-lifecycle.test.ts)
(23 tests, plus the 11 review-fix tests listed after the table; public API only; real temporary reftable bare remotes over
`file://`, the shared #30/#31 fleet with a logging Git wrapper; crash cases
in a separate Node process killed with SIGKILL at an exact Git command,
[`tests/support/group-recovery-worker.ts`](../../tests/support/group-recovery-worker.ts)
`archive` operation):

| Area | Covered |
| --- | --- |
| Standalone delete | exactly 1 network operation (`push --atomic` with `--force-with-lease=<ref>:<base>` and `:<ref>`); only that ref changes; handle retired for query, write and refresh; journal holds only `settled/<id>`; the source's confirmed pin released; other databases keep writing |
| Stale expected revision | `GitDbMultiRefConflictError` (`stale`, observed the peer's revision), remote byte-identical, 1 fenced push + 1 observation fetch; refresh, re-evaluate, explicit delete at the new revision |
| Missing / repeat / exact-only | absent ref (`absent`) and a ref without a database (`uninitialized`) refused with nothing sent; abbreviated, different and missing `expectedRevision` are `ConfigError` with 0 pushes; repeat through the retired handle (`retired`, 0 network); repeat through a stale handle on another cache: conflict observed absent; that handle's write is `GitDbRevisionConflictError` and the ref stays absent; `openExisting` reports `absent` (this cache) and `deleted` (a cache that had verified it) |
| Standalone archive / restore | 1 atomic push; destination at the identical commit with identical `rev-list`; all other refs unchanged; handle retired with `movedTo`; active-prefix discovery excludes it, archive-prefix discovery lists it with the source revision; destination confirmed and source released in the cache; explicit archive open `cached` (0 network) and validated serve the same rows; restore returns it to active discovery at the same commit and it is writable |
| Collisions and races (neither ref changes) | destination at another revision; destination at **exactly the moved revision** (the up-to-date skip, refused by the fence); source already deleted (no destination created); source moved on; server-side races in `pre-receive` between the advertisement and receive-pack's transaction: source deleted, source moved, destination created at the same revision — each a `GitDbMultiRefConflictError` with exactly the race's own change on the remote; the handle is not retired and moves once the remote is back |
| Ref validation | destination equal to the source, nested below it, case-only different, equal to another participant (`duplicateRef`), and invalid refs (`main`, `refs/gitdb/x`, `refs/tags/x`) refused with 0 pushes |
| Write + archive, write + restore, with an index participant | 1 atomic push for 3 refs; destination is the staged candidate, a direct child of the exact source revision, with the `GitDB-Transaction` trailer, and its history is that commit plus the complete source history; the index advanced with the same trailer; committed rows at the destination (cold open) and on the index handle; log handle retired; destination confirmed, source released, no blocks |
| Stale participants | a stale index, an existing destination and a stale source each refuse the whole write-and-archive group: conflict lists all three refs, remote unchanged, an unrelated ref unchanged |
| Contention with an ordinary writer (archive and restore) | the writer (another cache) wins first: the whole move is refused, source at the writer's revision, destination absent; after an explicit refresh the move wins: destination's parent is the writer's revision; the writer's stale handle then gets `GitDbRevisionConflictError` and the source stays absent; destination rows contain the writer's first row and the move's row, not the stale write |
| Run record + retired lease + archive + restore | one push completes the run, deletes the lease, archives one database and restores another (group order and per-participant `lifecycle` asserted); an unrelated ref unchanged; a second group on a retired handle refused |
| Deliberately stale participant | a 4-participant lifecycle group with one stale participant: conflict, remote byte-identical, exactly 1 push; nothing retired, every handle writes again |
| Misuse | delete of a written participant, two lifecycle operations on one participant, a lifecycle request after the callback returned: `ConfigError` |
| Pending and local-first refusals | a pending single-ref attempt (lost acknowledgement) on the source: `GitDbPublicationPendingError` with 0 network; unpublished local-first commits on the **destination** authority (same cache): `NativeGitModeConflictError`, 0 pushes, destination absent, source unchanged; unpublished local-first commits on the source authority: refused, source unchanged |
| Lost acknowledgement of write + archive | `GitDbGroupPublicationUncertainError` with `moveFrom` (candidate `null`, exact lease) and `moveTo` (create-only, staged candidate ≠ source revision) entries; the record pins candidate, source revision and index base; 3 blocks, the destination blocked too; after another writer advances the destination, resolution is `committed` (`remoteHistory`, the candidate in verified history) with 0 pushes; destination confirmed at the candidate (not the later tip), source released; repeat idempotent with 0 network |
| Ambiguous deletion / identical-revision move (landed, report lost) | `unknown` (`lifecycleUnattributed`) with and without `retry: true`, 0 pushes; still pending, the lease revision kept through `cleanNativeGitCache` and `git gc --prune=now`; the ref stays blocked (an open serves the confirmed view, writes and refresh refused); an unrelated ref writes |
| Lost report, nothing sent | `remoteAtExpected`; `retry: true` pushes exactly once and settles `committed` (`acknowledgement`); an ambiguous deletion whose ref was recreated by `GitDb.create` (a new root) is a `historyViolation` and is never retried |
| Exclusion | nothing sent, the source advanced by another cache: `notCommitted` (`excluded`) even with `retry: true`; blocks cleared; the handle then gets the ordinary conflict |
| Process termination (SIGKILL) of write + archive | before the push: armed, `remoteAtExpected`, explicit retry commits; after the push: `committed` from the destination candidate, confirmed at it; the archived rows readable at the destination either way |
| Lifecycle-aware open / creation | `openExisting` of an absent ref: not found, nothing written; `initialize` refused with it; `create` creates, `create` again is `GitDbDatabaseExistsError` with the ref unchanged; legacy `GitDb.open` of a deleted ref opens empty and writes nothing; a retired store cannot be reopened; a files-backend remote is refused (`GitDbGroupTransportUnsupportedError`) |
| Cleanup and GC | after a delete and a move, no settled outcome pins the deleted revision, both sources' confirmed pins are released, the destination confirmed; after `cleanNativeGitCache` and `gc --prune=now` the archived database and an unrelated database open `cached` with 0 network; the remote still holds the deleted objects (no erasure) |
| Push fence | a fence that cannot run refuses the group before anything is recorded or pushed (empty journal, both refs unchanged); classification: acknowledged only with the fence passed and every ref `-`/`*`; a push without the fence or with an `=` (up to date) participant is `unknown`; a fence refusal is a definite conflict |

Review fixes:
[`tests/database-lifecycle-safety.test.ts`](../../tests/database-lifecycle-safety.test.ts)
(11 tests, public API, real reftable bare remotes):

| Area | Covered |
| --- | --- |
| Source local-first work through another spelling (raw path, symlink) | `deleteDatabase` refused (`NativeGitModeConflictError`), 0 pushes, ref at its base, empty journal, the offline row and pending commit kept, the handle not retired; an unrelated ref deletes; after `flush()` and an explicit refresh the deletion proceeds |
| Destination local-first work through a symlink spelling | `moveDatabase` refused, 0 pushes, destination absent, source unchanged, local commits kept |
| Single-ref attempts under another prefix (source) and the raw path spelling (destination) | `GitDbPublicationPendingError` naming exactly that attempt, 0 pushes, both refs unchanged, both attempts still pending and their candidates pinned |
| Preservation | a clean local-first spelling of the source and unpublished local-first work on an unrelated ref do not block a move; the unrelated work flushes afterwards |
| Concurrency | with the lifecycle push held in flight (after readiness, record and fences), a local-first commit of the ref through the raw path is refused at once (< 10 s, nothing committed) while a local-first commit of another ref succeeds; the deletion then completes |
| Ordinary pushes never delay local-first | with an ordinary single-ref push of the ref held in flight, a local-first commit through the raw path succeeds at once |
| Sticky absence (deletion) | lost acknowledgement, resolution `lifecycleUnattributed` with the source `absent`, `observedAbsent` recorded with the lease; source recreated at exactly the lease (`git update-ref` on the remote): `historyViolation` (`recreated`) with and without `retry`, 0 pushes, ref kept; still pending, pinned through `cleanNativeGitCache` and `gc --prune=now`, blocked; advancing the recreated ref never becomes an exclusion |
| Sticky absence (move without writes) | source absent and destination present, then destination removed and source recreated at the lease: `recreated`, never retried |
| Mixed write-and-archive | destination candidate removed before resolution (unattributed, source absent recorded): source recreated at the lease is `recreated` and never retried; the destination candidate back on the remote instead settles `committed` (`remoteHistory`) with 0 pushes |
| Unknown send, no observed absence | `remoteAtExpected`, `observedAbsent` empty, `retry: true` pushes exactly once and commits |

The existing suites run unchanged; three existing tests got type-only
adjustments for the widened `candidateRevision: string | null` (`as string`
casts and an optional `staged`), with no assertion changed.

## Benchmark (hermetic)

```sh
corepack pnpm build && node --expose-gc scripts/multi-ref/bench-lifecycle.mjs \
  --populations 100,1000,10000 --splits 100,50,10 --discovery-samples 21 --samples 11 --warmup 2 \
  --out evidence/lifecycle
# corrected cache-footprint cell (see below):
node --expose-gc scripts/multi-ref/bench-lifecycle.mjs --populations 10000 --splits 50 \
  --discovery-samples 21 --samples 11 --warmup 2 --out evidence/lifecycle
```

Evidence (raw samples):
[`20261129T172933Z-local-lifecycle.json`](../../evidence/lifecycle/20261129T172933Z-local-lifecycle.json)
(revision `83eba8d`, clean `src` and `scripts`; console log
[`bench-lifecycle.log`](../../evidence/lifecycle/bench-lifecycle.log)) and
[`20261129T173309Z-local-lifecycle.json`](../../evidence/lifecycle/20261129T173309Z-local-lifecycle.json)
(revision `a9c8528`: same library code, only the benchmark's footprint
counter fixed; log
[`bench-lifecycle-footprint.log`](../../evidence/lifecycle/bench-lifecycle-footprint.log)).
Apple M1 Pro (8 cores), macOS (Darwin 27.2.0), Apple Git 2.54.0, Node
22.12.0. The fixture is the #28/#33 population fixture (template database,
one distinct commit per ref, N/10 sibling refs and a tail-match decoy) with
refs split between `refs/gitdb-bench/active/` and `refs/gitdb-bench/archive/`
on a **reftable** bare remote (needed for lifecycle publication; #33's
discovery fixture used the files backend, so absolute discovery numbers are
not directly comparable). p95 over 21 discovery samples is the 20th value;
lifecycle cells have 11 samples after 2 warm-ups (p95 is the worst sample).

### Discovery of mixed active/archive populations

| Total refs | Active / archive | Remote refs | Prefix | Returned (expected) | Median / p95 (ms) | Listings | Fetches | Advertisement refs / bytes |
| ---: | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | 100 / 0 | 114 | active | 100 (100) | 36.4 / 51.7 | 1 | 0 | 115 / 8,458 |
| 100 | 50 / 50 | 114 | active | 50 (50) | 36.5 / 41.1 | 1 | 0 | 115 / 8,508 |
| 100 | 50 / 50 | 114 | archive | 50 (50) | 36.5 / 41.8 | 1 | 0 | 115 / 8,508 |
| 100 | 10 / 90 | 114 | active | 10 (10) | 35.7 / 39.7 | 1 | 0 | 115 / 8,548 |
| 100 | 10 / 90 | 114 | archive | 90 (90) | 36.5 / 39.1 | 1 | 0 | 115 / 8,548 |
| 1,000 | 1,000 / 0 | 1,104 | active | 1,000 (1,000) | 39.2 / 48.7 | 1 | 0 | 1,105 / 81,358 |
| 1,000 | 500 / 500 | 1,104 | active | 500 (500) | 39.2 / 42.3 | 1 | 0 | 1,105 / 81,858 |
| 1,000 | 500 / 500 | 1,104 | archive | 500 (500) | 37.8 / 41.1 | 1 | 0 | 1,105 / 81,858 |
| 1,000 | 100 / 900 | 1,104 | active | 100 (100) | 38.9 / 42.6 | 1 | 0 | 1,105 / 82,258 |
| 1,000 | 100 / 900 | 1,104 | archive | 900 (900) | 39.1 / 44.9 | 1 | 0 | 1,105 / 82,258 |
| 10,000 | 10,000 / 0 | 11,004 | active | 10,000 (10,000) | 60.8 / 66.6 | 1 | 0 | 11,005 / 811,258 |
| 10,000 | 5,000 / 5,000 | 11,004 | active | 5,000 (5,000) | 56.2 / 59.9 | 1 | 0 | 11,005 / 816,258 |
| 10,000 | 5,000 / 5,000 | 11,004 | archive | 5,000 (5,000) | 55.6 / 58.5 | 1 | 0 | 11,005 / 816,258 |
| 10,000 | 1,000 / 9,000 | 11,004 | active | 1,000 (1,000) | 50.9 / 54.3 | 1 | 0 | 11,005 / 820,258 |
| 10,000 | 1,000 / 9,000 | 11,004 | archive | 9,000 (9,000) | 60.7 / 64.3 | 1 | 0 | 11,005 / 820,258 |

Every sample returned exactly the seeded count with one `ls-remote` and no
fetch. The advertisement is the **whole** repository (every remote ref, plus
`HEAD`) whatever the prefix and split: prefix filtering reduces what is
returned and parsed, not the wire traffic (the byte growth between splits is
only the longer `archive/` names).

### Lifecycle publication (50/50 split)

| Total refs | Operation | Median / p95 (ms) | Pushes | Other network ops | Git processes (median) |
| ---: | --- | ---: | ---: | ---: | ---: |
| 100 | delete | 1,173.7 / 1,212.4 | 1 | 0 | 42 |
| 100 | archive (move) | 1,433.8 / 1,506.2 | 1 | 0 | 51 |
| 100 | restore (move) | 1,432.8 / 1,692.8 | 1 | 0 | 51 |
| 100 | write + archive + index | 2,349.3 / 2,474.4 | 1 | 0 | 99 |
| 100 | control: 1-ref write group | 1,789.7 / 1,839.1 | 1 | 0 | 64 |
| 1,000 | delete | 1,173.5 / 1,220.7 | 1 | 0 | 42 |
| 1,000 | archive (move) | 1,440.4 / 1,486.7 | 1 | 0 | 51 |
| 1,000 | restore (move) | 1,447.1 / 1,533.3 | 1 | 0 | 51 |
| 1,000 | write + archive + index | 2,347.4 / 2,699.2 | 1 | 0 | 99 |
| 1,000 | control: 1-ref write group | 1,784.1 / 1,892.7 | 1 | 0 | 64 |
| 10,000 | delete | 1,220.8 / 1,297.9 | 1 | 0 | 42 |
| 10,000 | archive (move) | 1,493.1 / 1,606.1 | 1 | 0 | 51 |
| 10,000 | restore (move) | 1,511.1 / 1,537.6 | 1 | 0 | 51 |
| 10,000 | write + archive + index | 2,465.8 / 2,502.6 | 1 | 0 | 99 |
| 10,000 | control: 1-ref write group | 1,828.7 / 1,866.3 | 1 | 0 | 64 |

Network operations were 1 (the push) in every sample (max = median); every
sample's remote state was checked (source absent, destination at the
expected revision, index advanced): 0 failures. The corrected 10,000-ref
cell (`a9c8528`) reproduced these within 1–2%: delete 1,209.5 / 1,238.6,
archive 1,480.3 / 1,539.0, restore 1,487.3 / 1,546.1, write + archive
2,431.0 / 2,558.8, control 1,821.9 / 1,876.7 ms.

Readings:

- A standalone deletion is cheaper than the matched one-row write group
  (no staging, no snapshot; −34%), a move costs about 260 ms more than a
  deletion (the destination's guard, fence, readiness, symbolic-ref check
  and the fence probe; 9 more local Git processes). Writing and archiving
  a database and updating an index in one transaction (3 refs) costs about
  560 ms more than the one-ref write group, still in **one** push.
- Population size adds only about 40–60 ms at 10,000 refs (the push
  receives the whole advertisement, about 810 KB).
- The push fence adds 2 local processes per lifecycle publication (the
  pre-record probe and the probe in the push); the hook itself is a shell
  script inside the push.
- Not measured separately: the settlement share of each operation (record
  before and outcome, confirmation and release after the push are inside
  the timed call, as in #32).

### Cache footprint and cleanup (65 lifecycle and control operations on one cache)

| Measurement | Before `cleanNativeGitCache` | After |
| --- | ---: | ---: |
| Disk (KiB) | 5,068 | 776 |
| Loose / packed objects | 1,119 / 214 | 0 / 1,227 |
| Confirmed revision refs (`a9c8528` cell) | 53 | 53 |
| Group journal refs (settled outcomes) | 65 | 65 |

`cleanNativeGitCache` took 566.8 / 580.8 / 570.6 ms (N = 100 / 1,000 /
10,000; 569.7 ms in the corrected cell). The 53 confirmed refs are exactly
the 13 × 4 destinations and written refs plus the index: none of the 52
deleted or moved-away sources keeps a confirmed pin. The first run's
`confirmedRefs` field reads 0 because its counter matched only branch
slots (`.../confirmed/<branch>`), not custom-ref slots
(`.../ref/<key>/confirmed`); fixed in `a9c8528`. Cleanup packs and keeps
everything reachable from refs; unreachable objects are pruned only after
Git's two-week expiry (the remote is untouched). The settled outcomes are
kept indefinitely (one small commit each, as in #32).

### Targets

| Target (#39) | Result |
| --- | --- |
| Standalone conditional delete: 1 push invocation | **met**: 1 push, 0 other network operations, every sample |
| Standalone archive or restore: 1 atomic push | **met**: 1 `push --atomic`, every sample |
| Lifecycle participant in a group: no additional push | **met**: write + archive + index is 1 push for 3 refs |
| Active-prefix discovery of 10,000 active refs < 250 ms median | **met**: 60.8 ms median (66.6 p95) |
| Mixed 10,000 refs (50/50, 10/90): 1 listing per prefix, 0 per-database fetches | **met**: 1 listing, 0 fetches, exact counts for both prefixes in every sample |
| Live subsets | The original #39 run was hermetic. See the [GitHub follow-up](VERIFICATION.md#follow-up-live-github-capability-evidence) for the live lifecycle smoke. |

## Original provider gate (before GitHub opt-in)

**Follow-up:** delete, archive and restore are supported on GitHub under the
`githubAtomicRefPrefix` opt-in, fenced and verified by read-back
([GITHUB-GROUPS.md](GITHUB-GROUPS.md)). Without it, the refusal below is
unchanged.

Read-only live check against the private `teabone113/gitdb_store`
([`scripts/multi-ref/check-lifecycle-github.mjs`](../../scripts/multi-ref/check-lifecycle-github.mjs)):

```sh
corepack pnpm build && GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
  node scripts/multi-ref/check-lifecycle-github.mjs --run-id <id> --out evidence/lifecycle
```

Run `20261129T1654Z-lifecycle` on `4e4568c` (the fence-probe fix of
`83eba8d` changes nothing before admission), evidence
[`20261129T1654Z-lifecycle-lifecycle-github-check.json`](../../evidence/lifecycle/20261129T1654Z-lifecycle-lifecycle-github-check.json):
identity and `private: true` through REST before and after; the existing
#28 probe namespace `refs/gitdb-multiref-probe/20261129T0330Z-multiref/`
held exactly `db-0..db-4`, identical through `ls-remote` and REST, before
and after; `db-0` and `db-1` opened read-only at their advertised revisions;
`deleteDatabase`, `moveDatabase` (to a never-created ref of that namespace)
and a `transactAcross` write + archive were each refused with
`GitDbGroupTransportUnsupportedError` (`provider`), with 0 network
operations and 0 pushes per attempt, and the callback never ran. **0 pushes**
over the whole run; no ref, permission or setting was changed. The
zero-network admission check of every GitHub spelling was rerun on the same
build: [`20261129T165506Z-group-transport-guard.json`](../../evidence/lifecycle/20261129T165506Z-group-transport-guard.json)
(HTTPS, scp-like SSH, SSH URL and a named remote refused with `provider`;
files-backend control `refStorage`; reftable control certified).

**Not live-tested:** any lifecycle publication on GitHub (refused by
design: no standalone live deletion or move exists to test, and no fresh
live refs were created), live discovery of mixed populations, and live
recovery.

## Verification

On `f7949cd` (library code identical to `83eba8d`): `corepack pnpm check`
(biome and `tsc --noEmit`) and `corepack pnpm build` pass;
`corepack pnpm test -- --maxWorkers=4`: 69 files, 1,039 tests, all passed
(Apple Git 2.54.0, 1,218 s), including the browser import-graph check
(`package-metadata`), the unchanged #28–#33 suites and the 23 lifecycle
tests. Logs: [`final-check.log`](../../evidence/lifecycle/final-check.log),
[`final-build.log`](../../evidence/lifecycle/final-build.log),
[`final-test.log`](../../evidence/lifecycle/final-test.log). The first
implementation commit `4e4568c` also passed the full suite (69 files, 1,038
tests: [`test-4e4568c.log`](../../evidence/lifecycle/test-4e4568c.log)); the
fence-probe regression test was added in `83eba8d`.

## Review fixes (same-cache readiness, sticky absence)

Two blockers reproduced through the draft's public API (`e17fb23`) on real
temporary reftable bare remotes, fixed in `60183d6` and `fe1161b`:

1. **Destructive operations missed same-cache work through other spellings
   and prefixes.** A local-first handle of the same ref on the same cache
   through the raw path or a symlink of the repository, with an unflushed
   insert, did not stop `deleteDatabase` (the ref was deleted, the offline
   commit orphaned); likewise a move's destination and unresolved
   single-ref attempts under another spelling or prefix. Fixed by the
   same-cache readiness of lifecycle refs and the lifecycle fence
   ([Contract](#contract)).
2. **Recovery forgot a verified absence.** After a lost acknowledgement of a
   deletion, a resolution observed the source `absent`
   (`lifecycleUnattributed`); once the source was recreated at exactly the
   original lease, `retry: true` reported `committed` and deleted the
   recreated ref again. Fixed by sticky absence evidence
   ([Recording and recovery](#recording-and-recovery-32-extended)).

**Unchanged caveat:** a same-revision recreation entirely between
observations (before the first resolution observes the source absent, or
between two resolutions that both see it at its lease) is still
indistinguishable from the original ref, so an explicit retry may still
delete it. Only a recreation **after** a verified absence is detected.

**Red / green.** The new suite
[`tests/database-lifecycle-safety.test.ts`](../../tests/database-lifecycle-safety.test.ts)
run against the draft (only its two `observedAbsent` field assertions
neutralized, since the draft has no such field): 8 of 11 tests fail on
exactly these defects: no refusal (3 local-first, 1 pending attempt), the
concurrent local-first commit landing, and `committed` instead of
`historyViolation` (3 sticky-absence cases). The 3 control tests (clean
spellings, an ordinary push never delaying local-first, a retry with no
observed absence) pass there too
([`review-red-e17fb23.log`](../../evidence/lifecycle/review-red-e17fb23.log)).
On `fe1161b` all 11 pass.

**Harness change (no assertion changed).** A local-first commit is now one
`git update-ref --stdin` transaction that also verifies the lifecycle fence
(still one process). The fault pattern of
[`tests/native-git-local-first.test.ts`](../../tests/native-git-local-first.test.ts)
that matched `update-ref refs/gitdb/local/...` in argv now also matches that
transaction (recognized by the local write configuration
`core.filesRefLockTimeout=0`); its 52 tests pass unchanged.

**Verification on `fe1161b`.** `corepack pnpm check` and `corepack pnpm
build` pass
([`review-final-check.log`](../../evidence/lifecycle/review-final-check.log),
[`review-final-build.log`](../../evidence/lifecycle/review-final-build.log));
`corepack pnpm test -- --maxWorkers=4`: 70 files, **1,050 tests**, all passed
(1,039 before plus the 11 new ones; 1,037 s, Apple Git 2.54.0, Node 22.12.0:
[`review-final-test.log`](../../evidence/lifecycle/review-final-test.log)).
No live GitHub run: every lifecycle operation is refused there before
anything is sent, and the fixes run behind that admission.

**Benchmark impact.** The same corrected 10,000-ref, 50/50 cell as
`a9c8528`, same machine and command
([`20261129T191637Z-local-lifecycle.json`](../../evidence/lifecycle/20261129T191637Z-local-lifecycle.json),
clean worktree, revision `fe1161b`; log
[`bench-lifecycle-review.log`](../../evidence/lifecycle/bench-lifecycle-review.log)):

| Operation | `a9c8528` median / p95 (ms) | `fe1161b` median / p95 (ms) | Git processes | Pushes / other network |
| --- | ---: | ---: | ---: | ---: |
| delete | 1,209.5 / 1,238.6 | 1,126.3 / 1,165.7 | 42 → 45 | 1 / 0 |
| archive (move) | 1,480.3 / 1,539.0 | 1,425.4 / 1,449.7 | 51 → 57 | 1 / 0 |
| restore (move) | 1,487.3 / 1,546.1 | 1,434.7 / 1,593.7 | 51 → 57 | 1 / 0 |
| write + archive + index | 2,431.0 / 2,558.8 | 2,257.6 / 2,510.1 | 99 → 105 | 1 / 0 |
| control: 1-ref write group | 1,821.9 / 1,876.7 | 1,588.2 / 1,641.4 | 64 → 64 | 1 / 0 |
| discovery, active / archive prefix | 56.6 / 57.3 | 49.7 / 49.8 | | 1 listing, 0 fetches |

Absolute times fell for **every** cell, the unchanged control included
(−13%), so the run was simply faster: no speed-up is claimed. Qualified
impact: process counts are deterministic (identical in every sample). The
ordinary control is unchanged at 64: ordinary groups, ordinary writes and
local-first commits gain no process. Each lifecycle ref costs at most 3
local processes: the same-cache readiness listing at staging, the lifecycle
fence lock, and the listing again under the guards (a deletion +3, a move
+6 for its two refs). Relative to the control, a deletion rose from 0.664
to 0.709 of the control's median: about 70 ms at this run's speed,
consistent with three local Git processes. Pushes stay 1 and other network
operations 0 in every sample, every remote-state check passed (0 failures),
and every #39 target is still met.
