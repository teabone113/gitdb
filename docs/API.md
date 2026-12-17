# GitDB API

This page documents the public runtime surface exported by `@teabone113/gitdb`.

GitDB has two entrypoints:

- `@teabone113/gitdb/browser`: browser/extension/static app surface. Uses `fetch`,
  GitHub REST/Git Database APIs, and Web Crypto.
- `@teabone113/gitdb`: Node surface. Includes `NativeGitPlaintextStore`, local
  filesystem stores, CLI helpers, and Octokit-backed GitHub stores.

GitDB is ESM-only.

## Browser GitHub Store

Plaintext GitHub database:

```ts
import { defineTable, GitDb, GitHubFetchPlaintextStore } from "@teabone113/gitdb/browser"
import { z } from "zod"

const TodoRow = z.object({
  id: z.string(),
  title: z.string(),
  done: z.boolean(),
})

const Todo = defineTable({
  columns: { done: "BOOLEAN", id: "STRING", title: "STRING" },
  indexes: [{ columns: ["done"], name: "todos_done_idx" }],
  name: "todos",
  primaryKey: "id",
  row: TodoRow,
})

const db = await GitDb.open({
  store: new GitHubFetchPlaintextStore({
    branch: "main",
    owner: "your-github-user",
    prefix: "gitdb/v1",
    repo: "my-app-db",
    token: userProvidedGithubToken,
  }),
  syncSchema: true,
  tables: [Todo],
})
```

Encrypted GitHub database:

```ts
import {
  createWebAesGcmCipher,
  GitDb,
  GitHubFetchEncryptedStore,
} from "@teabone113/gitdb/browser"

const cipher = await createWebAesGcmCipher(base64UrlEncoded32ByteKey)
const db = await GitDb.open({
  store: new GitHubFetchEncryptedStore(
    {
      branch: "main",
      owner: "your-github-user",
      prefix: "gitdb/v1",
      repo: "my-private-db",
      token: userProvidedGithubToken,
    },
    cipher,
  ),
})
```

Both browser stores write through Git tree creation, commit creation, and
non-force ref updates. If the target repository is missing, GitDB tries to
create a public database repository for the authenticated owner.

## Table Handles

```ts
const todos = db.table(Todo)

await todos.insert({ done: false, id: "t1", title: "Write docs" })
await todos.insertMany([
  { done: false, id: "t2", title: "Test browser store" },
  { done: true, id: "t3", title: "Ship example" },
])

await todos.upsertMany([{ done: true, id: "t2", title: "Test browser store" }])

const openTodos = await todos.select({ done: false })
const oneTodo = await todos.first({ id: "t2" })
const deleted = await todos.deleteWhere({ id: "t1" })
```

`insertMany()` and `upsertMany()` share one transaction boundary. Prefer them
over repeated single-row calls when loading batches.

## SQL

```ts
await db.execute("CREATE TABLE people (id STRING, name STRING)")
await db.execute("INSERT INTO people VALUES ('p1', 'Lin')")
const rows = await db.query("SELECT * FROM people WHERE id = 'p1'")
```

The SQL subset currently covers table creation, inserts, deletes, selects,
joins, grouping, ordering, and aggregates. Unsupported SQL should fail
explicitly rather than pretending to succeed.

## Indexes

Indexes are equality-only and rebuildable. Table metadata records intent:

```ts
indexes: [{ columns: ["done"], name: "todos_done_idx" }]
```

The runtime maintains primary/equality indexes from committed rows. Simple
table `select({ ... })` calls and safe `SELECT * FROM table WHERE col = literal`
queries use the index path. Missing or stale index snapshot files are ignored.

## Transactions

```ts
await db.transaction(async (tx) => {
  await tx.execute("INSERT INTO todos VALUES ('t4', 'Batch write', false)")
  await tx.execute("INSERT INTO todos VALUES ('t5', 'Commit once', false)")
})
```

Transactions run on an isolated database copy and persist only after the
callback succeeds. Persisted transactions advance the manifest boundary and
write GitHub commits when a GitHub store is configured.

## Node Stores

Local plaintext:

```ts
import { GitDb, LocalPlaintextStore } from "@teabone113/gitdb"

const db = await GitDb.open({
  store: new LocalPlaintextStore({ root: ".gitdb" }),
})
```

Local encrypted:

```ts
import { GitDb, LocalEncryptedStore, createAesGcmCipher } from "@teabone113/gitdb"

const db = await GitDb.open({
  store: new LocalEncryptedStore({
    cipher: createAesGcmCipher(process.env.GITDB_KEY ?? ""),
    root: ".gitdb",
  }),
})
```

Node GitHub stores remain available from the root entrypoint:

```ts
import { GitHubPlaintextStore } from "@teabone113/gitdb"

new GitHubPlaintextStore({
  branch: "main",
  owner: "your-github-user",
  prefix: "gitdb/v1",
  repo: "my-project-db",
  token: process.env.GITDB_GITHUB_TOKEN ?? "",
})
```

### Native Git store (Node only)

