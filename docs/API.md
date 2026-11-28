# GitDB API

This page documents the public runtime surface exported by `@3xhaust/gitdb`.

GitDB has two entrypoints:

- `@3xhaust/gitdb/browser`: browser/extension/static app surface. Uses `fetch`,
  GitHub REST/Git Database APIs, and Web Crypto.
- `@3xhaust/gitdb`: Node surface. Includes local filesystem stores, CLI helpers,
  and Octokit-backed GitHub stores.

GitDB is ESM-only.

## Browser GitHub Store

Plaintext GitHub database:

```ts
import { defineTable, GitDb, GitHubFetchPlaintextStore } from "@3xhaust/gitdb/browser"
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
} from "@3xhaust/gitdb/browser"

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
import { GitDb, LocalPlaintextStore } from "@3xhaust/gitdb"

const db = await GitDb.open({
  store: new LocalPlaintextStore({ root: ".gitdb" }),
})
```

Local encrypted:

```ts
import { GitDb, LocalEncryptedStore, createAesGcmCipher } from "@3xhaust/gitdb"

const db = await GitDb.open({
  store: new LocalEncryptedStore({
    cipher: createAesGcmCipher(process.env.GITDB_KEY ?? ""),
    root: ".gitdb",
  }),
})
```

Node GitHub stores remain available from the root entrypoint:

```ts
import { GitHubPlaintextStore } from "@3xhaust/gitdb"

new GitHubPlaintextStore({
  branch: "main",
  owner: "3x-haust",
  prefix: "gitdb/v1",
  repo: "my-project-db",
  token: process.env.GITDB_GITHUB_TOKEN ?? "",
})
```

### Native Git store (Node only)

`NativeGitPlaintextStore` reads and writes the same plaintext manifest, journal
and visible snapshot layout as `GitHubPlaintextStore`, using the local `git`
executable against any remote `git fetch`/`git push` accept. It keeps a
persistent bare cache (no working tree) and is exported only from the Node
entrypoint; `@3xhaust/gitdb/browser` does not import it.

```ts
import { GitDb, NativeGitPlaintextStore } from "@3xhaust/gitdb"

const db = await GitDb.open({
  store: new NativeGitPlaintextStore({
    branch: "main",
    cacheDir: ".gitdb/native-cache.git",
    prefix: "gitdb/v1",
    remote: "https://github.com/3x-haust/my-project-db.git",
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

Each publication (batch, manifest, segment or visible snapshot) is one commit
built on the exact ref commit this store last read or published, keeping every
other file in that tree. When a batch carries an expected manifest sequence it
is compared at that same commit. The push uses a lease on that commit, so the
remote updates the ref only if it has not moved:

- `NativeGitRefConflictError`: another publication moved the ref first. Nothing
  was overwritten. Reopen the database to continue from the new state.
- `NativeGitPublicationRejectedError`: the remote declined the update (for
  example, a server hook). The ref did not change.
- `NativeGitPublicationUncertainError`: the push did not report an outcome. The
  commit may or may not have landed. GitDB does not retry; reopen to observe it.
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
  remote: "https://github.com/3x-haust/my-project-db.git",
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
- Local commits are **not published** yet. The upstream ref records only the
  last confirmed upstream revision, separately from the local tip. Upstream
  synchronization is a later Phase 2 addition. Durable
  pending-work state and status are described below.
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
//   lastError: { message, recordedAt, attempt } | null,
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

 Finish
writing with one store, then open the next one. See
[`examples/backend-switching`](../examples/backend-switching/README.md) for a
REST, native Git, REST round trip.

## Compaction

```ts
const result = await db.compact()
```

Compaction is currently enabled for local plaintext stores. It writes a matching
page snapshot, advances the manifest to an empty `logSegments` list, then
deletes obsolete mutation segments.

## Migration

Existing `gitdb/v1` repositories remain readable. The next committed write
upgrades manifest metadata to v2 while keeping the path layout. Unreferenced
mutation files are ignored unless the manifest lists them. See
[MIGRATION.md](MIGRATION.md) for rollback and storage details.
