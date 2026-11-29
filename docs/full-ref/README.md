# Databases on arbitrary supported Git refs (#27)

Phase 4 (#25), first slice: `NativeGitPlaintextStore` addresses a database by
an explicit full Git ref (`ref: "refs/<namespace>/<name>"`) as well as by
branch, in every existing publication mode (`sync`, `localFirst`,
`remoteAuthoritative`). Configuration is described in
[API.md](../API.md#database-refs-custom-refs-27). This page records the live
GitHub capability probes, the design of cache isolation, the test matrix and
the matched branch versus custom-ref benchmark.

## Live GitHub capability probes

Script: [`scripts/full-ref/probe-github-refs.mjs`](../../scripts/full-ref/probe-github-refs.mjs).

```sh
GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
  node scripts/full-ref/probe-github-refs.mjs --run-id <run id>
```

Target: only the private `teabone113/gitdb_store`. Guards: exact repository
identity and `private: true` through REST before and after; every probe ref
absent through REST **and** authenticated `ls-remote` before its first push;
create-only leases (`--force-with-lease=<ref>:`); independent read-back
through `ls-remote`, REST and a fresh bare fetch. HTTPS transport with one
credential helper that reads `gh auth token` from the Git process
environment (no user or system Git config); the evidence is scanned for
credential material before it is written. Nothing is deleted, forced or
retried, and the default branch and preexisting refs are never named in a
push.

Each run creates (and leaves, as documented synthetic evidence):

| Ref | Purpose |
| --- | --- |
| `refs/gitdb-fullref-probe/<run>/a` | custom ref: create, fetch, leased advance, atomic pairs |
| `refs/gitdb-fullref-probe/<run>/b` | custom ref: atomic pairs |
| `refs/heads/gitdb-fullref-probe/<run>/control` | branch control (mixed atomic push) |
| `refs/pull/gitdb-fullref-probe-<run>/head` | provider-reserved namespace; refused, never created |

Runs: `20261129T0053Z-fullref` (probes 1-10), `20261129T0105Z-fullref`
(adds 11-12; its probe 12 was built on a stale base and only shows two
client-side `stale info` rejections), `20261129T0112Z-fullref` and
`20261129T0120Z-fullref` (all 12, corrected). Evidence:
[`evidence/full-ref/`](../../evidence/full-ref/).

| # | Probe | Result on GitHub (all runs) |
| --- | --- | --- |
| 1 | create custom ref, create-only lease | `* [new reference]`; REST `git/ref` 200 with the exact SHA |
| 2 | discovery | visible in exact `ls-remote`, pattern `ls-remote`, the full advertisement and REST `matching-refs` |
| 3 | fetch by full name into a fresh bare repository | exact SHA |
| 4 | exact leased advance c1→c2 | fast-forward accepted; read-back c2 |
| 5 | stale lease (expects c1, ref at c2) | `[rejected] (stale info)`; ref unchanged |
| 6 | create-only lease on an existing ref | `[rejected] (stale info)`; ref unchanged |
| 7 | `--atomic` two refs: advance `a`, create `b` | both applied |
| 8 | `--atomic` two refs, one deliberately stale lease | `a` `[rejected] (atomic push failed)`, `b` `[rejected] (stale info)`; both unchanged (client-side lease check) |
| 9 | branch control create + mixed branch/custom `--atomic` advance | both applied |
| 10 | push to `refs/pull/...` | `[remote rejected] (deny updating a hidden ref)`; not created |
| 11 | `--atomic`: valid custom advance + hidden `refs/pull/...` ref | **custom ref advanced** while the hidden ref was refused (runs 0105Z, 0112Z, 0120Z): **not atomic** |
| 12 | two concurrent `--atomic` pushes, both passing the client lease check on `a` and `b` | exactly one pair applied whole (0112Z, 0120Z); the loser's `a` got `[remote rejected] (cannot lock ref ...: is at <winner> but expected <base>)`, and its `b` was **reported ` ` (updated) although it did not land**; exit code 1 |

### Provider conclusions and restrictions

- **Custom refs round-trip on GitHub** and are visible to authenticated Git
  ref discovery and REST. GitDB publishes them under their own name; there is
  no mapping to branches and no fallback.
- **Server-side lease races are atomic** (probe 12): GitHub applied exactly
  one complete pair.
- **GitHub `--atomic` is not all-or-nothing against hidden-ref refusals**
  (probe 11, reproduced three times): a ref update in the same atomic push as
  a refused hidden ref is applied. GitDB refuses provider-managed namespaces
  (`refs/pull/` and others) before any push. That prevents **this observed
  case** only; it does not show that every otherwise valid ref is published
  atomically by GitHub (other refusals, such as protection rules, hooks or
  rulesets, were not probed in an atomic push, and probe 11 shows that a
  refusal of one ref does not stop the others). A later read-back can
  diagnose a mixed outcome, but cannot undo a partial publication. Therefore
  #31 must fail closed: it must not issue a multi-ref atomic push unless the
  provider's atomic behavior is verified for the whole scope of refs it
  writes, must validate **every** participant client-side, and must never
  treat a mixed report as atomic. #27 implements none of this (one ref per
  push), and the unsafe hidden-ref probe is not repeated: its evidence is in
  the three runs above.
- **Per-ref reports inside a failed atomic push are unreliable** (probe 12):
  GitHub reported a ref as updated that was not. `pushWithLease` already
  treats a nonzero exit as uncertain even with a positive per-ref status; #31
  and #32 must resolve such outcomes by read-back, never by the report.
- These are inputs for #31/#32; #27 itself publishes one ref per push and
  implements no multi-ref transaction.

## Atomic group capability matrix

| Provider and ref scope | Updates and creates | Deletion and atomic moves | Verification |
| --- | --- | --- | --- |
| GitHub.com HTTPS, explicitly opted-in writable `refs/gitdb-<slug>/` namespace | Supported with exact leases and the mandatory push fence | Supported in the same namespace. The destination lease requires absence. | A clean report requires exact batched read-back before acknowledgement. Durable recovery checks candidate ancestry when a later writer advances a ref. |
| GitHub managed refs, branches, tags, or remote without opt-in | Group admission refused | Group admission refused | The managed-ref probe demonstrated partial publication. Protected branches and repository-wide push rulesets remain outside the verified configuration. |
| Local stock Git receive-pack, bare reftable remote that meets the transport requirements | Supported | Supported | Existing local certification and recovery. |
| Local files ref backend, GitHub SSH or Enterprise, other hosted transports | Group admission refused | Group admission refused | Outside the verified transport scope. |

See the [GitHub implementation contract](../multi-ref/GITHUB-GROUPS.md)
and the [follow-up live probes](../multi-ref/GITHUB-ATOMIC.md).

## Design

- `resolveDatabaseRef` (`src/native-git/native-git-ref.ts`): `branch`, or a
  full `ref`, or both when they name the same branch. `refs/heads/<b>` is the
  branch configuration exactly.
- Cache bookkeeping: a branch keeps the Phase 1-3 layout
  `<root>/<kind>/<branch>` and records with `branch: <name>` (no migration,
  existing caches and unpublished local-first work reopen unchanged). A custom
  ref uses `<root>/ref/<sha256(ref)[:32]>/<kind>`; `ref` is never a branch
  kind, and the key is one fixed component, so no custom ref collides with a
  branch, nested custom refs never form a ref file/directory conflict, case
  variants never share a file on case-insensitive file systems, and every root
  is already scoped by remote identity. Staging refs keep their shared per-kind
  namespace and stale cleanup.
- Sync-mode reads verify their own remote (#27 review): every `sync` open
  fetches into a pin private to the call
  (`refs/gitdb/local/<remote>/fetch/<time>-<nonce>/...`) and reads the
  revision from that pin, so a concurrent fetch through the same cache (of
  this or another remote) can never change what the open verified; the
  resulting rows, the base of its next publication, and its
  `fetchEvidence().commit` all come from that revision. The pin is deleted
  in the same ref transaction that records the revision in the
  remote-scoped tracking ref `refs/gitdb/local/<remote>/tracking/<branch>`
  (custom ref: `.../ref/<key>/tracking`), which is bookkeeping only
  (`readRevisions().upstream`, `previousCommit`, object reachability); a
  failure to update it never fails the read. The same listing that reads the
  pin back removes pins older than a day. Warm cost: still one fetch, plus
  one more local Git process than before (`for-each-ref` and an
  `update-ref --stdin` transaction instead of one `rev-parse`).
- **Narrow sync-tracking migration.** Through Phase 3, sync mode of a branch
  tracked `refs/gitdb/remotes/<branch>`, shared by every remote using the
  cache, which could hand one remote's revision to another's open (reproduced
  with a gated fetch on two remotes). That ref names no remote, so it is not
  adopted: it is no longer read or written, and is left in place untouched.
  The first sync open of a legacy cache verifies by its ordinary single
  fetch, which reuses the cached objects (zero objects received), and reports
  `previousCommit: null` in its fetch evidence (previously: whatever revision
  any remote last fetched). Local-first refs, unpublished Phase 2 work and
  Phase 3 pending/confirmed records were always remote-scoped and reopen
  unchanged.
- The public `branch` field of `NativeGitSyncTarget` and
  `NativeGitPublicationTarget` stays `string`: the branch name for a branch
  (unchanged from Phase 2/3) and the full ref for a custom ref. Records
  persist that same label next to the canonical full ref (`remoteRef` /
  `ref`), so branch records keep their Phase 2/3 shape exactly.
- `ref: "refs/heads/<branch>"` is validated by exactly the `branch` rules (for
  example `refs/heads/team/-task` is accepted like `branch: "team/-task"`);
  option-like and pseudo-ref components are refused only for custom refs.
- Every record is checked against the full ref.
- Fetch (`+<ref>:<staging>`), leases, exact-base pushes, observation,
  initialization, recovery, synchronization and the in-process publication
  serialization key all use the full ref. Push reports are matched by exact
  destination ref, not by suffix.
- Provider refusals (`[remote rejected]` other than a lost lease) are
  classified as `NativeGitProviderRefusedError` (`hiddenRef`, `protectedRef`,
  `refName`, `hook`); unclassified ones keep `NativeGitPublicationRejectedError`.
  They are definite non-commits, never conflicts, never retried.

## Test matrix

Shared suites parameterized over `DATABASE_REFS` (branch, and the custom ref
`refs/gitdb-data/projects/p-27`), unchanged scenarios and assertions:

| Suite | Covers on both refs |
| --- | --- |
| `publication-mode-parity` | initialization on a nonempty ref, CRUD, upsert, joins, transactions and rollback, reopen, snapshot cadence and paged layout; sync, local-first manual and automatic versus the REST reference; published bytes read back by Phase 1, REST and browser readers |
| `revision-aware-transactions` | exact-base SQL/CRUD/transactions, stale-base typed conflicts, rejections, unknown outcomes, refresh/re-evaluate/retry, same-cache boundary with local-first work, multi-process claims |
| `revision-aware-recovery` | crash at every publication step in independent processes, restart-safe resolution, interrupted settlement, cleanup during recovery |
| `revision-aware-initialization` | conditional initialization on absent/uninitialized refs, races, interchange with every writer |
| `revision-aware-snapshots` | atomic visible snapshots, older checkpoints and journal tails |

On a custom-ref remote the parity check also asserts that no ref other than
the custom ref was created and the default branch kept its initial commit.
The legacy REST and browser adapters reach the custom ref through a fixture
branch alias (`BareGitHubRemote.restBranch`), as a byte-format interchange
check only.

`native-git-full-ref.test.ts`: ref validation (cross-checked with `git
check-ref-format`, and `refs/heads/<b>` against the `branch` rules for the
same names), branch/ref compatibility, string `branch` labels of sync and
recovery targets (type-level and through real attempt/pending records, read
back by the equivalent full-ref handle), sync opens of two remotes on one
cache with a deterministic gated fetch (branch, equivalent `refs/heads/main`
and custom ref: rows, remote heads, publication base, fetch evidence and warm
reopens), a Phase 3 sync cache whose unscoped tracking ref another remote
moved last, disjoint bookkeeping names,
offline local-first initialize/write/reopen and flush on both refs, one cache
holding a branch, custom, nested, case-variant and per-remote databases at
once, reopening a branch-configured cache with unpublished work through
`ref: "refs/heads/main"`, and hidden-ref and hook refusals in every mode.

## Benchmark: matched branch versus custom ref

Script: [`scripts/full-ref/bench-full-ref.mjs`](../../scripts/full-ref/bench-full-ref.mjs).

```sh
corepack pnpm build && node scripts/full-ref/bench-full-ref.mjs --samples 31 --warmup 3
```

Evidence: [`evidence/full-ref/20261129T0142Z-local-bench.json`](../../evidence/full-ref/20261129T0142Z-local-bench.json),
revision `a612e79` (clean worktree), Apple Git 2.54.0, Node 22.12.0, local
`file://` bare remote (no live GitHub benchmark was run). Per mode, one
fresh remote with both refs seeded identically through GitDB (100 rows in 10
commits, default snapshot policy) and one primed cache per ref; 31 samples
after 3 warm-ups, branch and custom ref interleaved with alternating order.
Network operations are counted per operation by a logging `gitBinary`
wrapper.

| Mode | Operation | Branch median / p95 (ms) | Custom ref median / p95 (ms) | Median overhead | Network ops (each) |
| --- | --- | --- | --- | --- | --- |
| sync | open | 316.2 / 343.2 | 316.0 / 327.3 | −0.06% | 1 / 1 |
| sync | one-row write | 773.2 / 802.6 | 775.9 / 810.2 | +0.35% | 2 / 2 |
| localFirst | open | 236.9 / 272.8 | 238.8 / 264.7 | +0.81% | **0 / 0** |
| localFirst | one-row write | 302.2 / 323.7 | 299.9 / 311.9 | −0.74% | **0 / 0** |
| remoteAuthoritative | open (validate) | 457.0 / 477.7 | 455.4 / 481.0 | −0.35% | 1 / 1 |
| remoteAuthoritative | one-row write | 1251.4 / 1311.8 | 1258.2 / 1306.4 | +0.54% | 1 / 1 |
| remoteAuthoritative | open (cached) | 331.1 / 353.7 | 330.5 / 356.9 | −0.17% | **0 / 0** |

Every median overhead is within the ≤10% target (no misses); the maximum
network operations per sample equal the medians, so the local-first open and
write and the cached open ran no network operation in any sample. Git
process counts per operation are identical for both refs. A sync write
performs two network operations (the `sync` mode's existing behavior on
this fixture, identical for both refs).

### Re-run after the review fixes (pinned sync reads)

The sync open path changed (per-fetch pin, remote-scoped tracking), so the
matched benchmark was re-run on the fix commit `4e91876` and, back to back on
the same machine and settings, on the reviewed draft `8c41d4f` (clean
detached worktree) as the before/after control. Raw samples:
[`20261129T0226Z-local-bench.json`](../../evidence/full-ref/20261129T0226Z-local-bench.json)
(`4e91876`) and
[`20261129T0232Z-local-bench-draft-8c41d4f.json`](../../evidence/full-ref/20261129T0232Z-local-bench-draft-8c41d4f.json)
(`8c41d4f`); the original `a612e79` evidence above is kept unchanged. Same
command, 31 samples after 3 warm-ups, Apple M1 Pro, Git 2.54.0, Node 22.12.0,
local `file://` remote.

| Mode | Operation | `4e91876` branch / custom median (p95) ms | `8c41d4f` branch / custom median (p95) ms | Network ops | Git processes (fix / draft) |
| --- | --- | --- | --- | --- | --- |
| sync | open | 334.1 (358.9) / 332.1 (359.0) | 308.9 (386.3) / 309.9 (393.5) | 1 / 1 | 12 / 11 |
| sync | one-row write | 757.5 (786.9) / 752.6 (781.5) | 768.2 (1032.4) / 762.4 (911.9) | 2 / 2 | 25 / 25 |
| localFirst | open | 229.7 (241.9) / 230.3 (274.6) | 229.9 (241.9) / 229.5 (244.8) | 0 / 0 | 9 / 9 |
| localFirst | one-row write | 294.5 (312.9) / 297.0 (337.0) | 295.6 (324.5) / 293.3 (311.2) | 0 / 0 | 9 / 9 |
| remoteAuthoritative | open (validate) | 454.3 (514.8) / 456.8 (490.9) | 446.5 (467.2) / 451.1 (482.4) | 1 / 1 | 17 / 17 |
| remoteAuthoritative | one-row write | 1240.5 (1285.6) / 1258.7 (1314.4) | 1231.5 (1256.4) / 1238.6 (1359.3) | 1 / 1 | 43 / 43 |
| remoteAuthoritative | open (cached) | 330.9 (363.7) / 328.2 (350.7) | 327.9 (350.3) / 321.8 (354.0) | 0 / 0 | 13 / 13 |

- Branch versus custom ref on `4e91876`: every median overhead is within the
  ≤10% target (largest +1.47%, remote-authoritative write); the network and
  Git process counts are identical for both refs.
- Fix versus draft: a warm sync open still runs exactly one fetch, and one
  more local Git process (the ref transaction that records the tracking ref
  and drops the pin). It measured +8.2% median (334.1 vs 308.9 ms, branch)
  and a lower p95 in this pair of runs. Every other operation, including the
  local-first path, has the same process and network counts as before.

## Limitations and future dependencies

- The legacy REST and browser adapters still address branches only (their
  format interchange with custom refs is tested through a fixture alias).
- Nested **branches** keep the Phase 1-3 bookkeeping layout, so a cache that
  held bookkeeping for branch `a` cannot also hold it for branch `a/b` (as on
  the remote itself). Custom refs do not have this limitation.
- Staging refs of a custom ref that is never reopened are cleaned only when
  another store on the same remote stages the same kind (as for branches).
- Prefix discovery, the shared object cache and batched fetch are #28
  ([multi-ref/README.md](../multi-ref/README.md)). No
  multi-ref transactions or atomic publication (#29-#32), no deletion or
  archival (#39). See the provider restrictions above for #31/#32.
