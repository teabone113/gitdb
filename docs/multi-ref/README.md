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

Cross-database transaction staging (#30) is described in
[STAGING.md](STAGING.md), its atomic publication (#31) in
[PUBLICATION.md](PUBLICATION.md), and durable group recovery (#32) in
[RECOVERY.md](RECOVERY.md). The Phase 4 verification matrix, gate verdict
and target audit (#33) are in [VERIFICATION.md](VERIFICATION.md). Database
lifecycle (#39: conditional deletion, atomic archive/restore, lifecycle
participants and the lifecycle-aware open) is in [LIFECYCLE.md](LIFECYCLE.md).
The GitHub follow-up has [live atomic capability probes](GITHUB-ATOMIC.md)
and [publication and factory benchmark instructions](LIVE-GITHUB-BENCH.md).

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
| Request validation | duplicate canonical refs, bounds, mode/freshness combinations and automatic (or non-local-first) synchronization refused before any work; invalid refs, including `undefined`, `null`, non-strings and sparse-array holes, fail per ref in request order with no network and never open the default branch |
| Selective open | one fetch per bounded batch (5 refs, `batchSize: 2` → 3 fetches); branch, custom and nested refs; rows and revisions equal to single `GitDb.open`; unselected tips absent from the cache; private refs removed; warm re-open one fetch, zero objects; cached open zero network and per-ref cache miss |
| Missing / deleted / moved / rewritten | one batch: failed fetch + one listing + one refetch (3 operations); `missing` (`absent`); deleted and rewritten refs fail with `GitDbRevisionHistoryError` and keep their confirmed revisions (cached open still serves them); advanced ref opens the new revision |
| Fetch failure | one fetch attempt, every ref `failed` (`fetch`), cache refs unchanged |
| Concurrency race | a newer revision confirmed by another handle between the batch fetch and the pin: no false rewrite error, newer confirmed revision kept |
| Non-commit ref | an annotated tag ref fails only that ref (remote-authoritative and sync) |
| No implicit writes | absent ref in sync is `missing`; a ref without a database is `missing` (`uninitialized`) in sync and an empty handle in remote-authoritative; an empty journal fails in sync; remote refs unchanged |
| Pending / local-first retention | a pending publication is not fetched, opens its confirmed view, its record is unchanged and still resolves; unpublished local-first work fails that ref (`prepare`, `NativeGitModeConflictError`) and is untouched; local-first batch opens it with zero network; a manual local-first database created offline with a pending CREATE/INSERT is never pushed by a batch (automatic policy refused, zero Git calls; manual open zero network, remote ref still absent, local tip unchanged) |
| Pending races (gated fetch) | cached open of a pending database reports `pendingPublication: true` with zero network; an attempt that starts while the batch fetch is held at a gate is reported `true` with one fetch and no other network operation; an attempt pending at the pre-check that settles while another ref's fetch is held fails with `GitDbBatchOpenRetryError` (one fetch, of the other ref only; cache refs unchanged) and opens on explicit retry |
| Relative discovery path | a relative local path lists the same refs with and without `cacheDir` |
| Sync mode and writes | one fetch for four refs; writes through two handles move exactly their refs |
| Independent processes | three processes batch-open overlapping selections through one cache concurrently and each writes its own database while `cleanNativeGitCache` runs; then a cached batch open of all refs (zero network) shows every write; no private refs remain. A write that loses Git's own race with `gc` pruning an empty loose-object directory (`unable to create temporary file`, pre-existing, not specific to #28) must have published nothing and left no pending record, and succeeds when retried after maintenance |

The existing suites (parity, exact-base transactions, recovery,
initialization, snapshots, full-ref) run unchanged.

## Benchmark (hermetic, local)

Script: [`scripts/multi-ref/bench-multi-ref.mjs`](../../scripts/multi-ref/bench-multi-ref.mjs);
tables rendered by [`summarize-multi-ref.mjs`](../../scripts/multi-ref/summarize-multi-ref.mjs).

```sh
corepack pnpm build && node --expose-gc scripts/multi-ref/bench-multi-ref.mjs \
  --populations 100,1000,10000 --selections 1,10,100 --samples 5 --warmup 1 --discovery-samples 21
node scripts/multi-ref/summarize-multi-ref.mjs evidence/multi-ref/<stamp>-local-bench.json
```

Evidence (raw samples):
[`evidence/multi-ref/20261129T043127Z-local-bench.json`](../../evidence/multi-ref/20261129T043127Z-local-bench.json),
revision `66e5d41` (clean worktree), Apple M1 Pro (8 cores), macOS (Darwin
27.2.0), Apple Git 2.54.0, Node 22.12.0, local `file://` bare remote.
The round-one review fixes (manual-only synchronization, per-ref input
validation, pending status read from the installed pin, relative-path
discovery) add no Git process or network operation to any measured path
(the benchmark uses `file://` URLs and remote-authoritative opens without
pending attempts), so this evidence was not re-run.

Fixture per population N: N database refs `refs/gitdb-bench/pop/<i>`, each
a distinct commit (4 unique objects: a marker file outside the database
prefix) on one template GitDB database written by GitDB (the `items` table,
20 rows in 4 transactions, default snapshot policy; 108 objects); N/10
unrelated refs in a sibling namespace, one tail-match decoy, the template ref
and the default branch. All opens are `remoteAuthoritative`. Selected refs
are spread evenly over the population. Per cell: 5 samples after 1 warm-up;
batched and sequential alternate which runs first. *Fresh*: a new empty
cache per sample. *Warm validated*: a cache primed with the selected refs,
validating open (one fetch, nothing new to transfer). *Cached*: the same
primed cache, `freshness: "cached"`. Sequential means K separate
`GitDb.open` calls at the same freshness. Network operations are counted by
a logging Git wrapper; pack bytes and objects from `transferDiagnostics`;
advertisement bytes from one `GIT_TRACE_PACKET` run per cell (payload plus
pkt-line header of each ref the client read during `ls-refs`).

### Discovery

| Refs under prefix | Remote refs | Median / p95 (ms) | First run (ms) | Listings | Advertised refs / bytes | Listed / outside prefix / ignored | Heap delta median (KiB) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 113 | 36.5 / 38.3 | 291.5 | 1 | 113 / 8080 | 100 / 1 / 0 | 24.6 |
| 1000 | 1103 | 43.0 / 48.8 | 48.6 | 1 | 1103 / 78280 | 1000 / 1 / 0 | -31251.1 |
| 10000 | 11003 | 68.4 / 71.6 | 89.2 | 1 | 11003 / 781180 | 10000 / 1 / 0 | -61248.0 |

Raw medians and p95 are the 21 warm samples; *first run* is the first
listing of a freshly seeded remote. The heap delta (after forced GC) is
noise at this size (negative values: earlier garbage was collected); the
listing result itself is about 100 bytes per ref. Each listing is exactly one
`ls-remote` and transfers the **whole** advertisement (11,003 refs, 781 KB at
N = 10,000), not just the matching refs.

### Selective open

| N | K | Path | Fresh median / p95 (ms) | Warm validated median / p95 (ms) | Cached median / p95 (ms) | Network ops fresh / warm / cached | Fresh ms per ref | Fresh pack bytes / objects | Fetch advertisement refs / bytes | Cache after fresh (objects / KiB) | Unselected tips hydrated |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 1 | batch | 492.6 / 511.5 | 486.8 / 498.4 | 318.7 / 327.3 | 1 / 1 / 0 | 492.6 | 9757 / 112 | 1 / 71 | 112 / 108 | 0 |
| 100 | 1 | sequential | 437.2 / 441.6 | 442.5 / 448.9 | 314.2 / 317.0 | 1 / 1 / 0 | 437.2 | - | - | 112 / 108 | 0 |
| 100 | 10 | batch | 1005.2 / 1035.0 | 1036.9 / 1077.8 | 796.4 / 897.1 | 1 / 1 / 0 | 100.5 | 12861 / 148 | 10 / 710 | 148 / 148 | 0 |
| 100 | 10 | sequential | 4411.5 / 4865.3 | 4442.1 / 4584.6 | 3184.4 / 3264.2 | 10 / 10 / 0 | 441.1 | - | - | 148 / 288 | 0 |
| 100 | 100 | batch | 6746.5 / 6911.8 | 7106.4 / 7355.6 | 5536.0 / 6370.6 | 1 / 1 / 0 | 67.5 | 42191 / 508 | 100 / 7100 | 508 / 544 | 0 |
| 100 | 100 | sequential | 44784.5 / 45642.5 | 46491.7 / 46764.5 | 31936.0 / 32435.6 | 100 / 100 / 0 | 447.8 | - | - | 508 / 2088 | 0 |
| 1000 | 1 | batch | 490.4 / 521.8 | 500.7 / 518.3 | 326.7 / 340.1 | 1 / 1 / 0 | 490.4 | 9805 / 112 | 1 / 71 | 112 / 108 | 0 |
| 1000 | 1 | sequential | 461.6 / 476.5 | 450.6 / 481.6 | 334.5 / 341.7 | 1 / 1 / 0 | 461.6 | - | - | 112 / 108 | 0 |
| 1000 | 10 | batch | 1019.8 / 1092.1 | 1041.4 / 1060.2 | 768.0 / 780.8 | 1 / 1 / 0 | 102.0 | 12915 / 148 | 10 / 710 | 148 / 148 | 0 |
| 1000 | 10 | sequential | 4442.5 / 4588.9 | 4387.1 / 4441.0 | 3123.5 / 3354.4 | 10 / 10 / 0 | 444.3 | - | - | 148 / 288 | 0 |
| 1000 | 100 | batch | 6828.2 / 7096.3 | 7099.5 / 7202.1 | 5481.4 / 5619.8 | 1 / 1 / 0 | 68.3 | 44051 / 508 | 100 / 7100 | 508 / 544 | 0 |
| 1000 | 100 | sequential | 45392.9 / 45737.3 | 46190.6 / 46627.7 | 31899.1 / 32285.4 | 100 / 100 / 0 | 453.9 | - | - | 508 / 2088 | 0 |
| 10000 | 1 | batch | 496.2 / 519.8 | 499.7 / 518.5 | 325.5 / 354.1 | 1 / 1 / 0 | 496.2 | 9578 / 112 | 1 / 71 | 112 / 108 | 0 |
| 10000 | 1 | sequential | 460.8 / 466.6 | 437.2 / 445.4 | 326.4 / 333.3 | 1 / 1 / 0 | 460.8 | - | - | 112 / 108 | 0 |
| 10000 | 10 | batch | 1016.9 / 1044.6 | 1046.8 / 1119.5 | 733.2 / 836.9 | 1 / 1 / 0 | 101.7 | 12715 / 148 | 10 / 710 | 148 / 148 | 0 |
| 10000 | 10 | sequential | 4308.4 / 4403.1 | 4417.5 / 4490.7 | 3116.1 / 3245.6 | 10 / 10 / 0 | 430.8 | - | - | 148 / 288 | 0 |
| 10000 | 100 | batch | 6765.5 / 6948.7 | 7083.9 / 7145.0 | 5886.3 / 6056.2 | 1 / 1 / 0 | 67.7 | 44108 / 508 | 100 / 7100 | 508 / 544 | 0 |
| 10000 | 100 | sequential | 45796.9 / 46063.9 | 46338.7 / 46409.3 | 31712.5 / 31909.5 | 100 / 100 / 0 | 458.0 | - | - | 508 / 2088 | 0 |

| N | K | Speedup fresh | Speedup warm validated | Speedup cached |
| --- | --- | --- | --- | --- |
| 100 | 1 | 0.89× | 0.91× | 0.99× |
| 100 | 10 | 4.39× | 4.28× | 4.00× |
| 100 | 100 | 6.64× | 6.54× | 5.77× |
| 1000 | 1 | 0.94× | 0.90× | 1.02× |
| 1000 | 10 | 4.36× | 4.21× | 4.07× |
| 1000 | 100 | 6.65× | 6.51× | 5.82× |
| 10000 | 1 | 0.93× | 0.87× | 1.00× |
| 10000 | 10 | 4.24× | 4.22× | 4.25× |
| 10000 | 100 | 6.77× | 6.54× | 5.39× |


Cache disk after a fresh open is larger for sequential opens (2,088 versus
544 KiB at K = 100) because each small fetch unpacks loose objects while the
batch stores one pack; the object counts are identical (template + 4 per
selected ref). The process RSS of the benchmark (Node, cumulative, holding
every handle opened in a sample) reached 913 MiB at N = 10,000, K = 100; it
is not a per-operation measurement. Git processes per fresh open at K = 100:
1,404 batched versus 1,600 sequential (about 14 per ref in both, so per-ref
local verification dominates the batched cost).

### Targets

| Target (#28 / #25) | Result |
| --- | --- |
| Local discovery of 10,000 refs < 250 ms median | **met**: 68.4 ms median, 71.6 ms p95 |
| One listing, no per-ref network listing | **met**: 1 `ls-remote` per discovery |
| One fetch per bounded batch, no hydration of unselected databases | **met**: 1 fetch for 1/10/100 refs (batch size 100); 0 of 20 sampled unselected tips present; objects = template + 4 × K |
| Warm batched open of 100 refs ≥ 3× sequential remote-validated | **met**: 6.51-6.54× (7.1 s vs 46.2-46.5 s) |
| Zero network for explicitly cached opens | **met**: 0 network operations in every cached sample |
| Bounded resources | `batchSize` ≤ 1000, `concurrency` ≤ 64 (default 100 / 8); handles hold their materialized databases |
| Live discovery of 1,000 refs < 2 s | **not measured**: no 1,000-ref live seeding without approval; see the live check |

Batching does not help a single ref: K = 1 is 7-14% slower than one
`GitDb.open` in the fresh and warm paths (about 30-60 ms: the batch's
pre-check, stale-ref listing and cleanup transaction) and equal when cached.
Population size does not affect selective opens (exact refspecs make the
fetch advertisement 71 bytes per selected ref at every N).

## Live GitHub check (small, private)

Script: [`scripts/multi-ref/probe-github-multi-ref.mjs`](../../scripts/multi-ref/probe-github-multi-ref.mjs).

```sh
corepack pnpm build && GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
  node scripts/multi-ref/probe-github-multi-ref.mjs --run-id <run id> --refs 5 --samples 5
```

Run `20261129T0330Z-multiref`, evidence
[`evidence/multi-ref/20261129T0330Z-multiref-github-probe.json`](../../evidence/multi-ref/20261129T0330Z-multiref-github-probe.json),
same library code as `66e5d41` (built before the commit; only test and
script files changed after). Target only the private `teabone113/gitdb_store`:
identity and `private: true` checked through REST before and after; the run
namespace `refs/gitdb-multiref-probe/20261129T0330Z-multiref/` empty through
`ls-remote` and REST `matching-refs` before any write; five databases
`db-0`..`db-4` created by GitDB's conditional initialization (create-only
lease) and advanced by exact-base writes; every SHA read back through
`ls-remote` and REST; nothing deleted or forced; no preexisting ref named in
a push; HTTPS with a credential helper reading the token from the Git process
environment, and the evidence scanned for credential material. The refs are
left as documented synthetic evidence.

| Measurement (5 refs, 5 samples) | Median / p95 (ms) | Network ops |
| --- | --- | --- |
| Discovery of the run namespace | 917.5 / 940.3 | 1 |
| Batched open, fresh cache | 2,267.0 / 2,404.1 | 1 |
| Sequential open, fresh cache | 10,729.0 / 11,220.5 | 5 |
| Batched open, warm validated | 2,093.5 / 2,146.6 | 1 |
| Sequential open, warm validated | 8,225.9 / 8,897.3 | 5 |
| Batched open, cached | 761.8 / 933.3 | 0 |
| Sequential open, cached | 2,929.0 / 3,443.4 | 0 |

- Discovery returned exactly the five refs with the acknowledged SHAs, 0
  outside the prefix, 0 ignored.
- A batch of the five refs plus an absent `never-created` ref ran a failed
  fetch (`missingRefs`), one listing and one refetch of the five (3 network
  operations); the five opened and the absent ref was `missing` (`absent`).
- The packet-trace parser of this run found no advertisement lines (over
  HTTPS the client trace has no `command=ls-refs` line; the parser was fixed
  afterwards). A separate read-only full listing right after the run
  returned 114 refs, 12,391 bytes of `ls-remote --refs` output: the
  advertisement every discovery of this repository receives. Fetches name
  exact refs, so their advertisement is only the selected refs.
- Not measured live: discovery of 1,000 refs (needs approved large seeding),
  pack bytes per batch beyond the run's own (9.4 KB fresh, 0 warm), provider
  limits on refspecs per fetch (none hit at 5).


## Known gaps

- `cleanNativeGitCache` run concurrently with writers can make a write (or a
  fetch that unpacks loose objects) fail with Git's `unable to create
  temporary file`: `git gc` prunes empty loose-object directories while
  another process creates an object in one. Nothing is recorded or published
  by the failed operation and a retry succeeds; the race predates #28 (any
  writer on the cache) and is not fixed here.
- A single-ref batch is slower than `GitDb.open` (see the benchmark).
- Discovery reports only the current listing; it does not report refs
  deleted since an earlier listing.
- Local-first batches open existing local state only (no `bootstrap`), and
  store `fetchEvidence()` excludes the batch fetch.
- Local-first batches accept only a manual synchronization policy (an
  automatic one is a `ConfigError` before any effect, since opening a store
  with it resumes publication of pending local work). Batch-opened handles
  publish only through an explicit `flush()` or `sync()`.
- A ref whose pending publication settles between the batch's pre-check (so
  it was not fetched) and its open fails with `GitDbBatchOpenRetryError` and
  must be opened again; the batch never falls back to a fetch of one ref.
