import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { GitDbStorageError } from "../src/errors.js"
import {
  GitDb,
  GitDbJournalFormatError,
  GitDbMigrationError,
  GitDbParticipantBusyError,
  type GitDbPinnedRevision,
  migrateSqlToStructured,
  type NativeGitPlaintextStore,
  NativeGitRemoteStateInvalidError,
  transactAcross,
} from "../src/index.js"
import { runGit } from "../src/native-git/git-cli.js"
import { compactedManifest } from "../src/sql/compaction.js"
import {
  createDatabase,
  disposeDatabase,
  execOn,
  faithfulSnapshotFromDatabase,
} from "../src/sql/database.js"
import type { SnapshotPolicy } from "../src/sql/snapshot-policy.js"
import { classifyManifest, StructuredFormatError } from "../src/sql/structured/format.js"
import { parseRevisionManifest } from "../src/storage/plaintext-codec.js"
import type { GitDbRevisionCandidate } from "../src/storage/store.js"
import {
  COMPACTED_SQL_MANIFEST_VERSION,
  type GitDbManifest,
  segmentId,
  type VisibleDatabaseSnapshot,
  type VisibleSnapshotSqlCheckpoint,
} from "../src/types.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { PublicationModeLab } from "./support/publication-modes.js"

/**
 * The boundaries around a compacted SQL database's checkpoint (#61): what
 * makes one equivalent to its base, who may publish one, and which readers
 * refuse it before leaving anything behind.
 */

const PREFIX = "gitdb/v1"
const NO_SNAPSHOT: SnapshotPolicy = { mode: "interval", mutations: 1_000_000 }

type Checkpointed = VisibleDatabaseSnapshot & { readonly checkpoint: VisibleSnapshotSqlCheckpoint }

