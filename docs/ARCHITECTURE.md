# GitDB Architecture

GitDB runs tables, SQL, and transactions in the application's runtime. The
native backend persists state through the Git executable, a local bare cache,
and a Git remote. Browser clients and the Octokit adapter can use GitHub's REST
API to reach the same SQL-journal plaintext layout. Local filesystem stores
are also available.

## Runtime Layers

1. **App API**
   - `GitDb.open`
   - `openGitDb`
   - `defineTable`
   - `insert`, `insertMany`, `upsertMany`, `select`, `first`, `deleteWhere`
   - raw SQL through `execute` and `query`

2. **Client runtime**
   - Local SQL execution after open/replay
   - Serialized mutation queue
   - Isolated transaction copies
   - Rebuildable equality indexes

3. **Store contract**
   - Manifest read/write
   - Mutation append/replay
   - Additive batch commit boundary
   - Optional local snapshots, locks, compaction, and tree commits

4. **Database storage**
   - Plaintext manifest/log files for reviewable repositories
   - Encrypted manifest/log files for opaque repositories
   - Git commits as durable history

## Commit Boundary

The manifest is the committed boundary. A mutation becomes database state only
when the manifest references its segment. Unreferenced files may exist after a
crash or failed commit, but they are not replayed.

The GitHub REST stores create a tree containing the new log segments and
manifest, create a commit, and update the branch ref with `force: false`.
If the branch moved, the REST adapter retries from the latest ref.

```text
read ref -> read base commit -> create tree -> create commit -> update ref
```

The native store builds a candidate on the exact base commit while preserving
unrelated paths. The acknowledgement boundary depends on the publication mode.

- **Synchronous.** Build the candidate and publish with an exact Git lease.
  The cache retains objects for subsequent fetches.
- **Local-first.** Commit and advance a cache-local ref. Flush or automatic
  synchronization publishes multiple pending commits together. A local
  acknowledgement leaves remote confirmation outstanding.
- **Remote-authoritative.** Read one pinned commit. Stage SQL, indexes, and
  any due snapshot before publication. Record the candidate in the cache,
  push with an exact lease, and then install the acknowledged state. A stale
  base yields a typed conflict. An uncertain outcome keeps the durable
  attempt available for resolution.

Each database can live on a branch or a full custom ref. Discovery lists a
namespace, and selective batch open fetches only requested SQL-journal refs. A
`transactAcross` group stages candidates together and uses one atomic push
with a lease for each ref. Supported transports are certified local bare
reftable repositories and HTTPS GitHub with the
[custom-ref opt-in](multi-ref/GITHUB-GROUPS.md), which also performs a
verification read. Conditional delete, archive, and restore use the same
group boundary.

## Browser Store

The browser entrypoint avoids Node-only imports. It uses:

- `fetch` for GitHub REST calls
- GitHub contents API for reads
- GitHub Git Database API for tree commits
- Web Crypto AES-GCM for encrypted mode

This lets extension service workers, static apps, and other serverless clients
use GitHub as the backing database. The client still needs a user-scoped GitHub
token or OAuth flow with repository contents access.

## Recovery

The store reconstructs the in-memory state on open.

1. Read the manifest from the configured store.
2. For SQL journals, restore a visible snapshot at the manifest sequence
   when available. Otherwise replay the listed journal segments.
3. For structured journals, verify any checkpoint and apply the following
   envelopes in order using their recorded row and schema effects.
4. Rebuild equality indexes from the recovered rows.

Revision-aware refresh builds the new state beside the current one and
installs it after validation. If a single-ref or group publication is
uncertain, the durable cache record pins the attempt across process restarts.
Recovery checks remote history before settling and can explicitly retry the
same candidate and leases where allowed.

## Guarantee Matrix

| Area | What GitDB guarantees | What it does not claim |
| --- | --- | --- |
| GitHub storage | Manifest and log files are committed into a repository through Git history. | Low-latency server database behavior |
| Transactions | A successful transaction advances the committed manifest. Supported native group publication advances an explicit ref set atomically. | Atomic commit across separate repositories or arbitrary Git transports |
| Concurrency | Per-handle serialization. Remote-authoritative writes detect stale revisions and let the caller refresh and re-evaluate. | Automatic reconciliation of competing edits |
| Durability | Manifest-listed journal replay, verified checkpoints, persistent cache records for interrupted publication, and opt-in external attempt records for fresh-cache observation of single-ref remote-authoritative writes. | Recovery or retry of unpushed work whose candidate objects were lost with its cache |
| Indexes | Equality indexes rebuild from committed rows and accelerate safe equality lookups. | Full SQL optimizer or range indexes |
| Compaction | Local plaintext compaction writes checkpoint first, manifest second, deletes old logs last. | Browser or encrypted compaction |

## Plaintext Layout

```text
gitdb/v1/
  manifest.json
  log/
    00000000000000000001.json
```

Node plaintext stores may also write visible review snapshots:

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

`indexes.json` is derived data. It is useful for inspection and future tooling,
but the runtime does not trust it over committed rows.

## Encrypted Layout

```text
gitdb/v1/
  manifest.enc
  log/
    00000000000000000001.enc
```

Node encrypted stores use the Node crypto implementation. Browser encrypted
stores use Web Crypto while preserving the same packed AES-GCM payload shape.

## Compaction

`GitDbEngine.compact()` currently targets local plaintext stores:

1. Write a visible page snapshot at the current manifest sequence.
2. Advance the manifest to an empty `logSegments` list.
3. Delete obsolete mutation segment files.

Crash behavior:

- Before checkpoint: old manifest and old logs remain usable.
- After checkpoint before manifest: old manifest can still reopen safely.
- After manifest before deletion: new manifest reopens from the checkpoint while
  old logs are harmless.

## Limits

GitDB is a good fit when slow GitHub writes are acceptable and a repository is
the desired durable record. It is not a replacement for Postgres, SQLite, or a
hosted transactional database when latency, throughput, large query planning, or
multi-writer coordination matters.
