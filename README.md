# GitDB

**An embedded relational database with Git-native persistence and synchronization.**

English | [한국어](docs/README.ko.md) · [API reference](docs/API.md) · [Architecture](docs/ARCHITECTURE.md) · [Benchmarks](docs/BENCHMARKS.md)

GitDB brings typed tables, SQL, transactions and local indexes to applications that
already live in the Git ecosystem. Query data inside your application, persist
changes as Git commits, and synchronize through a Git remote — without deploying
a separate database server.

The native Git backend uses content-addressed objects, a persistent bare Git
cache and exact-revision publication. A repository can hold application data
alongside source code on independent refs, or host many separate databases.
Choose durable offline writes for single-owner workflows or remote-confirmed
transactions for distributed coordination.

GitDB also supports GitHub REST storage for browser applications, local
filesystem stores and encrypted stores. It is not a replacement for a
high-throughput database server.

## How it works

```mermaid
flowchart TD
    subgraph A["Application A"]
        A1["GitDB: typed tables, SQL, transactions"]
        A2["Materialized state and equality indexes"]
        A3["Persistent bare Git cache"]
        A1 --> A2
        A2 --> A3
    end
    subgraph B["Application B"]
        B1["GitDB: typed tables, SQL, transactions"]
        B2["Materialized state and equality indexes"]
        B3["Persistent bare Git cache"]
        B1 --> B2
        B2 --> B3
    end
    A3 <-->|"Fetch / conditional push"| R
    B3 <-->|"Fetch / conditional push"| R
    subgraph R["Shared Git repository"]
        C["Source code: refs/heads/main"]
        D["Database A: refs/gitdb-app/project-a"]
        E["Database B: refs/gitdb-app/project-b"]
    end
```

The diagram shows the native Git backend. Each database is addressed by a
Git ref; its commits contain a manifest, mutation journal and optional
snapshots or structured checkpoints. GitDB manages its own bare cache,
independent of any application code checkout. It fetches the selected database
refs and reuses objects it already has. SQL queries execute against locally
materialized state, not against GitHub on every query.

Git refs establish publication boundaries. In remote-authoritative mode,
each open database reads a verified, pinned commit; an explicit refresh
installs a newer revision, and an exact-base lease prevents a stale writer
from silently overwriting another writer's changes. Atomic group publication
extends that mechanism to multiple database refs on supported transports.

## Why GitDB?

| Capability | What it enables |
| --- | --- |
| **Git-native persistence** | Content-addressed storage, incremental object transfer and inspectable, versioned database history. |
| **Embedded relational execution** | Typed TypeScript tables, SQL queries, joins, aggregates, transactions and rebuildable equality indexes. |
| **Local-first operation** | Durable local commits without network access after bootstrap; publish pending commits in batches when connectivity returns. |
| **Revision-aware concurrency** | Remote-confirmed writes against the exact revision read by a transaction; explicit conflicts, refresh and re-evaluation. |
| **Multiple databases per repository** | Separate project, product or workflow databases; selective fetch, ref discovery and batched SQL-journal opens. |
| **Atomic cross-database operations** | Publish related changes to multiple refs in one leased atomic push on supported transports. |
| **Recoverable publication** | Persistent records of uncertain publication attempts allow recovery by candidate identity after a process restart, rather than replaying transaction callbacks. |
| **Portable mutation journals** | Opt-in structured records of resolved row and schema changes, verified checkpoints and independent Python readback. |
| **Flexible storage** | Native Git for Node.js; GitHub REST and local filesystem adapters, including encrypted modes on supported stores. |

## Where GitDB fits

- **Agentic engineering and software factories:** persistent workflow state,
  task ownership, handoffs and stage transitions next to the code they govern.
- **Developer infrastructure:** project metadata, tool state, versioned
  configuration and operational records.
- **Distributed project applications:** independent databases within a monorepo,
  with conditional coordination or atomic publication when necessary.
- **Offline-capable tools:** local transactions that synchronize when the
  network becomes available.
- **Browser extensions and static apps:** GitHub-backed persistence without a
  dedicated backend database service.

