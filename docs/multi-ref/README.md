# Discovering and batch-opening many ref-backed databases (#28)

Phase 4 (#25), second slice, on top of arbitrary database refs (#27):
prefix discovery with one remote listing, and batched selective fetch and
materialization of the requested database refs through one shared bare
cache. The API is described in
[API.md](../API.md#discovering-and-batch-opening-many-database-refs-28). This
page records the design, the test matrix, the benchmark and the live check.

Not in scope (later Phase 4 issues): multi-ref transactions, staging and
atomic publication (#29-#32), a group transaction API, factory integration,
deletion and archival (#39).

## Design

- **Discovery** (`discoverNativeGitRefs`) is one `git ls-remote --refs
  <remote> <prefix>*`. Git applies `ls-remote` patterns as tail matches on the
  client (`refs/decoy/<prefix>x` matches too) and does not send them to the
  server, so the result is filtered to refs whose full name starts with the
  prefix, and every remaining name is checked with `validateDatabaseRef`
  (others are reported in `ignored`). No fetch, no object transfer, no write;
  nothing is stored (no catalog), so nothing can go stale. The cost of the
  listing is the remote's whole ref advertisement.
- **Batched fetch** (`openNativeGitDatabases`). Each requested ref gets its
  own `NativeGitPlaintextStore` (its own bookkeeping, exactly as with separate
  stores). A batch of up to `batchSize` refs is fetched by **one** `git fetch
  --stdin` whose refspecs are the stores' own `+<ref>:<private ref>` pairs
  (exact names, so the server's `ls-refs` sees exact `ref-prefix` lines and
  only the requested histories are sent; refspecs are read from standard
  input, so no command-line limit applies). Fetches never update a store's
  bookkeeping refs; they only add immutable objects and private refs.
- **Verified materialization is reused, not duplicated.** Before the fetch,
  each store runs exactly the steps an ordinary open runs before its own
  fetch (`#prepareBatchFetch`): remote-authoritative refuses unpublished
  local-first work, reads the pending attempt (a pending database is not
  fetched at all and opens its last confirmed view offline) and reads its
  confirmed history; sync reads its local committed ref. The store names its
  private ref (`<root>/fetch/<time>-<nonce>/<suffix>`, the namespace its own
  fetches use). After the fetch, `GitDb.open` runs unchanged; the store's
  first fetch step reads the revision from that private ref with the same
  object-type check (`#resolveFetched`: it must point directly to a commit),
  then the same append-only history check against the confirmed revision read
  before the fetch, the same layout check and the same compare-and-swap
  confirmation. A store accepts only a fetch outcome flag through module
  access that is not exported from the package entry point; it never accepts
  a revision identifier, so no arbitrary revision can be injected.
- **Why the confirmed revision is read before the fetch.** If another handle
  confirms a newer revision between the batch fetch and a pin, an ordinary
  open's order (confirmed read, then fetch) would still see the fetched
  revision as a descendant. Reading it before the batch fetch preserves that,
  so a concurrent confirmation never makes a valid revision look rewritten
  (tested: the handle serves what its fetch observed and the newer confirmed
  revision is kept).
- **Missing refs.** An exact refspec that matches nothing makes `git fetch`
  fail as a whole. Then, once per batch, one `git ls-remote` of exactly the
  requested names decides which exist, and one more fetch brings those; the
  others are `found: false` and go through the store's ordinary absent-ref
  handling (`missing`, or the deletion error when the cache had confirmed the
  ref). At most three remote operations per batch, never one per ref, and no
  further retry. Any other failure fails the batch's refs with nothing changed.
- **No writes.** Nothing is initialized and no schema is written. The legacy
  (`sync`, `localFirst`) open writes a manifest for a database without one or
  with an empty journal, so the batch reads the manifest first (through the
  same pinned revision) and reports `missing` (`uninitialized`) or fails the
  empty journal instead of opening it.
- **Shared cache, independent state.** All bookkeeping stays per database ref
  (#27 layout): confirmed revisions, local-first refs, pending and settled
  publication records. Only immutable objects are shared. Concurrent
  processes fetching into one cache write disjoint private refs; maintenance
  (`cleanNativeGitCache`) keeps everything reachable from refs and prunes only
  unreachable objects older than two weeks.
- **Cleanup.** A store deletes its private ref once it has read it (as for
  its own fetches); the batch deletes any private ref left by a ref that was
  never opened, and removes private refs older than a day left by interrupted
  processes (one listing per call).
- **Bounded resources.** At most `batchSize` (≤1000) refspecs per fetch, at
  most `concurrency` (≤64) databases verifying and materializing at once, one
  batch at a time. The handles returned hold their materialized databases, as
  handles from `GitDb.open` do.
- **No global snapshot.** Refs are observed independently, so a batch result
  is never a consistent snapshot across databases.

## Test matrix

`tests/native-git-multi-ref.test.ts` (real temporary bare remotes over
`file://`, logging Git wrappers for network counts):

| Area | Covered |
| --- | --- |
| Discovery 100 / 1,000 / 10,000 refs | exactly one `ls-remote`, no fetch; exact prefix matching including nested refs; sibling namespaces (`runs-other/`, `run`), tail-match decoy and `refs/heads/runs/x` excluded; invalid names under the prefix ignored with a reason |
| Discovery changes | deleted and moved refs reflected; listing writes nothing to the remote or a cache; unreachable remote fails; prefix validation |
| Request validation | duplicate canonical refs, bounds, mode/freshness combinations refused before any work; invalid refs fail per ref with no network |
| Selective open | one fetch per bounded batch (5 refs, `batchSize: 2` → 3 fetches); branch, custom and nested refs; rows and revisions equal to single `GitDb.open`; unselected tips absent from the cache; private refs removed; warm re-open one fetch, zero objects; cached open zero network and per-ref cache miss |
| Missing / deleted / moved / rewritten | one batch: failed fetch + one listing + one refetch (3 operations); `missing` (`absent`); deleted and rewritten refs fail with `GitDbRevisionHistoryError` and keep their confirmed revisions (cached open still serves them); advanced ref opens the new revision |
| Fetch failure | one fetch attempt, every ref `failed` (`fetch`), cache refs unchanged |
| Concurrency race | a newer revision confirmed by another handle between the batch fetch and the pin: no false rewrite error, newer confirmed revision kept |
| Non-commit ref | an annotated tag ref fails only that ref (remote-authoritative and sync) |
| No implicit writes | absent ref in sync is `missing`; a ref without a database is `missing` (`uninitialized`) in sync and an empty handle in remote-authoritative; an empty journal fails in sync; remote refs unchanged |
| Pending / local-first retention | a pending publication is not fetched, opens its confirmed view, its record is unchanged and still resolves; unpublished local-first work fails that ref (`prepare`, `NativeGitModeConflictError`) and is untouched; local-first batch opens it with zero network |
| Sync mode and writes | one fetch for four refs; writes through two handles move exactly their refs |
| Independent processes | three processes batch-open overlapping selections through one cache concurrently and each writes its own database while `cleanNativeGitCache` runs; then a cached batch open of all refs (zero network) shows every write; no private refs remain |

The existing suites (parity, exact-base transactions, recovery,
initialization, snapshots, full-ref) run unchanged.

<!-- BENCHMARK -->