describe("compacted SQL checkpoint boundaries (#61)", { timeout: 180_000 }, () => {
  const lab = new PublicationModeLab(() => undefined)

  const remotes: BareGitHubRemote[] = []
  const caches = new WeakMap<object, string>()

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    for (const remote of remotes.splice(0)) await remote.dispose()
    await lab.dispose()
  })

  async function nativeStore(
    remote: BareGitHubRemote,
    options: Partial<Parameters<PublicationModeLab["native"]>[0]> = {},
  ) {
    const cacheDir = options.cacheDir ?? (await lab.cacheDir())
    const store = lab.native({
      publication: "remoteAuthoritative",
      remote: remote.url,
      ...options,
      cacheDir,
    })
    caches.set(store, cacheDir)
    return store
  }

  /** A handle on a fresh cache; without `snapshotPolicy`, the library default applies. */
  async function open(
    remote: BareGitHubRemote,
    options: {
      readonly cacheDir?: string
      readonly ref?: string
      readonly snapshotPolicy?: SnapshotPolicy
    } = {},
  ): Promise<GitDb> {
    const { snapshotPolicy, ...store } = options
    return await GitDb.open({
      initialize: "ifMissing",
      ...(snapshotPolicy === undefined ? {} : { snapshotPolicy }),
      store: await nativeStore(remote, store),
    })
  }

  async function manifestOf(remote: BareGitHubRemote): Promise<GitDbManifest> {
    return JSON.parse((await remote.fileAt(`${PREFIX}/manifest.json`)) as string) as GitDbManifest
  }

  async function cacheRefs(store: NativeGitPlaintextStore): Promise<string> {
    const cacheDir = caches.get(store) as string
    return (
      await runGit(["--git-dir", cacheDir, "for-each-ref", "--format=%(refname) %(objectname)"])
    ).stdout.toString("utf8")
  }

  describe("secondary indexes", () => {
    it("compacts and keeps writing with the default policy after indexed fields were updated and deleted", async () => {
      const remote = await lab.remote()
      const db = await open(remote)
      await db.execute("CREATE TABLE items (id INT PRIMARY KEY, tag STRING, qty INT)")
      await db.execute("CREATE INDEX ix_tag ON items (tag)")
      await db.execute("CREATE INDEX ix_both ON items (tag, qty)")
      await db.execute("INSERT INTO items VALUES (1, 'a', 1), (2, 'a', 2), (3, 'b', 3)")
      await db.execute("UPDATE items SET tag = 'b' WHERE id = 1")
      await db.execute("INSERT INTO items (id, qty) VALUES (4, 4)")
      await db.execute("DELETE FROM items WHERE id = 2")

      expect((await db.compact()).manifest.version).toBe(COMPACTED_SQL_MANIFEST_VERSION)

      // The default policy rewrites the checkpoint with each of these writes.
      await db.execute("UPDATE items SET tag = 'd' WHERE id = 3")
      await db.execute("INSERT INTO items VALUES (5, 'b', 5)")
      expect((await manifestOf(remote)).version).toBe(COMPACTED_SQL_MANIFEST_VERSION)

      const byTag = "SELECT id FROM items WHERE tag = 'b' ORDER BY id"
      const joined =
        "SELECT l.id AS l, r.id AS r FROM items AS l JOIN items AS r ON l.tag = r.tag WHERE l.id = 1 ORDER BY r"
      const first = await open(remote)
      expect(first.getRevision()?.materialization).toMatchObject({
        checkpoint: { trust: "restored" },
        replayedMutations: 0,
      })
      for (const handle of [db, first]) {
        expect(await handle.query(byTag)).toEqual([{ id: 1 }, { id: 5 }])
        expect(await handle.query("SELECT id FROM items WHERE tag = 'a'")).toEqual([])
        expect(await handle.query("SELECT id FROM items WHERE tag IS NULL")).toEqual([{ id: 4 }])
        expect(await handle.query(joined)).toEqual([
          { l: 1, r: 1 },
          { l: 1, r: 5 },
        ])
      }

      // The restored handle updates the indexed field, compacts again and reopens.
      await first.execute("UPDATE items SET tag = 'b' WHERE id = 4")
      await first.execute("DELETE FROM items WHERE id = 1")
      await first.compact()
      const second = await open(remote)
      expect(await second.query(byTag)).toEqual([{ id: 4 }, { id: 5 }])
      expect(await second.query("SELECT * FROM items ORDER BY id")).toEqual(
        await first.query("SELECT * FROM items ORDER BY id"),
      )
      await expect(second.execute("INSERT INTO items VALUES (5, 'z', 0)")).rejects.toThrow(
        /primary key/i,
      )
    })

    it("restores two unique indexes on the same column", async () => {
      const remote = await lab.remote()
      const db = await open(remote)
      await db.execute("CREATE TABLE u (id INT PRIMARY KEY, code STRING)")
      await db.execute("CREATE UNIQUE INDEX u1 ON u (code)")
      await db.execute("CREATE UNIQUE INDEX u2 ON u (code)")
      await db.execute("INSERT INTO u VALUES (1, 'a'), (2, 'b')")
      await db.compact()
      const reopened = await open(remote)
      await expect(reopened.execute("INSERT INTO u VALUES (3, 'a')")).rejects.toThrow(/unique/i)
      await reopened.execute("INSERT INTO u VALUES (3, 'c')")
      expect(await (await open(remote)).query("SELECT code FROM u ORDER BY id")).toEqual([
        { code: "a" },
        { code: "b" },
        { code: "c" },
      ])
    })

    it("refuses to compact away the keys AlaSQL keeps occupied after TRUNCATE", async () => {
      const remote = await lab.remote()
      const db = await open(remote)
      await db.execute("CREATE TABLE k (id INT PRIMARY KEY)")
      await db.execute("INSERT INTO k VALUES (1)")
      await db.execute("TRUNCATE TABLE k")
      const head = await remote.head()
      // The journal's state refuses key 1; a checkpoint of the rows alone would accept it.
      await expect(db.execute("INSERT INTO k VALUES (1)")).rejects.toThrow(/primary key/i)
      await expect(db.compact()).rejects.toThrow(/unique index entries differ/)
      expect(await remote.head()).toBe(head)
    })
  })

  describe("direct pinned stage and publish", () => {
    const HISTORY = [
      "CREATE TABLE logs (id INT IDENTITY(10, 5) PRIMARY KEY, msg STRING DEFAULT 'none', n INT)",
      "CREATE INDEX ix_msg ON logs (msg)",
      "INSERT INTO logs (msg, n) VALUES ('a', 1)",
      "INSERT INTO logs (msg, n) VALUES ('b', 2)",
      "INSERT INTO logs (msg, n) VALUES ('c', 3)",
      "UPDATE logs SET msg = 'z' WHERE id = 10",
      // The counter (25) is now past the largest stored id, so rows cannot reveal it.
      "DELETE FROM logs WHERE id = 20",
    ] as const

    /** The checkpoint of exactly `statements`, built without the engine under test. */
    function checkpointOf(statements: readonly string[], sequence: number): Checkpointed {
      const db = createDatabase()
      try {
        for (const sql of statements) execOn(db, sql, sql)
        return faithfulSnapshotFromDatabase(db, sequence)
      } finally {
        disposeDatabase(db)
      }
    }

    const withCheckpoint = (
      snapshot: Checkpointed,
      change: Partial<VisibleSnapshotSqlCheckpoint>,
    ): Checkpointed => ({ ...snapshot, checkpoint: { ...snapshot.checkpoint, ...change } })

    const identity = (value: number, step = 5) => ({ logs: { id: { step, value } } })

    const withRows = (
      snapshot: Checkpointed,
      change: (rows: VisibleDatabaseSnapshot["tables"][number]["rows"]) => unknown[],
    ): Checkpointed => ({
      ...snapshot,
      tables: snapshot.tables.map((table) => ({
        ...table,
        rows: change(table.rows) as typeof table.rows,
      })),
    })

    /** Every way a checkpoint can disagree with the state its base (and mutations) define. */
    const ALTERATIONS: readonly (readonly [string, (s: Checkpointed) => Checkpointed])[] = [
      ["no identity state", (s) => withCheckpoint(s, { identities: {} })],
      ["an empty table identity state", (s) => withCheckpoint(s, { identities: { logs: {} } })],
      ["the identity seed", (s) => withCheckpoint(s, { identities: identity(10) })],
      [
        "an identity just past the stored rows",
        (s) => withCheckpoint(s, { identities: identity(20) }),
      ],
      [
        "another identity step",
        (s) =>
          withCheckpoint(s, {
            identities: identity(s.checkpoint.identities["logs"]?.["id"]?.value ?? 0, 1),
          }),
      ],
      [
        "identity state of an ordinary column",
        (s) =>
          withCheckpoint(s, {
            identities: {
              logs: { ...s.checkpoint.identities["logs"], n: { step: 1, value: 1 } },
            },
          }),
      ],
      [
        "identity state of an unknown table",
        (s) =>
          withCheckpoint(s, {
            identities: { ...s.checkpoint.identities, ghost: { id: { step: 1, value: 1 } } },
          }),
      ],
      ["another database counter", (s) => withCheckpoint(s, { counter: s.checkpoint.counter + 1 })],
      [
        "another default",
        (s) =>
          withCheckpoint(s, {
            schemaStatements: s.checkpoint.schemaStatements.map((sql) =>
              sql.replace("'none'", "'other'"),
            ),
          }),
      ],
      [
        "a dropped index",
        (s) => withCheckpoint(s, { schemaStatements: s.checkpoint.schemaStatements.slice(0, 1) }),
      ],
      [
        "a dropped primary key",
        (s) =>
          withCheckpoint(s, {
            schemaStatements: s.checkpoint.schemaStatements.map((sql) =>
              sql.replace(" PRIMARY KEY", ""),
            ),
          }),
      ],
      ["a changed cell", (s) => withRows(s, (rows) => rows.map((row) => ({ ...row, n: 99 })))],
      ["a missing row", (s) => withRows(s, (rows) => rows.slice(1))],
      ["reordered rows", (s) => withRows(s, (rows) => [...rows].reverse())],
    ]

    async function pin(remote: BareGitHubRemote) {
      const store = await nativeStore(remote)
      const pinned = await store.pinRevision({ freshness: "validate" })
      return { pinned, store }
    }

    async function stageAndPublish(
      pinned: GitDbPinnedRevision,
      candidate: GitDbRevisionCandidate,
    ): Promise<void> {
      const staged = await (pinned.stage as NonNullable<GitDbPinnedRevision["stage"]>)(candidate)
      const published = await staged.publish()
      await published.confirm()
    }

    /** Refused, with no ref of the remote or of the cache changed and no pending attempt left. */
    async function refused(
      remote: BareGitHubRemote,
      { pinned, store }: Awaited<ReturnType<typeof pin>>,
      candidate: GitDbRevisionCandidate,
      label: string,
    ): Promise<void> {
      const before = [await remote.allRefs(), await cacheRefs(store)]
      const error = await stageAndPublish(pinned, candidate).catch((caught: unknown) => caught)
      expect(error, label).toBeInstanceOf(GitDbStorageError)
      expect((error as Error).message, label).toMatch(/nothing was published/)
      expect([await remote.allRefs(), await cacheRefs(store)], label).toEqual(before)
      expect(await store.readPendingPublication(), label).toBeNull()
    }

    const compaction = (
      manifest: GitDbManifest,
      visibleSnapshot: Checkpointed,
    ): GitDbRevisionCandidate => ({
      compaction: { obsoleteSegments: manifest.logSegments },
      manifest: compactedManifest(manifest, COMPACTED_SQL_MANIFEST_VERSION),
      mutations: [],
      visibleSnapshot,
    })

    async function seeded(): Promise<BareGitHubRemote> {
      const remote = await lab.remote()
      const db = await open(remote, { snapshotPolicy: NO_SNAPSHOT })
      for (const sql of HISTORY) await db.execute(sql)
      return remote
    }

    it("publishes only a compaction equivalent to its pinned base", async () => {
      const remote = await seeded()
      const handle = await pin(remote)
      const manifest = handle.pinned.manifest as GitDbManifest
      const exact = checkpointOf(HISTORY, manifest.sequence)
      expect(exact.checkpoint.identities).toEqual(identity(25))
      for (const [label, alter] of ALTERATIONS) {
        await refused(remote, handle, compaction(manifest, alter(exact)), label)
      }

      await stageAndPublish(handle.pinned, compaction(manifest, exact))
      const reopened = await open(remote)
      await reopened.execute("INSERT INTO logs (n) VALUES (4)")
      const again = await open(remote)
      expect(await again.query("SELECT id, msg FROM logs ORDER BY id")).toEqual([
        { id: 10, msg: "z" },
        { id: 15, msg: "b" },
        { id: 25, msg: "none" },
      ])
    })

    it("publishes only a checkpoint equivalent to a compacted base plus its mutations", async () => {
      const remote = await seeded()
      await (await open(remote, { snapshotPolicy: NO_SNAPSHOT })).compact()
      // A tail after the checkpoint: the base state is the checkpoint plus this segment.
      const tail = "INSERT INTO logs (msg, n) VALUES ('tail', 4)"
      await (await open(remote, { snapshotPolicy: NO_SNAPSHOT })).execute(tail)
      const handle = await pin(remote)
      const base = handle.pinned.manifest as GitDbManifest
      expect(base.logSegments).toHaveLength(1)

      const sql = "INSERT INTO logs (msg, n) VALUES ('direct', 5)"
      const sequence = base.sequence + 1
      const exact = checkpointOf([...HISTORY, tail, sql], sequence)
      const write = (visibleSnapshot: Checkpointed, statement = sql): GitDbRevisionCandidate => ({
        manifest: {
          ...base,
          logSegments: [...base.logSegments, segmentId(String(sequence).padStart(20, "0"))],
          sequence,
        },
        mutations: [{ at: "2026-12-07T00:00:00.000Z", sequence, sql: statement }],
        visibleSnapshot,
      })
      for (const [label, alter] of ALTERATIONS) {
        await refused(remote, handle, write(alter(exact)), label)
      }
      await refused(
        remote,
        handle,
        write(exact, "INSERT INTO logs (msg, n) VALUES ('other', 5)"),
        "a checkpoint of another statement",
      )
      await refused(
        remote,
        handle,
        write(exact, "INSERT INTO nowhere VALUES (1)"),
        "a failing write",
      )

      await stageAndPublish(handle.pinned, write(exact))
      const reopened = await open(remote)
      expect(reopened.getRevision()?.materialization.replayedMutations).toBe(0)
      await reopened.execute("INSERT INTO logs (n) VALUES (6)")
      expect(await reopened.query("SELECT id FROM logs ORDER BY id")).toEqual([
        { id: 10 },
        { id: 15 },
        { id: 25 },
        { id: 30 },
        { id: 35 },
      ])
    })

    it("refuses to open a stored checkpoint whose identity state was dropped", async () => {
      const remote = await seeded()
      const db = await open(remote, { snapshotPolicy: NO_SNAPSHOT })
      await db.compact()
      const stored = JSON.parse((await remote.fileAt(`${PREFIX}/snapshot.json`)) as string)
      await remote.commitFiles(
        {
          [`${PREFIX}/snapshot.json`]: JSON.stringify({
            ...stored,
            checkpoint: { ...stored.checkpoint, identities: {} },
          }),
        },
        "drop the identity state",
      )
      await expect(open(remote)).rejects.toThrow(/identity/)
    })
  })

  it("refuses compact() inside transactAcross at once and never runs it later", async () => {
    // Atomic groups are certified only on reftable remotes.
    const remote = await BareGitHubRemote.create("main", { refFormat: "reftable" })
    remotes.push(remote)
    const shared = { cacheDir: await lab.cacheDir() }
    const a = await open(remote, { ...shared, ref: "refs/gitdb-data/a" })
    const b = await open(remote, { ...shared, ref: "refs/gitdb-data/b" })
    for (const db of [a, b]) await db.execute("CREATE TABLE t (id INT PRIMARY KEY)")

    const caught: unknown[] = []
    await transactAcross({ a, b }, async (tx) => {
      await tx.a.execute("INSERT INTO t VALUES (1)")
      await tx.b.execute("INSERT INTO t VALUES (1)")
      caught.push(await a.compact().catch((error: unknown) => error))
    })
    expect(caught).toHaveLength(1)
    expect(caught[0]).toBeInstanceOf(GitDbParticipantBusyError)

    // The next queued operation finds exactly the group's revision: no compaction ran behind it.
    const group = await remote.refAt("refs/gitdb-data/a")
    expect((await a.refresh()).revision).toBe(group)
    expect(await remote.refAt("refs/gitdb-data/a")).toBe(group)
    expect((await a.compact()).deletedSegments).toHaveLength(2)

    // A compacted participant's due checkpoint is proven and published with its group.
    await transactAcross({ a, b }, async (tx) => {
      await tx.a.execute("INSERT INTO t VALUES (2)")
      await tx.b.execute("INSERT INTO t VALUES (2)")
    })
    const reopened = await open(remote, { ref: "refs/gitdb-data/a" })
    expect(reopened.getRevision()?.materialization).toMatchObject({
      checkpoint: { sequence: 3, trust: "restored" },
      replayedMutations: 0,
    })
    expect(await reopened.query("SELECT id FROM t ORDER BY id")).toEqual([{ id: 1 }, { id: 2 }])
  })

  describe("readers that cannot use a compacted database", () => {
    async function compacted(): Promise<BareGitHubRemote> {
      const remote = await lab.remote()
      const db = await open(remote, { snapshotPolicy: NO_SNAPSHOT })
      await db.execute("CREATE TABLE t (id STRING PRIMARY KEY, n INT)")
      await db.execute("INSERT INTO t VALUES ('a', 1)")
      await db.compact()
      return remote
    }

    it("refuses a local-first bootstrap before any local or upstream ref exists", async () => {
      const remote = await compacted()
      const refs = await remote.allRefs()
      const store = await nativeStore(remote, { bootstrap: "remote", publication: "localFirst" })
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(GitDb.open({ store })).rejects.toBeInstanceOf(NativeGitRemoteStateInvalidError)
        expect(await cacheRefs(store)).toBe("")
      }
      // Nothing was recorded that would block this cache from being used in a supported mode.
      const supported = await GitDb.open({
        store: await nativeStore(remote, { cacheDir: caches.get(store) as string }),
      })
      expect(await supported.query("SELECT * FROM t")).toEqual([{ id: "a", n: 1 }])
      expect(await remote.allRefs()).toEqual(refs)
    })

    it("refuses a local-first adoption and keeps the local database and its recorded upstream", async () => {
      const remote = await lab.remote()
      const writer = await open(remote, { snapshotPolicy: NO_SNAPSHOT })
      await writer.execute("CREATE TABLE t (id STRING PRIMARY KEY, n INT)")
      const store = await nativeStore(remote, { bootstrap: "remote", publication: "localFirst" })
      const local = await GitDb.open({ store })
      await writer.execute("INSERT INTO t VALUES ('a', 1)")
      await writer.compact()
      const before = await cacheRefs(store)
      const refs = await remote.allRefs()

      const result = await store.sync()
      expect(result.status).toBe("invalidRemote")
      expect((result as { readonly error: unknown }).error).toBeInstanceOf(
        NativeGitRemoteStateInvalidError,
      )
      expect(await cacheRefs(store)).toBe(before)
      expect(await remote.allRefs()).toEqual(refs)
      expect(await local.query("SELECT * FROM t")).toEqual([])
    })

    it("records only the tracking ref when a sync open refuses it", async () => {
      const remote = await compacted()
      const refs = await remote.allRefs()
      const store = await nativeStore(remote, { publication: "sync" })
      await expect(GitDb.open({ store })).rejects.toThrow()
      const recorded = (await cacheRefs(store)).trim().split("\n")
      expect(recorded).toHaveLength(1)
      expect(recorded[0]).toMatch(/^refs\/gitdb\/local\/\S+tracking\S* /)
      expect(recorded[0]).toContain(await remote.head())
      expect(await remote.allRefs()).toEqual(refs)
    })

    it("refuses SQL → structured migration of any version 4 source before its target exists", async () => {
      const target = "refs/gitdb-data/structured"
      const remote = await compacted()
      const migrate = async () => {
        const refs = await remote.allRefs()
        const error = await migrateSqlToStructured({
          source: await nativeStore(remote),
          target: await nativeStore(remote, { journal: "structured", ref: target }),
        }).catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(GitDbMigrationError)
        expect((error as GitDbMigrationError).reason).toBe("unsupportedState")
        expect(await remote.allRefs()).toEqual(refs)
      }
      await migrate()

      // A version 4 manifest that still lists a complete journal but has no
      // checkpoint is not a database any reader accepts, so it is not migrated
      // by replaying that journal either.
      const full = await lab.remote()
      const db = await open(full, { snapshotPolicy: NO_SNAPSHOT })
      await db.execute("CREATE TABLE t (id STRING PRIMARY KEY)")
      await full.commitFiles(
        {
          [`${PREFIX}/manifest.json`]: JSON.stringify({ ...(await manifestOf(full)), version: 4 }),
        },
        "version 4 without a checkpoint",
      )
      await expect(open(full)).rejects.toThrow(/checkpoint/)
      const refs = await full.allRefs()
      await expect(
        migrateSqlToStructured({
          source: await nativeStore(full),
          target: await nativeStore(full, { journal: "structured", ref: target }),
        }),
      ).rejects.toMatchObject({ reason: "unsupportedState" })
      expect(await full.allRefs()).toEqual(refs)
    })

    it("tells a compacted SQL manifest from an unknown structured version 4", async () => {
      const remote = await compacted()
      const sql = (await remote.fileAt(`${PREFIX}/manifest.json`)) as string
      expect(classifyManifest(sql)).toEqual({ kind: "sql", version: 4 })
      expect(parseRevisionManifest(sql).version).toBe(4)

      const structured = [
        { ...JSON.parse(sql), journal: "structured" },
        { ...JSON.parse(sql), journal: { format: "gitdb.structured-journal", formatVersion: 2 } },
        { version: 4 },
      ].map((manifest) => JSON.stringify(manifest))
      for (const manifest of structured) {
        expect(() => parseRevisionManifest(manifest)).toThrow()
        let error: unknown
        try {
          classifyManifest(manifest)
        } catch (caught: unknown) {
          error = caught
        }
        expect(error).toBeInstanceOf(StructuredFormatError)
        expect((error as StructuredFormatError).category).toBe("unsupportedVersion")
      }

      const open4 = async () =>
        await GitDb.open({ store: await nativeStore(remote, { journal: "structured" }) })
      await expect(open4()).rejects.toMatchObject({ reason: "sqlJournal" })
      await remote.commitFiles(
        { [`${PREFIX}/manifest.json`]: structured[0] as string },
        "an unknown structured version",
      )
      const error = await open4().catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GitDbJournalFormatError)
      expect(error).toMatchObject({ category: "unsupportedVersion", reason: "invalidJournal" })
    })
  })
})
