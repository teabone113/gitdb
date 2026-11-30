import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { canonicalJson } from "../scripts/structured-journal/logical-state.mjs"
import {
  GitDb,
  GitDbRevisionConflictError,
  type GitDbStructuredPublication,
  NativeGitPlaintextStore,
  type NativeGitPublicationMode,
  type SnapshotPolicy,
  transactAcross,
} from "../src/index.js"
import { runGit } from "../src/native-git/git-cli.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { replayStoredDatabase } from "./structured-journal-reference.js"
import { type GitControl, gitControl, NETWORK_COMMANDS } from "./support/git-control.js"
import {
  changedPaths,
  cleanup,
  commitsSince,
  filesAt,
  PREFIX,
  remoteFiles,
  scratch,
  storedDatabase,
} from "./support/structured-journal.js"

/**
 * Structured journal publication (#35) in every native Git publication mode,
 * checked physically on the local bare cache and the bare remote: the first
 * visible state is the canonical version 3 manifest alone, each logical
 * transaction is exactly one commit (one candidate, one compare-and-swap)
 * adding one envelope with its manifest and any due checkpoint and visible
 * snapshot, local-first writes run no network operation, cross-database
 * participants keep one group identity and one atomic push, and a refused,
 * conflicting or unverifiable candidate publishes nothing.
 */

const NEVER: SnapshotPolicy = { mode: "interval", mutations: 1_000_000_000 }

function isNetwork(line: string): boolean {
  return NETWORK_COMMANDS.some((command) => new RegExp(`(?:^| )${command}(?: |$)`).test(line))
}

async function networkSince(control: GitControl, start: number): Promise<readonly string[]> {
  return (await control.calls()).slice(start).filter(isNetwork)
}

async function newRemote(options: { readonly refFormat?: "reftable" } = {}) {
  const remote = await BareGitHubRemote.create("main", options)
  cleanup.push(() => remote.dispose())
  return remote
}

async function structuredStore(
  remote: BareGitHubRemote,
  publication: NativeGitPublicationMode,
  options: {
    readonly ref?: string
    readonly cacheDir?: string
    readonly control?: GitControl
  } = {},
) {
  const cacheDir = options.cacheDir ?? join(await scratch("cache"), "cache.git")
  const control = options.control ?? (await gitControl(await scratch("git")))
  const store = new NativeGitPlaintextStore({
    cacheDir,
    gitBinary: control.binary,
    journal: "structured",
    publication,
    remote: remote.url,
    ...(publication === "localFirst" ? { bootstrap: "remote" as const } : {}),
    ...(options.ref === undefined ? {} : { ref: options.ref }),
  })
  return { cacheDir, control, store }
}

function envelopeAt(files: ReadonlyMap<string, string>, sequence: number) {
  const content = files.get(`log/${sequence.toString().padStart(20, "0")}.structured.json`)
  if (content === undefined) throw new Error(`no envelope ${sequence}`)
  return JSON.parse(content) as Record<string, unknown>
}

const SEGMENT = (sequence: number) =>
  `${PREFIX}/log/${sequence.toString().padStart(20, "0")}.structured.json`