`NativeGitPlaintextStore` uses the local `git` executable and a persistent bare
cache. Its default SQL journal shares the plaintext manifest, journal, and
visible snapshot layout with `GitHubPlaintextStore`. The opt-in
[structured journal](#structured-mutation-journals-opt-in-preview) uses
manifest v3. The browser entrypoint uses fetch-based GitHub stores.

| Publication mode | Acknowledgement and coordination |
| --- | --- |
| `sync` (default) | Synchronous Git publication. Use one active writer per ref. |
| [`localFirst`](#local-first-transactions-opt-in) | Acknowledge the local commit and publish separately by manual flush or automatic synchronization. Use one logical owner per ref. |
| [`remoteAuthoritative`](#remote-authoritative-reads-at-a-pinned-revision-opt-in-phase-3) | Read a pinned revision. Acknowledge writes after conditional remote publication. Use explicit refresh after conflicts and durable recovery for uncertain outcomes. |

Single-ref operations use Git fetch and push on the configured remote. For
groups and lifecycle operations, see the
[local transport requirements](multi-ref/PUBLICATION.md) and
[GitHub custom-ref opt-in](multi-ref/GITHUB-GROUPS.md). For large inventories,
use [ref discovery and selective batch open](#discovering-and-batch-opening-many-database-refs-28).

```ts
import { GitDb, NativeGitPlaintextStore } from "@teabone113/gitdb"

const db = await GitDb.open({
  store: new NativeGitPlaintextStore({
    branch: "main",
    cacheDir: ".gitdb/native-cache.git",
    prefix: "gitdb/v1",
    remote: "https://github.com/your-github-user/my-project-db.git",
    // Optional: identity for published commits; defaults to Git configuration.
    identity: { email: "gitdb@example.invalid", name: "GitDB" },
  }),
})
```

Authenticate with Git credential helpers or SSH configuration; do not embed
tokens in `remote`. `branch`, `remote`, `prefix`, `cacheDir` and `gitBinary`
are validated when the store is constructed: option-like values, invalid ref
names, `..`/`.git` path components and remote-helper `<transport>::<address>`
URLs are rejected with `ConfigError`.

#### Database refs (custom refs, #27)

A store addresses one Git ref. `branch: "main"` (the default) is
`refs/heads/main`. Instead of `branch`, pass a full `ref` to keep a database
outside the branch namespace, for example one database per workflow, task,
project or record:

```ts
new NativeGitPlaintextStore({
  cacheDir: ".gitdb/native-cache.git",
  ref: "refs/gitdb-data/projects/p-27",
  remote: "https://github.com/acme/app-data.git",
})
```

- `ref: "refs/heads/<branch>"` is exactly `branch: "<branch>"`: it is accepted
  by precisely the `branch` rules (so `ref: "refs/heads/team/-task"` is valid
  because `branch: "team/-task"` is), with the same cache bookkeeping, records
  and on-disk identity, so existing caches (including unpublished local-first
  work) reopen unchanged. `branch` and `ref` together are allowed only when
  they name the same branch.
- Every publication mode (`sync`, `localFirst`, `remoteAuthoritative`) works on
  a custom ref. It is fetched and published under its own name with the same
  leases; it is never mapped to a branch and never falls back to one.
  A fetched ref must point directly to a commit. A non-commit object or an
  unreadable fetched ref fails the operation before any initialization.
- `validateDatabaseRef` (also applied by the constructor) accepts only valid,
  writable commit refs of the form `refs/<namespace>/<name>`. It refuses with
  `ConfigError`: short names (`main`), Git-invalid names (`git
  check-ref-format`), outside `refs/heads/` option-like (`-x`) and pseudo-ref
  (`HEAD`) components,
  `refs/tags/`, `refs/remotes/`, `refs/notes/`, `refs/replace/`, `refs/stash`
  and other Git-defined namespaces, GitDB's own `refs/gitdb/`, and
  provider-managed namespaces (`refs/pull/`, `refs/merge-requests/`,
  `refs/for/`, `refs/changes/`, `refs/__*`, ...). Namespaces are compared
  case-insensitively.
- A remote that refuses to store the ref fails the publication with
  `NativeGitProviderRefusedError` (a `NativeGitPublicationRejectedError`) and
  `reason` `hiddenRef`, `protectedRef`, `refName` or `hook`. It is a definite
  non-commit, not a conflict, and is never retried. In `remoteAuthoritative`
  mode it surfaces as `GitDbPublicationRejectedError` with that error as
  `cause`.
- Cache bookkeeping of a custom ref lives at
  `refs/gitdb/<area>/<remote key>/.../ref/<ref key>/<kind>`, where the ref key
  is a hash of the full ref, so custom refs, nested names (`refs/x/a` and
  `refs/x/a/b`), case variants and other remotes never collide with each other
  or with any branch. `NativeGitSyncTarget.branch` and
  `NativeGitPublicationTarget.branch` stay `string`: the branch name for a
  branch (unchanged), and the full ref for a custom ref. The canonical full ref
  is `NativeGitSyncTarget.remoteRef` / `NativeGitPublicationTarget.ref`; compare
  it, not `branch`, to tell a branch from a custom ref.
- `sync` reads are pinned per fetch: each open fetches the database ref into a
  ref private to that call and reads the revision from it, so a concurrent
  open of another remote through the same cache can never substitute its
  revision. The last fetched or published revision is recorded, as
  bookkeeping only, in the remote-scoped
  `refs/gitdb/local/<remote key>/tracking/<branch>` (custom ref:
  `.../ref/<ref key>/tracking`). Through Phase 3 a branch used the unscoped
  `refs/gitdb/remotes/<branch>`, shared by every remote on the cache; it is no
  longer read or written, and is left in place. The first `sync` open of such
  a cache verifies by its ordinary single fetch, reusing the cached objects,
  and its `fetchEvidence()` reports `previousCommit: null`.

#### Discovering and batch-opening many database refs (#28)

With one database per workflow, task or record, an application can list the
databases under a ref namespace and open a selection of them through one
shared cache. See [multi-ref/README.md](multi-ref/README.md) for the design,
test matrix and benchmark.

```ts
import { discoverNativeGitRefs, openNativeGitDatabases } from "@teabone113/gitdb"

const listing = await discoverNativeGitRefs({
  prefix: "refs/gitdb-data/runs/",
  remote: "https://github.com/acme/app-data.git",
})
const { entries, remoteOperations } = await openNativeGitDatabases({
  cacheDir: ".gitdb/native-cache.git",
  refs: listing.refs.slice(0, 100).map((entry) => entry.ref),
  remote: "https://github.com/acme/app-data.git",
  // publication: "remoteAuthoritative" (default) | "sync" | "localFirst"
  // freshness: "validate" (default) | "cached"
})
for (const entry of entries) {
  if (entry.status === "opened") await entry.db.query("SELECT * FROM runs")
}
```

`discoverNativeGitRefs({ remote, prefix, gitBinary?, cacheDir? })`:

- Runs exactly one `git ls-remote --refs`: no fetch, no object transfer, no
  write to the remote or a cache (an optional existing bare `cacheDir` only
  supplies its Git configuration).
- A relative local `remote` path resolves against the process working
  directory, with or without `cacheDir` (without one, an existing relative
  local directory is made absolute because the listing runs outside any
  repository). URLs, scp-like `host:path` addresses and names that are not a
  local path are passed to Git unchanged.
- `prefix` is a ref namespace ending in `/` (`refs/<namespace>/` or deeper,
  `refs/heads/<dir>/` included) under which a database ref can exist;
  anything else is a `ConfigError` (`validateRefPrefix`). Matching is an exact
  string prefix of the full ref name, nested refs included. Git's
  `ls-remote` patterns are tail matches (`refs/x/refs/gitdb-data/runs/a`
  matches too); those are dropped and counted in `outsidePrefix`.
- `refs` lists `{ ref, advertised }` sorted by name, where `advertised` is
  the object the remote advertised at listing time, unverified. Refs under
  the prefix that are not valid database refs (`validateDatabaseRef`, for
  example a `HEAD` component) are reported in `ignored` with the reason.
- A listing is one point in time, not a catalog: nothing is stored, it does
  not report refs deleted since an earlier listing (compare two listings to
  find them), and it is not a consistent snapshot with any later open.
- The remote sends its whole ref advertisement to a listing (Git does not
  pass `ls-remote` patterns to the server), so the listing's transfer grows
  with every ref of the repository, not only those under the prefix.

`openNativeGitDatabases(input)` opens each requested ref with its own
`NativeGitPlaintextStore` (all sharing `cacheDir`, `remote`, `prefix`,
`identity`, `gitBinary`, page size and, for local-first, a manual
`synchronization`) and returns `{ entries, remoteOperations }`:

- `refs` are full refs (`refs/heads/<branch>` is that branch). Each canonical
  ref may appear once (`ConfigError` otherwise, before any work). An entry
  that is not a non-empty string (`undefined`, `null`, a number, a hole of a
  sparse array) fails at its own position with `stage: "config"`; it never
  selects the default branch.
- `synchronization` is accepted only with `localFirst` and only as
  `{ mode: "manual" }` (the default). An automatic policy is a `ConfigError`
  before any read or write, because opening a store with one resumes
  publication of pending local work, and a batched open never reaches the
  remote. Publish a batch-opened local-first handle explicitly with
  `store.flush()` or `store.sync()`, or open that database singly with an
  automatic policy (single-store behavior is unchanged). `batchSize`
  (refs per fetch, default 100, at most 1000) and `concurrency` (databases
  verified and materialized at once, default 8, at most 64) bound the work.
- `remoteAuthoritative` with `freshness: "validate"` (default) and `sync`:
  the requested refs are fetched in batches, one `git fetch` per batch, with
  exact refspecs only (never a glob), so unselected databases are never
  hydrated. Each ref lands in a private ref named by its own store
  (`.../fetch/<time>-<nonce>/...`). The store then runs exactly the checks of
  `GitDb.open`: the pre-network checks first (unpublished local-first work,
  a pending publication, the confirmed revision read before the batch fetch),
  then the fetched revision's object type (it must be a commit), append-only
  history against that confirmed revision, and the database layout. The
  private refs are removed before the call returns. A store never takes a
  revision from the caller.
- When a batch fetch fails because some requested refs do not exist, one
  `git ls-remote` of exactly those refs and one fetch of the refs it shows
  follow; there is never a fetch per ref and no further retry. Any other
  fetch failure fails every ref of that batch (`stage: "fetch"`) with nothing
  changed. `remoteOperations` records each fetch and listing with its outcome,
  duration and (with `transferDiagnostics: true`) the received pack size and
  object count.
- `remoteAuthoritative` with `freshness: "cached"` and `localFirst` (always
  cached) run no network operation: each database opens its confirmed
  revision, or its local committed state. Nothing is bootstrapped.
- Every entry is independent: `opened` (with `db`, `store`, `revision`,
  `pendingPublication`, `batch`), `missing` (`reason: "absent"`: no such ref
  and the cache never confirmed one; `reason: "uninitialized"`: `sync` or
  `localFirst` revision without a database) or `failed` with `stage`
  (`config`, `prepare`, `fetch`, `open`) and the same typed error a single
  open raises, for example `GitDbRevisionHistoryError` for a ref deleted or
  rewritten after the cache confirmed it (the confirmed revision is kept),
  `GitDbRevisionCacheMissError` for a cached open without one, or
  `NativeGitModeConflictError` for unpublished local-first work.
- A batched open never initializes a database, writes no schema, and never
  writes to the remote. A remote-authoritative ref without a database opens as
  an empty handle (as `GitDb.open` with `initialize: "never"`); in `sync` and
  `localFirst`, where an ordinary open would write a manifest, such a ref is
  `missing` (`uninitialized`) and an empty journal (sequence 0) fails.
- A remote-authoritative database with a pending publication attempt is not
  fetched: it opens its last confirmed view offline, its record is kept, and
  `resolvePendingPublication` works as before. `pendingPublication` reports
  the pin each handle actually installed: `true` for a pending view, also on
  cached opens and when the attempt started while the batch fetch ran (the
  fetched revision is then discarded, no further network operation). If an
  attempt pending at the pre-network check (so not fetched) settles before
  the open, that ref fails with `stage: "open"` and
  `GitDbBatchOpenRetryError`, nothing installed or changed; the batch never
  falls back to a fetch of that ref alone, so open it again. Unpublished
  local-first work of a ref fails that ref only and is untouched.
- Revisions are observed independently per ref (different batches are
  different fetches, and one fetch gives no cross-ref guarantee): the opened
  handles are not a consistent snapshot of the repository. Each handle then
  behaves exactly as one opened by `GitDb.open`: writes, `refresh()`,
  recovery and bookkeeping stay per database ref.
- Store `fetchEvidence()` does not include the batch fetch; use
  `remoteOperations` with `transferDiagnostics`.

#### Cross-database transactions over an explicit ref set (#30, staging)

```ts
import { transactAcross } from "@teabone113/gitdb"

const result = await transactAcross({ run: runDb, lease: leaseDb }, async (tx) => {
  const [lease] = await tx.lease.query("SELECT * FROM leases WHERE id = 'l1'")
  if (lease?.holder !== "") return "taken"
  await tx.lease.execute("UPDATE leases SET holder = 'worker-7' WHERE id = 'l1'")
  await tx.run.table(Run).insert({ id: "r42", lease: "l1", status: "claimed" })
  return "claimed"
})
// result.value, result.transactionId, result.participants (ref, base, revision, sequence, writes)
```

Every participant is declared up front, by alias, as a `GitDb` handle. The
set must be remote-authoritative handles (`publication:
"remoteAuthoritative"`) of **one remote repository on one shared cache**, one
handle per **distinct database ref**. Refused before anything is claimed or
run (`GitDbParticipantSetError`, with `problem`): no participants or more than
100 (`size`), a bad alias (`alias`), a non-handle (`handle`), the same handle
twice (`duplicateHandle`), any other store, mode or a handle without
exact-base publication (`unsupported`), different repositories
(`mixedRepository`; cross-repository transactions do not exist) or caches
(`mixedCache`), two handles on one ref whatever their prefixes
(`duplicateRef`, including `branch: "main"` and `ref: "refs/heads/main"`),
and refs equal except for case or nested below one another (`ambiguousRef`).

**Publication (#31): one atomic push, certified transports only.**
`transactAcross` publishes every candidate in one `git push --atomic` with an
exact lease per ref ([multi-ref/PUBLICATION.md](multi-ref/PUBLICATION.md)),
but only through a transport whose all-or-nothing behavior GitDB can
establish: Git's local transport (direct path or canonical `file://` URL) to stock `git
receive-pack` on a bare repository with **reftable** ref storage, without
`receive.hideRefs`/`transfer.hideRefs`/`receive.procReceiveRefs` (inspected
as receive-pack itself reads them, whatever an ambient `GIT_CONFIG` says),
without a symbolic participant ref (reachable or dangling), and without a
nondefault `GIT_NAMESPACE` (`requirement: "namespace"`). Paths with parent
components and bare endpoints containing a nested `.git` are refused because
Git and the certification check can select different repositories. Any other
remote fails closed with
`GitDbGroupTransportUnsupportedError` (a `GitDbRevisionWriteUnavailableError`,
with `requirement`) before anything is claimed or the callback runs; it never
publishes participants one after another. **GitHub** is refused by default
(`provider`) and supported only when every store of the group sets the same
`githubAtomicRefPrefix` (a caller-owned lowercase `refs/gitdb-<slug>/`
namespace every participant ref is under) on the exact direct
`https://github.com/<owner>/<repo>` remote: every push is fenced, follows no
redirect and is acknowledged only after an exact `ls-remote` read-back;
any server-side refusal is an unknown outcome, never a conflict or a
rejection. Unsupported GitHub configurations carry `githubEndpoint`,
`githubRefPrefix`, `githubRefScope` or `refCollision`
([multi-ref/GITHUB-GROUPS.md](multi-ref/GITHUB-GROUPS.md)). Outcomes:

- success: every handle serves its candidate (promoted in one step);
- a stale lease: `GitDbMultiRefConflictError` (#29) for the exact participant
  set; refresh with `refreshConflictedHandles`, re-evaluate, retry explicitly;
- another definite refusal (for example a server hook):
  `GitDbGroupPublicationRejectedError` with per-ref `reasons`;
- an unknown outcome: `GitDbGroupPublicationUncertainError` (`transactionId`,
  `repository`, and every participant's `ref`, `prefix`, `expectedRevision`,
  `candidateRevision`). Every candidate or none may have landed; nothing was
  installed or retried. Do not re-run the transaction: resolve it (below).

**Durable group recovery (#32).** Every group is recorded in the shared cache
before its push (all candidates and bases pinned against `cleanNativeGitCache`
and `git gc`), and its participant refs stay blocked on that cache until the
group has an outcome: writes, refreshes, initializations, overlapping groups
and `sync`/`localFirst` pushes of those refs fail with
`GitDbGroupPublicationPendingError` (a `GitDbPublicationPendingError` with
`transactionId` and `participants`), whatever prefix, mode or remote
spelling is used (every native publisher of a ref on the cache serializes on
the ref's publication fence from its block check through its push), while
remote-authoritative opens serve the last confirmed view and unrelated refs
work normally. An authority of the cache that has no confirmed view of a
blocked ref is served the group's recorded base only when the group was
recorded through that very authority (same remote spelling and prefix);
every other authority, notably another repository sharing the cache and ref
name, is refused with `GitDbGroupPublicationPendingError` and never sees the
group's data. After an unknown outcome or a crash:

```ts
import { readPendingGroupPublications, resolveGroupPublication } from "@teabone113/gitdb"

const pending = await readPendingGroupPublications({ cacheDir }) // local, no network
const result = await resolveGroupPublication({ cacheDir, remote, transactionId, retry: false })
// Optional per-lock wait overrides (default 60_000 ms each):
// resolveGroupPublication({ cacheDir, remote, transactionId, lockTimeoutMs: 5_000 })
// A group recorded for GitHub also needs its exact githubAtomicRefPrefix:
// resolveGroupPublication({ cacheDir, remote, transactionId, githubAtomicRefPrefix: "refs/gitdb-app/" })
// result.status: "committed" | "notCommitted" | "unknown" | "historyViolation" | "notFound"
```

Resolution is always for the whole group: one batched fetch of exactly the
participant refs from the recorded physical repository itself (the canonical
URL of its certified real path, device and inode), attributed to it only when
the remote and that URL still resolve to it unrewritten afterwards and every
fetched tip equals the tip read directly in that repository; `committed` only
when every candidate is at its ref's tip or in its verified history of
original objects (replace refs and grafts ignored), also after later advances;
unchanged tips stay `unknown`; mixed, deleted or rewritten evidence is a
durable `historyViolation`. `retry: true` pushes the original candidate set
again, as one atomic push with every original lease, only when every ref was
verified at its lease under the publication guards; never a subset, never
SQL or the callback. `store.readPendingGroupPublication()` reports the group
blocking a store's ref. Details, exact retry requirements and limits:
[multi-ref/RECOVERY.md](multi-ref/RECOVERY.md).

- **Claims, not queues.** All handles are claimed at once; work queued on
  them before the claim finishes first. While claimed, writes, transactions,
  `refresh()` and other group transactions on those handles are **refused**
  with `GitDbParticipantBusyError` rather than queued, so a callback that
  uses a participant handle directly fails at once instead of deadlocking,
  and overlapping groups never wait on each other. Ordinary reads of the
  handles continue and see their installed state. Each participant is then
  checked for an unresolved publication attempt
  (`GitDbPublicationPendingError`) or unpublished local-first work on its
  authority (`NativeGitModeConflictError`).
- **Reads inside the callback** run on each participant's installed
  revision plus its own staged writes (`tx.<alias>.execute/query/table`).
  Refs are independent observations: there is **no consistent snapshot
  across refs**.
- **Read-only participants are refused.** A transaction that writes must
  write every declared participant, otherwise
  `GitDbReadDependencyUnsupportedError` (nothing published): exact-base
  leases guard only refs that are updated, and a no-op refspec or preflight
  read does not protect a read. To guard a read dependency, make a real
  write to it (for example a version row the invariant depends on); its
  lease then fails the whole group if that ref moved. A transaction that
  writes nothing publishes nothing (`transactionId: null`).
- **Candidates** are staged exactly as single-ref writes are (exact base,
  journal and manifest checked, the due visible snapshot in the same
  candidate and read back, unrelated files preserved), each carrying a
  `GitDB-Transaction: <id>` trailer; the store refuses to publish such a
  candidate on its own.
- **Visibility.** Handles keep their committed rows, revision and indexes
  until the group publication acknowledged every candidate; then all are
  promoted in one synchronous step. If that cannot be done safely, none is
  installed and every participant is invalidated as a group
  (`GitDbGroupPromotionError`; the handles throw
  `GitDbHandleInvalidatedError` until a validating `refresh()` reaches the
  acknowledged candidate or a descendant; a `cached` refresh, a different
  `target`, or a result still at the base is refused and changes nothing;
  `getRevision()` keeps the installed base). A callback
  error, failed write, preparation failure or refused publication changes
  no handle and no ref, discards every candidate and releases the claim.
  The callback is never retried.

Details, test matrix and preparation benchmark:
[docs/multi-ref/STAGING.md](multi-ref/STAGING.md).

#### Database lifecycle: conditional deletion, archive and restore (#39)

```ts
import { deleteDatabase, GitDb, moveDatabase, transactAcross } from "@teabone113/gitdb"

// Standalone: one leased push each.
await deleteDatabase(leaseDb, { expectedRevision: leaseDb.getRevision()!.revision! })
await moveDatabase(logDb, { expectedRevision: base, to: "refs/factory/archive/ws-1" })

// Inside a cross-database transaction: write the database, archive it and
// update an index database in ONE atomic push.
await transactAcross({ log, index }, async (tx) => {
  await tx.log.execute("INSERT INTO events (id, kind) VALUES ('e9', 'archived')")
  tx.log.moveTo("refs/factory/archive/ws-1")
  await tx.index.execute("INSERT INTO archived (id, ref) VALUES ('ws-1', 'refs/factory/archive/ws-1')")
})

// Lifecycle-aware open and explicit creation.
const db = await GitDb.openExisting({ store })   // GitDbDatabaseNotFoundError when missing
const fresh = await GitDb.create({ store })      // GitDbDatabaseExistsError when present
```

- **`tx.<alias>.delete({ expectedRevision? })`** deletes the participant's
  ref under an exact expected-old lease on its installed revision `base`.
  **`tx.<alias>.moveTo(ref, { expectedRevision? })`** deletes the source
  under that lease and creates `ref` under a create-only lease, at `base`
  itself (identical commit and history) or, when the participant was also
  written in the transaction, at its newly staged candidate, a direct child
  of `base`. A move keeps the database prefix. `expectedRevision`, when
  given, must be exactly `base` (a full revision; refresh the handle
  otherwise); the standalone `deleteDatabase` and `moveDatabase` require it.
  A lifecycle participant counts as written (read-dependency rule), a
  deleted participant cannot also be written, and destinations must not
  collide with, differ only in case from, or nest under another ref of the
  transaction (`GitDbParticipantSetError`). Every lifecycle operation is
  published with the transaction's other candidates in the same single
  `git push --atomic`, on the certified #31 transport only, or on GitHub
  under the `githubAtomicRefPrefix` opt-in (the destination must be under
  the same prefix and not nested with the source); every other provider
  fails closed with `GitDbGroupTransportUnsupportedError` before the
  callback runs.
- **All or nothing.** A stale source, a destination that exists (at any
  revision, including exactly the moved revision) and a stale other
  participant all refuse the whole push with the #29
  `GitDbMultiRefConflictError`; no participant ref changes. Git skips a ref
  that is already at its new value before checking its lease (and still
  sends the other updates of an atomic push), so lifecycle pushes run behind
  a push fence that refuses the push unless every participant is sent with
  its exact lease; receive-pack then verifies every sent lease in one
  reftable transaction.
- **Outcome.** `result.participants[i].lifecycle` is `{ operation:
  "delete" }` or `{ operation: "move", ref, revision }` and `revision` is
  `null`: the handle (and its store) is **retired**, refusing every later
  query, write, refresh and group claim with `GitDbDatabaseNotFoundError`
  (`reason: "retired"`, `movedTo`). Open the destination explicitly.
- **Missing and repeated requests.** A handle on an absent ref or a ref
  without a database: `GitDbDatabaseNotFoundError` (`absent`,
  `uninitialized`) with nothing sent. Repeating through the retired handle:
  `GitDbDatabaseNotFoundError` (`retired`), no network. Repeating through
  another stale handle: `GitDbMultiRefConflictError` (observed absent),
  nothing changed, and that handle's ordinary writes get
  `GitDbRevisionConflictError`: a stale handle never recreates the ref.
- **Lifecycle-aware open.** `GitDb.openExisting` never creates: an absent
  ref, a ref without a database, and a ref the cache had verified but the
  remote no longer has fail with `GitDbDatabaseNotFoundError` (`absent`,
  `uninitialized`, `deleted`). It refuses `syncSchema` before contacting
  the remote. `GitDb.create` is the explicit (and the only
  lifecycle-aware) way to create or intentionally recreate a database; it
  fails with `GitDbDatabaseExistsError` when one exists. If the cache still
  holds a deleted database's confirmation, `create` first verifies remote
  absence and uses a create-only lease. The pending attempt pins the prior
  confirmation as `replacesConfirmed` and replaces it only after the new
  root commit is confirmed. Previously opened handles retain their exact
  leases. `GitDb.open` keeps
  its legacy behavior: an absent ref opens an empty handle, `initialize:
  "ifMissing"` creates it, and a write through such a handle creates the ref.
- **Readiness.** Refused like any participant while the source or the
  destination authority on the cache has an unresolved publication attempt,
  an unresolved group, or unpublished or unresolved local-first work. For
  the deleted, moved and created refs this covers **every authority of the
  shared cache**: the same ref name through another remote spelling of the
  repository (raw path, symlink, rewritten URL) or another prefix refuses
  too (`NativeGitModeConflictError`, `GitDbPublicationPendingError`), with
  nothing recorded or pushed. Remote keys are one-way hashes, so this is a
  conservative per-cache, per-ref-name refusal. A local-first commit of
  such a ref on the cache is refused at once while the lifecycle push is
  in flight (it never waits for any push). Other caches are not covered.
- **Recovery (#32).** Lifecycle participants are recorded with their
  operation (`delete`, `moveFrom`, `moveTo`, with `move: { from, to }`); a
  deletion's `candidateRevision` is `null`. Resolution attributes a group
  only through a candidate unique to its transaction (an ordinary
  candidate, or a move destination's staged candidate); **absence alone
  never settles a deletion**, so a lost acknowledgement of a deletion-only
  group, or of a move without writes, stays `unknown`
  (`lifecycleUnattributed`), pinned and blocking. A deleted source that a
  resolution verified absent is recorded (`group.observedAbsent`, durable
  across restarts); if it is later seen present again, even at exactly its
  lease, the group is a `historyViolation` (`kind: "recreated"`) and is
  never retried or settled by exclusion. Observation and retry share the
  same publication guards so a retry sees any absence already recorded.
  A recreation entirely between two
  observations (or before the first) remains undetectable.
- **Cleanup.** Only a confirmed outcome releases the deleted source's
  confirmed revision in the cache (and confirms a move's destination);
  objects stay wherever anything else reaches them. Deleting a ref is not
  erasure. Details, limits, tests and benchmark:
  [multi-ref/LIFECYCLE.md](multi-ref/LIFECYCLE.md).

Each publication (batch, manifest, segment or visible snapshot) is one commit
built on the exact ref commit this store last read or published, keeping every
other file in that tree. When a batch carries an expected manifest sequence it
is compared at that same commit. The push uses a lease on that commit, so the
remote updates the ref only if it has not moved:

- `NativeGitRefConflictError`: another publication moved the ref first. Nothing
  was overwritten. Reopen the database to continue from the new state.
- `NativeGitPublicationRejectedError`: the remote declined the update
  explicitly for this ref (Git's `[remote rejected] (<reason>)`, for example a
  server hook or GitHub's `failed`). The ref did not change.
- `NativeGitPublicationUncertainError`: the push did not report a per-ref
  outcome (no status, or Git's `[remote failure] (remote failed to report
  status)` after the remote took the pack). The commit may or may not have
  landed. GitDB does not retry; reopen to observe it.
  Further writes from the same open database stay conditioned on the old base,
  so they are rejected rather than overwrite a landed commit.

Phase 1 supports **one active writer per database ref**. Conflicting writers are
detected at publication and rejected, but there is no transaction-start
revision check or automatic outcome reconciliation yet.

#### Local-first transactions (opt-in)

`publication: "localFirst"` commits to the persistent cache instead of the
remote. The default, `publication: "sync"`, is the Phase 1 behavior above.

```ts
const store = new NativeGitPlaintextStore({
  // First open of this cache only: start from the remote branch.
  bootstrap: "remote",
  cacheDir: ".gitdb/native-cache.git",
  publication: "localFirst",
  remote: "https://github.com/your-github-user/my-project-db.git",
})
const db = await GitDb.open({ store })
await store.readRevisions() // { local: "<local tip>", upstream: "<confirmed upstream>" }
```

Opening and bootstrapping:

- Whenever the cache already has local committed state for this remote and
  branch, every open uses it as is: the local committed ref and the manifest,
  journal and snapshot it points at, including commits not yet published.
  Opening, querying and writing then run **no network operation**, even if the
  remote is reachable or has moved, and the upstream revision is never used in
  its place. `bootstrap` has no effect in that case.
- Without local state, `bootstrap` decides, so starting from the remote and
  starting empty are both explicit:
  - `"none"` (default): the open fails with `NativeGitLocalStateMissingError`
    (`reason: "noLocalState"`) without any network operation.
  - `"remote"`: fetch the branch once and start the local committed ref at that
    confirmed upstream revision, keeping every unrelated file of the branch.
    Fails with `NativeGitLocalStateMissingError` when the remote cannot be
    fetched (`"remoteUnavailable"`, for example offline) or has no such branch
    (`"remoteBranchAbsent"`); nothing is written. The fetch lands in a
    private staging ref (`refs/gitdb/local/<remote key>/bootstrap/...`,
    deleted afterwards; leftovers older than a day are removed). The upstream
    revision and then the local ref are installed by two compare-and-swap ref
    updates that each require the local ref to be absent, so a bootstrap that
    loses to another bootstrap or to a local initialization on the same cache
    opens the winner's state and never changes its recorded upstream. If a
    bootstrap is interrupted between the two, the cache records an upstream
    revision without local state: reopen with `bootstrap: "remote"` to finish.
  - `"initialize"`: start a new, empty local database with no network
    operation, for example offline or for a branch that does not exist yet.
    No upstream revision is recorded, so the database's upstream expectation
    stays *absent and unverified*: a later publication may only create the
    remote branch, and is rejected rather than replace a branch that exists.
    Refused (`"upstreamRecorded"`) when the cache already records an upstream
    revision for this remote and branch; bootstrap from the remote instead.
    Its first commit creates the local ref only while no upstream revision is
    recorded; if a concurrent remote bootstrap recorded one first, the commit
    is rejected with `NativeGitLocalRefConflictError` and nothing is created.
- `NativeGitLocalStateCorruptError` means local state exists but cannot be
  read: the local ref is unparsable, points at a missing or non-commit object,
  its committed manifest or journal is missing or malformed (including
  database files without a manifest), or an object of a committed visible
  snapshot file is missing from the cache. It is never treated as missing: no
  bootstrap policy fetches, initializes or moves the ref, and a `sync` open of
  the same cache is refused as well. The ref is left as found for inspection.
- `bootstrap` applies only to `publication: "localFirst"`; `"remote"` or
  `"initialize"` with `sync` publication is a `ConfigError`. The synchronous
  default is unchanged: it reads the remote on every open.

- Every standalone mutation and transaction is staged on an isolated copy of
  the committed state that keeps its SQL schema: primary keys, unique
  constraints and indexes, checks, `NOT NULL`, foreign keys, defaults and
  identity counters behave as on the committed database, also against rows
  staged earlier in the same transaction. Queries keep seeing the previous
  committed state until the commit is acknowledged. Its journal segments,
  manifest and, when the snapshot policy makes one due, the visible snapshot
  are written as **one** commit on the local committed tip
  (`store.localCommittedRef`), preserving every other
  file in the tree and the existing storage layout. The commit is acknowledged
  (and becomes visible to queries) only after that ref advances with a
  compare-and-swap on the tip it was built on. Aborted or failed transactions,
  failed statements, object-write failures and ref-update failures leave
  readers, the ref and later reopens on the previous committed state.
- Committing, querying and reopening a cache that already has a local tip run
  no network operation. Only an explicit `bootstrap: "remote"` of a cache
  without a local tip fetches, once.
- Local state is bound to the remote and branch:
  `refs/gitdb/local/<remote key>/heads/<branch>` holds the local tip and
  `refs/gitdb/local/<remote key>/upstream/<branch>` the confirmed upstream
  revision it was bootstrapped from (absent for an initialized database). The remote key is a hash of the remote with any
  URL credentials removed (local paths made absolute), so one cache can serve
  several remotes without one remote's unpublished rows appearing in another,
  and no credential is stored. Spell a remote the same way each time you open
  it; another spelling gets its own, separate local state.
- Local commits are **not published** by the commit itself. The upstream ref
  records only the last confirmed upstream revision, separately from the local
  tip. Publication runs separately, manually or in the background; see
  [Local-first publication](#local-first-publication-flush-sync-and-automatic-mode).
  Durable pending-work state and status are described below.
- Durability boundary: once a write resolves, its commit objects and ref
  update have been written with `core.fsync=committed` and survive process
  termination, including `SIGKILL`. A process that dies before the ref update
  leaves the previous tip. Power-loss durability relies on Git 2.36 or later
  honoring that setting and on the file system and device honoring `fsync`.
  GitDB does not additionally fsync directories, so on some file systems a
  power loss right after an acknowledgement can roll back to the previous tip.
  Losing the cache directory loses unpublished commits.
- Writers: one open database serializes its own writes. Several handles on the
  same cache are not coordinated: a handle whose tip is stale because another
  handle committed first is rejected with `NativeGitLocalRefConflictError`
  without overwriting anything; reopen it to continue.
- One cache serves one publication mode per remote and branch at a time. A
  cache with unpublished local commits is refused by `publication: "sync"`,
  both when it is opened and at every later sync publication, so a sync handle
  opened earlier cannot publish over local-first work committed since. Each
  sync push holds the lock on the local committed ref until it finishes, so a
  local-first commit attempted during the push is rejected with
  `NativeGitLocalRefConflictError`, and a sync push attempted while a
  local-first commit holds that lock is rejected with
  `NativeGitModeConflictError`; neither overwrites the other. Local-first
  commits and queries still run no network operation. A cache whose local tip
  is already in the upstream history returns to sync publication and its
  local tip is retired.

#### Local-first synchronization state

`store.readSyncStatus()` reports, from durable local state only and without
any network operation:

```ts
const status = await store.readSyncStatus()
// {
//   target: { remoteKey, branch: "main", remoteRef: "refs/heads/main" },
//   local: "<local tip>", upstream: "<last confirmed published revision>",
//   pending: true, pendingCommits: 3,
//   inFlight: { id, candidate, expectedUpstream, recordedAt, target } | null,
//   inFlightCommits: 2, queuedCommits: 1,
//   lastError: { message, recordedAt, attempt, conflict, conflictObservedAt } | null,
// }
```

- Pending work is **derived from refs**, not kept in a queue: the unpublished
  commits are exactly `upstream..local`. A process killed immediately after
  a local commit advanced the local ref therefore loses nothing and needs no
  further bookkeeping; the commit is pending on restart.
- A publication attempt is recorded durably before anything is sent.
  `store.syncState.capture()` writes one attempt record holding the remote
  identity key, branch, remote ref, the exact candidate (the local tip at
  capture) and the expected upstream revision (`null` = the remote ref must
  not exist), and points `refs/gitdb/local/<remote key>/inflight/<branch>` at
  it with a create-if-absent ref update. The record is a commit whose parents
  are the candidate and the expected upstream, so both stay reachable through
  `git gc`, `git prune`, repacking and `git maintenance`, even after the local
  tip moves ahead. While an attempt is unresolved, `capture()` returns it
  unchanged (`created: false`) instead of recording a new candidate, and the
  status counts its commits (`inFlightCommits`) apart from later local commits
  (`queuedCommits`). The last synchronization error is a separate durable
  record with URL credentials removed.
- Settling an attempt (for the synchronization layer): push exactly
  `attempt.candidate` with a lease on `attempt.expectedUpstream`, then
  - when the push is acknowledged, or after a restart the remote ref is the
    candidate or contains it in its history: `syncState.confirm(attempt)`
    moves the confirmed upstream from the expected revision to the candidate
    and clears the attempt in one `git update-ref --stdin` transaction;
  - when the push definitely did not update the remote (the lease was
    rejected): `syncState.abandon(attempt)` clears the attempt only, and its
    commits stay pending;
  - when the outcome is unknown: keep the attempt and reconcile it later by
    the recorded candidate identity and ancestry against its original
    expected base. Never record a new candidate over it.

  Both settles are conditioned on the attempt record and are no-ops when
  repeated after a crash, so no commit is published twice or dropped.
  Recording an attempt is a single create-if-absent ref update, so a
  termination leaves either no attempt or the whole attempt. The confirm
  transaction is **not** crash-atomic across its two refs: it fails as a
  whole if it cannot lock and verify both, but Git's files ref backend then
  commits ref updates before it performs deletions
  ([`files_transaction_finish`](https://github.com/git/git/blob/v2.54.0/refs/files-backend.c#L3279)),
  so a termination or I/O failure between the two can leave the confirmed
  upstream at the candidate while the attempt is still recorded. That state
  is recoverable: `confirm(attempt)` repeated after a restart, and
  `capture()`, see that the confirmed upstream already holds the candidate
  and clear only the attempt, by compare-and-swap on its record id. The
  confirmed upstream is never rolled back, later local commits stay queued
  for the next attempt, and an attempt other than the one being settled is
  never cleared. `readSyncStatus()` reports the attempt until one of them
  runs.
- A cache with an unresolved attempt is also refused by `publication: "sync"`,
  even if the candidate already reached the remote, so the attempt is always
  settled by local-first reconciliation.
- Cache cleanup: a `sync`-mode cache is a disposable copy of the remote; the
  application may delete its directory while no store has it open, and the
  next open rebuilds it. A cache that has held local-first work is
  authoritative storage and the **only** copy of unpublished commits, so
  GitDB offers no API that deletes a cache directory: a check for pending
  work followed by a delete cannot be made safe against a store that is
  already open and commits in between. The supported cleanup is
  `cleanNativeGitCache({ cacheDir })`. It runs `git gc` with a fixed
  two-week prune expiry and no ref packing, overriding repository or user
  configuration such as `gc.pruneExpire=now`. It deletes no ref and no
  directory, so local tips, attempts, their pinned commits and any other
  history reachable from a ref survive. It is safe while stores on the
  cache are open and writing, including objects a writer has written but not
  yet referenced. A path that is not a bare Git repository is refused
  unchanged.
- Each remote and branch keeps its own state under its own remote key, so
  attempts, errors and confirmations of one database never affect another
  sharing the cache; a record found under another database's refs is
  rejected.
- Ownership and loss limits: one process (one open store) owns a local-first
  database at a time; separate handles on the same cache are detected and
  rejected at commit, not coordinated. Losing or corrupting the cache
  directory loses every unpublished commit and any unresolved attempt; other
  owners and fresh caches can see only what was confirmed upstream.

#### Local-first publication: flush, sync and automatic mode

Publication pushes local commits to the remote branch with native Git. It is
never part of a local commit: a commit is acknowledged once the local ref has
advanced, whether or not the remote is reachable, slow or unanswered.

```ts
const store = new NativeGitPlaintextStore({
  bootstrap: "remote",
  cacheDir: ".gitdb/native-cache.git",
  publication: "localFirst",
  remote: "https://github.com/your-github-user/my-project-db.git",
  // Default { mode: "manual" }: no network operation unless flush() or sync() is called.
  synchronization: { mode: "automatic", delayMs: 100, retry: { initialDelayMs: 1_000, maxDelayMs: 60_000 } },
})
const db = await GitDb.open({ store })
await db.table(Team).insert({ id: "t1", name: "Storage" }) // local acknowledgement only
const flushed = await store.flush() // { status: "confirmed", target, upstream } or an explicit failure
const synced = await store.sync() // published | upToDate | adopted | conflict | invalidRemote | localAdvanced | fetchFailed | …
await store.stopSynchronization() // automatic mode: stop the background loop cleanly
```

- **One publication cycle** records (or resumes) the durable attempt described
  above, pushes exactly `attempt.candidate` with `--force-with-lease` on
  `attempt.expectedUpstream` (create-only when that is absent), and settles
  it. All local commits since the confirmed upstream are coalesced into that
  one push without squashing: every intermediate commit, with its manifest,
  journal and snapshot, reaches the remote history. Its outcome
  (`NativeGitPublication`) is one of:
  - `nothingToPublish`: no network operation ran.
  - `confirmed`: the candidate is on the remote and the confirmed upstream is
    now the candidate. `confirmedBy` says how: `acknowledgement` (this
    cycle's push), or, by reconciliation without pushing again, `remoteTip`
    (the remote ref is the candidate) or `remoteAncestry` (the candidate is
    in the history of a remote that has advanced past it; `remote` is that
    tip).
  - `indeterminate`: no definite answer from the remote (for example
    offline), or the remote could not be read to verify an earlier attempt.
    The attempt is kept unchanged; the next cycle reconciles it (below)
    before anything is pushed again.
  - `rejected` (`remoteMoved` or `refused`): nothing was overwritten. The
    attempt and all local commits are kept for explicit resolution; GitDB
    never forces, rebases, merges, replays SQL or discards. `divergence`
    classifies a moved remote (see below), `null` when the remote refused the
    update or was back at the expected state when read afterwards. A stale
    lease whose remote cannot be read afterwards is `indeterminate` instead:
    without that evidence the candidate may have landed earlier.
  - `diverged`: reconciliation found the unresolved attempt's candidate in
    the remote history and settled just that candidate, but the remote has
    advanced past it while newer local commits are pending. The newer
    commits are kept and nothing was pushed; `settled` is the confirmed
    attempt and `divergence` reports both tips.
  - `unrecorded`: the remote acknowledged the push but the local confirmation
    could not be written. The attempt is kept as evidence; the next cycle
    verifies the candidate on the remote and confirms it without pushing.
  - `failed`: a local error, such as unreadable local state.

  Each failure is also recorded as the durable `lastError` (`message`,
  `recordedAt` and `attempt` of the latest failed cycle). A divergence
  verified on a fetched remote revision is recorded with it as
  `lastError.conflict` (`reason`, and the `local`, `upstream` and `remote`
  tips as last observed, at `conflictObservedAt`), so `readSyncStatus()`
  reports it after a restart and offline. A later cycle that cannot verify
  the remote (unreachable, a local error) replaces `message` but keeps the
  last verified `conflict` unchanged; only new verified evidence replaces it
  (another observed divergence), and a verified resolution clears it: the
  remote is found back at the expected revision, the candidate is
  confirmed, `sync()` finds a clean cache's remote at its confirmed
  upstream, or a remote revision is adopted.
- **Reconciliation of uncertain publication.** Before an attempt whose push
  may already have landed is pushed again (it was resumed, for example after
  a restart or an `indeterminate` or `unrecorded` cycle, or a conflict is
  recorded), and after any push whose lease is rejected, the remote ref is
  fetched into a private staging ref and compared, while it is pinned there,
  with the attempt's recorded candidate and expected upstream. A stale-lease
  rejection is never taken as proof that an earlier push did not land:
  - candidate at the remote tip or in its history: the push landed and only
    lost its acknowledgement. The attempt is confirmed (the confirmed
    upstream becomes the candidate, never a later remote revision), with no
    push and no replay, so no logical mutation is applied twice. Later local
    commits stay pending; if the remote also advanced past the candidate, the
    cycle reports `diverged` instead of pushing them. With nothing else
    pending, `sync()` then adopts that advance through the same validation
    and guarded compare-and-swap as any adoption.
  - remote still at the expected upstream, or still absent when the attempt
    expected no ref: the candidate did not land, and the same candidate is
    pushed with the same lease (create-only for an absent ref), which
    applies only to exactly that state.
  - otherwise the attempt is kept and the cycle is `rejected` with a
    `divergence.reason` of `remoteAdvanced` (the remote is an append-only
    advance of the expected revision without the candidate: another writer
    published independently), `remoteBranchMissing` (the ref was deleted),
    `remoteRewritten` (the ref no longer contains the expected revision) or
    `remoteCreated` (a new ref the attempt expected to create was created by
    another writer first). Both histories are preserved. Repeated flushes and
    syncs re-verify by fetching and push nothing until the remote is back at
    the expected state.
  - if the remote cannot be read, the outcome is `indeterminate` and the
    original attempt is kept exactly as recorded.

  Reconciliation runs inside the serialized cycle and holds no lock on the
  local committed ref, so local commits and queries keep running offline
  while it fetches.
- **Serialization**: cycles of one cache, remote and branch never overlap in
  a process, whether they come from the background loop, `flush()`, `sync()`
  or another store instance on the same cache. The cache is identified
  physically (device and inode, read once the cache exists, never on the
  local commit path), so stores that reach one cache through a symlink or
  another spelling of its path share the serialization, while separate
  caches, remotes and branches never wait for each other. Serialization is
  per process; a cache still has one owning process. No cycle locks the local
  committed ref while it pushes or fetches, so local commits keep landing
  during a push and remain pending for the next cycle.
- **`flush()`** is a barrier for the local committed tip read when it is
  called (`target`). It runs cycles until that revision is in the confirmed
  upstream history and then resolves. Each cycle re-checks the target once it
  holds the serialization, so a flush that queued behind a cycle which
  confirmed its target (on any store of the cache) starts no further push and
  cannot be failed by commits made later; it resolves `{ status: "confirmed", target,
  upstream }`; otherwise it resolves with the failing cycle's status and
  `publication` (never a false confirmation). A commit made after `flush()`
  was called is not covered: it may ride along in the same push or stay
  pending, and the result never acknowledges it.
- **`sync()`** first publishes pending work as `flush()` does (`published`).
  When nothing is pending it fetches the remote branch into a private staging
  ref (`refs/gitdb/local/<remote key>/fetch/...`, deleted afterwards), never
  into the confirmed upstream ref, and:
  - `upToDate`: the remote is at the confirmed upstream.
  - `adopted`: the remote is an append-only advance of the confirmed
    upstream. The local committed ref moves to it by compare-and-swap, only
    while the inspected local tip, confirmed upstream and (absent) attempt
    are all unchanged, then the confirmed upstream follows. Before that
    compare-and-swap the staged revision is validated read-only: its manifest
    must parse (and be present when the confirmed upstream had one), and the
    engine must hydrate it exactly as `GitDb.open` would, from a current
    visible snapshot or, when that is stale or absent, by replaying the
    journal. Validation replays the whole journal when no current snapshot
    exists, so its cost matches an ordinary reopen.
  - `invalidRemote`: the remote is an append-only advance but not a usable
    GitDB revision (`error` is a `NativeGitRemoteStateInvalidError`, with
    `local`, `upstream` and `remote`). Nothing is adopted; refs and the store
    are unchanged and it keeps working.
  - `conflict` (`remoteRewritten`, `remoteBranchMissing`, or
    `remoteAdvanced` when a local commit landed after the clean state was
    inspected): nothing is adopted, overwritten or discarded; the new local
    commit stays pending. A verified `remoteRewritten` or
    `remoteBranchMissing` is recorded as `lastError.conflict` without an
    attempt and without moving the local or confirmed upstream ref, so it is
    reported after a restart and the database keeps opening offline; the
    confirmed tip still flushes as `confirmed`. The `remoteAdvanced` race only
    shows local contention and is not recorded. Restoring the remote ref to
    exactly the confirmed upstream (`upToDate`) or adopting a later
    append-only advance clears the recorded conflict.

  When pending work could not be published because the remote moved,
  `sync()` reports the same `conflict` with `reason` (`remoteAdvanced`,
  `remoteBranchMissing`, `remoteRewritten` or `remoteCreated`) and the
  `local`, `upstream` and `remote` tips, plus the `rejected` or `diverged`
  cycle as `publication`.
  - `localAdvanced`: a local commit landed after publication finished; the
    remote was not read. `fetchFailed`: the remote could not be read.
- **After adoption** the database already open on that store holds older
  state than the local ref. Its queries keep answering from that state, but
  the adopting store refuses every further write and `GitDb.open` with
  `NativeGitReopenRequiredError` (a `NativeGitLocalRefConflictError`), before
  anything is committed. Open a new `NativeGitPlaintextStore` and database to
  continue from the adopted revision. Another open handle on the same cache
  is already rejected at its next commit because its pinned tip is stale.
- **Manual mode** (default) starts no background work: only `flush()` and
  `sync()` use the network.
- **Automatic mode** publishes in the background of this process. A local
  commit only marks work and arms a timer (`delayMs`, default 100 ms); bursts
  share one push. Opening a database whose cache holds pending commits or an
  unresolved attempt, for example after a restart, resumes publishing them
  without any new write. Indeterminate and failed cycles retry after a delay
  that doubles from `retry.initialDelayMs` up to `retry.maxDelayMs`, one push
  per cycle, never a busy loop; a rejected cycle pauses the loop until an
  explicit `flush()` or `sync()` confirms again. The loop never polls or
  adopts remote changes. `onCycle(event)` observes each background cycle
  (`publication`, `consecutiveFailures`, `blocked`, `nextDelayMs`). Timers do
  not keep the process alive. `stopSynchronization()` cancels any scheduled
  cycle and waits for the one in flight; pending work and attempts stay
  recorded for a later flush or reopen.
- Local-first fetches pass `--no-auto-maintenance`, so no detached Git
  maintenance keeps running in the authoritative cache after a fetch returns
  (it could take ref locks a local commit does not wait for). Maintain the
  cache explicitly with `cleanNativeGitCache`.
- `synchronization` applies only to `publication: "localFirst"` (`ConfigError`
  otherwise); `flush()`, `sync()` and `stopSynchronization()` of a `sync`
  store reject with `ConfigError`. Phase 1 publication is unchanged.
- Handover between owners and manual conflict resolution: see
  [Single-owner operation, handover and conflict resolution](#local-first-single-owner-operation-handover-and-conflict-resolution).

#### Local-first single-owner operation, handover and conflict resolution

Local-first publication assumes **one active owner per database ref**: one
process, with one cache, writes the database at a time. Its cache is the
authoritative copy of everything it acknowledged but has not published.
GitDB detects a second writer only when histories meet (a rejected
publication or a divergence) and never resolves it automatically.
Ownership is an explicit precondition the application keeps; Phase 2 does
not enforce or acquire it. Distributed ownership enforcement and the
remote-authoritative mode with an exact-revision check at transaction
start are later Phase 3 work.

What is and is not visible to other owners:

- A local acknowledgement means durable in the owner's cache, not on the
  remote. Until it is confirmed upstream, a write is invisible to every
  other owner and to any fresh cache, which can only bootstrap from what the
  remote holds.
- Losing or corrupting the authoritative cache loses every unpublished
  commit and any unresolved attempt; recovery can only start from the
  remote's published state. Keep the cache on durable storage and do not
  delete it while it may hold unpublished work (GitDB has no API that resets
  or deletes a cache; `cleanNativeGitCache` never removes refs).

Handover to a new owner (another process, machine or cache):

1. Stop the old owner's writes: close or stop issuing transactions on its
   database, and call `stopSynchronization()` so no background cycle starts.
2. On the old owner, `flush()` until it returns `status: "confirmed"`. Its
   `target` is the final local tip. Anything else (`indeterminate`,
   `rejected`, `diverged`, …) means the handover cannot proceed yet; resolve
   it first (below).
3. Verify the final tip upstream independently of the old cache, for example
   `git ls-remote <remote> refs/heads/<branch>` must print `target`, and
   `readSyncStatus()` must report `pending: false` and `inFlight: null`.
4. Start the new owner from that verified revision: open a fresh cache with
   `bootstrap: "remote"` (or `sync()` an existing clean cache of the new
   owner, which adopts the advance). Keep the old cache until the new owner
   has confirmed its own first publication.

Every step can be repeated after a crash: a flush resumes and reconciles the
recorded attempt, and a bootstrap that finds local state reopens it.

Resolving a reported conflict (`rejected` with a `divergence`, `diverged`, or
a `sync()` `conflict`) by hand, without losing either history:

1. Stop the owner as in step 1 above. Its queries and writes keep working
   offline, but do not keep writing to a diverged database.
2. Preserve the unpublished local history before anything else. The cache
   itself keeps it (do not delete it); additionally export it, for example
   `git --git-dir <cache> bundle create unpublished.bundle <store.localCommittedRef>`
   and/or publish it to a new recovery branch that cannot overwrite
   anything: `git --git-dir <cache> push --force-with-lease=refs/heads/gitdb-recovery/<name>: <remote> <local tip>:refs/heads/gitdb-recovery/<name>`.
   The tips to preserve are in `readSyncStatus()` (`local`, and
   `lastError.conflict`).
3. Inspect the remote's published state with a fresh cache (or a `sync`
   reader) and decide which local changes still apply. Read them from the
   retained old database, which opens offline.
4. Explicitly create and use a **fresh** cache with `bootstrap: "remote"` for
   the new owner, re-apply the chosen changes with ordinary application
   writes (prefer idempotent ones such as `upsert`, so repeating the step
   after an interruption does not apply anything twice), and `flush()` until
   confirmed.
5. Retire the old cache from writing: it still records the conflict and,
   if flushed again, only re-verifies and reports it, without pushing. Keep
   it (or the bundle and recovery branch) until the resolution is verified
   upstream.

GitDB never merges the histories, replays SQL mutations onto the remote, or
pushes a non-fast-forward update; any combination of the two histories is an
application decision made in step 3.

#### Remote-authoritative reads at a pinned revision (opt-in, Phase 3)

`publication: "remoteAuthoritative"` opts a native store into revision-aware
reads through the ordinary `GitDb.open` and query paths. The handle serves one
verified, immutable remote commit (its manifest, journal and visible snapshot
are all read from that commit's tree by object ID) until `refresh()` installs
another one or a write on the handle is acknowledged by the remote (see
**Writes** below). Phase 1 `sync`, Phase 2 `localFirst`, the REST, local and browser
stores are unchanged; `freshness` and `refresh()` are refused on them with
`ConfigError`, and `getRevision()` returns `undefined`.

```ts
const store = new NativeGitPlaintextStore({
  cacheDir: ".gitdb/cache.git",
  publication: "remoteAuthoritative",
  remote: "https://github.com/owner/repo.git",
})
const db = await GitDb.open({ store }) // freshness: "validate" (default)
db.getRevision() // { revision, sequence, materialization: { kind: "full", ... } }

const offline = await GitDb.open({ freshness: "cached", store: otherStore })
const result = await db.refresh() // or { freshness: "cached" } / { target: observedRevision }
result.revision // the revision actually installed
```

- **Open.** `validate` (default) fetches the branch into a private staging
  ref, verifies the commit is an append-only continuation of the cache's last
  confirmed revision, and hydrates it exactly as a cold open would (visible
  snapshot at the manifest sequence, otherwise full journal replay; see
  checkpoints below). Only
  after that succeeds is it recorded as the cache's confirmed revision
  (`store.confirmedRevisionRef`). `cached` opens that confirmed revision with
  zero network operations, and fails with `GitDbRevisionCacheMissError`
  (`reason: "none"`) when there is none. If the confirmed revision's ref,
  commit, tree or manifest can no longer be read from the cache, both
  `validate` and `cached` opens and refreshes fail with
  `GitDbRevisionCacheMissError` (`reason: "unreadable"`) before any network
  operation, and the confirmed ref is left as found. An absent remote branch
  opens as revision `null` with an empty database.
- **Mode entry.** An open (not a refresh) refuses a cache that holds
  unpublished or unresolved local-first work for the same remote and branch:
  local commits its confirmed upstream does not contain, or a local-first
  publication attempt that is not settled. It fails with
  `NativeGitModeConflictError` after reading local refs only: no network
  operation, no ref, cache or local-first state is changed, and local-first
  and `sync` stores on the cache keep working. Flush (or settle) the work
  with `publication: "localFirst"`, then open again. Local-first work for
  another remote or branch on the same cache does not count. The per-write
  boundary below stays as the backstop for local-first commits made after
  the open. Across machines this cannot be checked; see the handoff above.
- **Refresh.** `db.refresh()` pins a new revision with the same freshness
  choices and installs it on the same handle. Its state and indexes are built
  off to the side; queries keep the previous revision until the new one is
  complete and confirmed, and then the revision, rows and indexes switch in
  one step. Any error (fetch, hydration, injected or Git failure) leaves the
  previous revision, rows and indexes installed and the cache's confirmed
  revision unchanged. Refreshes are serialized per handle.
- **Materialization.** An unchanged revision replays nothing (`kind:
  "unchanged"`). A descendant whose manifest keeps every installed journal
  segment byte-identical and appends segments with contiguous sequences is
  applied incrementally on a staged copy (`kind: "incremental"`,
  `replayedMutations` = new mutations only). New segments are replayed only
  on a schema-faithful state (see writes below): a state restored from a
  visible snapshot keeps only column names and rows, so replaying arbitrary
  SQL on it could differ from a cold open (for example a column default
  left unset). Such a handle replays new segments on the hidden faithful
  write basis it already rebuilt for the installed revision, if any
  (`kind: "incremental"`, `basis: "writeBasis"`); otherwise the revision is
  materialized in full exactly as a cold open would (`kind: "full"`, with
  its `source` and `replayedMutations` counting the whole journal when it
  is replayed). A descendant that adds no segments still advances with zero
  replay. Otherwise too (for example a compacted journal) the revision is
  materialized in full; `fallbackReason` always says why. Whenever journal
  mutations are replayed, `replayed: { from, through }` names their
  sequences.
- **Checkpoints.** A visible snapshot keeps only column names and rows, so
  journal SQL is never replayed on it. A full materialization reports the
  snapshot it found as `materialization.checkpoint` (`sequence`, `null` for a
  legacy snapshot without `snapshot.json`, and `trust`):
  - `restored`: it is at the manifest sequence and the state was restored
    from it (a write first rebuilds a faithful basis, see below);
  - `verified`: an older checkpoint, for example one written by a legacy or
    Phase 1 writer with an `interval` policy. The whole journal is replayed
    (`source: "journal"`), the rows at the checkpoint's sequence are checked
    against it on the way, and the contiguous tail after it is replayed on
    that faithful state, so the result equals a cold journal replay and is
    writable without a rebuild;
  - `mismatch`: an older checkpoint whose rows the journal does not rebuild;
    it is ignored (`reason`) and the journal is the state;
  - `ignored`: it records no sequence (while the manifest is past 0) or a
    sequence past the manifest; the journal is the state.
  A journal replay needs either the contiguous journal from sequence 1 or a
  faithful SQL checkpoint (`snapshot.json` carrying `checkpoint` metadata, as
  written by remote-authoritative `compact()` and subsequent due snapshots on a
  compacted SQL database) followed by the contiguous tail segments after it. A
  compacted journal prefix (the manifest lists fewer segments than its
  sequence) without a faithful checkpoint at or before the manifest sequence
  cannot be rebuilt faithfully: the open or refresh fails with
  `GitDbDatabaseLayoutError` (`problem: "journalCompacted"`) instead of
  replaying the tail on a schema-lossy checkpoint or an empty database, and
  installs nothing.
- **History checks.** A deleted ref (`kind: "deleted"`), a commit that does
  not descend from the installed or confirmed revision, a removed manifest,
  a manifest sequence that went back, or a rewritten committed journal
  segment (`kind: "rewritten"`) fail with `GitDbRevisionHistoryError` and
  install nothing. The database checks apply to a validating open against
  the cache's confirmed revision as well as to a refresh against the installed
  one, and are repeated against a newer confirmed revision recorded by another
  handle before confirmation, so an ordinary commit that deletes or rewrites
  the database never replaces the confirmed revision. Commits that do not
  touch the database, appended journal and compaction pass. A cached open of
  the last confirmed revision still works.
- **Conflict-directed refresh.** `refresh({ target })` installs `target` when
  it is the observed revision, or the newer verified revision that contains
  it, and reports `requestedRevision`, `newerThanRequested` and the installed
  `revision`. A target outside the verified history fails with
  `GitDbRevisionTargetError`.
- **Shared caches.** The confirmed revision is kept per remote, branch and
  prefix under `refs/gitdb/revisions/`, moves only forward by
  compare-and-swap, and is untouched by other publication modes, so every
  revision a live handle installed stays reachable (`cleanNativeGitCache` is
  safe). Handles in several processes may share one cache.
- **Conditional initialization.** `GitDb.open({ store, initialize:
  "ifMissing" })` publishes a new empty database when the verified revision
  holds none (the branch is absent, or holds no files under the prefix), then
  serves it; `initialize: "never"` (default) opens such a revision as an
  empty, uninitialized database and writes nothing. An initialized database
  is opened without any write under either policy. `freshness: "cached"` with
  `initialize: "ifMissing"` fails with `ConfigError` before any Git
  operation: a cache-only open never initializes.
  - The candidate is staged on exactly the verified tip (a root commit when
    the branch is absent), adds only `manifest.json` and keeps every other
    tree entry byte-identical. It is materialized as a cold open would before
    it is offered, then published with one leased push conditioned on that
    tip (`--force-with-lease=<ref>:<tip>`, create-if-absent for an absent
    branch). Each attempt has its own candidate commit identity, even when
    the database files and base match another attempt. A successful
    initialization requires acknowledgement of an actual ref update. The
    handle then serves the acknowledged candidate
    (`getRevision().initialization.base` is the tip it was built on).
  - A moved ref fails with `GitDbRevisionConflictError` (`ref`,
    `expectedRevision`, and `observed`: what a fetch after the rejection saw,
    or `status: "unknown"`; it does not attest to the revision at the instant
    of rejection). Nothing is retried, forced or written over the competing
    publication, and no winner is installed. To continue, open again (for
    example with `initialize: "ifMissing"` again): that validating open
    verifies the winner like any other revision and fails with
    `GitDbDatabaseLayoutError` instead of opening a broken one. Another
    definite refusal (for example a server hook) is a
    `GitDbPublicationRejectedError`; an unknown push outcome is a
    `GitDbPublicationUncertainError` carrying `candidateRevision`, which may
    or may not be on the remote. In every failure case nothing is installed
    or confirmed. An unknown outcome stays durably pending and is settled
    explicitly; see **Recovery of unknown outcomes** below.
  - Initialization runs under the same-cache boundary as Phase 1 sync
    publication: unpublished local-first commits or an unresolved local-first
    publication attempt for this remote and branch in the same cache refuse
    it with `NativeGitModeConflictError` before anything is pushed. Another
    machine's offline cache cannot be inspected; see the handoff above.
  - Store seam: a store advertising `capabilities.conditionalPublication`
    implements `GitDbPinnedRevision.stage(candidate)`, returning a readable
    `GitDbStagedRevision` built on the pinned revision whose single
    `publish()` is the compare-and-swap above. Initialization and every
    later write use this same primitive (see **Writes**).
  - `syncSchema` with tables creates every table the installed revision lacks
    in one exact-base write after the open (after the initialization, when
    one ran), and writes nothing when they all exist. On a store without
    conditional publication it is refused before the open
    (`GitDbRevisionWriteUnavailableError`).
- **Malformed layouts.** A revision whose files under the prefix do not form
  a database fails with `GitDbDatabaseLayoutError` (`problem`:
  `manifestMissing`, `manifestMalformed`, `journalIncomplete` or
  `journalMalformed`; `revision`), never as an empty database and never
  initialized over.
- **Writes (exact-base publication).** Standalone SQL writes, table
  operations (`insert`, `insertMany`, `upsert`, `deleteWhere`, `createTable`)
  and explicit `transaction` callbacks all take one path, serialized with
  `refresh()` and each other on the handle:
  1. The SQL is classified from AlaSQL's parse of the whole call before
     anything executes. One query over database tables and subqueries is a
     read. A call that writes anywhere (also after a read or behind a
     comment, `SELECT ... INTO` a table) is a write only when its journal
     entry alone reproduces it: every statement is DML, DDL or a query, it
     reads only database tables, it holds no `?` parameters, `@` variables or
     embedded JavaScript, and a schema change is the only statement of its
     call. Functions follow a fail-closed policy in writes (values,
     predicates, subqueries, defaults and checks alike): only known
     deterministic AlaSQL built-ins are allowed (`UPPER`, `LOWER`, `TRIM`,
     `LENGTH`, `SUBSTRING`, `CONCAT`, `COALESCE`, `REPLACE`, `ROUND`, `ABS`,
     ... and the `COUNT`/`SUM`/`MIN`/`MAX`/`AVG` aggregates), and only while
     AlaSQL still resolves them to their original implementation. Functions
     registered or overridden by the application (`alasql.fn`, including a
     lower-case `upper` that shadows the built-in), user aggregates, clock,
     random and UUID functions (`NOW()`, `RANDOM()`, `NEWID()`, ...), date
     functions and casts to date types (time-zone dependent), and `->`/`!`
     JavaScript access are refused. The check runs at every call, so a
     function registered later is caught; reads may still call any function.
     A write is also refused when the schema it runs on was built with such
     an effect (for example a legacy-created trigger or a default calling an
     application function), because the write would run it.
     Everything else (several reads, `SHOW`, `SET`, triggers, `CSV(...)` and
     other external sources or sinks, unparseable SQL) fails with
     `SqlExecutionError` before it runs. Single `BEGIN`/`COMMIT`/`ROLLBACK`
     commands are no-ops, as on the legacy path.
     Revision-aware reads, writes and journal replay refuse expressions that
     explicitly name an AlaSQL database (for example `otherdb.tasks`).
     Table aliases and table-qualified columns are supported. Snapshot
     restore also refuses names that would be interpreted as database
     references during restore.
  2. Writes run on a staged copy of a schema-faithful state: one built
     through AlaSQL by the revision's journal, with its column types, keys,
     unique, check and foreign-key constraints, defaults, identities and
     indexes. A state restored from a visible snapshot (for example a
     database written by Phase 1 with the default `everyMutation` policy)
     keeps only column names and rows, so the first write on such a revision
     rebuilds the state from the revision's whole journal, checks that it
     holds exactly the rows the snapshot served, and keeps it hidden, keyed
     to that revision: ordinary queries keep the visible rows, schema,
     indexes and revision whether the write fails, is rejected, is held at
     the remote or succeeds, and only an acknowledged publication installs
     the staged state together with its revision. Later attempts on the same
     revision and an incremental refresh from it reuse the hidden basis, and
     installing any other state releases it; revisions it publishes or
     refreshes onto incrementally are faithful and need no replay. Opens and
     reads are unchanged: only that first write pays for one journal replay. When no faithful
     state can be rebuilt (the journal was compacted, does not replay, or
     rebuilds different rows) every write fails with
     `GitDbRevisionWriteUnavailableError` before anything is staged. Reads
     inside the
     transaction see the staged changes; ordinary queries (including
     equality-index lookups) keep serving the installed revision without
     waiting, for the whole publication.
  3. When the callback returns with writes, they are staged as one candidate
     commit: the journal segments and manifest added on exactly the
     installed revision as parent, every other tree entry preserved. When
     the handle's `snapshotPolicy` makes a visible snapshot due (the legacy
     cadence: `everyMutation`, the default, or an `interval` that divides the
     batch's final sequence), the snapshot of the staged state at that
     sequence is generated first and written in the same candidate, in the
     existing layout and page size; artifacts of the previous snapshot it
     does not rewrite (a dropped table's `schema.json`, `pages.json`,
     `indexes.json` and pages, surplus pages, a legacy `data.json`) are
     removed from the candidate. Only directories a snapshot reader
     recognizes as tables (a valid `schema.json` with a valid page index or
     `data.json`) and only those artifact names are retired; any other file
     under the prefix, including one beside a table or in a dropped table's
     directory, is kept byte for byte. The candidate is checked to hold
     exactly the installed journal followed by these statements and, when
     one is due, a snapshot that reads back as the generated one, with its
     checkpoint at the batch's sequence (also for a state without tables,
     whose snapshot is the checkpoint alone), then published with one leased
     push whose expected old value is the installed revision
     (create-if-absent for an absent branch). Every attempt has its own
     commit identity, and success requires an actual ref update. A snapshot
     that cannot be generated, encoded, staged or validated fails the write
     before the push, like any other failure below.
  4. Only after the remote acknowledged the update are the staged rows,
     indexes, manifest and revision installed together
     (`getRevision().materialization.kind === "published"`, with
     `checkpoint: { sequence, trust: "published" }` when it carried a
     snapshot). A successful, uncontended write runs exactly one network
     operation, the push, with or without a snapshot.
  - A callback that throws, a write that fails (even part-way, even if the
    callback caught the error), a stale base, a rejection and an unknown
    outcome all discard the staged copy and leave the installed revision,
    rows, indexes and the cache's confirmed revision exactly as they were. A
    transaction handle kept after its transaction finished refuses every
    call. Read-only transactions publish nothing.
  - A stale base fails with `GitDbRevisionConflictError`: `ref`,
    `expectedRevision` (the installed revision the lease named) and
    `observed`, what one fetch after the rejection saw (`status:
    "observed"`, `revision`), or `status: "unknown"` with a `reason` when the
    ref could not be observed. The observation is later than the rejection
    and does not attest to the revision the ref held when it was rejected;
    it is only fetched after a refusal, never on the success path. Another
    definite refusal is a `GitDbPublicationRejectedError`; an unknown push
    outcome a `GitDbPublicationUncertainError` (`candidateRevision`, which
    may or may not be on the remote).
  - GitDB never retries: the callback is not called again and the staged
    statements are never reapplied to another base. The caller decides:

    ```ts
    try {
      await db.transaction(claimTask)
    } catch (error) {
      if (!(error instanceof GitDbRevisionConflictError)) throw error
      const target = error.observed.status === "observed" ? error.observed.revision : undefined
      await db.refresh(target === null || target === undefined ? {} : { target }) // same handle
      const [task] = await db.query("SELECT * FROM tasks WHERE id = 'task-1'") // re-read
      if (task?.status === "pending") await db.transaction(claimTask) // re-evaluate, retry or not
    }
    ```

    After an unknown outcome the handle keeps its installed revision and the
    attempt stays durably pending: further writes and refreshes through the
    same cache, remote, branch and prefix fail with
    `GitDbPublicationPendingError` until it is resolved explicitly (see
    **Recovery of unknown outcomes**). Once resolved, a validating
    `refresh()` installs a candidate that landed exactly once.
  - Writes run under the same-cache boundary as initialization and Phase 1
    sync publication: unpublished local-first commits, or local-first commits
    the installed revision does not contain, or an unresolved local-first
    attempt for this remote and branch in the same cache refuse them with
    `NativeGitModeConflictError` before anything is pushed, and local-first
    commits on that cache are refused while a push runs.
  - **Compaction.** `compact()` on a SQL-journal remote-authoritative
    `NativeGitPlaintextStore` publishes one ordinary descendant commit on the
    exact installed base. It writes a faithful SQL checkpoint at the current
    manifest sequence, with rows in table pages and schema statements, the
    database counter and identity states in `snapshot.json`. It transitions
    `manifest.json` to `version: 4` with
    `logSegments: []`, and removes the obsolete `log/*.json` segment files from
    the active tree while preserving older commits and unrelated tree entries.
    A candidate carrying a checkpoint (a compaction, or a later due snapshot
    rewrite) is proven while it is staged, whoever built it, including a direct
    `pinRevision()` → `stage()` caller: the stored candidate is restored as a
    cold open would and must equal its exact base plus its own mutations
    (schema statements, column definitions, row order and values, keys,
    secondary indexes rebuilt from the rows, database counter and current
    identity states). Any difference, and any state that cannot be encoded or
    restored (such as `-0`, `NaN`, `±Infinity`), is a `GitDbStorageError` before
    anything can be pushed. Writes without a checkpoint do none of this. On a
    handle held by `transactAcross`, `compact()` is refused at once with
    `GitDbParticipantBusyError`, like a write. It uses the same exact-base lease, durable
    pending-publication record and typed outcomes (`GitDbRevisionConflictError`,
    `GitDbPublicationRejectedError`, `GitDbPublicationUncertainError` +
    `resolvePendingPublication()`) as writes; when `logSegments` is already
    empty it is a no-op and pushes nothing. Structured-journal compaction still
    fails with `GitDbRevisionWriteUnavailableError`.
  - A revision-aware store without `atomicVisibleSnapshots` publishes the
    journal alone (reopened by replay); a snapshot is never published by a
    second ref update. A store with `pinnedRevisions` but without
    `conditionalPublication` refuses every write and compaction with
    `GitDbRevisionWriteUnavailableError` before it runs. The store's legacy
    `readManifest`-style reads and writes are refused; use `GitDb.open`.
- **Cache sharing.** Supported:
  - one persistent bare cache per process or handle (separate caches);
  - one persistent bare cache shared by remote-authoritative handles in one
    or several processes on the same machine and local file system, for the
    same or different remotes, branches and prefixes. Each attempt stages
    through its own temporary index file and private staging refs, the
    confirmed revision only moves forward by compare-and-swap, and
    publications through the cache take turns on the same-cache publication
    lock (waiting up to 60 s in total by default, configurable via
    `lockTimeoutMs` / `lockTimeouts.authoritativeRefLockMs`, including any
    re-acquisition after Git's transient absent-ref directory race on that
    lock), so a losing writer gets the remote's typed conflict, or
    `NativeGitModeConflictError` with nothing published once the wait is spent;
  - the same cache also used by Phase 1 `sync` stores or Phase 2 `localFirst`
    stores of the same remote and branch, within the boundary above.

  Not supported: a cache on a network or otherwise shared file system without
  reliable POSIX file locks and atomic renames; copying or syncing a cache
  between machines (another machine's unpublished local-first work cannot be
  seen; use the explicit handoff above); writing through a remote-authoritative
  handle, or opening one, while local-first work on the same cache is
  unpublished or unresolved (refused);
  running `git gc`, `git prune` or other maintenance other than
  `cleanNativeGitCache` on the cache while handles publish. Recovery records
  are local to one cache: see **Recovery of unknown outcomes** for its
  limits.
- **Lock timeouts (`lockTimeoutMs`, `lockTimeouts`, #67).** Both
  `NativeGitPlaintextStoreConfig` and `NativeGitResolveGroupInput` accept an
  optional shorthand `lockTimeoutMs` and an optional `lockTimeouts` object
  (`NativeGitLockTimeouts`) to bound same-cache publication guard and fence
  waits:

  | Field | Default | Scope (per lock acquisition) | On timeout |
  | --- | --- | --- | --- |
  | `authoritativeRefLockMs` | `60_000` ms | `remoteAuthoritative` same-cache publication guard on the local committed ref (single-ref writes, initializations, compactions, recoveries, and each group participant) | `NativeGitModeConflictError` (nothing published) |
  | `groupFenceMs` | `60_000` ms | Ref publication fence (`groupFenceRef`) in every publication mode (`sync`, `localFirst` flush, `remoteAuthoritative`, group publication) and standalone `resolveGroupPublication` | `GitDbStorageError` (`NativeGitPublicationRejectedError` on `localFirst` flush; nothing published or settled) |
  | `recoveryGuardMs` | `60_000` ms | Each participant's same-cache publication guard in standalone `resolveGroupPublication` (including retries within the remaining wait) | `GitDbStorageError` (nothing decided or settled) |
  | `lifecycleFenceMs` | `60_000` ms | Each lifecycle ref's lifecycle fence (`lifecycleFenceRef`) in lifecycle group publication and standalone lifecycle group recovery | `GitDbStorageError` (nothing recorded, pushed, or settled) |

  - **Per-lock scope.** Each timeout sets the wait for **one** lock acquisition.
    Retries share the remaining wait. Git startup and scheduling can add time.
    Multiple waits can add up, and the network push has its own timing.
    A cross-database group acquires each participant's guard, publication fence,
    and any lifecycle fence separately in order, releasing every earlier lock if
    any later acquisition fails.
  - **Precedence, validation and snapshotting.** Individual `lockTimeouts.*`
    fields override `lockTimeoutMs`, which overrides the `60_000` ms default.
    Valid values are integer milliseconds from `0` (one immediate attempt
    without waiting) through `2_147_483_647` (Git's `core.filesRefLockTimeout`
    range). Negative, non-finite, fractional, non-numeric, or out-of-range
    values fail immediately at entry with `ConfigError`. Settings are
    snapshotted at entry so mutating the passed config object later has no
    effect.
  - **Group participants, moves and standalone recovery.** In `transactAcross`,
    each participant store uses its own lock timeouts (including its lifecycle
    fence). A move's destination inherits the source store's resolved
    settings. Pass timeouts separately to `resolveGroupPublication`. It uses its own
    `lockTimeoutMs` / `lockTimeouts` across guards, both fences, explicit
    retries, and internal re-entry.
  - **Unchanged semantics.** The `sync` mode 500 ms publication guard,
    non-waiting `localFirst` commits (`core.filesRefLockTimeout=0`), and
    independent database/handle locks are unchanged.

  ```ts
  // Use a local bare reftable remote for this group example.
  const cacheDir = ".gitdb/cache.git"
  const remote = "file:///srv/git/project-db.git"
  const store = new NativeGitPlaintextStore({
    cacheDir,
    remote,
    publication: "remoteAuthoritative",
    lockTimeoutMs: 5_000, // default wait for this store's guards and fences
    lockTimeouts: {
      groupFenceMs: 1_000, // individual override wins over lockTimeoutMs
    },
  })

  const resolution = await resolveGroupPublication({
    cacheDir,
    remote,
    transactionId,
    lockTimeoutMs: 2_000,
    lockTimeouts: {
      recoveryGuardMs: 0, // immediate single attempt for each guard
    },
  })
  ```
- **Recovery of unknown outcomes (restart-safe, #12).** Every
  initialization and write (including `syncSchema` table creation) takes one
  recovery path. Under the same-cache publication lock and before its push,
  the attempt is durably recorded as the one *pending publication* of its
  local authority (this cache, remote, branch and prefix): a stable
  `attemptId` (also carried by the candidate commit as `GitDB-Attempt:`), the
  remote identity (credential-free), `refs/heads/<branch>` and prefix, the
  exact expected base (`null`: create-only) and the exact candidate SHA. The
  record is a Git ref (`refs/gitdb/revisions/<remote key>/<prefix
  key>/pending/<branch>`) to a commit whose parents are the candidate and the
  base, so both stay pinned, also across `cleanNativeGitCache` and restarts,
  until a terminal outcome is durable. The record is create-only, so
  concurrent processes on the cache can never record over each other.
  - The outcome is settled in the same lock: an acknowledged push is
    *committed* (the confirmed revision advances to the candidate); a
    refusal of this first push (a stale lease, as in the conflict workflow
    above, with its post-rejection `observed`, or a hook) is *not committed*,
    since nothing earlier could have landed. The outcome records what is
    known about the tip as `observation`: a stale lease records the one
    existing post-rejection fetch (`{ status: "observed", revision }`, with
    `observedRevision`; `revision: null` is a verified absent ref) or, when
    that fetch failed, `{ status: "unavailable", reason }`; a hook refusal is
    not fetched (`{ status: "unobserved" }`). Only an observed outcome has an
    `observedRevision`. The refusal is definite either way. A successful
    uncontended write still runs exactly one network operation, and a
    conflict exactly one push and one fetch. A failure of the local
    bookkeeping after an acknowledgement never fails the write; the attempt
    stays pending until resolved. An unknown outcome
    (`GitDbPublicationUncertainError`), a crash, or a lost acknowledgement
    leaves it pending. Nothing is retried implicitly.
  - While an attempt is pending, `GitDb.open` (either freshness) serves the
    last confirmed revision of the cache (or, when the cache has confirmed
    none, the verified base the attempt was built on) without any network
    operation, and never installs, confirms or publishes the candidate;
    writes, `initialize: "ifMissing"` and `refresh()` fail with
    `GitDbPublicationPendingError` (`ref`, `expectedRevision`,
    `candidateRevision`, `attemptId`) before anything is pushed. Other
    prefixes, branches and remotes on the cache are not blocked. A handle
    opened while an attempt was pending keeps its exact installed revision;
    every write checks the authority again, so once the attempt is settled
    the next write on that handle is an ordinary exact-base attempt (for
    example the typed `GitDbRevisionConflictError` with its observed winner,
    then `refresh()`, re-read and an explicit new write by the caller).
    Nothing is replayed or promoted implicitly: `refresh()` to the same
    revision reports `unchanged`.
  - Discovery: `store.readPendingPublication()` returns the pending attempt
    (`attemptId`, `operation`: `initialize` or `write`, `target`,
    `expectedRevision`, `candidateRevision`, `recordedAt`, `historyViolation`
    (see below, or `null`), and `outcome` when a terminal outcome is recorded
    but its bookkeeping was interrupted) or `null`. Local state only.
  - Resolution: `store.resolvePendingPublication({ attemptId?, retry? })`
    fetches the ref into a private staging ref and settles only on verified
    evidence. `committed` (`evidence`: `acknowledgement`, `remoteTip` or
    `remoteAncestry`) when the exact candidate is the remote tip or in its
    history: the confirmed revision advances to the candidate only (never to
    a later remote revision) and the logical writes are never applied again.
    `notCommitted` (`excluded`) only when the ref advanced append-only past
    the expected base (or was created, for a create-only attempt) without the
    candidate, on a complete commit walk: the original lease can never
    succeed again. Otherwise it stays pending: `unknown` with `reason`
    `remoteAtExpected` (the ref still holds the expected base, which does
    not prove non-commit: an earlier push may still land),
    `remoteUnavailable`, `historyIncomplete` (a shallow cache, missing
    objects, an interrupted ancestry check), `retryRejected` or `retryUncertain`; or `historyViolation`
    (`kind`: `deleted` or `rewritten`, `observedRevision`) when the ref was
    deleted or no longer extends the expected base or confirmed revision.
  - History violations are durable per attempt: the first one observed is
    recorded under `.../violations/<branch>/<attemptId>` (create-only, kept
    indefinitely) and reported as `attempt.historyViolation` (`kind`,
    `observedRevision`, `detectedAt`, `detail`) by every later discovery and
    resolution, across processes and restarts, including ones whose own
    observation fails. After a known discontinuity a tip that looks
    append-only again but lacks the candidate is reported as
    `historyViolation`, never settled `excluded`: the candidate may have
    landed and been rewritten away. Only positive evidence (the candidate at
    the tip or in its history, or an acknowledged `retry`) settles it, and
    its outcome carries the `historyViolation`.
  - An exclusion is decided only under the same-cache publication lock, on a
    second verified fetch made while holding it, and is recorded in the same
    ref transaction that checks no violation was recorded meanwhile: a
    resolver with stale evidence never settles past a newer recorded
    violation, and never ahead of a publisher of this cache whose push is
    still in flight (it waits for the publisher's settlement and returns
    it). That second fetch runs only on this path; reads, observing
    resolutions that settle nothing and pushes keep their network counts.
  - `retry: true` pushes, only when the ref was just verified at the expected
    base, exactly the recorded candidate SHA with exactly the original lease
    (`--force-with-lease=<ref>:<base>`, create-only for an absent ref), under
    the publication lock. An acknowledgement settles it `committed`; a stale
    lease is observed and classified again; a refusal or unknown outcome
    leaves it `unknown` (an earlier push may still land). No callback runs
    again and no mutation is re-staged.
  - Terminal outcomes are idempotent: each is recorded under
    `.../settled/<branch>/<attemptId>` before the pending record is cleared,
    is never replaced, and every later call (from any process sharing the
    cache, with that `attemptId`, or after a crash mid-settlement) returns
    the same result; `{ status: "none" }` when nothing is pending,
    `notFound` for an unknown `attemptId`. Concurrent resolutions and
    cleanups are safe: every step is a single-ref compare-and-swap on the
    attempt's record (interrupted multi-step bookkeeping resumes, never
    overwrites a newer attempt and never releases the pin early).
  - Retention: terminal records are kept indefinitely (one small commit and
    ref per attempt; a committed outcome keeps its candidate reachable, a
    non-commit releases it to cleanup). Deleting them loses idempotent
    lookup of those `attemptId`s only.
  - **External persistence and fresh-cache resolution (opt-in, #62).** When
    the local cache lives on ephemeral storage that may be lost mid-push, a
    caller can opt in to persisting single-ref attempt records outside the
    cache by passing `persistPendingPublication(record)` on
    `NativeGitPlaintextStoreConfig` (`publication: "remoteAuthoritative"` only;
    other publication modes fail with `ConfigError`):
    - **What to persist and when:** GitDB calls
      `persistPendingPublication(record)` under the same-cache publication lock,
      after verifying no local pending attempt or cross-database group block
      exists and pinning the verified remote endpoint, and **before** recording
      the local pending ref or pushing. The callback receives a versioned,
      JSON-serializable `NativeGitExternalPendingPublication`
      (`kind: "gitdb.externalRemotePublicationAttempt"`, `version: 1`,
      `attemptId`, `operation`, verified credential-free `repository`, optional
      physical `localRepository` binding `{ path, device, inode }` for local
      transports, full `ref`, `prefix`, `expectedRevision`, `candidateRevision`,
      base64-encoded canonical `candidateCommit` bytes, `recordedAt`, and
      `historyViolation: null`). The caller must durably store this record (for
      example via `JSON.stringify(record)` in external durable storage) before
      resolving the callback promise.
    - **Supported remotes:** local paths and `file://` URLs, and `https://`
      URLs without embedded userinfo (`http://` also works, but only on a
      network you trust: nothing authenticates the server). `origin`-style
      names and `url.<base>.insteadOf` aliases are fine when fetch and push
      both resolve to exactly the same such URL. A `pushurl` or
      `pushInsteadOf` that differs only in userinfo or in the spelling of a
      path is refused too. Settings of the remote itself are allowed only if
      they cannot matter to a push or fetch of one explicit ref at one URL:
      `remote.<name>.url`, `pushurl`, `fetch`, `push`, `prune`, `pruneTags`,
      `tagOpt`, `skipDefaultUpdate`, `skipFetchAll` and `followRemoteHEAD`.
      Any other `remote.<name>.*` variable is refused, whatever its value:
      `vcs`, `proxy` (also an empty one, which disables a proxy),
      `proxyAuthMethod`, `receivepack`, `uploadpack`, `serverOption`,
      `mirror`, `promisor`, `partialclonefilter`, and variables GitDB does not
      know. This includes a `remote.<url>.*` section for a remote given as a
      URL. Configure a proxy with `http.proxy` or `http.<url>.proxy` (empty to
      disable it) instead; those are kept. HTTPS authentication works
      through Git credential helpers, `GIT_ASKPASS` or `http.extraHeader`.
      Everything else is refused with `ConfigError` before the callback runs.
      That includes all SSH forms: the login user can select the repository,
      and `ssh` resolves hosts, users and proxies from its own live
      configuration, which GitDB cannot verify or hold still. Requires Git
      2.32 or later (checked on each operation).
    - **Endpoint binding:** Each opt-in push, its retry, and each observation
      of an opt-in attempt or external record resolves the remote once and
      then runs Git against exactly that URL, in a private temporary Git
      directory that shares only the cache's object store. Its whole
      configuration is a snapshot of the `credential.*`, `http.*`,
      `protocol.*`, `fsck.*` and `fetch.fsck.*` settings,
      `fetch.fsckObjects`, `transfer.fsckObjects`, `push.pushOption`,
      `core.askPass`, `core.sharedRepository`, `core.fsync`,
      `core.fsyncMethod` and `core.fsyncObjectFiles`, so
      editing the cache, global or system configuration afterwards cannot
      redirect it. HTTP redirects are never followed, whatever
      `http.<url>.followRedirects` says; use a renamed repository's current
      URL. Other `push.*`, `fetch.*`, `transfer.*` settings and the
      allowed `remote.*` ones do not apply to these operations; the remote's
      own hooks and policies do. If a refused `remote.<name>.*` setting appears
      during the callback, the push fails with `GitDbStorageError` before
      anything is recorded locally or pushed. When resolving the cache's own
      attempt, detecting the setting during endpoint pinning returns `unknown`
      with `reason: "remoteUnavailable"`. Detecting it after retry pinning at
      the final policy check returns `unknown` with `reason: "retryRejected"`.
      Neither result sends a retry push. Resolving a `record` with a refused
      setting throws `ConfigError`. A remote that no longer resolves to the
      recorded repository fails closed. Opens, refreshes and stores without the
      callback use Git's ordinary configuration.
    - **Client push policy:** a `pre-push` hook cannot run faithfully in that
      private directory, so GitDB refuses the push instead of skipping the
      hook. This covers an executable `pre-push` in the cache's hooks
      directory or in `core.hooksPath` (any configuration scope) and enabled
      `hook.<name>` entries for the `pre-push` event. `push.gpgSign` (unless
      false) and `push.recurseSubmodules=only` are refused as well. A first
      push fails with `ConfigError` before the callback runs; if the policy
      appears while the callback runs, it fails with `GitDbStorageError` and
      nothing is recorded locally or pushed (the externally stored record then
      describes an attempt that was never sent). `retry: true` returns
      `unknown` with `reason: "retryRejected"` and `retried: false`. The check
      runs just before the push; a hook installed after it does not apply to
      that push. Observation is not affected. If a hook is not meant for
      database caches, set `core.hooksPath` to `/dev/null` in the cache's own
      configuration. Stores without the callback run hooks as Git normally
      does.
    - **Remote stability (precondition):** from the initial publication until
      the attempt is settled, including every retry and every resolution from
      a fresh cache, the same URL must keep serving the same repository, and a
      local remote must stay the same directory (not moved, replaced, or
      restored from a copy). GitDB checks what it can, described next, but
      cannot detect every violation, and an outcome reached after one is not
      reliable.
    - **What the binding trusts:** the process environment and Git binary, DNS,
      TLS and any configured proxy or `http.curloptResolve` (the recorded
      identity is the URL, so a host that serves another repository at the
      same URL is not detected), and the credential helper. A local repository
      is identified by real path, device and inode, checked before and after
      each operation: replacing the directory meanwhile makes the result
      unknown, but a push may already have reached the replacement, and
      swapping it back in between is not detected.
    - **Cleanup after a hard kill:** the private directory and the temporary
      `.../external-observe/...` ref are removed when an operation ends,
      including when it fails, but not when the process is killed (`SIGKILL`,
      power loss) or the removal itself fails. A leftover `gitdb-pinned-*`
      directory in the system temporary directory holds no credentials.
      Delete it only once no GitDB process, and no Git process it started, is
      still using it: a push can outlive the process that was killed. A
      leftover ref only keeps its fetched commit reachable in that cache. GitDB
      removes neither kind of leftover later.
    - **Hook failure semantics:** If `persistPendingPublication` throws or
      rejects, the push is refused with `GitDbStorageError` (preserving the
      thrown error as `cause`). Nothing is recorded locally as pending or
      settled, the confirmed revision is unchanged, nothing is pushed, and
      subsequent writes on the cache are not blocked. When the hook succeeds,
      same-cache persistence, leasing, settlement, and recovery behave
      identically to default mode.
    - **Receipt integrity and caller trust:** Before trusting either positive
      or negative remote evidence, `resolvePendingPublication({ record })`
      verifies that `candidateCommit` decodes cleanly, hashes under Git's
      canonical commit object format (`commit <len>\0<bytes>`) to
      `candidateRevision`, has exact parent(s) matching `expectedRevision`, and
      carries the exact `GitDB-Attempt: <attemptId>` trailer. Partial tampering
      (such as mutating `candidateRevision` to an absent SHA) fails closed with
      `NativeGitRecoveryRecordError`. Note that a self-contained receipt cannot
      by itself authenticate against complete record replacement by an
      adversary who can forge an entire new commit and record; correctness
      requires that the caller passes back an authentic, unmodified original
      receipt from its own durable storage.
    - **Observation-only resolution from a fresh cache:** After cache loss, open
      a `remoteAuthoritative` store on a fresh cache for the same repository,
      ref, and prefix, and call `store.resolvePendingPublication({ record })`.
      GitDB validates the record schema, receipt integrity, and binding to the
      store's pinned endpoint (`repository`, `localRepository` for local
      transports, `ref`, and `prefix`; malformed, tampered, or mismatched
      records throw `NativeGitRecoveryRecordError`). Observation fetches are
      strictly isolated (`--refmap=`, `--no-prune`, `--no-prune-tags`,
      `--no-tags`, `--no-write-fetch-head`, `--no-auto-maintenance`, explicit
      single staging refspec cleaned up strictly for its own pin), and history
      walks, ancestry, and candidate checks run with Git replacements and grafts
      disabled (`--no-replace-objects`, `GIT_NO_REPLACE_OBJECTS=1`,
      `GIT_GRAFT_FILE` disabled). Fresh-cache resolution never promotes local
      authority or mutates other local refs (unless this cache already owns that
      exact `attemptId` as pending or settled, in which case same-cache locks
      and recorded history violations are respected):
      - `committed` (`remoteTip` or `remoteAncestry`) only when the exact
        `candidateRevision` SHA is the remote tip or in its complete verified
        history **and** the fetched commit object matches the verified
        `candidateCommit` bytes (with exact parent(s) matching
        `expectedRevision` and exact `GitDB-Attempt: <attemptId>` trailer; a
        trailer on a different commit SHA is never accepted as proof);
      - `notCommitted` (`excluded`) only when a complete non-shallow commit walk
        shows an append-only advance past `expectedRevision` (or ref creation
        for `expectedRevision: null`) that excludes `candidateRevision`, **and**
        no history violation has been recorded on `record`;
      - `unknown` (`remoteAtExpected`, `remoteUnavailable`, or
        `historyIncomplete`) when the ref still holds `expectedRevision`, cannot
        be fetched or fails post-fetch endpoint stability verification, or has
        incomplete/shallow history (presence and absence are decided only by
        one complete walk of the remote's history; a Git lookup that fails or
        is killed is `historyIncomplete`, never absence);
      - `historyViolation` (`deleted` or `rewritten`) when the ref was deleted
        or no longer descends from `expectedRevision` (or the cache's confirmed
        revision) and does not contain `candidateRevision`, or when a prior
        history violation was recorded on `record` and the remote lacks the
        candidate.
    - **Durable external history violations (caller contract):** Because
      fresh-cache resolution is strictly observation-only and writes no local
      state, whenever `resolvePendingPublication({ record })` returns
      `status: "historyViolation"`, its returned `record` carries the recorded
      `historyViolation`. The caller **must** durably persist that updated
      `record` (replacing the stored receipt) before any subsequent resolution
      call; passing back the updated `record` guarantees that a later
      compatible-looking sibling tip descending from `expectedRevision` can
      never authorize `notCommitted` (`excluded`) or replay. Only positive
      evidence of the exact candidate commit on the remote can settle an attempt
      after a history violation. This also holds on the originating cache: if
      it settled the attempt as `excluded` before it knew of the violation, a
      call with the updated `record` observes the remote again instead of
      returning that outcome. The cache's own recorded outcome is not
      rewritten, so calls without the record still return it; keep using the
      updated `record`. Just before returning, every `record` resolution reads
      this cache's recorded violation again, so one that another process
      recorded during the call counts too. When the receipt, the observation
      and the cache hold different violations, the one detected first is kept.
      A known violation is returned on every result: in `record` for `unknown`
      (persist it the same way) and `historyViolation` (whose `kind` is that of
      the kept violation; `observedRevision` is what this call relied on), and
      in the outcome's `historyViolation` for `committed` and for a first push
      that was refused (`conflict` or `rejected`), which both stand. It is never
      returned with `excluded`: that becomes `historyViolation`. A violation
      recorded after that last read is seen by the next call.
    - **Append-only prerequisite and undetectable rewrites:** Definite exclusion
      (`notCommitted` / `excluded`) assumes the remote ref is append-only (for
      example enforced by remote ref/branch protection preventing force-pushes
      and deletions). If an out-of-band rewrite (such as deleting and recreating
      the ref with a sibling commit descending from `expectedRevision`) happens
      entirely between the push and the first observation, no observation can
      detect that the candidate had briefly landed and been overwritten. Once a
      violation is observed and persisted on `record`, subsequent sibling tips
      cannot manufacture an exclusion.
    - **Retry limits after cache loss:** External record resolution is
      **observation-only** (`retry: true` and combining `record` with
      `attemptId` are refused with `ConfigError`). The presence of the `record`
      property selects it: `{ record: undefined }` fails with
      `NativeGitRecoveryRecordError` and never acts on the cache's own pending
      attempt. When the original cache is
      lost and the candidate commit object never reached the remote, the
      candidate object is gone with the cache: GitDB cannot retry pushing the
      original candidate SHA and never re-stages or replays SQL. If
      `resolvePendingPublication({ record })` returns `unknown` with
      `reason: "remoteAtExpected"`, an earlier in-flight push may still land;
      do **not** blindly re-execute the logical write. Re-check until either the
      attempt lands (`committed`) or another append-only advance past
      `expectedRevision` invalidates the original lease (`notCommitted` with
      `evidence: "excluded"`), after which the caller can safely refresh,
      re-read committed state, and decide whether to issue a new logical write.
  - Limits: the local record lives in the cache that published. Another cache
    (or another machine) cannot see it without an externally persisted record
    (`persistPendingPublication` + `resolvePendingPublication({ record })`);
    deleting a cache with a pending attempt loses the local record and any
    unpushed candidate commit object (the candidate itself is then only on the
    remote if it landed).
    Evidence is only as trustworthy as the remote ref is append-only: a
    force-push that removes and restores history is recorded as a violation
    only when an observation through this cache sees it. A rewrite that
    happens entirely between two observations (for example the candidate
    lands, is rewound and the ref advances on a sibling before any
    resolution fetches) is undetectable from the ref alone and can settle a
    landed attempt `excluded`; one that leaves the ref exactly at the
    expected base keeps the outcome `unknown`. Publishers through other
    caches are not serialized with this cache's lock. A remote that keeps refusing the
    candidate leaves it pending until another writer advances the ref
    (which settles it `notCommitted`).

Finish writing with one store before switching to another. See
[`examples/backend-switching`](../examples/backend-switching/README.md) for a
REST, native Git, REST round trip.

#### Faster GitHub refreshes with pooled HTTPS (#65)

For a Node service that refreshes frequently, enable `githubTransport` on a
`remoteAuthoritative` store with a direct GitHub HTTPS remote. Reuse the
store across requests. Keep normal Git credentials configured for native
fetches and pushes. The token below only authenticates pooled reads and
can have read-only access.

```ts
import { GitDb, NativeGitPlaintextStore } from "@teabone113/gitdb"

const token = process.env.GITDB_GITHUB_TOKEN
if (!token) throw new Error("Missing GitHub read token")
const store = new NativeGitPlaintextStore({
  cacheDir: "./cache/orders.git",
  remote: "https://github.com/your-org/your-db.git",
  ref: "refs/gitdb-data/orders",
  publication: "remoteAuthoritative",
  githubTransport: { token },
})
try {
  const db = await GitDb.openExisting({ store })
  // After another replica writes, refresh before reading the new rows.
  await db.refresh()
  console.log(store.githubTransportStats())
} finally {
  store.close()
}
```

`githubTransport.token` accepts a string or a function that returns a
string or a promise of one, suitable for rotating installation tokens.
GitDB checks the original and canonical URLs, Git protocol and HTTP settings,
URL rewrites, remote-specific routing, proxy variables and TLS overrides
before requesting the token. Ineligible configurations use native Git
without calling the pooled token provider. This includes quoted or escaped
`NODE_OPTIONS` values, which GitDB leaves to the native transport even if
the option is unrelated to TLS. The pooled reader sends no
credentials across redirects.

On an eligible read, the client discovers Git protocol v2 capabilities
and issues `ls-refs` for the database ref. It reuses connections and
capabilities. Each validation requests a fresh tip. Explicit
`freshness: "cached"` reads retain their offline semantics. A warm unchanged
refresh normally needs one HTTPS request. A small advance normally needs
a second request for a pack. Both use Git's upload service and consume
no REST or GraphQL requests.

| `githubTransport` option | Default | Purpose |
| --- | ---: | --- |
| `packFetch` | `true` | Allow pooled pack downloads when an existing cache needs new objects. Set to `false` to leave object transfer to native Git. |
| `maxPackBytes` | 1,048,576 | Maximum pack size in bytes. |
| `maxControlBytes` | 262,144 | Limit in bytes for discovery and ref listings, and allowance for pack framing. |
| `timeoutMs` | 15,000 | Deadline for each pooled HTTP request. Native Git uses its own settings. |

GitDB checks packet framing and response structure, imports packs with
`git index-pack --strict --fix-thin`, and checks raw object connectivity
from an advance back to trusted history, including locally present tips.
Redirects, missing refs, malformed responses, over-budget packs, failed
connectivity checks and unverifiable targets trigger normal Git fetch
validation. On this opt-in path, GitDB checks connectivity again if a
native fallback reports a new tip. If objects are still missing, refresh
fails and preserves the previous confirmed view. The usual checks for
pending publications, revision history and target revisions still apply. `store.githubTransportStats()` reports pooled request, hit, fallback
and imported byte counts. It returns `null` when disabled and excludes
native Git's own HTTP traffic.

Two related options belong on the store itself.

- `persistentPlumbing` reuses a per-store `git cat-file --batch` worker.
  It defaults to enabled with `githubTransport` and disabled otherwise.
  The worker shuts down when idle. Call `store.close()` to release it sooner.
- `proactiveAuth` defaults to `false`. Enabling it asks native Git to use
  URL-scoped `http.<url>.proactiveAuth=basic` with its own credential helper
  on eligible GitHub pushes and fetches. The pooled token is never passed
  to Git by this option.

#### Batch related writes

Single-ref publication still uses native `git push --force-with-lease` and
the usual policy checks, conflict reporting and recovery receipts. A
single push can involve multiple HTTP requests. Use one transaction to
publish related changes to the same database in one push.

```ts
await db.transaction(async (tx) => {
  await tx.execute("INSERT INTO orders (id, status) VALUES ('o1', 'open')")
  await tx.execute("INSERT INTO audit_log (order_id, event) VALUES ('o1', 'created')")
})
```

The two statements share one candidate commit. An error in the callback
rolls back both changes. GitDB never automatically reruns the callback.
See the [macOS and Linux measurements](github-transport/RESULTS.md) for
the costs of writes, unchanged refreshes and cross-replica catch-up.

#### Multi-ref conflicts and refresh primitives (Phase 4, #29)

These are the conflict and refresh primitives a multi-ref transaction uses
after a refusal. They reuse the Phase 3 single-ref model and refresh path.
GitDB does not publish multi-ref transactions yet: staging is #30, the
atomic publisher is #31 and group recovery is #32. Nothing here publishes
anything, and nothing here makes publication across refs atomic.

- `GitDbMultiRefConflictError` (exported from both `@teabone113/gitdb` and
  `@teabone113/gitdb/browser`) reports that a group publication over one
  repository was refused as a whole. `repository` is the credential-free
  key of the verified repository (see `resolveDatabaseIdentity` below). `participants` lists one entry per participating database, in
  order: `identity` (`{ repository, ref, prefix }`), `expectedRevision` (the
  lease; `null` means the ref had to be absent), `observed` (the Phase 3
  `GitDbObservedRevision`), and `state`:
  - `stale`: the observed revision differs from the expected one. The ref
    was verified stale, whether it was found present or absent.
  - `notShownStale`: the ref was observed at exactly the expected revision.
    The refusal may have come from another ref, so nothing shows this one
    was stale.
  - `unavailable`: the ref could not be observed, so its state is unknown.

  Use `stale`, `notShownStale`, `unavailable` and `participant(identity)` to
  select entries. `participantConflictState(expected, observed)` is the same
  classification. Databases that share one ref share its lease and
  observation. Duplicate or contradictory entries are a `ConfigError`.
  Observations happen after the refusal, one per ref, at different moments.
  They show what each ref held when it was observed, not what it held at
  the refusal, and taken together they are not a consistent cross-ref
  snapshot. A publication with an unknown outcome is never reported as a
  conflict.
- `await GitDb.resolveDatabaseIdentity()` returns the store's
  `resolveDatabaseIdentity()`, or `undefined` for stores that cannot name
  their database exactly. For `NativeGitPlaintextStore` it is
  `{ repository, ref, prefix }`, where `repository` is a credential-free key
  of the one repository the cache's Git actually fetches from and pushes to
  for the configured remote. It is resolved again on every call from the
  cache's current Git configuration, locally and with no network operation:
  a remote name is resolved through `git remote get-url --all` and
  `--push --all`, and a URL or path is rewritten with the
  `url.<base>.insteadOf` / `pushInsteadOf` rules `git config` reports. Two
  caches whose `origin` (or whose identical URL, through `insteadOf`) leads
  to different repositories get different identities. It rejects with
  `ConfigError` when the repository cannot be verified: several URLs on one
  remote, fetch and push resolving to different repositories (`pushurl`,
  `pushInsteadOf`), two equally long rewrite rules, or unreadable
  configuration. An explicit URL without rewrites keeps the key it had
  before. The key is not the cache bookkeeping key, which stays keyed by
  the configured remote spelling (#27 namespaces are unchanged).
- `refreshConflictedHandles(conflict, handles, { notShownStale })` refreshes
  the caller's existing handles. Each refresh goes through the handle's own
  `refresh()`, so incremental replay is used where it is safe, and the
  handles run one at a time. It returns `{ snapshot: "independent",
  refreshes }` with exactly one entry per participant, in conflict order:
  - Every refreshed ref observed present (`stale`, and `notShownStale` with
    `notShownStale: "refresh"`) is refreshed with
    `refresh({ target: observed })`. The result is `installed` only with
    exactly the observed revision or a verified newer one containing it,
    with the Phase 3 `GitDbRefreshResult` and `newerThanObserved`
    (`newerThanRequested` of that refresh). If the ref has since been
    rewound, or moved onto a history without the observed revision, the
    refresh fails (`GitDbRevisionTargetError`) and the handle keeps its
    state.
  - A `stale` ref observed absent, or an `unavailable` ref, gets a plain
    `refresh()`. That refresh observes and verifies the ref itself, so a
    deleted database fails with `GitDbRevisionHistoryError`. Its
    `newerThanObserved` is `null`: no present revision was observed to
    compare with.
  - A `notShownStale` ref is `skipped` (`reason: "notShownStale"`) unless
    `notShownStale: "refresh"` is passed. A participant with no handle is
    `skipped` (`noHandle`).
  - A refresh that fails is reported as `failed`, with `error` and the
    unchanged `revision`. That handle keeps its previous coherent state, and
    the other handles are still refreshed.

  Before anything runs, every handle's identity is resolved. Each refresh also
  verifies that identity immediately before and after pinning the revision.
  If it changes, the refresh releases its pin and preserves the installed and
  confirmed states. A handle
  without an identity, a handle whose repository cannot be verified, a
  handle from another repository, ref or prefix, and two handles for one
  database are each refused with `ConfigError`, and then no handle is
  refreshed. No handle is opened or replaced, no
  transaction callback is run, and no mutation is replayed. The caller
  re-reads and re-evaluates the entire transaction on the refreshed handles
  and decides whether to retry it. Refreshed handles do not form a globally
  consistent snapshot.
- Node-only internal seam for #31, not part of the public API:
  `observeRefsAfterRejection` and `observeMultiRefConflict` in
  `src/native-git/native-git-ref-observation.ts`. They are called only after
  a definite group refusal. They fetch exactly the participant refs into
  private cache pins under `refs/gitdb/observations/`, which are deleted
  afterwards. This is one batched fetch, plus one more for each ref the
  remote reports missing. No prefix listing is involved. A pin is accepted
  only when it points directly to a commit, and any other failure makes
  the ref `unknown`. A successful publication never calls them, so they add
  no remote requests to it. `observeMultiRefConflict` resolves the
  repository of its remote (as above) before observing and again after: an
  unverifiable remote, or one that no longer matches the `repository` the
  publisher passes, is refused with `ConfigError` before anything is
  fetched, and a resolution that changed while observing turns every
  observation `unknown`.

See [multi-ref/CONFLICT-REFRESH.md](multi-ref/CONFLICT-REFRESH.md) for the
test matrix and benchmark.

## Structured mutation journals (opt-in, preview)

SQL-text journals stay the default for every store. The native Git store can
be opted in to structured mutation journals
([docs/structured-journal/SPEC.md](structured-journal/SPEC.md)), which record
the resolved effects of each logical transaction (rows inserted, updated and
deleted with before-images, schema changes and identity counters) instead of
SQL text:

```ts
const db = await GitDb.open({
  store: new NativeGitPlaintextStore({
    cacheDir: ".gitdb/structured-cache.git",
    journal: "structured",
    remote: "https://github.com/your-github-user/my-project-db.git",
  }),
})
```

- Every publication mode (`sync`, `localFirst`, `remoteAuthoritative`) and
  cross-database transactions are supported. One logical transaction is one
  canonical envelope, published with the version 3 manifest (and any due
  checkpoint and visible snapshot) in one commit or candidate.
- Such a store creates a structured database on a prefix holding no file and
  reopens an existing one by structured replay (#36): the verified checkpoint
  (head digest, page names, row counts, row ids, logical-state digest), then
  every listed envelope, applied as recorded effects to the engine's tables
  without parsing or executing journal SQL. Schema is materialized through
  generated DDL that must round-trip through the capture planner exactly.
  Replay works in every publication mode, from the local cache without
  network (`localFirst` reopen, `freshness: "cached"`), for `refresh()`
  (incremental when the revision keeps the installed checkpoint, with its
  head and pages unchanged by content identity, and extends its journal,
  otherwise in full; `materialization` reports which), for
  local-first bootstrap and for adopting a remote revision in `sync()`
  (validated by a full replay before anything moves).
- A journal that cannot be replayed fails with `GitDbJournalFormatError`
  (`reason: "invalidJournal"`, `category` one of SPEC.md §12's `malformed`,
  `nonCanonical`, `unsupportedVersion`, `unknownOperation`, `sequence`,
  `integrity`, `digest`) before anything is installed, bootstrapped,
  adopted or written; a failed `refresh()` keeps the previously installed
  revision and state. The format operations `renameTable`, `dropColumn`,
  `renameColumn` and `dropIndex`, which the writer refuses, are refused by
  the reader as `unknownOperation`. A SQL database is refused (`sqlJournal`);
  SQL-journal store methods, batched opens and compaction of a structured
  database are refused (`ConfigError`, `GitDbRevisionWriteUnavailableError`); convert explicitly with the migration functions below.
- `db.getEngine().structuredReplayDiagnostics()` reports where the last
  structured replay's time went (retrieval, decoding, replay, index build,
  digests); a diagnostics shape, not a stable format.
- Writes outside the supported subset (views, triggers, referential actions,
  expression defaults, `ALTER TABLE … RENAME/DROP/MODIFY`, `DROP INDEX`,
  `SELECT … INTO`, `INSERT … DEFAULT VALUES`, NULL primary-key values, values
  and names outside format version 1, and the SQL revision-aware writes
  refuse) fail before anything is published.
- Other stores (local, encrypted, GitHub REST, browser) keep SQL journals.

See [docs/structured-journal/CAPTURE.md](structured-journal/CAPTURE.md) and
[docs/structured-journal/REPLAY.md](structured-journal/REPLAY.md).

### Migrating between SQL and structured journals (#37)

```ts
import { migrateSqlToStructured, migrateStructuredToSql } from "@teabone113/gitdb"

const result = await migrateSqlToStructured({
  source: new NativeGitPlaintextStore({ cacheDir: ".gitdb/src.git", journal: "sql",
    publication: "remoteAuthoritative", ref: "refs/heads/main", remote }),
  target: new NativeGitPlaintextStore({ cacheDir: ".gitdb/dst.git", journal: "structured",
    publication: "remoteAuthoritative", ref: "refs/gitdb-data/structured", remote }),
})
// result.source.revision / .sequence, result.target.revision, result.stateDigest
```

- **Explicit, never in place.** Both stores must be native Git
  `remoteAuthoritative` (`capabilities.pinnedRevisions`,
  `conditionalPublication`, `migrationPublication`) with opposite `journal`
  settings, on different refs (`sameDatabase` otherwise: the same
  repository, ref and prefix, or the source's own ref under another prefix).
  The source is pinned and only read.
- **Verified pins only.** Source and target are pinned with
  `pinRevision({ freshness: "validate", requireVerified: true })`: while a
  publication attempt of either store's authority is pending (for example a
  write whose acknowledgement was lost, which may already have landed), the
  migration fails with `GitDbPublicationPendingError` before staging
  anything, instead of reading the last confirmed view. Settle it with
  `resolvePendingPublication()` or migrate from a fresh cache. Ordinary opens
  keep serving the last confirmed view while an attempt is pending.
- **SQL → structured** writes one checkpoint at the source sequence (no
  envelope), a version 3 manifest whose `journal.origin` records the source
  revision, sequence and state digest, and the visible snapshot. Individual
  SQL transactions stay in the source's history.
- **Structured → SQL** writes a SQL journal of generated statements (DDL,
  multi-row inserts, `rowsPerStatement` default 1,000, identity counters,
  indexes) that reconstructs the state; it is not the original history.
  The SQL manifest is unchanged in format.
- **Provenance**: the target commit carries `GitDB-Migration-Source-Format`,
  `-Source-Revision`, `-Source-Sequence`, `-State-Digest` and `-History`
  trailers (`GitDbMigrationProvenance`); structured targets also keep it in
  `journal.origin`.
- **Verified, then one publication.** The staged candidate is read back and
  replayed by the cold-open code; its logical-state digest must equal the
  source's before one create-if-absent push of the target ref. The target ref
  must be absent: an existing ref, with a database of either format or with
  no file under the prefix at all, is `GitDbDatabaseExistsError` with nothing
  written; a concurrent creation `GitDbRevisionConflictError`;
  unknown outcomes are `GitDbPublicationUncertainError`, pending until
  `resolvePendingPublication()` (optionally `{ retry: true }`) settles them.
- **Refusals** (`GitDbMigrationError`, `reason`: `unsupportedStore`,
  `sameDatabase`, `sourceMissing`, `unsupportedState`, `verificationFailed`)
  publish nothing; for example schema outside the structured subset, a
  compacted SQL journal, NULLs (PG-12), `-0`/±∞/NaN or loosely typed numeric
  columns for a SQL target.

Details, guarantees, tests and benchmark:
[docs/structured-journal/MIGRATION.md](structured-journal/MIGRATION.md).

## Compaction

```ts
const result = await db.compact()
```

Compaction is enabled for local plaintext stores and SQL-journal
remote-authoritative `NativeGitPlaintextStore` handles (structured-journal
compaction remains deferred).

- **Local plaintext stores:** writes a matching page snapshot, advances the
  manifest to an empty `logSegments` list, then deletes obsolete mutation
  segments.
- **Remote-authoritative native Git stores (SQL journal):** publishes one
  ordinary exact-base descendant commit on the same ref that writes a faithful
  SQL checkpoint at the manifest sequence, transitions `manifest.json` to
  `version: 4` with `logSegments: []`, and removes obsolete segment files from
  the active tree. History stays append-only (older commits keep the old
  segments; no force-push or rewrite). Subsequent writes keep `version: 4`,
  and any due visible snapshot on a version 4 database carries faithful
  checkpoint metadata and passes restored-candidate round-trip verification
  before publishing. Incremental `refresh()` reuses a compacted checkpoint only
  when the immutable content identity of `snapshot.json` and every table
  snapshot file is unchanged; otherwise it falls back to full materialization
  (matching cold-open behavior, or failing closed while leaving the installed
  revision, state and confirmed cache intact).
- **Format compatibility boundary (manifest version 4):** existing uncompacted
  SQL databases remain on manifest versions `1`/`2` (and local plaintext
  compaction remains on version `2`). Once a remote-authoritative SQL database
  is compacted to version `4`:
  - **Supported:** current revision-aware `remoteAuthoritative` SQL
    `NativeGitPlaintextStore` handles (open, read, refresh, write, compact).
  - **Refused, remote refs never changed:** current legacy/non-revision SQL
    stores (`LocalPlaintextStore`, `GitHubPlaintextStore`,
    `GitHubFetchPlaintextStore`, `GitHubFetchEncryptedStore`), current
    `NativeGitPlaintextStore` in `sync` or `localFirst` publication modes,
    structured-journal stores (`GitDbJournalFormatError`, `reason:
    "sqlJournal"`), SQL → structured migration (`GitDbMigrationError`, `reason:
    "unsupportedState"`, before the target is touched), and older GitDB
    releases, which accept only manifest versions `1`/`2` for SQL and `3` for
    structured.
  - **What a refused open leaves in the local cache:**
    - `localFirst`, `bootstrap: "remote"`: the fetched manifest is checked
      before any ref is installed. The open fails with
      `NativeGitRemoteStateInvalidError`, and neither the local committed ref
      nor the recorded upstream is created. `sync()` on an existing local-first
      database reports `invalidRemote` and adopts nothing; the local database
      stays usable offline, but its commits can no longer be published to this
      ref.
    - `sync`: the open fetches first and reads the manifest afterwards. It
      therefore moves the cache's remote-scoped tracking ref to the compacted
      revision (and retires a local-first ref whose commits that revision
      already contains) before it fails. The tracking ref is bookkeeping only.
    - Older releases behave like `sync` above, and their `localFirst` bootstrap
      has no such check: it can install the local committed and upstream refs
      at the compacted revision and then fail every open of that cache. Nothing
      is pushed; use a fresh cache, or a current release with
      `remoteAuthoritative`.
  - A version `4` manifest is a compacted SQL database only when it has the SQL
    manifest shape and declares no `journal`. Any other version `4` manifest is
    an unknown format: structured stores refuse it as `unsupportedVersion`, SQL
    stores as malformed.
- **Value & schema fidelity:** see *Compaction* under revision-aware writes for
  what a checkpoint must reproduce. One AlaSQL behavior makes a database
  impossible to compact: `TRUNCATE TABLE` empties a table but keeps its primary
  and unique keys occupied, which a checkpoint of the rows cannot represent, so
  `compact()` is refused. An unconditional `DELETE FROM` releases the keys.

## Migration

Existing `gitdb/v1` repositories remain readable. The next committed write
upgrades manifest metadata to v2 while keeping the path layout. Unreferenced
mutation files are ignored unless the manifest lists them. See
[MIGRATION.md](MIGRATION.md) for rollback and storage details.
