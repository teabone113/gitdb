# GitDB

English | [한국어](docs/README.ko.md)

GitDB is an embedded relational database backed by Git. Use typed tables, SQL,
transactions, and equality indexes in your application. The database lives in
Git commits containing a manifest, a replayable journal, and optional
snapshots. GitDB runs inside your application or service and needs no separate
database server.

```text
Node app or service -> GitDB -> native Git + persistent cache -> Git remote
Browser or extension -> GitDB -> GitHub REST API -> GitHub repository
```

This standalone repository builds the `@teabone113/gitdb` package directly
from its own runtime.

## Why GitDB

Use GitDB when you want:

- A Git repository for application data, with database refs per project,
  workflow, or tenant
- No backend database server for an extension, static app, demo, agent, or tool
- A small RDB-like API over GitHub storage: tables, SQL, transactions, indexes
- Plaintext mode where repository files can be inspected and reviewed
- Encrypted mode where manifest and mutation logs are opaque in GitHub
- Durable history that is just Git history

Do not use GitDB for high-throughput OLTP, low-latency multi-writer workloads,
large analytics, secret management, or data that should not be reachable by a
client-side GitHub token.

## Current Surface

| Area | Current behavior |
| --- | --- |
| Serverless package export | `@teabone113/gitdb/browser` with fetch-based GitHub stores and Web Crypto |
| Node entrypoint | `@teabone113/gitdb` with native Git, local filesystem and Octokit-backed GitHub stores, plus the CLI |
| App API | `GitDb.open`, `openGitDb`, `defineTable`, typed table handles |
| Table API | `insert`, `insertMany`, `upsert`, `upsertMany`, `select`, `first`, `deleteWhere` |
| SQL engine | `CREATE TABLE`, `INSERT`, `DELETE`, `SELECT`, joins, grouping, ordering, aggregates |
| GitHub REST storage | Plaintext and encrypted manifest and journal stores using non-force ref updates |
| Native Git storage | Plaintext databases on branches or custom refs, with a persistent bare cache |
| Local storage | Plaintext/encrypted stores for Node development and CLI use |
| Durability | Manifest-gated replay, pinned revisions, and mode-specific publication recovery |
| Concurrency | Serialized writes per handle, exact-revision conflict handling in remote-authoritative mode, and atomic groups on supported transports |
| CLI | `gitdb keygen`, `gitdb query`, `gitdb check` |

## Install

Build a tarball from this repository, then install it into your application.

```bash
git clone https://github.com/teabone113/gitdb.git
cd gitdb
corepack pnpm install --frozen-lockfile
corepack pnpm build
npm pack
# In your app, point npm at the tarball printed by npm pack.
npm install /path/to/gitdb/teabone113-gitdb-0.1.0.tgz
```

## Native Git Quick Start

The native Git backend runs in Node.js and requires an installed `git`
executable. It uses your Git credentials and a persistent bare cache.
You can point it at a local bare repository or
a Git remote. This example opens an existing database or conditionally
initializes one on `main`.

```ts
import { GitDb, NativeGitPlaintextStore } from "@teabone113/gitdb"

const store = new NativeGitPlaintextStore({
  branch: "main",
  cacheDir: ".gitdb/app-cache.git",
  publication: "remoteAuthoritative",
  remote: "https://github.com/your-github-user/my-app-db.git",
})
const db = await GitDb.open({ store, initialize: "ifMissing" })
console.log(db.getRevision())
```