describe("structured journal publication (#35)", { timeout: 600_000 }, () => {
  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  })

  it.each([
    "sync",
    "localFirst",
    "remoteAuthoritative",
  ] as const)("%s: one commit per logical transaction with its manifest, physically exact", async (mode) => {
    const remote = await newRemote()
    const base = await remote.head()
    const { cacheDir, control, store } = await structuredStore(remote, mode)
    const db = await GitDb.open({
      snapshotPolicy: { mode: "interval", mutations: 3 },
      store,
      ...(mode === "remoteAuthoritative" ? { initialize: "ifMissing" as const } : {}),
    })
    const start = (await control.calls()).length
    await db.execute("CREATE TABLE t (id INT PRIMARY KEY, v STRING)")
    await db.transaction(async (tx) => {
      await tx.execute("INSERT INTO t VALUES (1, 'a')")
      await tx.execute("INSERT INTO t VALUES (2, 'b')")
    })
    await db.execute("UPDATE t SET v = 'c' WHERE id = 1")
    const network = await networkSince(control, start)
    if (mode === "localFirst") {
      // The local-first critical path runs no network operation.
      expect(network).toEqual([])
      await store.flush()
    } else {
      // One push per logical transaction and nothing else.
      expect(network).toHaveLength(3)
      expect(network.every((line) => / push /.test(line))).toBe(true)
    }
    const tip = (await remote.head()) as string
    if (mode === "localFirst") {
      const local = (
        await runGit(["--git-dir", cacheDir, "rev-parse", store.localCommittedRef])
      ).stdout
        .toString("utf8")
        .trim()
      // The remote holds exactly the local commits.
      expect(tip).toBe(local)
    }
    const commits = await commitsSince(remote.gitDir, remote.ref, base)
    expect(commits).toHaveLength(4)
    const [init, create, insert, update] = commits as [string, string, string, string]
    expect(await changedPaths(remote.gitDir, init)).toEqual([
      { path: `${PREFIX}/manifest.json`, status: "A" },
    ])
    expect(await changedPaths(remote.gitDir, create)).toEqual([
      { path: `${PREFIX}/log/00000000000000000001.structured.json`, status: "A" },
      { path: `${PREFIX}/manifest.json`, status: "M" },
    ])
    // Sequence 3 is due under interval 3: the checkpoint and the visible
    // snapshot are in the same commit as the envelope and manifest.
    const inserted = (await changedPaths(remote.gitDir, insert)).map((change) => change.path)
    expect(inserted).toEqual(
      expect.arrayContaining([
        SEGMENT(3),
        `${PREFIX}/manifest.json`,
        `${PREFIX}/log/checkpoint.structured.json`,
        `${PREFIX}/snapshot.json`,
        `${PREFIX}/t/schema.json`,
      ]),
    )
    expect(
      inserted.filter(
        (path) =>
          /\.structured\.json$/.test(path) && path !== `${PREFIX}/log/checkpoint.structured.json`,
      ),
    ).toEqual([SEGMENT(3)])
    expect(await changedPaths(remote.gitDir, update)).toEqual([
      { path: SEGMENT(4), status: "A" },
      { path: `${PREFIX}/manifest.json`, status: "M" },
    ])
    for (const commit of commits) {
      const files = await filesAt(remote.gitDir, commit)
      const replay = replayStoredDatabase(storedDatabase(files))
      expect(canonicalJson(JSON.parse(files.get("manifest.json") as string))).toBe(
        files.get("manifest.json"),
      )
      expect(replay.sequence).toBe([0, 1, 3, 4][commits.indexOf(commit)])
    }
    const files = await remoteFiles(remote)
    const manifest = JSON.parse(files.get("manifest.json") as string)
    expect(manifest.journal.checkpoint.sequence).toBe(3)
    expect(manifest.logSegments).toEqual(["00000000000000000004"])
    expect(envelopeAt(files, 3)).toMatchObject({ firstSequence: 2, lastSequence: 3 })
    expect(replayStoredDatabase(storedDatabase(files)).digest).toBe(
      await db.getEngine().logicalStateDigest(),
    )
    if (mode === "remoteAuthoritative") {
      expect(db.getRevision()).toMatchObject({
        materialization: { kind: "published" },
        revision: tip,
        sequence: 4,
      })
    }
  })

  it("retires superseded checkpoint pages in the commit that replaces the checkpoint", async () => {
    const remote = await newRemote()
    const { store } = await structuredStore(remote, "remoteAuthoritative")
    const db = await GitDb.open({
      initialize: "ifMissing",
      snapshotPolicy: { mode: "everyMutation" },
      store,
    })
    await db.execute("CREATE TABLE t (id INT PRIMARY KEY, v STRING)")
    await db.execute("INSERT INTO t VALUES (1, 'a')")
    const pages = [...(await remoteFiles(remote)).keys()].filter((path) =>
      path.startsWith("log/checkpoint/"),
    )
    expect(pages).toHaveLength(1)
    await db.execute("UPDATE t SET v = 'b' WHERE id = 1")
    const changes = await changedPaths(remote.gitDir, (await remote.head()) as string)
    expect(changes).toEqual(
      expect.arrayContaining([
        { path: `${PREFIX}/${pages[0]}`, status: "D" },
        { path: `${PREFIX}/log/checkpoint.structured.json`, status: "M" },
      ]),
    )
    const files = await remoteFiles(remote)
    expect([...files.keys()].filter((path) => path.startsWith("log/checkpoint/"))).toHaveLength(1)
    // Envelopes before the checkpoint stay in the tree as history.
    expect(files.has("log/00000000000000000002.structured.json")).toBe(true)
    expect(replayStoredDatabase(storedDatabase(files)).digest).toBe(
      await db.getEngine().logicalStateDigest(),
    )
  })

  describe("remote-authoritative failures", () => {
    it("a conflicting writer publishes nothing; the handle keeps its state until it refreshes", async () => {
      const remote = await newRemote()
      const first = await structuredStore(remote, "remoteAuthoritative")
      const db = await GitDb.open({
        initialize: "ifMissing",
        snapshotPolicy: NEVER,
        store: first.store,
      })
      await db.execute("CREATE TABLE t (id INT PRIMARY KEY)")
      // Another writer moves the ref (here a commit of a file outside the
      // database), so the handle's exact-base lease no longer holds.
      const head = (await remote.head()) as string
      await remote.commitFiles({ "notes.txt": "moved\n" }, "move the ref")
      const moved = await remote.head()
      const revision = db.getRevision()
      const error = await db.execute("INSERT INTO t VALUES (1)").catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GitDbRevisionConflictError)
      expect(await remote.head()).toBe(moved)
      expect(db.getRevision()).toEqual(revision)
      expect(await db.query("SELECT * FROM t")).toEqual([])
      expect(head).not.toBe(moved)
      // Refreshing installs the moved revision by structured replay (#36):
      // its database is unchanged, so no envelope is replayed.
      const refresh = await db.refresh()
      expect(refresh.revision).toBe(moved)
      expect(refresh.materialization).toMatchObject({ kind: "incremental", replayedMutations: 0 })
      await db.execute("INSERT INTO t VALUES (1)")
      expect(await db.query("SELECT * FROM t")).toEqual([{ id: 1 }])
      expect(replayStoredDatabase(storedDatabase(await remoteFiles(remote))).digest).toBe(
        await db.getEngine().logicalStateDigest(),
      )
    })

    it("an unverifiable candidate is discarded before publication", async () => {
      const remote = await newRemote()
      const creator = await structuredStore(remote, "remoteAuthoritative")
      await GitDb.open({ initialize: "ifMissing", store: creator.store })
      const { cacheDir, store } = await structuredStore(remote, "remoteAuthoritative")
      const pinRevision = store.pinRevision.bind(store)
      store.pinRevision = async (input) => {
        const pinned = await pinRevision(input)
        const stage = pinned.stageStructured
        if (stage === undefined) throw new Error("no stageStructured")
        return {
          ...pinned,
          stageStructured: async (publication: GitDbStructuredPublication) => {
            const candidate = await stage(publication)
            const view = candidate.structured
            if (view === undefined) throw new Error("no structured view")
            // A store that would publish other bytes than were prepared.
            return {
              ...candidate,
              structured: {
                ...view,
                readFile: async (path: string) => `${await view.readFile(path)} `,
              },
            }
          },
        }
      }
      const db = await GitDb.open({ snapshotPolicy: NEVER, store })
      const head = await remote.head()
      await expect(db.execute("CREATE TABLE t (id INT)")).rejects.toThrow(
        /does not hold the staged structured transaction/,
      )
      expect(await remote.head()).toBe(head)
      const held = (
        await runGit(["--git-dir", cacheDir, "for-each-ref", "--format=%(refname)", "refs/gitdb/"])
      ).stdout
        .toString("utf8")
        .split("\n")
        .filter((ref) => ref.includes("/candidate/"))
      expect(held).toEqual([])
      expect(db.getEngine().hasTable("t")).toBe(false)
    })

    it("an uninitialized revision is created together with its first transaction", async () => {
      const remote = await newRemote()
      const base = await remote.head()
      const { store } = await structuredStore(remote, "remoteAuthoritative")
      const db = await GitDb.open({ snapshotPolicy: NEVER, store })
      expect(await remote.head()).toBe(base)
      await db.execute("CREATE TABLE t (id INT PRIMARY KEY)")
      const commits = await commitsSince(remote.gitDir, remote.ref, base)
      expect(commits).toHaveLength(1)
      expect(await changedPaths(remote.gitDir, commits[0] as string)).toEqual([
        { path: SEGMENT(1), status: "A" },
        { path: `${PREFIX}/manifest.json`, status: "A" },
      ])
      expect(replayStoredDatabase(storedDatabase(await remoteFiles(remote))).sequence).toBe(1)
    })
  })

  describe("cross-database transactions", () => {
    async function group() {
      const remote = await newRemote({ refFormat: "reftable" })
      const head = (await remote.head()) as string
      const refs = ["refs/gitdb-data/runs/r0", "refs/gitdb-data/runs/r1"]
      for (const ref of refs) {
        await runGit(["--git-dir", remote.gitDir, "update-ref", ref, head])
      }
      const cacheDir = join(await scratch("cache"), "cache.git")
      const control = await gitControl(await scratch("git"))
      const dbs: GitDb[] = []
      for (const ref of refs) {
        const { store } = await structuredStore(remote, "remoteAuthoritative", {
          cacheDir,
          control,
          ref,
        })
        const db = await GitDb.open({ initialize: "ifMissing", snapshotPolicy: NEVER, store })
        await db.execute("CREATE TABLE ledger (id STRING PRIMARY KEY, amount INT)")
        dbs.push(db)
      }
      return { control, dbs, refs, remote }
    }

    it("publishes one envelope per participant, carrying the group identity, in one atomic push", async () => {
      const { control, dbs, refs, remote } = await group()
      const [a, b] = dbs as [GitDb, GitDb]
      const start = (await control.calls()).length
      const result = await transactAcross({ a, b }, async (tx) => {
        await tx.a.execute("INSERT INTO ledger VALUES ('e1', -5)")
        await tx.a.execute("INSERT INTO ledger VALUES ('e2', 5)")
        await tx.b.execute("INSERT INTO ledger VALUES ('e3', 7)")
        return "done"
      })
      expect(result.value).toBe("done")
      const network = await networkSince(control, start)
      expect(network).toHaveLength(1)
      expect(network[0]).toMatch(/ push --atomic /)
      const id = result.transactionId as string
      for (const [index, ref] of refs.entries()) {
        const tip = (await remote.refAt(ref)) as string
        expect(
          (
            await runGit(["--git-dir", remote.gitDir, "log", "-1", "--format=%B", tip])
          ).stdout.toString("utf8"),
        ).toContain(`GitDB-Transaction: ${id}`)
        const files = await filesAt(remote.gitDir, tip)
        const last = index === 0 ? 3 : 2
        const written = envelopeAt(files, last)
        expect(written["group"]).toEqual({ id })
        expect(written["id"]).not.toBe(id)
        expect(written["firstSequence"]).toBe(2)
        expect(await changedPaths(remote.gitDir, tip)).toEqual([
          { path: SEGMENT(last), status: "A" },
          { path: `${PREFIX}/manifest.json`, status: "M" },
        ])
        const db = dbs[index] as GitDb
        expect(db.getRevision()?.revision).toBe(tip)
        expect(replayStoredDatabase(storedDatabase(files)).digest).toBe(
          await db.getEngine().logicalStateDigest(),
        )
      }
      expect(
        canonicalJson(
          envelopeAt(
            await filesAt(remote.gitDir, (await remote.refAt(refs[0] as string)) as string),
            3,
          )["operations"],
        ),
      ).toBe(
        canonicalJson([
          { op: "insert", row: { amount: -5, id: "e1" }, table: "ledger" },
          { op: "insert", row: { amount: 5, id: "e2" }, table: "ledger" },
        ]),
      )
    })

    it("an aborted or refused participant publishes nothing on any ref", async () => {
      const { dbs, refs, remote } = await group()
      const [a, b] = dbs as [GitDb, GitDb]
      const before = await Promise.all(refs.map(async (ref) => await remote.refAt(ref)))
      await expect(
        transactAcross({ a, b }, async (tx) => {
          await tx.a.execute("INSERT INTO ledger VALUES ('e1', 1)")
          await tx.b.execute("INSERT INTO ledger VALUES (NULL, 1)")
        }),
      ).rejects.toThrow()
      await expect(
        transactAcross({ a, b }, async (tx) => {
          await tx.a.execute("INSERT INTO ledger VALUES ('e1', 1)")
          throw new Error("abort")
        }),
      ).rejects.toThrow("abort")
      expect(await Promise.all(refs.map(async (ref) => await remote.refAt(ref)))).toEqual(before)
      expect(await a.query("SELECT * FROM ledger")).toEqual([])
      // Both handles keep writing on their installed revisions.
      await a.execute("INSERT INTO ledger VALUES ('ok', 1)")
      expect(
        envelopeAt(
          await filesAt(remote.gitDir, (await remote.refAt(refs[0] as string)) as string),
          2,
        )["operations"],
      ).toEqual([{ op: "insert", row: { amount: 1, id: "ok" }, table: "ledger" }])
    })
  })
})
