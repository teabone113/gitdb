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
  (`refs/pull/` and others) before any push, so a database ref never meets
  this case; #31 must keep validating **every** participant client-side and
  must never treat a mixed report as atomic.
- **Per-ref reports inside a failed atomic push are unreliable** (probe 12):
  GitHub reported a ref as updated that was not. `pushWithLease` already
  treats a nonzero exit as uncertain even with a positive per-ref status; #31
  and #32 must resolve such outcomes by read-back, never by the report.
- These are inputs for #31/#32; #27 itself publishes one ref per push and
  implements no multi-ref transaction.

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
  is already scoped by remote identity. Sync-mode tracking of a custom ref is
  remote-scoped too (`refs/gitdb/local/<remote>/ref/<key>/tracking`).
  Staging refs keep their shared per-kind namespace and stale cleanup.
- Records of a custom ref carry `branch: null` and the full ref; schemas
  accept both, and every record is checked against the full ref.
- Fetch (`+<ref>:<staging>`), leases, exact-base pushes, observation,
  initialization, recovery, synchronization and the in-process publication
  serialization key all use the full ref. Push reports are matched by exact
  destination ref, not by suffix.
- Provider refusals (`[remote rejected]` other than a lost lease) are
  classified as `NativeGitProviderRefusedError` (`hiddenRef`, `protectedRef`,
  `refName`, `hook`); unclassified ones keep `NativeGitPublicationRejectedError`.
  They are definite non-commits, never conflicts, never retried.

## Limitations and future dependencies

- The legacy REST and browser adapters still address branches only (their
  format interchange with custom refs is tested through a fixture alias).
- Nested **branches** keep the Phase 1-3 bookkeeping layout, so a cache that
  held bookkeeping for branch `a` cannot also hold it for branch `a/b` (as on
  the remote itself). Custom refs do not have this limitation.
- Staging refs of a custom ref that is never reopened are cleaned only when
  another store on the same remote stages the same kind (as for branches).
- No prefix discovery, shared object cache or batched fetch (#28), no
  multi-ref transactions or atomic publication (#29-#32), no deletion or
  archival (#39). See the provider restrictions above for #31/#32.
