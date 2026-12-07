import { dirname } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { GitDbStorageError } from "../src/errors.js"
import {
  GitDb,
  GitDbDatabaseLayoutError,
  GitDbJournalFormatError,
  GitDbPublicationPendingError,
  GitDbPublicationUncertainError,
  GitDbRevisionConflictError,
  GitDbRevisionWriteUnavailableError,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { writeCandidateCommit } from "../src/native-git/native-git-publication.js"
import {
  assertFaithfulDatabaseEquivalence,
  createDatabase,
  disposeDatabase,
  execOn,
  faithfulSnapshotFromDatabase,
} from "../src/sql/database.js"
import type { SnapshotPolicy } from "../src/sql/snapshot-policy.js"
import { parsePlaintextManifest } from "../src/storage/plaintext-codec.js"
import { COMPACTED_SQL_MANIFEST_VERSION, type GitDbManifest } from "../src/types.js"
import { type BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { CONSTRAINT_CASES } from "./sql-constraint-cases.js"
import { gitControl } from "./support/git-control.js"
import { PublicationModeLab } from "./support/publication-modes.js"

const PREFIX = "gitdb/v1"
const NO_SNAPSHOT: SnapshotPolicy = { mode: "interval", mutations: 1_000_000 }

async function treePaths(remote: BareGitHubRemote, rev?: string): Promise<string[]> {
  const target = rev ?? (await remote.head())
  const raw = (
    await runGit(["--git-dir", remote.gitDir, "ls-tree", "-r", "--name-only", target])
  ).stdout.toString("utf8")
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

async function revCount(remote: BareGitHubRemote): Promise<number> {
  const raw = (
    await runGit(["--git-dir", remote.gitDir, "rev-list", "--count", remote.ref])
  ).stdout.toString("utf8")
  return Number.parseInt(raw.trim(), 10)
}

async function parentOf(remote: BareGitHubRemote, rev: string): Promise<string> {
  return (await runGit(["--git-dir", remote.gitDir, "rev-parse", `${rev}^`])).stdout
    .toString("utf8")
    .trim()
}

async function manifestAt(remote: BareGitHubRemote): Promise<GitDbManifest> {
  const raw = await remote.fileAt(`${PREFIX}/manifest.json`)
  expect(raw).not.toBeNull()
  return JSON.parse(raw as string) as GitDbManifest
}

async function commitTreeMutation(
  remote: BareGitHubRemote,
  options: {
    readonly entries?: readonly { readonly path: string; readonly content: string }[]
    readonly removals?: readonly string[]
    readonly message: string
  },
): Promise<string> {
  const base = await remote.head()
  const git = (
    args: readonly string[],
    options?: { readonly env?: NodeJS.ProcessEnv; readonly input?: string },
  ) => runGitAllowFailure(["--git-dir", remote.gitDir, ...args], options)
  const commit = await writeCandidateCommit(git, {
    base,
    entries: options.entries ?? [],
    env: {
      GIT_AUTHOR_DATE: "2026-12-07T00:00:00Z",
      GIT_AUTHOR_EMAIL: "test@gitdb.local",
      GIT_AUTHOR_NAME: "GitDB Test",
      GIT_COMMITTER_DATE: "2026-12-07T00:00:00Z",
      GIT_COMMITTER_EMAIL: "test@gitdb.local",
      GIT_COMMITTER_NAME: "GitDB Test",
    },
    message: options.message,
    ...(options.removals === undefined ? {} : { removals: options.removals }),
  })
  await runGit(["--git-dir", remote.gitDir, "update-ref", remote.ref, commit, base])
  return commit
}

describe("remote-authoritative native Git compaction (#61)", { timeout: 180_000 }, () => {
  const lab = new PublicationModeLab(() => undefined)
  const extra: (() => Promise<void>)[] = []

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    for (const dispose of extra.splice(0)) await dispose()
    await lab.dispose()
  })

  async function openRemote(
    remote: BareGitHubRemote,
    options: {
      readonly cacheDir?: string
      readonly freshness?: "validate" | "cached"
      readonly gitBinary?: string
      readonly initialize?: "never" | "ifMissing"
      readonly snapshotPolicy?: SnapshotPolicy
      readonly journal?: "sql" | "structured"
    } = {},
  ) {
    const cacheDir = options.cacheDir ?? (await lab.cacheDir())
    const store = lab.native({
      cacheDir,
      ...(options.gitBinary === undefined ? {} : { gitBinary: options.gitBinary }),
      ...(options.journal === undefined ? {} : { journal: options.journal }),
      publication: "remoteAuthoritative",
      remote: remote.url,
    })
    const db = await GitDb.open({
      ...(options.freshness === undefined ? {} : { freshness: options.freshness }),
      ...(options.initialize === undefined ? {} : { initialize: options.initialize }),
      snapshotPolicy: options.snapshotPolicy ?? NO_SNAPSHOT,
      store,
    })
    return { cacheDir, db, store }
  }

  it("publishes exactly one descendant commit, writes a faithful checkpoint, empties logSegments, removes obsolete segments and preserves history and unrelated files", async () => {
    const remote = await lab.remote()
    // Seed unrelated files outside the prefix before initialization.
    await remote.commitFiles(
      {
        "README.md": "root readme\n",
        "docs/notes.txt": "nested doc\n",
      },
      "add unrelated files outside prefix",
    )

    const { cacheDir, db } = await openRemote(remote, { initialize: "ifMissing" })
    await db.execute(
      "CREATE TABLE items (id STRING PRIMARY KEY, label STRING DEFAULT 'untitled', qty INT CHECK (qty > 0))",
    )
    await db.execute("INSERT INTO items (id, qty) VALUES ('a', 3)")
    await db.execute("INSERT INTO items (id, label, qty) VALUES ('b', 'beta', 5)")

    // Also add unrelated files inside the prefix (and under log/) alongside the database.
    await remote.commitFiles(
      {
        [`${PREFIX}/notes.txt`]: "prefix note\n",
        [`${PREFIX}/log/keep-note.txt`]: "log note\n",
      },
      "add unrelated files inside prefix",
    )
    await db.refresh()

    const beforeHead = await remote.head()
    const beforeCount = await revCount(remote)
    const beforeManifest = await manifestAt(remote)
    expect(beforeManifest.sequence).toBe(3)
    expect(beforeManifest.logSegments).toHaveLength(3)

    const result = await db.compact()
    expect(result.deletedSegments).toEqual(beforeManifest.logSegments)
    expect(result.manifest.sequence).toBe(3)
    expect(result.manifest.logSegments).toEqual([])

    // Exactly one ordinary descendant commit on the same ref.
    const afterHead = await remote.head()
    expect(afterHead).not.toBe(beforeHead)
    expect(await revCount(remote)).toBe(beforeCount + 1)
    expect(await parentOf(remote, afterHead)).toBe(beforeHead)
    expect(db.getRevision()?.revision).toBe(afterHead)
    expect(db.getRevision()?.sequence).toBe(3)
    expect(db.getRevision()?.materialization).toMatchObject({
      checkpoint: { sequence: 3, trust: "published" },
      kind: "published",
      replayedMutations: 0,
    })

    // Active tree has checkpoint + version 4 manifest + empty logSegments + no obsolete segments.
    const afterManifest = await manifestAt(remote)
    expect(afterManifest.version).toBe(COMPACTED_SQL_MANIFEST_VERSION)
    expect(afterManifest.sequence).toBe(3)
    expect(afterManifest.logSegments).toEqual([])
    const paths = await treePaths(remote, afterHead)
    for (const seg of beforeManifest.logSegments) {
      expect(paths).not.toContain(`${PREFIX}/log/${seg}.json`)
    }
    expect(paths).toContain(`${PREFIX}/snapshot.json`)
    expect(paths).toContain(`${PREFIX}/items/schema.json`)
    expect(paths).toContain(`${PREFIX}/items/pages.json`)

    // Older commit still retains the original segments (append-only history).
    const beforePaths = await treePaths(remote, beforeHead)
    for (const seg of beforeManifest.logSegments) {
      expect(beforePaths).toContain(`${PREFIX}/log/${seg}.json`)
    }

    // Unrelated tree contents (both outside and inside prefix) are byte-identical.
    expect(await remote.fileAt("README.md")).toBe("root readme\n")
    expect(await remote.fileAt("docs/notes.txt")).toBe("nested doc\n")
    expect(await remote.fileAt(`${PREFIX}/notes.txt`)).toBe("prefix note\n")
    expect(await remote.fileAt(`${PREFIX}/log/keep-note.txt`)).toBe("log note\n")

    // Calling compact() again on an already-compacted database is a no-op (0 new commits).
    const noop = await db.compact()
    expect(noop.deletedSegments).toEqual([])
    expect(await remote.head()).toBe(afterHead)
    expect(await revCount(remote)).toBe(beforeCount + 1)

    // Both the existing cache (cached freshness) and a fresh cache reopen cleanly.
    const cached = await openRemote(remote, { cacheDir, freshness: "cached" })
    expect(cached.db.getRevision()?.revision).toBe(afterHead)
    expect(await cached.db.query("SELECT id, label, qty FROM items ORDER BY id")).toEqual([
      { id: "a", label: "untitled", qty: 3 },
      { id: "b", label: "beta", qty: 5 },
    ])
  })

  it("preserves schema, keys, constraints, defaults, identities and indexes across compaction, fresh-cache open, writes and second reopen tail replay", async () => {
    for (const testCase of CONSTRAINT_CASES) {
      const remote = await lab.remote()
      const writer = await openRemote(remote, { initialize: "ifMissing" })
      for (const step of testCase.steps) {
        if (step.rejects !== undefined) {
          await expect(writer.db.execute(step.sql), testCase.name).rejects.toThrow(step.rejects)
        } else if (step.rows !== undefined) {
          expect(await writer.db.query(step.sql), testCase.name).toEqual(step.rows)
        } else {
          await writer.db.execute(step.sql)
        }
      }

      const compacted = await writer.db.compact()
      expect(compacted.manifest.logSegments, testCase.name).toEqual([])
      const compactedSeq = compacted.manifest.sequence

      // Cold open in a completely fresh cache.
      const fresh = await openRemote(remote)
      expect(fresh.db.getRevision()?.materialization, testCase.name).toMatchObject({
        checkpoint: { sequence: compactedSeq, trust: "restored" },
        kind: "full",
        replayedMutations: 0,
        source: "visibleSnapshot",
      })

      let postCompactionWrites = 0
      for (const step of testCase.afterReopen) {
        if (step.rejects !== undefined) {
          await expect(
            fresh.db.execute(step.sql),
            `${testCase.name} (after compact)`,
          ).rejects.toThrow(step.rejects)
        } else if (step.rows !== undefined) {
          expect(await fresh.db.query(step.sql), `${testCase.name} (after compact)`).toEqual(
            step.rows,
          )
        } else {
          await fresh.db.execute(step.sql)
          postCompactionWrites += 1
        }
      }

      // Second cold reopen in another fresh cache: replays only the post-compaction tail.
      const second = await openRemote(remote)
      const secondMat = second.db.getRevision()?.materialization
      expect(secondMat, `${testCase.name} (second reopen)`).toMatchObject({
        checkpoint: { sequence: compactedSeq, trust: "restored" },
        kind: "full",
        replayedMutations: postCompactionWrites,
        source: "visibleSnapshot",
      })
      if (postCompactionWrites > 0) {
        expect(secondMat?.replayed, `${testCase.name} (second reopen)`).toEqual({
          from: compactedSeq + 1,
          through: compactedSeq + postCompactionWrites,
        })
      }

      // Re-verify read assertions and constraint rejections after second reopen.
      for (const step of testCase.afterReopen) {
        if (step.rejects !== undefined) {
          await expect(
            second.db.execute(step.sql),
            `${testCase.name} (second reopen)`,
          ).rejects.toThrow(step.rejects)
        } else if (step.rows !== undefined) {
          expect(await second.db.query(step.sql), `${testCase.name} (second reopen)`).toEqual(
            step.rows,
          )
        }
      }
    }
  })

  it("keeps checkpoint fidelity when a post-compaction write publishes a due visible snapshot, and supports compacting a 0-table database or a handle opened from a legacy snapshot", async () => {
    const remote = await lab.remote()
    // Seed with a legacy visible snapshot (everyMutation) on an uncompacted DB.
    const seeder = await openRemote(remote, {
      initialize: "ifMissing",
      snapshotPolicy: { mode: "everyMutation" },
    })
    await seeder.db.execute(
      "CREATE TABLE items (id STRING PRIMARY KEY, status STRING DEFAULT 'open')",
    )
    await seeder.db.execute("INSERT INTO items (id) VALUES ('1')")

    // Open a handle that restores from the legacy unfaithful visible snapshot (faithful: false),
    // then compact() from it: compact must rebuild the faithful write basis first.
    const compactor = await openRemote(remote)
    expect(compactor.db.getRevision()?.materialization.source).toBe("visibleSnapshot")
    await compactor.db.compact()

    // Write after compaction with a due visible snapshot (everyMutation), then another write without snapshot.
    const snapshotWriter = await openRemote(remote, {
      snapshotPolicy: { mode: "everyMutation" },
    })
    await snapshotWriter.db.execute("INSERT INTO items (id) VALUES ('2')")
    const tailWriter = await openRemote(remote, { snapshotPolicy: NO_SNAPSHOT })
    await tailWriter.db.execute("INSERT INTO items (id) VALUES ('3')")

    // Fresh cold open must restore the faithful checkpoint at seq 3 and replay tail seq 4.
    const verified = await openRemote(remote)
    expect(verified.db.getRevision()?.materialization).toMatchObject({
      checkpoint: { sequence: 3, trust: "restored" },
      kind: "full",
      replayed: { from: 4, through: 4 },
      replayedMutations: 1,
      source: "visibleSnapshot",
    })
    expect(await verified.db.query("SELECT id, status FROM items ORDER BY id")).toEqual([
      { id: "1", status: "open" },
      { id: "2", status: "open" },
      { id: "3", status: "open" },
    ])
    // Primary key constraint still holds!
    await expect(verified.db.execute("INSERT INTO items (id) VALUES ('1')")).rejects.toThrow(
      /primary key/i,
    )

    // Drop the table and compact down to 0 tables; cold open + recreate must work.
    await verified.db.execute("DROP TABLE items")
    const emptyCompacted = await verified.db.compact()
    expect(emptyCompacted.manifest.logSegments).toEqual([])
    const afterDrop = await openRemote(remote)
    expect(afterDrop.db.getRevision()?.materialization).toMatchObject({
      checkpoint: { sequence: emptyCompacted.manifest.sequence, trust: "restored" },
      kind: "full",
      replayedMutations: 0,
      source: "visibleSnapshot",
    })
    await afterDrop.db.execute("CREATE TABLE fresh (id INT PRIMARY KEY)")
    await afterDrop.db.execute("INSERT INTO fresh VALUES (42)")
    const afterRecreate = await openRemote(remote)
    expect(await afterRecreate.db.query("SELECT id FROM fresh")).toEqual([{ id: 42 }])
  })

  it("refreshes an old reader across compaction (with fallbackReason) and refreshes incrementally on later writes", async () => {
    const remote = await lab.remote()
    const writer = await openRemote(remote, { initialize: "ifMissing" })
    await writer.db.execute("CREATE TABLE items (id STRING PRIMARY KEY, v INT)")
    await writer.db.execute("INSERT INTO items VALUES ('a', 1)")

    // Old reader pinned before compaction.
    const oldReader = await openRemote(remote)
    expect(await oldReader.db.query("SELECT * FROM items")).toEqual([{ id: "a", v: 1 }])

    // Writer adds another row and compacts.
    await writer.db.execute("INSERT INTO items VALUES ('b', 2)")
    const compacted = await writer.db.compact()
    const compactedHead = await remote.head()

    // Old reader refreshes to compacted revision: full materialization with compacted fallbackReason.
    const refreshed = await oldReader.db.refresh()
    expect(refreshed.revision).toBe(compactedHead)
    expect(refreshed.materialization.kind).toBe("full")
    expect(refreshed.materialization.fallbackReason).toMatch(/compacted/i)
    expect(refreshed.materialization.checkpoint).toEqual({
      sequence: compacted.manifest.sequence,
      trust: "restored",
    })
    expect(await oldReader.db.query("SELECT id, v FROM items ORDER BY id")).toEqual([
      { id: "a", v: 1 },
      { id: "b", v: 2 },
    ])

    // Writer appends a write after compaction; oldReader now refreshes incrementally!
    await writer.db.execute("INSERT INTO items VALUES ('c', 3)")
    const incremental = await oldReader.db.refresh()
    expect(incremental.materialization).toMatchObject({
      kind: "incremental",
      replayed: { from: compacted.manifest.sequence + 1, through: compacted.manifest.sequence + 1 },
      replayedMutations: 1,
    })
    expect(await oldReader.db.query("SELECT id, v FROM items ORDER BY id")).toEqual([
      { id: "a", v: 1 },
      { id: "b", v: 2 },
      { id: "c", v: 3 },
    ])
  })

  it("handles races between compaction and concurrent writes with normal revision conflicts and no lost changes", async () => {
    // Direction 1: writer lands before compaction.
    {
      const remote = await lab.remote()
      const compactor = await openRemote(remote, { initialize: "ifMissing" })
      await compactor.db.execute("CREATE TABLE items (id STRING PRIMARY KEY)")
      await compactor.db.execute("INSERT INTO items VALUES ('a')")

      const writer = await openRemote(remote)
      await writer.db.execute("INSERT INTO items VALUES ('b')")
      const afterWrite = await remote.head()

      await expect(compactor.db.compact()).rejects.toBeInstanceOf(GitDbRevisionConflictError)
      expect(await remote.head()).toBe(afterWrite)

      await compactor.db.refresh()
      const compacted = await compactor.db.compact()
      expect(compacted.manifest.sequence).toBe(3)
      expect(compacted.manifest.logSegments).toEqual([])

      const fresh = await openRemote(remote)
      expect(await fresh.db.query("SELECT id FROM items ORDER BY id")).toEqual([
        { id: "a" },
        { id: "b" },
      ])
    }

    // Direction 2: compaction lands before writer.
    {
      const remote = await lab.remote()
      const compactor = await openRemote(remote, { initialize: "ifMissing" })
      await compactor.db.execute("CREATE TABLE items (id STRING PRIMARY KEY)")
      await compactor.db.execute("INSERT INTO items VALUES ('a')")

      const writer = await openRemote(remote)
      await compactor.db.compact()
      const afterCompact = await remote.head()

      await expect(writer.db.execute("INSERT INTO items VALUES ('b')")).rejects.toBeInstanceOf(
        GitDbRevisionConflictError,
      )
      expect(await remote.head()).toBe(afterCompact)

      await writer.db.refresh()
      await writer.db.execute("INSERT INTO items VALUES ('b')")

      const fresh = await openRemote(remote)
      expect(await fresh.db.query("SELECT id FROM items ORDER BY id")).toEqual([
        { id: "a" },
        { id: "b" },
      ])
    }
  })

  it("recovers from lost-acknowledgement (landed) and non-landed uncertain compaction outcomes without duplicating writes", async () => {
    // Case 1: Lost acknowledgement (remote accepted the compaction commit, push reported failure).
    {
      const remote = await lab.remote()
      const control = await gitControl(dirname(await lab.cacheDir()), {
        lostAck: { after: true, pattern: '*" push "*', script: "exit 1" },
      })

      const cacheDir = await lab.cacheDir()
      const handle = await openRemote(remote, {
        cacheDir,
        gitBinary: control.binary,
        initialize: "ifMissing",
      })
      await handle.db.execute("CREATE TABLE items (id STRING PRIMARY KEY)")
      await handle.db.execute("INSERT INTO items VALUES ('a')")
      const baseHead = await remote.head()

      await control.arm("lostAck")
      await expect(handle.db.compact()).rejects.toBeInstanceOf(GitDbPublicationUncertainError)
      await control.disarm("lostAck")

      // Remote actually landed the compaction commit.
      const landedHead = await remote.head()
      expect(landedHead).not.toBe(baseHead)
      expect((await manifestAt(remote)).logSegments).toEqual([])

      // Pending record blocks further writes through this cache until resolved.
      await expect(handle.db.execute("INSERT INTO items VALUES ('b')")).rejects.toBeInstanceOf(
        GitDbPublicationPendingError,
      )

      const resolved = await handle.store.resolvePendingPublication()
      expect(resolved).toMatchObject({
        candidateRevision: landedHead,
        evidence: "remoteTip",
        status: "committed",
      })

      // Reopen on the same cache and write once; verify no duplicate writes.
      const reopened = await openRemote(remote, { cacheDir })
      expect(reopened.db.getRevision()?.revision).toBe(landedHead)
      await reopened.db.execute("INSERT INTO items VALUES ('b')")
      expect(await reopened.db.query("SELECT id FROM items ORDER BY id")).toEqual([
        { id: "a" },
        { id: "b" },
      ])
    }

    // Case 2: Non-landed uncertain outcome (push failed before reaching remote).
    {
      const remote = await lab.remote()
      const control = await gitControl(dirname(await lab.cacheDir()), {
        failPush: { pattern: '*" push "*', script: "exit 1" },
      })

      const cacheDir = await lab.cacheDir()
      const handle = await openRemote(remote, {
        cacheDir,
        gitBinary: control.binary,
        initialize: "ifMissing",
      })
      await handle.db.execute("CREATE TABLE items (id STRING PRIMARY KEY)")
      await handle.db.execute("INSERT INTO items VALUES ('a')")
      const baseHead = await remote.head()

      await control.arm("failPush")
      await expect(handle.db.compact()).rejects.toBeInstanceOf(GitDbPublicationUncertainError)
      await control.disarm("failPush")

      expect(await remote.head()).toBe(baseHead)
      expect((await manifestAt(remote)).logSegments).toHaveLength(2)

      // While the ref is still at base, observing alone keeps it unknown; another writer
      // advancing the ref append-only excludes the candidate and settles it as notCommitted.
      const observed = await handle.store.resolvePendingPublication()
      expect(observed).toMatchObject({ status: "unknown" })

      const other = await openRemote(remote)
      await other.db.execute("INSERT INTO items VALUES ('b')")
      const advancedHead = await remote.head()

      const resolved = await handle.store.resolvePendingPublication()
      expect(resolved).toMatchObject({
        evidence: "excluded",
        observedRevision: advancedHead,
        status: "notCommitted",
      })

      // Refreshing and retrying compaction now succeeds and preserves the other writer's row.
      await handle.db.refresh()
      const compacted = await handle.db.compact()
      expect(compacted.manifest.logSegments).toEqual([])
      expect(compacted.manifest.sequence).toBe(3)
      expect(await remote.head()).not.toBe(advancedHead)
      const fresh = await openRemote(remote)
      expect(await fresh.db.query("SELECT id FROM items ORDER BY id")).toEqual([
        { id: "a" },
        { id: "b" },
      ])
    }
  })

  it("keeps structured-journal compaction refused with no push", async () => {
    const remote = await lab.remote()
    const handle = await openRemote(remote, {
      initialize: "ifMissing",
      journal: "structured",
    })
    await handle.db.execute("CREATE TABLE items (id STRING PRIMARY KEY)")
    const beforeHead = await remote.head()
    await expect(handle.db.compact()).rejects.toBeInstanceOf(GitDbRevisionWriteUnavailableError)
    expect(await remote.head()).toBe(beforeHead)
  })

  it("verifies compacted checkpoint identity on refresh: accepts valid no-tail, tail and updated-checkpoint commits, and fails closed on missing or corrupted checkpoints while keeping state and cache intact (#61 finding 1)", async () => {
    // 1. Valid no-tail commit (unrelated file) and valid tail commit keep incremental refresh;
    //    a legitimate updated checkpoint from a later write falls back to full materialization matching cold open.
    {
      const remote = await lab.remote()
      const writer = await openRemote(remote, { initialize: "ifMissing" })
      await writer.db.execute("CREATE TABLE items (id STRING PRIMARY KEY, v INT DEFAULT 10)")
      await writer.db.execute("INSERT INTO items (id) VALUES ('a')")
      await writer.db.compact()

      const readerCache = await lab.cacheDir()
      const reader = await openRemote(remote, { cacheDir: readerCache })
      expect(await reader.db.query("SELECT id, v FROM items")).toEqual([{ id: "a", v: 10 }])

      // Valid no-tail commit: unrelated file changed, checkpoint files untouched.
      const unrelatedHead = await remote.commitFiles({ "README.md": "hello\n" }, "unrelated note")
      const noTailRefresh = await reader.db.refresh()
      expect(noTailRefresh.revision).toBe(unrelatedHead)
      expect(noTailRefresh.materialization).toMatchObject({
        kind: "incremental",
        replayedMutations: 0,
      })

      // Valid tail commit without snapshot update: incremental replay of 1 mutation.
      await writer.db.refresh()
      await writer.db.execute("INSERT INTO items (id, v) VALUES ('b', 20)")
      const tailRefresh = await reader.db.refresh()
      expect(tailRefresh.materialization).toMatchObject({
        kind: "incremental",
        replayedMutations: 1,
      })
      expect(await reader.db.query("SELECT id, v FROM items ORDER BY id")).toEqual([
        { id: "a", v: 10 },
        { id: "b", v: 20 },
      ])

      // Legitimate updated checkpoint produced by a later write (everyMutation):
      // refresh detects changed checkpoint identity and materializes in full, matching cold open.
      const snapWriter = await openRemote(remote, { snapshotPolicy: { mode: "everyMutation" } })
      await snapWriter.db.execute("INSERT INTO items (id) VALUES ('c')")
      const updatedHead = await remote.head()

      const updatedRefresh = await reader.db.refresh()
      expect(updatedRefresh.revision).toBe(updatedHead)
      expect(updatedRefresh.materialization.kind).toBe("full")
      expect(updatedRefresh.materialization.source).toBe("visibleSnapshot")
      expect(updatedRefresh.materialization.checkpoint).toEqual({
        sequence: 4,
        trust: "restored",
      })
      const coldOpen = await openRemote(remote)
      expect(await reader.db.query("SELECT id, v FROM items ORDER BY id")).toEqual(
        await coldOpen.db.query("SELECT id, v FROM items ORDER BY id"),
      )
      expect(await reader.db.query("SELECT id, v FROM items ORDER BY id")).toEqual([
        { id: "a", v: 10 },
        { id: "b", v: 20 },
        { id: "c", v: 10 },
      ])
      // Constraints still hold after accepting the updated checkpoint.
      await expect(reader.db.execute("INSERT INTO items (id) VALUES ('c')")).rejects.toThrow(
        /primary key/i,
      )
    }

    // 2. Missing snapshot.json on a compacted revision fails refresh and leaves installed revision,
    //    rows and confirmed cache intact.
    {
      const remote = await lab.remote()
      const writer = await openRemote(remote, { initialize: "ifMissing" })
      await writer.db.execute("CREATE TABLE items (id STRING PRIMARY KEY, v INT)")
      await writer.db.execute("INSERT INTO items VALUES ('a', 1)")
      await writer.db.compact()
      const goodHead = await remote.head()

      const readerCache = await lab.cacheDir()
      const reader = await openRemote(remote, { cacheDir: readerCache })
      expect(reader.db.getRevision()?.revision).toBe(goodHead)

      await commitTreeMutation(remote, {
        message: "delete snapshot.json on compacted db",
        removals: [`${PREFIX}/snapshot.json`],
      })

      await expect(reader.db.refresh()).rejects.toMatchObject({
        name: "GitDbDatabaseLayoutError",
        problem: "journalCompacted",
      })
      // Installed revision, served rows and confirmed cache remain intact at goodHead.
      expect(reader.db.getRevision()?.revision).toBe(goodHead)
      expect(await reader.db.query("SELECT id, v FROM items")).toEqual([{ id: "a", v: 1 }])
      const cached = await openRemote(remote, { cacheDir: readerCache, freshness: "cached" })
      expect(cached.db.getRevision()?.revision).toBe(goodHead)
      expect(await cached.db.query("SELECT id, v FROM items")).toEqual([{ id: "a", v: 1 }])
    }

    // 3. Missing table page file on a compacted revision fails refresh and keeps state/cache intact.
    {
      const remote = await lab.remote()
      const writer = await openRemote(remote, { initialize: "ifMissing" })
      await writer.db.execute("CREATE TABLE items (id STRING PRIMARY KEY, v INT)")
      await writer.db.execute("INSERT INTO items VALUES ('a', 1)")
      await writer.db.compact()
      const goodHead = await remote.head()

      const readerCache = await lab.cacheDir()
      const reader = await openRemote(remote, { cacheDir: readerCache })

      await commitTreeMutation(remote, {
        message: "delete table page file on compacted db",
        removals: [`${PREFIX}/items/pages/000000.json`],
      })

      await expect(reader.db.refresh()).rejects.toBeInstanceOf(GitDbDatabaseLayoutError)
      expect(reader.db.getRevision()?.revision).toBe(goodHead)
      expect(await reader.db.query("SELECT id, v FROM items")).toEqual([{ id: "a", v: 1 }])
      const cached = await openRemote(remote, { cacheDir: readerCache, freshness: "cached" })
      expect(cached.db.getRevision()?.revision).toBe(goodHead)
    }

    // 4. Schema-lossy snapshot.json (checkpoint metadata stripped) on a version 4 manifest fails refresh
    //    instead of silently keeping old rows or falling back to schema-lossy restore.
    {
      const remote = await lab.remote()
      const writer = await openRemote(remote, { initialize: "ifMissing" })
      await writer.db.execute("CREATE TABLE items (id STRING PRIMARY KEY, v INT)")
      await writer.db.execute("INSERT INTO items VALUES ('a', 1)")
      await writer.db.compact()
      const goodHead = await remote.head()

      const readerCache = await lab.cacheDir()
      const reader = await openRemote(remote, { cacheDir: readerCache })

      await commitTreeMutation(remote, {
        entries: [
          {
            content: JSON.stringify({ sequence: 2 }, null, 2),
            path: `${PREFIX}/snapshot.json`,
          },
        ],
        message: "strip checkpoint metadata from snapshot.json",
      })

      await expect(reader.db.refresh()).rejects.toMatchObject({
        name: "GitDbDatabaseLayoutError",
        problem: "journalCompacted",
      })
      expect(reader.db.getRevision()?.revision).toBe(goodHead)
      expect(await reader.db.query("SELECT id, v FROM items")).toEqual([{ id: "a", v: 1 }])
      const cached = await openRemote(remote, { cacheDir: readerCache, freshness: "cached" })
      expect(cached.db.getRevision()?.revision).toBe(goodHead)
    }

    // 5. Changed checkpoint row content on a valid faithful checkpoint is never masked by stale cache:
    //    refresh falls back to full materialization and matches cold-open rows.
    {
      const remote = await lab.remote()
      const writer = await openRemote(remote, { initialize: "ifMissing" })
      await writer.db.execute("CREATE TABLE items (id STRING PRIMARY KEY, v INT)")
      await writer.db.execute("INSERT INTO items VALUES ('a', 1)")
      await writer.db.compact()

      const reader = await openRemote(remote)
      expect(await reader.db.query("SELECT id, v FROM items")).toEqual([{ id: "a", v: 1 }])

      const alteredHead = await commitTreeMutation(remote, {
        entries: [
          {
            content: JSON.stringify([{ id: "a", v: 99 }], null, 2),
            path: `${PREFIX}/items/pages/000000.json`,
          },
        ],
        message: "alter checkpoint page row",
      })

      const refreshed = await reader.db.refresh()
      expect(refreshed.revision).toBe(alteredHead)
      expect(refreshed.materialization.kind).toBe("full")
      const cold = await openRemote(remote)
      expect(await reader.db.query("SELECT id, v FROM items")).toEqual(
        await cold.db.query("SELECT id, v FROM items"),
      )
      expect(await reader.db.query("SELECT id, v FROM items")).toEqual([{ id: "a", v: 99 }])
    }
  })

  it("enforces manifest version 4 compatibility boundary: keeps uncompacted formats on v1/v2, preserves v4 across writes, and fails closed on unsupported modes leaving refs untouched (#61 finding 2)", async () => {
    const remote = await lab.remote()
    const writer = await openRemote(remote, { initialize: "ifMissing" })
    expect((await manifestAt(remote)).version).toBe(1)

    await writer.db.execute("CREATE TABLE items (id STRING PRIMARY KEY, v INT)")
    await writer.db.execute("INSERT INTO items VALUES ('a', 1)")
    expect((await manifestAt(remote)).version).toBe(2)

    // Compaction upgrades manifest to version 4.
    const compacted = await writer.db.compact()
    expect(compacted.manifest.version).toBe(COMPACTED_SQL_MANIFEST_VERSION)
    expect((await manifestAt(remote)).version).toBe(COMPACTED_SQL_MANIFEST_VERSION)

    // Subsequent writes keep version 4 (never downgrade to 2).
    await writer.db.execute("INSERT INTO items VALUES ('b', 2)")
    expect((await manifestAt(remote)).version).toBe(COMPACTED_SQL_MANIFEST_VERSION)
    const compactedHead = await remote.head()
    const compactedCount = await revCount(remote)

    // Legacy manifest parser (used by LocalPlaintextStore, GitHubPlaintextStore, browser stores
    // and older GitDB versions) refuses version 4 fail-closed.
    const rawManifest = (await remote.fileAt(`${PREFIX}/manifest.json`)) as string
    expect(() => parsePlaintextManifest(rawManifest)).toThrow()

    // NativeGitPlaintextStore in sync mode refuses version 4 and leaves remote ref untouched.
    const syncStore = lab.native({
      cacheDir: await lab.cacheDir(),
      publication: "sync",
      remote: remote.url,
    })
    await expect(GitDb.open({ store: syncStore })).rejects.toThrow()
    expect(await remote.head()).toBe(compactedHead)
    expect(await revCount(remote)).toBe(compactedCount)

    // NativeGitPlaintextStore in localFirst mode (bootstrapping from remote) refuses version 4 and leaves remote ref untouched.
    const localFirstStore = lab.native({
      bootstrap: "remote",
      cacheDir: await lab.cacheDir(),
      publication: "localFirst",
      remote: remote.url,
    })
    await expect(GitDb.open({ store: localFirstStore })).rejects.toThrow()
    expect(await remote.head()).toBe(compactedHead)
    expect(await revCount(remote)).toBe(compactedCount)

    // Structured-journal store pointing at compacted SQL v4 refuses with sqlJournal and leaves refs untouched.
    for (const publication of ["remoteAuthoritative", "sync", "localFirst"] as const) {
      const structuredStore = lab.native({
        ...(publication === "localFirst" ? { bootstrap: "remote" as const } : {}),
        cacheDir: await lab.cacheDir(),
        journal: "structured",
        publication,
        remote: remote.url,
      })
      await expect(GitDb.open({ store: structuredStore })).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof GitDbJournalFormatError && error.reason === "sqlJournal",
      )
      expect(await remote.head()).toBe(compactedHead)
      expect(await revCount(remote)).toBe(compactedCount)
    }
  })

  it("refuses unencodable values (-0, Infinity, NaN) before publishing on both compaction and later snapshot rewrites, and verifies full value/schema round-trip including keyless order, NULL, defaults, identity and historical schema ops (#61 finding 3)", async () => {
    // 1. Refuse stored -0 on compact() before publishing.
    {
      const remote = await lab.remote()
      const handle = await openRemote(remote, { initialize: "ifMissing" })
      await handle.db.execute("CREATE TABLE nums (id INT PRIMARY KEY, v NUMBER)")
      await handle.db.execute("INSERT INTO nums VALUES (1, 0 * -1)")
      const beforeHead = await remote.head()
      const beforeCount = await revCount(remote)

      await expect(handle.db.compact()).rejects.toThrow(/negative zero|-0/i)
      expect(await remote.head()).toBe(beforeHead)
      expect(await revCount(remote)).toBe(beforeCount)
      expect(handle.db.getRevision()?.revision).toBe(beforeHead)
    }

    // 2. Refuse stored -0 on a later due snapshot rewrite on a compacted v4 database.
    {
      const remote = await lab.remote()
      const handle = await openRemote(remote, { initialize: "ifMissing" })
      await handle.db.execute("CREATE TABLE nums (id INT PRIMARY KEY, v NUMBER)")
      await handle.db.execute("INSERT INTO nums VALUES (1, 5)")
      await handle.db.compact()
      const compactedHead = await remote.head()

      const snapWriter = await openRemote(remote, { snapshotPolicy: { mode: "everyMutation" } })
      await expect(snapWriter.db.execute("INSERT INTO nums VALUES (2, 0 * -1)")).rejects.toThrow(
        /negative zero|-0/i,
      )
      expect(await remote.head()).toBe(compactedHead)
      expect(snapWriter.db.getRevision()?.revision).toBe(compactedHead)

      // Even if -0 is written to a tail segment without a snapshot, a later compaction or snapshot rewrite refuses before publishing.
      await handle.db.execute("INSERT INTO nums VALUES (2, 0 * -1)")
      const tailHead = await remote.head()
      await expect(handle.db.compact()).rejects.toThrow(/negative zero|-0/i)
      expect(await remote.head()).toBe(tailHead)
    }

    // 3. Refuse non-finite numbers (Infinity, -Infinity, NaN), -0, and non-primitive values in faithfulSnapshotFromDatabase
    //    and verify assertFaithfulDatabaseEquivalence catches -0 vs +0 and row-order drift directly.
    {
      for (const bad of [
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        Number.NaN,
        -0,
        new Date(0),
      ]) {
        const db = createDatabase()
        try {
          execOn(db, "CREATE TABLE nums (id INT PRIMARY KEY, v NUMBER)", "create")
          ;(db.tables["nums"] as { data: unknown[] }).data.push({ id: 1, v: bad })
          expect(() => faithfulSnapshotFromDatabase(db, 1)).toThrow(GitDbStorageError)
        } finally {
          disposeDatabase(db)
        }
      }
      const a = createDatabase()
      const b = createDatabase()
      try {
        execOn(a, "CREATE TABLE k (a STRING, b INT)", "create")
        execOn(b, "CREATE TABLE k (a STRING, b INT)", "create")
        execOn(a, "INSERT INTO k VALUES ('first', 1)", "ins")
        execOn(a, "INSERT INTO k VALUES ('second', 2)", "ins")
        execOn(b, "INSERT INTO k VALUES ('second', 2)", "ins")
        execOn(b, "INSERT INTO k VALUES ('first', 1)", "ins")
        expect(() => assertFaithfulDatabaseEquivalence(a, b)).toThrow(GitDbStorageError)
      } finally {
        disposeDatabase(a)
        disposeDatabase(b)
      }
    }

    // 4. Full round-trip + future write behavior: keys/index equality, defaults, identity,
    //    keyless row order, NULL, and historical schema operations (DROP TABLE, ALTER TABLE).
    {
      const remote = await lab.remote()
      const handle = await openRemote(remote, { initialize: "ifMissing" })

      // Historical schema operations: create + drop table, alter table rename/add/drop column.
      await handle.db.execute("CREATE TABLE obsolete (id INT PRIMARY KEY)")
      await handle.db.execute("DROP TABLE obsolete")
      await handle.db.execute(
        "CREATE TABLE products (id INT PRIMARY KEY, old_name STRING, tag STRING, status STRING DEFAULT 'active')",
      )
      await handle.db.execute("ALTER TABLE products RENAME COLUMN old_name TO name")
      await handle.db.execute("ALTER TABLE products ADD COLUMN scratch_col STRING")
      await handle.db.execute("ALTER TABLE products DROP COLUMN scratch_col")
      await handle.db.execute("CREATE INDEX ix_tag ON products (tag)")
      await handle.db.execute("INSERT INTO products (id, name, tag) VALUES (1, 'alpha', 't1')")
      await handle.db.execute("INSERT INTO products (id, name) VALUES (2, 'beta')")

      // Identity column.
      await handle.db.execute("CREATE TABLE seq_log (id INT IDENTITY(10, 5), msg STRING)")
      await handle.db.execute("INSERT INTO seq_log (msg) VALUES ('first')")
      await handle.db.execute("INSERT INTO seq_log (msg) VALUES ('second')")

      // Keyless table with duplicate rows in specific insertion order.
      await handle.db.execute("CREATE TABLE events (kind STRING, seq INT)")
      await handle.db.execute("INSERT INTO events VALUES ('b', 2)")
      await handle.db.execute("INSERT INTO events VALUES ('a', 1)")
      await handle.db.execute("INSERT INTO events VALUES ('b', 2)")

      await handle.db.compact()

      // Cold reopen in fresh cache and verify exact state + future write behavior.
      const reopened = await openRemote(remote, { snapshotPolicy: { mode: "everyMutation" } })

      // Keyless row order preserved verbatim.
      expect(await reopened.db.query("SELECT kind, seq FROM events")).toEqual([
        { kind: "b", seq: 2 },
        { kind: "a", seq: 1 },
        { kind: "b", seq: 2 },
      ])

      // NULL behavior preserved.
      expect(await reopened.db.query("SELECT id, name FROM products WHERE tag IS NULL")).toEqual([
        { id: 2, name: "beta" },
      ])
      expect(await reopened.db.query("SELECT id, name FROM products WHERE tag = 't1'")).toEqual([
        { id: 1, name: "alpha" },
      ])

      // Identity continues from 20 (10, 15, -> 20) and default 'active' applies on future writes.
      await reopened.db.execute("INSERT INTO seq_log (msg) VALUES ('third')")
      expect(await reopened.db.query("SELECT id, msg FROM seq_log ORDER BY id")).toEqual([
        { id: 10, msg: "first" },
        { id: 15, msg: "second" },
        { id: 20, msg: "third" },
      ])
      await reopened.db.execute("INSERT INTO products (id, name, tag) VALUES (3, 'gamma', 't1')")
      expect(
        await reopened.db.query(
          "SELECT id, name, status FROM products WHERE tag = 't1' ORDER BY id",
        ),
      ).toEqual([
        { id: 1, name: "alpha", status: "active" },
        { id: 3, name: "gamma", status: "active" },
      ])
      // Primary key rejects duplicate after reopen.
      await expect(
        reopened.db.execute("INSERT INTO products (id, name, tag) VALUES (1, 'dup', 't1')"),
      ).rejects.toThrow(/primary key/i)

      // Second cold reopen after due snapshot rewrites verifies everything still round-trips.
      const finalCheck = await openRemote(remote)
      expect(await finalCheck.db.query("SELECT id, msg FROM seq_log ORDER BY id")).toEqual([
        { id: 10, msg: "first" },
        { id: 15, msg: "second" },
        { id: 20, msg: "third" },
      ])
      expect(await finalCheck.db.query("SELECT kind, seq FROM events")).toEqual([
        { kind: "b", seq: 2 },
        { kind: "a", seq: 1 },
        { kind: "b", seq: 2 },
      ])
    }
  })
})
