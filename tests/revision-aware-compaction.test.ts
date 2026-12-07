import { dirname } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import {
  GitDb,
  GitDbPublicationPendingError,
  GitDbPublicationUncertainError,
  GitDbRevisionConflictError,
  GitDbRevisionWriteUnavailableError,
} from "../src/index.js"
import { runGit } from "../src/native-git/git-cli.js"
import type { SnapshotPolicy } from "../src/sql/snapshot-policy.js"
import type { GitDbManifest } from "../src/types.js"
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

    // Active tree has checkpoint + empty logSegments + no obsolete segments.
    const afterManifest = await manifestAt(remote)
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
})