| Publication mode | When to use it |
| --- | --- |
| [`sync`](docs/API.md#native-git-store-node-only) (default) | Use a Git object cache and synchronous publication with one active writer per database ref. |
| [`localFirst`](docs/API.md#local-first-transactions-opt-in) | Commit offline to a persistent cache after bootstrap. Publish pending commits in batches with `flush()` or automatic synchronization. Use one logical owner per ref. |
| [`remoteAuthoritative`](docs/API.md#remote-authoritative-reads-at-a-pinned-revision-opt-in-phase-3) | Pin reads to a verified commit and make remote-confirmed writes against that exact revision. On conflict, refresh and re-evaluate before retrying. |

### What the native backend adds

- **Fewer network calls.** Git fetch reuses the cached objects. After bootstrap,
  local-first writes run without network calls. A remote-authoritative
  `freshness: "cached"` open uses the last confirmed revision without fetching.
- **Safer concurrent publication.** Typed conflicts identify stale revisions.
  A validating refresh stages the next revision before installing it and can
  replay just the new journal entries when the installed state supports it.
  Pending single-ref and group attempts survive a process restart in the same
  cache, so recovery can verify a lost acknowledgement or explicitly retry the
  recorded candidates. Due snapshots ship with remote-authoritative writes.
- **Many databases per repository.** Address a database by its branch or full
  custom ref. Discover a namespace and batch-open selected SQL-journal
  databases through one cache. With remote-authoritative stores, use
  `GitDb.create` or `GitDb.openExisting` when existence matters.
  `transactAcross` publishes related changes with one leased atomic push.
  Conditional delete, archive, and restore use the same publication path on
  supported transports. [GitHub groups require an opt-in custom namespace](docs/multi-ref/GITHUB-GROUPS.md).
- **Faster, portable replay.** The opt-in structured journal preview records the
  effects of each transaction. It supports verified checkpoints, an
  independent Python reader, and explicit migration between supported SQL and
  structured databases into a new ref. [Structured journal guide](docs/API.md#structured-mutation-journals-opt-in-preview).

## Serverless Quick Start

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

## Repository Layout

Plaintext mode writes reviewable JSON:

```text
gitdb/v1/
  manifest.json
  log/
    00000000000000000001.json
    00000000000000000002.json
```

Node plaintext stores can also write page snapshots:

```text
gitdb/v1/
  snapshot.json
  todos/
    schema.json
    pages.json
    pages/
      000000.json
    indexes.json
```

Encrypted mode writes opaque files:

```text
gitdb/v1/
  manifest.enc
  log/
    00000000000000000001.enc
```

The manifest is the committed boundary. Only manifest-listed log segments are
replayed, so orphan files do not become database state.

## Node And CLI

The root package export also includes Node-only local stores and CLI helpers:

```ts
import { GitDb, LocalPlaintextStore } from "@teabone113/gitdb"

const db = await GitDb.open({
  store: new LocalPlaintextStore({ root: ".gitdb" }),
})
```

Generate an encryption key:

```bash
gitdb keygen
```

Check a configured store:

```bash
GITDB_ENCRYPTION=off GITDB_ROOT=.gitdb gitdb check
```

Execute one SQL statement:

```bash
GITDB_ENCRYPTION=off GITDB_ROOT=.gitdb \
  gitdb query "CREATE TABLE todos (id STRING, title STRING)"
```

GitHub-backed stores use the same environment shape as the examples:

```env
GITDB_GITHUB_OWNER=your-github-user
GITDB_GITHUB_REPO=my-project-db
GITDB_GITHUB_BRANCH=main
GITDB_GITHUB_PREFIX=gitdb/v1
GITDB_GITHUB_TOKEN=github_token_with_contents_write_access
```

## Examples

Two live GitHub-backed examples configure the browser-compatible GitHub store
adapter, then use only the GitDB table API so the same shape applies to
extensions and static apps:

- `examples/api-plaintext`
- `examples/api-encrypted`

Run them against a separate database repository:

```bash
corepack pnpm example
```

Set `GITDB_GITHUB_OWNER`, `GITDB_GITHUB_TOKEN`, and `GITDB_KEY` first.
`GITDB_GITHUB_REPO` defaults to `gitdb-example-db`. The examples create the repo
when it is missing, write real Git commits, then read the data back from GitHub.

`examples/backend-switching` is a Node-only example that opens one database ref
with `GitHubPlaintextStore`, then `NativeGitPlaintextStore`, then
`GitHubPlaintextStore` again. Only the store passed to `GitDb.open` changes. It
supports one active writer per database ref, so the backends take turns. See
[its README](examples/backend-switching/README.md) for configuration.

## Benchmarks

- **GitHub REST to native Git.** On the matched small fixture, median warm
  reopen fell from **1.72 s to 0.93 s** and a single remote-confirmed write
  from **6.19 s to 3.95 s**. [Live comparison](docs/compare/README.md).
- **Local-first.** A single write acknowledged in about **154 ms** with zero
  network calls using the direct Git executable. A burst of ten reached
  GitHub in **3.29 s** with manual flush, versus **37.94 s** with synchronous
  publication. [Local-first benchmark](docs/local-first/README.md#results-live-github).
- **Many refs.** With **10,000** synthetic refs on GitHub, median discovery
  took **1.05 s** and a warm validated batch of 100 took **6.81 s**. The
  sequential control took **121 s** in one sample. [Live scale benchmark](https://github.com/teabone113/gitdb/issues/50#issuecomment-7275661981).
- **Atomic groups.** Publishing to 10 existing GitHub refs took **5.51 s**
  in one group versus **23.94 s** sequentially, using one push and one
  read-back. The medians are from three samples. [Live group benchmark](docs/multi-ref/LIVE-GITHUB-BENCH.md).
- **Structured journal.** On the local fixture with 100 rows and 1,000
  segments, engine replay was **5.23× faster** and the complete warm open
  was **1.52× faster**. [Structured journal verification](docs/structured-journal/VERIFICATION.md#performance-targets).

Local acknowledgement and remote confirmation are separate milestones.
See the [benchmark guide](docs/BENCHMARKS.md) for fixtures, tradeoffs, and
reproduction commands.

```bash
corepack pnpm benchmark
GITDB_BENCH_ROWS=250 corepack pnpm benchmark:compare
GITDB_BENCH_ROWS=250 GITDB_BENCH_GITHUB_ROWS=25 corepack pnpm benchmark:compare:github
```

Benchmarks show operation timings for local and live GitHub stores: insert,
filtered select, join, and filtered delete over real rows. The GitHub profile
writes plaintext and encrypted data to an actual repository, so those rows
include API latency and Git commit time.

## Documentation

- [API](docs/API.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Benchmarks](docs/BENCHMARKS.md)
- [Native Git multi-ref guide](docs/multi-ref/README.md)
- [Migration](docs/MIGRATION.md)
- [Release Handoff](docs/RELEASE.md)
- [Release Notes](docs/RELEASE_NOTES.md)

## Commands

```bash
corepack pnpm check
corepack pnpm test
corepack pnpm build
corepack pnpm benchmark
corepack pnpm benchmark:evaluate
corepack pnpm pack:dry-run
corepack pnpm publish:dry-run
corepack pnpm example
```

## License

MIT
