# Staging cross-database transactions over an explicit ref set (#30)

Phase 4 (#25), third slice, on top of custom database refs (#27) and the
shared cache with batched opens (#28). It defines the transaction API over
several databases of one remote repository and implements everything up to
the publication: participant validation, claims, isolated staged state per
ref, candidate preparation and the coherent promotion (or group
invalidation) of every participant handle. The API is summarized in
[API.md](../API.md#cross-database-transactions-over-an-explicit-ref-set-30-staging).

**Not here:** the atomic group publication itself (one `git push --atomic`
with a lease per ref, #31, now in [PUBLICATION.md](PUBLICATION.md)), its
durable group journal and recovery (#32), typed multi-ref conflicts and
refresh/retry (#29, developed in parallel), lifecycle moves (#39), factory
integration and Phase 5. Until #31 the public entry `transactAcross` failed
closed; it now publishes through the certified native transport and still
fails closed everywhere else.

## API

```ts
transactAcross(participants, work) // public; atomic publication on a certified transport (#31)
stageCrossDatabaseTransaction(participants, work, { publisher }) // internal seam
```

- `participants`: an object of aliases to `GitDb` handles, declared up
  front (1 to 100).
- `work(tx)`: runs once with one `GitDbParticipantTransaction` per alias:
  `execute`, `query` and `table(definition)` (typed CRUD), plus `alias`,
  `ref` and `base` (the revision its staged state is built on).
- Result: `{ value, transactionId, participants }`, participants in group
  order (sorted by ref) with `ref`, `base`, `revision` (now installed),
  `sequence` and `writes`. `transactionId` is `null` when nothing was written.

`GitDbTable` now accepts any `GitDbTableExecutor` (`execute` and
`transaction`); `GitDbEngine` is one, so existing code is unchanged.

## Participant set

Validated before anything is claimed, executed or staged
(`GitDbParticipantSetError.problem`):

| Rule | Problem |
| --- | --- |
| 1 to 100 participants, string aliases `[A-Za-z_][A-Za-z0-9_.-]*` | `size`, `alias` |
| Every value a `GitDb` handle, each handle once | `handle`, `duplicateHandle` |
| Remote-authoritative, revision-aware, exact-base publication, on a store that describes itself as a group participant (the native Git store) | `unsupported` |
| One remote repository: the store's remote identity (URL without credentials, or resolved path) | `mixedRepository` |
| One local cache (the resolved shared bare cache), so one group push can send every candidate | `mixedCache` |
| One handle per canonical database ref, whatever its prefix (`branch: "main"` is `refs/heads/main`) | `duplicateRef` |
| No two refs equal except for case (indistinguishable on case-insensitive caches and some providers), and none nested below another (`refs/x/a` and `refs/x/a/b` cannot coexist) | `ambiguousRef` |

The store-side description is a module-internal symbol method
(`GROUP_PARTICIPANT`, `src/storage/group-participant.ts`), not part of the
package entry points.

## Claims and queues (no deadlocks, no leaks)

- All handles are claimed **synchronously at once**. A handle already held
  by another group refuses the whole claim at once
  (`GitDbParticipantBusyError`): overlapping groups never wait for each
  other, so lock order cannot deadlock. Disjoint groups run concurrently.
- The claim then waits for each handle's write queue to finish the work
  queued **before** it (an ordinary write, or a `refresh()` racing a remote
  advance: the group then stages on the refreshed revision).
- While claimed, ordinary **writes, transactions, `refresh()` and nested
  group transactions** on those handles are **refused**, never queued, so a
  callback that uses a participant handle directly (instead of its
  participant transaction) fails at once instead of waiting for itself.
  **Ordinary reads** continue and see the installed state.
- Each participant is then checked for an unresolved remote-authoritative
  publication attempt (`GitDbPublicationPendingError`) or unpublished or
  unresolved local-first work on its authority (`NativeGitModeConflictError`),
  reading durable local state only (one `git for-each-ref` in the common
  case). The callback has not run.
- Whatever happens next (callback error, poisoned write, read-only refusal,
  preparation failure, publisher failure, invalidation), a `finally` block
  disposes every staged database and discards every candidate staging ref
  that was not installed, then releases every claim.

## Isolation and the supported invariant

- Each participant runs a Phase 3 `PinnedTransaction` on exactly its
  handle's installed revision at the claim: reads see the participant's own
  staged writes, writes are classified before they run, a failed write
  poisons the transaction even if the callback caught it, and the staged
  state is an isolated schema-faithful copy (a hidden faithful write basis
  is rebuilt from the journal when the installed state came from a
  snapshot).
- Refs are observed independently (each handle's revision was fetched or
  published at its own time). **The transaction does not read a globally
  consistent snapshot across refs.**
- Exact-base leases (#31) guard only refs that are updated. Supported
  invariant: *the group publishes only if every participant ref still holds
  exactly the revision its staged state was built on*, which covers every
  read of a participant **because every participant must be written**.
- **Read-only dependencies are refused.** A transaction with writes in
  which some declared participant was not written fails with
  `GitDbReadDependencyUnsupportedError` (aliases and refs of the read-only
  participants), nothing published. No no-op refspec, unchanged ref or
  preflight read is treated as a guard. To guard a read, make a real write
  to that participant (for example bump a version row the invariant reads);
  its lease then invalidates the whole group if the ref moved. Reads through
  handles that are not participants are not guarded at all.
- A transaction that writes nothing publishes nothing and returns
  `transactionId: null`.

## Candidates

Each written participant is prepared with the Phase 3 path, split out of
`publishWrites` as `prepareWrites` (single-ref writes still use it, then
`publish()`):

- the manifest and journal segments that continue the installed revision;
- its due visible snapshot (per the handle's snapshot policy) in the same
  candidate, read back and compared before anything else happens;
- a candidate commit whose parent is exactly the base (a root commit for an
  absent ref), every other file of the tree preserved, held by a private
  staging ref in the shared cache;
- the commit message carries `GitDB-Attempt: <attempt>` and
  `GitDB-Transaction: <32 hex>`, the same transaction id in every
  participant (`GitDbRevisionCandidate.transaction`);
- **the store refuses `publish()` of such a candidate**
  (`GitDbRevisionWriteUnavailableError`): a participant is never published
  on its own, even by a publisher that tries.

Participants are prepared concurrently (`Promise.allSettled`); if any fails
(including a snapshot encoding failure), every prepared candidate is
discarded and nothing is offered for publication. Preparation runs no
network operation.

## Publication seam and promotion

The group publisher is injected (`GitDbGroupPublisher.publish(group)`). It
receives the transaction id, the repository and cache, and every candidate
in group order (`ref`, `prefix`, exact `base`, `candidate`, the staged
revision and its store). It must publish all or nothing and resolve with
each participant's acknowledged pinned revision. `transactAcross` looks up a
registered publisher (`registerGroupPublisher`, internal); none is
registered in #30, so it throws `GitDbRevisionWriteUnavailableError` before
claiming anything, and never falls back to sequential pushes.

Promotion, once the publisher resolved:

1. every acknowledged revision is checked against its participant (same
   count, revision equal to the candidate, manifest equal to the staged
   one, handle still on the base it was claimed at);
2. the revisions are confirmed in the cache (best effort, as single-ref
   writes do);
3. checked again, then **every handle installs its staged rows, indexes,
   manifest and revision in one synchronous step**, so no query observes
   some participants promoted and others not.

If any check fails, **no** handle is installed and every participant is
invalidated as a group: the call fails with `GitDbGroupPromotionError`
(transaction id, refs) and each handle throws `GitDbHandleInvalidatedError`
on queries and writes until a successful `refresh()` installs a verified
revision; `getRevision()` keeps reporting the installed base. Before any
handle changes, every acknowledgement is verified and everything the swap
reads from it (revision, manifest, segment identities) is gathered for all
participants, so a throwing check or store callback on a later participant
leaves every handle on its base; the swap itself makes no store call.

Only a refresh that reaches the acknowledged result clears invalidation: it
must use `freshness: "validate"` (a `cached` refresh is refused, since no
acknowledgement may have been confirmed into the cache, which can still serve
the base), it pins with the participant's acknowledged candidate as its
`target` (that candidate or a verified descendant; another `target` is
refused), and a result still at the installed base fails. A refused or
failed refresh leaves the handle's state and invalidation as they were; the
group's error is reported once and shared by every handle. A publisher
error (conflict, rejection, unknown outcome) installs nothing and leaves
every handle as it was.

## Wiring points for #31 / #32 / #39

- `src/gitdb/cross-database.ts`: `registerGroupPublisher(resolver)`; #31
  registers the native atomic publisher for `NativeGitPlaintextStore`
  participants sharing one cache and remote.
- The native publisher needs, per candidate, the commit (`candidate`), the
  exact lease (`base`) and a published pinned revision: add a module-internal
  store access (like `nativeGitBatchAccess`) that turns a group candidate
  into the published pin after the atomic push, instead of the test
  harness's validating `pinRevision`.
- Re-check participant readiness **under the publication lock** of every
  participant (`#whileLocalRefPublished`), then record the group (#32)
  before the push; the per-candidate staging refs held here are released
  by `discard()` after the call either way, so #32 must pin candidates in
  its own records.
- Conflicts (#29): the publisher throws; the seam installs nothing and
  releases the claim, so the caller can refresh each handle and re-run the
  whole transaction explicitly.
- Lifecycle (#39): a move or delete participant is another candidate kind
  the participant set and publisher must accept; validation already
  refuses duplicate and nested refs.

## Test matrix

`tests/cross-database-staging.test.ts` (real temporary bare remote over
`file://`, one shared cache, logging Git wrapper; the group publication is
`tests/support/group-publisher.ts`: one `git push --atomic` with a lease per
ref, then a validating pin per participant as acknowledgement):

| Area | Covered |
| --- | --- |
| 2 / 5 / 10 refs | typed CRUD (`table().insert`, `select`) and SQL per participant; in-callback reads see staged rows; ordinary reads of the handles keep committed rows during the callback and while the publication is held; no store push or network operation during preparation; exactly one (group) push; every candidate a direct child of its base with the common `GitDB-Transaction` trailer; due snapshot at the candidate sequence; unrelated files byte-identical; handles serve the candidate (`published`), equal to a cold open; no candidate staging refs left; handles released |
| Public entry | fails closed with no publisher: callback never runs, no ref or cache change, handles never claimed |
| Individual publication | a publisher that calls each candidate's `publish()` is refused, nothing pushed |
| Participant set | size, alias, non-handle, duplicate handle, mixed repository, mixed cache, same ref through two handles and through two prefixes, `branch` versus `refs/heads/` alias, case-only difference, nested refs; sync, local-first and local-file handles refused |
| Unresolved work | a pending (lost-acknowledgement) attempt refuses the group before the callback, the record untouched; unpublished local-first commits on the cache refuse it |
| Failures | callback error; failed write the callback caught (poisoned); unawaited writes; snapshot encoding failure on one of four participants (nothing offered to the publisher); a stale lease on one ref at publication (no ref advances, no candidate reachable on the remote) — in every case handles, revisions, indexes and remote refs unchanged, no staging refs left, every handle writes again |
| Read dependencies | write skew (each writer reads one database and writes the other) refused for both; with a guard write on the read dependency, concurrently staged from the same bases, exactly one writer wins and the invariant holds; a read-only transaction publishes nothing |
| Claims | direct write, CRUD insert, `refresh()` and nested group on a held handle refused (`GitDbParticipantBusyError`) while reads see committed state; an overlapping group is refused at once while a disjoint group publishes; a queued write and a refresh racing a remote advance finish before the claim and the group stages on their result |
| Visibility | readers keep rows, revision and index lookups across a held publication, then all participants are promoted |
| Group invalidation | an acknowledgement that is not the candidate: none installed, every handle refuses queries and writes, `refresh()` of each installs the published revision |
| Atomic promotion | the right candidate and manifest acknowledged, but the last participant's `segmentIdentity` throws: no handle leaves its base, every handle fails closed, a validating `refresh()` restores each |
| Invalidated refresh | a `cached` refresh, a non-candidate `target` and a validating refresh against a rewound remote are refused with the base and invalidation kept; a validating refresh then restores each |

The single-ref suites (exact-base transactions, snapshots, write basis,
recovery, parity, full-ref, multi-ref) run unchanged on the refactored
`prepareWrites`/`publishWrites`.

## Benchmark: preparation (hermetic, local)

Script: [`scripts/multi-ref/bench-group-staging.mjs`](../../scripts/multi-ref/bench-group-staging.mjs).

```sh
corepack pnpm build && node --expose-gc scripts/multi-ref/bench-group-staging.mjs --samples 15 --warmup 2
# the ordinary single-ref path on the build before #30 (a checkout of 17d7117, built):
node --expose-gc scripts/multi-ref/bench-group-staging.mjs --refs 1 --samples 15 --warmup 2 --dist <checkout>/dist
```

Evidence (raw samples):
[`20261129T064010Z-local-group-staging.json`](../../evidence/multi-ref/20261129T064010Z-local-group-staging.json)
(revision `c6f81b7`, clean `src`) and
[`20261129T064154Z-local-group-staging.json`](../../evidence/multi-ref/20261129T064154Z-local-group-staging.json)
(revision `17d7117`, before #30, ordinary path only). Apple M1 Pro (8
cores), macOS (Darwin 27.2.0), Apple Git 2.54.0, Node 22.12.0, local
`file://` bare remote. 15 samples per cell after 2 warm-ups; GC forced
before each sample.

**Fixture.** One bare remote, one shared cache. 10 participant refs
`refs/gitdb-bench/staging/r<i>`, each starting at the default branch commit
(README and two unrelated files, one under the database prefix),
initialized by GitDB (`remoteAuthoritative`, `initialize: "ifMissing"`) with
the `items` table and 20 seed rows written in one transaction; 200 further
refs on the remote are never touched. Snapshot policy `everyMutation` (the
default), so every candidate carries its due visible snapshot.

**Workload.** One transaction inserting M new rows (unique ids per sample)
into each of R participants. **Preparation** is measured from the call to
the moment the group would be pushed: claim, readiness check, callback,
staging of every candidate, journal and snapshot read-back. The group
publisher records the time and refuses, so nothing is published, every
candidate is discarded and the fixture never changes (checked at the end;
0 candidate staging refs left). **Baseline** (R = 1): the ordinary
single-ref `db.transaction` of the same M inserts on a matched handle (same
ref and cache), stopped the same way at its candidate's `publish()`. Group
and baseline alternate order per sample. Git processes are counted by a
logging `gitBinary` wrapper; network operations are those among them
(fetch, push, ls-remote, upload-pack, receive-pack). Peak heap and RSS are
sampled every 2 ms above the pre-sample level (peak heap includes garbage
not yet collected).

| Refs | Mutations / ref | Path | Median / p95 (ms) | Median per ref (ms) | Git processes | Network ops | Peak heap delta median / p95 (KiB) | Peak RSS delta median / p95 (KiB) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 1 | group | 579.5 / 742.5 | 579.5 | 19 | 0 | 1864 / 1946 | 16 / 48 |
| 1 | 1 | baseline | 571.7 / 703.7 | 571.7 | 18 | 0 | 1781 / 1857 | 0 / 32 |
| 2 | 1 | group | 688.2 / 951.5 | 344.1 | 38 | 0 | 3307 / 3384 | 16 / 64 |
| 5 | 1 | group | 881.3 / 1022.1 | 176.3 | 95 | 0 | 7784 / 7988 | 16 / 3392 |
| 10 | 1 | group | 1282.0 / 1543.0 | 128.2 | 190 | 0 | 13298 / 13487 | 48 / 2896 |
| 1 | 10 | group | 562.4 / 668.6 | 562.4 | 19 | 0 | 3390 / 3525 | 0 / 992 |
| 1 | 10 | baseline | 548.5 / 694.3 | 548.5 | 18 | 0 | 3283 / 3479 | 0 / 1504 |
| 2 | 10 | group | 661.9 / 807.4 | 331.0 | 38 | 0 | 5577 / 6194 | 0 / 1584 |
| 5 | 10 | group | 959.3 / 1056.3 | 191.9 | 95 | 0 | 12703 / 12890 | 0 / 1600 |
| 10 | 10 | group | 1687.3 / 1799.9 | 168.7 | 190 | 0 | 13187 / 13397 | 16 / 2992 |
| 1 | 100 | group | 1106.4 / 1281.3 | 1106.4 | 19 | 0 | 14106 / 14319 | 0 / 1344 |
| 1 | 100 | baseline | 1062.7 / 1598.2 | 1062.7 | 18 | 0 | 4504 / 4784 | 0 / 288 |
| 2 | 100 | group | 1616.3 / 1808.0 | 808.1 | 38 | 0 | 13261 / 14122 | 32 / 192 |
| 5 | 100 | group | 3383.9 / 4529.4 | 676.8 | 95 | 0 | 15030 / 15286 | 304 / 7376 |
| 10 | 100 | group | 5949.9 / 7235.8 | 595.0 | 190 | 0 | 18420 / 19368 | 480 / 6256 |

Ordinary single-ref path before #30 (`17d7117`, same fixture and
workload): 522.3 / 600.0 ms (1 mutation), 555.1 / 731.2 ms (10),
1145.7 / 2785.4 ms (100), 18 Git processes each.

| Target (#30) | Result |
| --- | --- |
| Group 1-ref preparation within 10% of the matched single-ref path | **met**: +1.4% (1 mutation), +2.5% (10), +4.1% (100) median; one extra Git process (the readiness `for-each-ref`) |
| Ordinary one-ref path no more than 10% median regression versus before #30 | **met, with noise**: +9.5% (1 mutation), −1.2% (10), −7.2% (100) median between two separate runs; the code path differs only by the `prepareWrites` split and runs the same 18 Git processes, so the spread is run-to-run variance (p95 at 100 mutations was 1.6 s versus 2.8 s) |
| Preparation proportional to touched refs and data, not repository refs | **met**: exactly 19 Git processes per participant at every size, 0 network operations, the 200 untouched refs never read; time per ref falls with R at 1 and 10 mutations (shared fixed costs) and stays at 0.6-1.1 s per ref at 100 mutations, where per-statement SQL and the per-candidate snapshot dominate |
| Peak memory proportional to touched data | heap peak grows with R × M (about 1.8 MiB per participant at 1 mutation, 13-18 MiB at 10 refs); RSS growth is small. The group 1-ref × 100 heap peak (14 MiB versus 4.5 MiB for the baseline) is **not explained yet**: both paths build the same staged copy and snapshot, and the peak includes garbage not yet collected, but this was not investigated |

Not measured here: the group push and its acknowledgement (#31), and
remote-side costs; live GitHub (no publication is shipped in #30).