GitDB is most useful when Git is already part of the environment and
transaction volumes are moderate. Read the [operating boundaries](#operating-boundaries)
before choosing it for a workload.

## Install

GitDB is ESM-only. This repository builds the `@teabone113/gitdb` package.
Build and install the local tarball:

```bash
git clone https://github.com/teabone113/gitdb.git
cd gitdb
corepack pnpm install --frozen-lockfile
corepack pnpm build
npm pack
# In your application, install the tarball printed by npm pack:
npm install /path/to/gitdb/teabone113-gitdb-0.1.0.tgz zod
```

The native backend requires Node.js, an installed `git` executable and
access to a Git remote (or a local bare repository). Use Git credential helpers
or SSH configuration for authentication; do not embed tokens in remote URLs.

## Quick start: native Git

Create an independent database ref in an existing writable repository, define
a typed table, and commit and query some data.

```ts
import { defineTable, GitDb, NativeGitPlaintextStore } from "@teabone113/gitdb"
import { z } from "zod"

const Task = defineTable({
  name: "tasks",
  row: z.object({ id: z.string(), title: z.string(), status: z.string() }),
  columns: { id: "STRING", title: "STRING", status: "STRING" },
  primaryKey: "id",
  indexes: [{ name: "tasks_status_idx", columns: ["status"] }],
})

const store = new NativeGitPlaintextStore({
  remote: "https://github.com/your-org/your-repo.git",
  ref: "refs/gitdb-app/projects/demo",
  cacheDir: ".gitdb/cache.git",
  publication: "remoteAuthoritative",
})

const db = await GitDb.open({
  store,
  initialize: "ifMissing",
  syncSchema: true,
  tables: [Task],
})

const tasks = db.table(Task)
await tasks.upsert({ id: "t1", title: "Implement feature", status: "ready" })

await db.transaction(async (tx) => {
  await tx.execute("UPDATE tasks SET status = 'claimed' WHERE id = 't1'")
})

console.log(await tasks.select({ status: "claimed" }))
console.log(await db.query("SELECT status, COUNT(*) AS total FROM tasks GROUP BY status"))
console.log(db.getRevision())
```

This example publishes to a custom database ref, not to the source-code
branch. The transaction resolves only after remote confirmation. A competing
writer can cause a revision conflict; see the
[conflict handling contract](docs/API.md#remote-authoritative-reads-at-a-pinned-revision-opt-in-phase-3)
for refresh, re-evaluation and explicit retry. Use `GitDb.create` or
`GitDb.openExisting` when the application needs strict existence semantics.

## Choose a publication model

The native backend offers three distinct acknowledgement and ownership models.

| Mode | Write acknowledgement | Coordination model |
| --- | --- | --- |
| [`sync`](docs/API.md#native-git-store-node-only) (default) | Synchronous remote publication | One active writer per database ref |
| [`localFirst`](docs/API.md#local-first-transactions-opt-in) | Durable cache-local commit; remote publication is separate | One logical owner per database ref |
| [`remoteAuthoritative`](docs/API.md#remote-authoritative-reads-at-a-pinned-revision-opt-in-phase-3) | Conditional remote publication against the exact pinned revision | Multiple independent writers, with conflicts handled explicitly |

### Local-first: commit now, publish later

Set `publication: "localFirst"` on a native store. After bootstrap, writes
require no network calls. Use `await store.flush()` to publish pending
commits together, or configure automatic synchronization.

An acknowledged local write is not yet a remotely confirmed write. Pending
local commits must be retained in the persistent cache; that cache is not
disposable. Ownership handover requires the old owner to finish publication
and stop writing before the new owner takes over.

### Remote-authoritative: coordinate against a verified revision

With `publication: "remoteAuthoritative"`, validating opens fetch and verify
the remote revision by default. Queries on an open handle use its pinned local
view; a later remote commit does not automatically change that view.

```ts
await db.refresh()        // Validate and install the current remote state
console.log(db.getRevision())
```

Refresh reuses cached Git objects and applies only new journal entries when
safe. If validation or reconstruction fails, the old coherent view remains
installed. A cached open (`freshness: "cached"`) uses the last confirmed
revision with no network operations.

The application controls read freshness. Conditional writes protect against
stale-base publication even when the remote changes after a refresh.
Transaction callbacks are not automatically replayed after conflicts.
Unknown publication outcomes use durable recovery records; resolve them
before attempting a new transaction.

## Multiple databases, one repository

A repository can hold separate histories for independent projects or
subsystems. For example:

```text
refs/heads/main                  source code
refs/gitdb-app/projects/backend  backend workflow state
refs/gitdb-app/projects/frontend frontend workflow state
refs/gitdb-app/projects/infra    infrastructure workflow state
```

These refs are not merged into the source-code branch as part of normal
database publication. GitDB can discover database refs by namespace and open
selected SQL-journal databases using a shared cache and bounded batched fetches.

```ts
import { discoverNativeGitRefs, openNativeGitDatabases } from "@teabone113/gitdb"

const remote = "https://github.com/your-org/your-repo.git"
const listing = await discoverNativeGitRefs({
  remote,
  prefix: "refs/gitdb-app/projects/",
})

const { entries } = await openNativeGitDatabases({
  remote,
  cacheDir: ".gitdb/cache.git",
  refs: listing.refs.slice(0, 100).map(entry => entry.ref),
  publication: "remoteAuthoritative",
})

for (const entry of entries) {
  if (entry.status === "opened") console.log(entry.db.getRevision())
}
```

Each opened database has its own verified revision. Batch open does not create
a globally consistent cross-ref read snapshot.

### Atomic cross-database transactions

For coordination across databases, `transactAcross` stages the declared
participants and publishes their updates together. Suppose `backendDb` and
`frontendDb` are existing remote-authoritative handles with a `tasks` table:

```ts
import { transactAcross } from "@teabone113/gitdb"

await transactAcross({ backend: backendDb, frontend: frontendDb }, async tx => {
  await tx.backend.execute("UPDATE tasks SET status = 'ready' WHERE id = 'api'")
  await tx.frontend.execute("UPDATE tasks SET status = 'ready' WHERE id = 'ui'")
})
```

Participants must share one remote repository and one cache, with distinct
database refs. GitDB uses a leased atomic push and never falls back to
sequential publication. Supported transports are certified local bare reftable
repositories and explicitly opted-in, controlled custom ref namespaces on
direct GitHub HTTPS. For GitHub, configure the same
`githubAtomicRefPrefix: "refs/gitdb-app/"` on every participating store and
read the [provider contract](docs/multi-ref/GITHUB-GROUPS.md) first. Unsupported
configurations fail closed.

Conditional deletion, archive and restore are also available on supported
transports. See the [multi-ref guide](docs/multi-ref/README.md).

## Portable structured journals (preview)

The default SQL-text journal records statements that are replayed by the
SQL engine. The opt-in structured journal instead records their resolved
effects — ordered row changes, schema changes and typed values. For example,
an update records the resulting row changes rather than requiring every reader
to re-execute the original SQL predicate.

Enable it on a **new** native plaintext database by setting
`journal: "structured"` in `NativeGitPlaintextStore`. Application code still
uses the same SQL and typed table API for supported operations.

- Replay applies structured changes directly, without parsing historical row
  mutation SQL.
- Checkpoints carry typed state and verified digests.
- A standalone Python reader reconstructs logical state and verifies the
  digest independently of the TypeScript SQL engine.
- Explicit SQL-to-structured and structured-to-SQL migrations create new refs
  without modifying the source. Migration preserves verified logical state;
  the original transaction history stays in the source ref.

Structured journals use manifest version 3, remain plaintext-only and
currently have a narrower supported SQL/schema subset. Batched database opens
and compaction are not supported in this mode. There is no implicit or in-place
conversion of existing SQL-journal databases.

[API and format selection](docs/API.md#structured-mutation-journals-opt-in-preview) ·
[Format specification](docs/structured-journal/SPEC.md) ·
[Python reader](docs/structured-journal/READER.md) ·
[Migration](docs/structured-journal/MIGRATION.md)

## Performance

GitDB has been benchmarked on both local bare remotes and live GitHub
repositories. Representative measured medians:

| Workload | Comparison / result | Evidence |
| --- | --- | --- |
| Single local-first structured update, 100 rows, no checkpoint | **94 ms**, zero network calls | [Structured verification](docs/structured-journal/VERIFICATION.md) |
| Ten local-first writes, manual flush to GitHub | **3.29 s** versus 37.94 s synchronous publication | [Local-first](docs/local-first/README.md#results-live-github) |
| Warm open, 100k rows and 1,000 segments, journal-only replay | **682 ms** versus 6.62 s SQL journal (9.7× faster) | [Structured verification](docs/structured-journal/VERIFICATION.md) |
| Isolated replay, 100 rows and 1,000 segments | **7.2 ms** versus 101.3 ms SQL journal (14× faster) | [Structured verification](docs/structured-journal/VERIFICATION.md) |
| 100 updates per transaction, 100-row database, no checkpoint | **129 ms** versus 713 ms SQL journal (5.5× faster) | [Structured verification](docs/structured-journal/VERIFICATION.md) |
| Live discovery of 10,000 synthetic GitHub refs | **1.05 s**; validated batch open of 100 refs in 6.81 s | [Live scale benchmark](https://github.com/teabone113/gitdb/issues/50#issuecomment-7275661981) |
| Atomic publication to 10 existing GitHub refs | **5.51 s** versus 23.94 s sequentially (4.34× faster) | [Live group benchmark](docs/multi-ref/LIVE-GITHUB-BENCH.md) |
| Native Git versus GitHub REST, matched small fixture | **0.93 s** versus 1.72 s warm open; **3.95 s** versus 6.19 s confirmed write | [Live comparison](docs/compare/README.md) |

These are different benchmark configurations, not a combined workload.
Local acknowledgement is distinct from remote confirmation. Structured
benchmarks used local remotes and a direct Git executable for the 100-row
write figures. Structured replay was measured against SQL-text replay with
matched logical state and no checkpoints; results should not be interpreted
as a comparison with an already restored snapshot. The live 10-ref group
medians are from three samples.

Structured journals trade larger uncompressed journal records for faster
replay. The default every-mutation checkpoint policy increased median
single-update latency by 29.6% at 10k rows in the matched verification run.
Git pack sizes and production workload throughput vary. See the
[benchmark guide](docs/BENCHMARKS.md) and
[verification report](docs/structured-journal/VERIFICATION.md) for raw samples,
fixtures, limitations and reproduction commands.

## Other storage backends

The same application API is available with different storage adapters.

| Environment | Store | Notes |
| --- | --- | --- |
| Node.js | `NativeGitPlaintextStore` | Native Git; SQL or structured journals |
| Node.js | `GitHubPlaintextStore`, `GitHubEncryptedStore` | Octokit-backed GitHub REST; SQL journals |
| Browser / extension | `GitHubFetchPlaintextStore`, `GitHubFetchEncryptedStore` | Fetch and Web Crypto; SQL journals |
| Node.js | `LocalPlaintextStore`, `LocalEncryptedStore` | Local filesystem; SQL journals |

Native publication and recovery guarantees are mode-specific; they do not
automatically extend to the other adapters.

### Browser and extension quick start

Use the browser-safe package export when the app has no server:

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
    repo: "my-extension-db",
    token: userProvidedGithubToken,
  }),
  syncSchema: true,
  tables: [Todo],
})

const todos = db.table(Todo)
await todos.upsert({ done: false, id: "t1", title: "Ship extension sync" })
const openTodos = await todos.select({ done: false })
```

Encrypted serverless mode:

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

For extensions, include GitHub API host permissions and use a user-scoped token
or OAuth flow with repository contents access. Do not hard-code a broad personal
token into a published extension.

### Local development and CLI

```ts
import { GitDb, LocalPlaintextStore } from "@teabone113/gitdb"

const db = await GitDb.open({
  store: new LocalPlaintextStore({ root: ".gitdb" }),
})
```

The Node package includes the `gitdb` CLI:

```bash
gitdb keygen
GITDB_ENCRYPTION=off GITDB_ROOT=.gitdb gitdb check
GITDB_ENCRYPTION=off GITDB_ROOT=.gitdb gitdb query "CREATE TABLE todos (id STRING, title STRING)"
```

See the [API reference](docs/API.md) for encrypted local storage and
Node GitHub configuration.

## Operating boundaries

GitDB is designed for moderate-rate, versioned application state — not
high-throughput OLTP, low-latency remote multi-writer workloads, large
analytical databases or secret management.

- **Memory and SQL:** tables and indexes are materialized in memory. SQL is a
  supported subset, not a general-purpose SQL server. Structured mode has
  additional restrictions; unsupported writes fail rather than inventing
  replay semantics.
- **Freshness and contention:** an open handle can be stale until refreshed.
  Conflicts and uncertain publication attempts are explicit application
  responsibilities. Independent refs help isolate logical contention but
  do not create independent repository-level rate budgets.
- **GitHub capacity:** GitHub's [repository guidance](https://docs.github.com/en/repositories/creating-and-managing-repositories/repository-limits)
  recommends at most six pushes per minute per repository, not a published
  hard cutoff. Database and code pushes share that budget. REST adapters have
  separate [API limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api).
  Batch publication where appropriate and account for history growth, object
  sizes, journal directory width and ref advertisements. See [#55](https://github.com/teabone113/gitdb/issues/55).
- **Durability:** local-first acknowledgement does not protect against loss
  of unpublished cache contents. Keep that cache on persistent storage and
  respect the single-owner contract.
- **Security:** native Git storage is plaintext. Git history retains old
  versions and deletion of a ref is not proof of data erasure. Encrypted
  adapters are available, but repository access and key management remain
  application responsibilities. Do not expose data through an overly broad
  client-side GitHub token.
- **Atomic groups:** only supported transports and configurations qualify;
  cross-repository transactions are not supported. Structured group tests
  cover local and simulated GitHub transports; live Phase 4 group benchmarks
  used SQL journals.

## Storage layout

SQL-journal plaintext storage uses reviewable JSON:

```text
gitdb/v1/
  manifest.json
  log/
    00000000000000000001.json
    00000000000000000002.json
  snapshot.json              # optional
  todos/
    schema.json
    pages.json
    pages/
      000000.json
    indexes.json
```

Only manifest-listed journal segments become committed database state.
Encrypted SQL-journal stores use opaque `manifest.enc` and `log/*.enc`
files. Structured journals use a separate versioned layout documented in
the [format specification](docs/structured-journal/SPEC.md).

## Examples and development

- [Plaintext API example](examples/api-plaintext)
- [Encrypted API example](examples/api-encrypted)
- [Switching between REST and native Git backends](examples/backend-switching/README.md)
  (one active writer per database ref)

```bash
corepack pnpm check
corepack pnpm test
corepack pnpm build
corepack pnpm benchmark
corepack pnpm benchmark:evaluate
corepack pnpm pack:dry-run
corepack pnpm publish:dry-run
```

`corepack pnpm example` runs the configured GitHub-backed examples. They
create real commits; set `GITDB_GITHUB_OWNER`, `GITDB_GITHUB_TOKEN` and
`GITDB_KEY` first and use a separate test repository
(`GITDB_GITHUB_REPO` defaults to `gitdb-example-db`). See the
[release handoff](docs/RELEASE.md) before running credential-gated live
benchmarks or publishing.

The Phase 5 verification recorded 1,413 passing regression tests across 82
test files and 55 independent Python reader tests. See the
[verification matrix](docs/structured-journal/VERIFICATION.md) for the exact
tested revisions, modes and known limitations.

## Documentation

- [API reference](docs/API.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Native Git and REST comparison](docs/compare/README.md)
- [Local-first operation](docs/local-first/README.md)
- [Revision-aware transactions](docs/revision-aware/README.md)
- [Multi-ref database operations](docs/multi-ref/README.md)
- [GitHub atomic group contract](docs/multi-ref/GITHUB-GROUPS.md)
- [Structured journal specification](docs/structured-journal/SPEC.md)
- [Benchmarks](docs/BENCHMARKS.md)
- [Migration](docs/MIGRATION.md)
- [Release handoff](docs/RELEASE.md)
- [Release notes](docs/RELEASE_NOTES.md)

## License

MIT
