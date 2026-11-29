import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import { stageCrossDatabaseTransaction } from "../src/gitdb/cross-database.js"
import {
  defineTable,
  GitDb,
  GitDbGroupPromotionError,
  GitDbHandleInvalidatedError,
  GitDbParticipantBusyError,
  GitDbParticipantSetError,
  type GitDbPinnedRevision,
  GitDbPublicationPendingError,
  GitDbPublicationUncertainError,
  GitDbReadDependencyUnsupportedError,
  GitDbRevisionWriteUnavailableError,
  type GitDbStagedRevision,
  type GitDbStore,
  LocalPlaintextStore,
  NativeGitModeConflictError,
  NativeGitPlaintextStore,
  type SnapshotPolicy,
  transactAcross,
} from "../src/index.js"
import { runGit } from "../src/native-git/git-cli.js"
import { GROUP_PARTICIPANT, groupParticipantOf } from "../src/storage/group-participant.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { type GitControl, gitControl } from "./support/git-control.js"
import { HermeticGroupPublisher, HermeticGroupRejectedError } from "./support/group-publisher.js"
import { UNRELATED_FILES } from "./support/publication-modes.js"

/**
 * Cross-database transaction staging (#30) over an explicit participant set
 * of remote-authoritative databases on one remote repository and one shared
 * bare cache. The atomic group publication itself is #31: here it is
 * injected as `HermeticGroupPublisher`, one `git push --atomic` with a
 * lease per ref against a real temporary bare remote, so the staging,
 * isolation, preparation-failure and promotion semantics are exercised end
 * to end without shipping any publisher.
 */

const Item = defineTable({
  columns: { id: "STRING", owner: "STRING", qty: "INT" },
  indexes: [{ columns: ["owner"], name: "items_owner_idx" }],
  name: "items",
  primaryKey: "id",
  row: z.object({ id: z.string(), owner: z.string(), qty: z.number() }),
})

const PREFIX = "gitdb/v1"
const CHECKPOINT = `${PREFIX}/snapshot.json`

type Fleet = {
  readonly remote: BareGitHubRemote
  readonly cacheDir: string
  readonly control: GitControl
  readonly refs: readonly string[]
  readonly dbs: readonly GitDb[]
  readonly stores: readonly NativeGitPlaintextStore[]
  readonly publisher: HermeticGroupPublisher
  readonly unrelatedBase: string
  open(ref: string, options?: { readonly snapshotPolicy?: SnapshotPolicy }): Promise<GitDb>
  store(ref: string): NativeGitPlaintextStore
}

const cleanup: (() => Promise<void>)[] = []

async function scratch(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `gitdb-cross-${label}-`))
  cleanup.push(() => rm(root, { force: true, recursive: true }))
  return root
}

async function remoteGit(remote: BareGitHubRemote, args: readonly string[]): Promise<string> {
  return (await runGit(["--git-dir", remote.gitDir, ...args])).stdout.toString("utf8").trim()
}

async function refAt(remote: BareGitHubRemote, ref: string): Promise<string | null> {
  return await remote.refAt(ref)
}

async function fileAt(remote: BareGitHubRemote, ref: string, path: string): Promise<string | null> {
  try {
    return await remoteGit(remote, ["cat-file", "blob", `${ref}:${path}`])
  } catch {
    return null
  }
}

/**
 * A remote whose `n` database refs `refs/gitdb-data/runs/r<i>` all start at
 * the default branch's commit (README plus unrelated files, also under the
 * database prefix), each initialized as a GitDB database with the `items`
 * schema and one row, all on one shared cache.
 */
async function fleet(
  n: number,
  options: { readonly snapshotPolicy?: SnapshotPolicy; readonly seed?: boolean } = {},
): Promise<Fleet> {
  const remote = await BareGitHubRemote.create("main")
  cleanup.push(() => remote.dispose())
  await remote.commitFiles(UNRELATED_FILES, "unrelated content")
  const unrelatedBase = await remote.head()
  const refs = Array.from({ length: n }, (_, i) => `refs/gitdb-data/runs/r${i}`)
  for (const ref of refs) {
    await remoteGit(remote, ["update-ref", ref, unrelatedBase])
  }
  const cacheDir = join(await scratch("cache"), "cache.git")
  const control = await gitControl(await scratch("git"), {
    lostAck: { after: true, pattern: '*" push "*', script: "exit 128" },
  })
  const stores: NativeGitPlaintextStore[] = []
  const store = (ref: string) => {
    const created = new NativeGitPlaintextStore({
      cacheDir,
      gitBinary: control.binary,
      publication: "remoteAuthoritative",
      ref,
      remote: remote.url,
    })
    stores.push(created)
    return created
  }
  const open = async (ref: string, opts: { readonly snapshotPolicy?: SnapshotPolicy } = {}) =>
    await GitDb.open({
      initialize: "ifMissing",
      store: store(ref),
      syncSchema: true,
      tables: [Item],
      ...((opts.snapshotPolicy ?? options.snapshotPolicy)
        ? { snapshotPolicy: (opts.snapshotPolicy ?? options.snapshotPolicy) as SnapshotPolicy }
        : {}),
    })
  const dbs: GitDb[] = []
  for (const [index, ref] of refs.entries()) {
    const db = await open(ref)
    if (options.seed !== false) {
      await db.table(Item).insert({ id: `seed-${index}`, owner: "seed", qty: 1 })
    }
    dbs.push(db)
  }
  return {
    cacheDir,
    control,
    dbs,
    open,
    publisher: new HermeticGroupPublisher(remote.url),
    refs,
    remote,
    store,
    stores,
    unrelatedBase,
  }
}

/** Aliases `p0..p<n-1>` for the fleet's handles. */
function participants(dbs: readonly GitDb[]): Record<string, GitDb> {
  return Object.fromEntries(dbs.map((db, index) => [`p${index}`, db]))
}

async function snapshotOf(dbs: readonly GitDb[]) {
  return await Promise.all(
    dbs.map(async (db) => ({
      indexed: await db.query("SELECT * FROM items WHERE owner = 'seed'"),
      revision: db.getRevision(),
      rows: await db.query("SELECT * FROM items ORDER BY id"),
    })),
  )
}

async function remoteRefs(f: Fleet) {
  return await Promise.all(f.refs.map(async (ref) => await refAt(f.remote, ref)))
}

/** Candidate staging refs left in the shared cache. */
async function heldCandidates(cacheDir: string): Promise<readonly string[]> {
  const listed = (
    await runGit(["--git-dir", cacheDir, "for-each-ref", "--format=%(refname)", "refs/gitdb/"])
  ).stdout
    .toString("utf8")
    .split("\n")
  return listed.filter((ref) => ref.includes("/candidate/"))
}

/** A cold remote-authoritative reader of `ref` on a fresh cache: what the remote holds. */
async function coldRows(remote: BareGitHubRemote, ref: string) {
  const db = await GitDb.open({
    store: new NativeGitPlaintextStore({
      cacheDir: join(await scratch("cold"), "cache.git"),
      publication: "remoteAuthoritative",
      ref,
      remote: remote.url,
    }),
  })
  return {
    revision: db.getRevision(),
    rows: await db.query("SELECT * FROM items ORDER BY id"),
  }
}

/**
 * Delegates to a native store (including its participant description) and
 * lets a test rewrite how candidates are staged.
 */
function tampered(
  store: NativeGitPlaintextStore,
  tamper: {
    stage?: (
      stage: NonNullable<GitDbPinnedRevision["stage"]>,
      candidate: Parameters<NonNullable<GitDbPinnedRevision["stage"]>>[0],
    ) => Promise<GitDbStagedRevision>
  },
): GitDbStore {
  const wrap = (pinned: GitDbPinnedRevision): GitDbPinnedRevision => {
    const stage = pinned.stage
    if (stage === undefined) return pinned
    return {
      ...pinned,
      stage: async (candidate) => {
        const staged = await (tamper.stage?.(stage, candidate) ?? stage(candidate))
        return { ...staged, publish: async () => wrap(await staged.publish()) }
      },
    }
  }
  return {
    [GROUP_PARTICIPANT]: () => groupParticipantOf(store),
    appendMutation: async (mutation) => await store.appendMutation(mutation),
    capabilities: store.capabilities,
    pinRevision: async (input) => wrap(await store.pinRevision(input)),
    readManifest: async () => await store.readManifest(),
    readMutations: async (segments) => await store.readMutations(segments),
    writeManifest: async (manifest) => await store.writeManifest(manifest),
  } as GitDbStore
}

describe("cross-database transaction staging (#30)", { timeout: 300_000 }, () => {
  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  })

  describe.each([2, 5, 10])("%i refs", (n) => {
    it("stages typed CRUD and SQL on every participant and promotes the group once acknowledged", async () => {
      const f = await fleet(n)
      const before = await snapshotOf(f.dbs)
      const bases = await remoteRefs(f)
      const pushesBefore = (await f.control.pushes()).length
      const gate = f.publisher.hold()
      let preparationCalls: readonly string[] = []
      const callsAtStart = (await f.control.calls()).length
      f.publisher.onPublish = async () => {
        preparationCalls = (await f.control.calls()).slice(callsAtStart)
      }
      const seenInside: unknown[] = []
      const running = stageCrossDatabaseTransaction(
        participants(f.dbs),
        async (tx) => {
          for (const [index, alias] of Object.keys(tx).entries()) {
            const p = tx[alias] as (typeof tx)[string]
            const items = p.table(Item)
            await items.insert({ id: `claim-${index}`, owner: "group", qty: index })
            await p.execute(`UPDATE items SET qty = 10 WHERE id = 'seed-${index}'`)
            // In-transaction reads see this participant's staged writes.
            seenInside.push(await items.select({ owner: "group" }))
            seenInside.push(await p.query(`SELECT qty FROM items WHERE id = 'seed-${index}'`))
            // Ordinary reads of the handle keep the committed state.
            expect(await (f.dbs[index] as GitDb).query("SELECT * FROM items ORDER BY id")).toEqual(
              before[index]?.rows,
            )
          }
          return "done"
        },
        { publisher: f.publisher },
      )
      await gate.reached
      // Every candidate is staged; the group is held before its push.
      expect(await snapshotOf(f.dbs)).toEqual(before)
      expect(await remoteRefs(f)).toEqual(bases)
      // Preparation ran no network operation and no push through the stores.
      expect(preparationCalls.filter((line) => /^(push|fetch|ls-remote) /.test(line))).toEqual([])
      gate.open()
      const result = await running
      expect(result.value).toBe("done")
      expect(f.publisher.pushes).toBe(1)
      // No store pushed anything: the only push is the group's.
      expect((await f.control.pushes()).length).toBe(pushesBefore)
      expect(seenInside).toEqual(
        Array.from({ length: n }, (_, index) => [
          [{ id: `claim-${index}`, owner: "group", qty: index }],
          [{ qty: 10 }],
        ]).flat(),
      )
      const transactionId = result.transactionId as string
      expect(transactionId).toMatch(/^[0-9a-f]{32}$/)
      expect(result.participants.map((p) => p.ref)).toEqual([...f.refs].sort())
      for (const [index, ref] of f.refs.entries()) {
        const outcome = result.participants.find((p) => p.ref === ref)
        const head = await refAt(f.remote, ref)
        expect(outcome?.revision).toBe(head)
        expect(outcome?.base).toBe(bases[index])
        expect(outcome?.writes).toBe(2)
        // Exact base: the candidate is a direct child of the expected revision.
        expect(
          await remoteGit(f.remote, ["rev-list", "--parents", "-n", "1", head as string]),
        ).toBe(`${head} ${bases[index]}`)
        expect(await remoteGit(f.remote, ["log", "-1", "--format=%B", head as string])).toContain(
          `GitDB-Transaction: ${transactionId}`,
        )
        // The due snapshot is part of the participant's own candidate.
        const checkpoint = JSON.parse((await fileAt(f.remote, ref, CHECKPOINT)) as string)
        expect(checkpoint.sequence).toBe(outcome?.sequence)
        // Unrelated files of the ref are preserved byte for byte.
        for (const [path, content] of Object.entries(UNRELATED_FILES)) {
          expect(await fileAt(f.remote, ref, path)).toBe(content.trimEnd())
        }
        const db = f.dbs[index] as GitDb
        expect(db.getRevision()?.revision).toBe(head)
        expect(db.getRevision()?.materialization.kind).toBe("published")
        const rows = await db.query("SELECT * FROM items ORDER BY id")
        expect(rows).toEqual([
          { id: `claim-${index}`, owner: "group", qty: index },
          { id: `seed-${index}`, owner: "seed", qty: 10 },
        ])
        expect(await db.query("SELECT * FROM items WHERE owner = 'group'")).toHaveLength(1)
        expect(await coldRows(f.remote, ref)).toEqual({
          revision: expect.objectContaining({ revision: head }),
          rows,
        })
      }
      expect(await heldCandidates(f.cacheDir)).toEqual([])
      // Handles are released: an ordinary write publishes on the promoted revision.
      await (f.dbs[0] as GitDb).execute(
        "INSERT INTO items (id, owner, qty) VALUES ('after', 'x', 1)",
      )
      expect((await f.control.pushes()).length).toBe(pushesBefore + 1)
    })
  })

  it("the public entry fails closed without an atomic group publisher", async () => {
    const f = await fleet(2, { seed: false })
    const bases = await remoteRefs(f)
    let called = false
    const error = await transactAcross(participants(f.dbs), async (tx) => {
      called = true
      await tx["p0"]?.execute("INSERT INTO items (id, owner, qty) VALUES ('x', 'y', 1)")
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(GitDbRevisionWriteUnavailableError)
    expect((error as Error).message).toMatch(/never published one after another/)
    expect(called).toBe(false)
    expect(await remoteRefs(f)).toEqual(bases)
    expect(await heldCandidates(f.cacheDir)).toEqual([])
    // The handles were never claimed.
    await (f.dbs[0] as GitDb).execute("INSERT INTO items (id, owner, qty) VALUES ('x', 'y', 1)")
  })

  it("refuses to publish a participant candidate individually", async () => {
    const f = await fleet(2, { seed: false })
    const bases = await remoteRefs(f)
    const before = await snapshotOf(f.dbs)
    const pushesBefore = (await f.control.pushes()).length
    const sequential = {
      publish: async (group: Parameters<HermeticGroupPublisher["publish"]>[0]) =>
        await Promise.all(
          group.candidates.map(async (candidate) => await candidate.staged.publish()),
        ),
    }
    const error = await stageCrossDatabaseTransaction(
      participants(f.dbs),
      async (tx) => {
        await tx["p0"]?.execute("INSERT INTO items (id, owner, qty) VALUES ('a', 'o', 1)")
        await tx["p1"]?.execute("INSERT INTO items (id, owner, qty) VALUES ('b', 'o', 1)")
      },
      { publisher: sequential },
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(GitDbRevisionWriteUnavailableError)
    expect((error as Error).message).toMatch(/published only together with its group/)
    expect((await f.control.pushes()).length).toBe(pushesBefore)
    expect(await remoteRefs(f)).toEqual(bases)
    expect(await snapshotOf(f.dbs)).toEqual(before)
    expect(await heldCandidates(f.cacheDir)).toEqual([])
  })

  describe("participant set validation (before anything is claimed or executed)", () => {
    async function refused(
      set: Record<string, unknown>,
      problem: string,
    ): Promise<GitDbParticipantSetError> {
      let called = false
      const error = await stageCrossDatabaseTransaction(
        set as Record<string, GitDb>,
        async () => {
          called = true
        },
        { publisher: new HermeticGroupPublisher("file:///nowhere") },
      ).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GitDbParticipantSetError)
      expect((error as GitDbParticipantSetError).problem).toBe(problem)
      expect(called).toBe(false)
      return error as GitDbParticipantSetError
    }

    it("mixed repositories, mixed caches, duplicates and ambiguous refs", async () => {
      const f = await fleet(2, { seed: false })
      const [a] = f.dbs as [GitDb, GitDb]
      const other = await fleet(1, { seed: false })
      await refused({}, "size")
      await refused({ a, b: "not a handle" }, "handle")
      await refused({ "bad alias": a }, "alias")
      await refused({ a, again: a }, "duplicateHandle")
      await refused({ a, other: other.dbs[0] }, "mixedRepository")
      // Same repository, another cache.
      const elsewhere = await GitDb.open({
        store: new NativeGitPlaintextStore({
          cacheDir: join(await scratch("cache2"), "cache.git"),
          publication: "remoteAuthoritative",
          ref: "refs/gitdb-data/runs/elsewhere",
          remote: f.remote.url,
        }),
      })
      await refused({ a, elsewhere }, "mixedCache")
      // A second handle on the same ref, with the same or a different prefix.
      const twin = await GitDb.open({ store: f.store(f.refs[0] as string) })
      await refused({ a, twin }, "duplicateRef")
      const otherPrefix = await GitDb.open({
        store: new NativeGitPlaintextStore({
          cacheDir: f.cacheDir,
          prefix: "gitdb/other",
          publication: "remoteAuthoritative",
          ref: f.refs[0] as string,
          remote: f.remote.url,
        }),
      })
      const error = await refused({ a, otherPrefix }, "duplicateRef")
      expect(error.participants).toEqual(["a", "otherPrefix"])
      // `branch: "main"` and `ref: "refs/heads/main"` are one ref.
      const viaBranch = await GitDb.open({
        store: new NativeGitPlaintextStore({
          branch: "main",
          cacheDir: f.cacheDir,
          publication: "remoteAuthoritative",
          remote: f.remote.url,
        }),
      })
      const viaRef = await GitDb.open({
        store: new NativeGitPlaintextStore({
          cacheDir: f.cacheDir,
          prefix: "gitdb/second",
          publication: "remoteAuthoritative",
          ref: "refs/heads/main",
          remote: f.remote.url,
        }),
      })
      await refused({ viaBranch, viaRef }, "duplicateRef")
      // Refs equal except for case, or nested below one another (absent refs: nothing is fetched or written).
      const absent = async (ref: string) =>
        await GitDb.open({
          store: new NativeGitPlaintextStore({
            cacheDir: f.cacheDir,
            publication: "remoteAuthoritative",
            ref,
            remote: f.remote.url,
          }),
        })
      await refused(
        {
          lower: await absent("refs/gitdb-data/case/x"),
          upper: await absent("refs/gitdb-data/case/X"),
        },
        "ambiguousRef",
      )
      await refused(
        {
          inner: await absent("refs/gitdb-data/nest/a/b"),
          outer: await absent("refs/gitdb-data/nest/a"),
        },
        "ambiguousRef",
      )
      expect(await refAt(f.remote, "refs/gitdb-data/nest/a")).toBeNull()
    })

    it("incompatible modes and stores", async () => {
      const f = await fleet(1, { seed: false })
      const [a] = f.dbs as [GitDb]
      const sync = await GitDb.open({
        store: new NativeGitPlaintextStore({
          cacheDir: f.cacheDir,
          ref: "refs/gitdb-data/runs/sync",
          remote: f.remote.url,
        }),
      })
      await refused({ a, sync }, "unsupported")
      const localFirst = await GitDb.open({
        store: new NativeGitPlaintextStore({
          bootstrap: "initialize",
          cacheDir: f.cacheDir,
          publication: "localFirst",
          ref: "refs/gitdb-data/runs/local",
          remote: f.remote.url,
        }),
      })
      await refused({ a, localFirst }, "unsupported")
      const local = await GitDb.open({
        store: new LocalPlaintextStore({ root: await scratch("local") }),
      })
      await refused({ a, local }, "unsupported")
    })
  })

  describe("unresolved and unpublished work", () => {
    it("refuses a participant with an unresolved publication attempt", async () => {
      const f = await fleet(2, { seed: false })
      await f.control.arm("lostAck")
      const lost = await (f.dbs[1] as GitDb)
        .execute("INSERT INTO items (id, owner, qty) VALUES ('lost', 'o', 1)")
        .catch((caught: unknown) => caught)
      await f.control.disarm("lostAck")
      expect(lost).toBeInstanceOf(GitDbPublicationUncertainError)
      const bases = await remoteRefs(f)
      let called = false
      const error = await stageCrossDatabaseTransaction(
        participants(f.dbs),
        async () => {
          called = true
        },
        { publisher: f.publisher },
      ).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GitDbPublicationPendingError)
      expect(called).toBe(false)
      expect(f.publisher.pushes).toBe(0)
      expect(await remoteRefs(f)).toEqual(bases)
      // The pending attempt is untouched and still resolves explicitly.
      expect(await (f.stores[1] as NativeGitPlaintextStore).readPendingPublication()).not.toBeNull()
    })

    it("refuses a participant whose cache holds unpublished local-first work", async () => {
      const f = await fleet(2, { seed: false })
      const ref = f.refs[0] as string
      const localFirst = await GitDb.open({
        store: new NativeGitPlaintextStore({
          bootstrap: "remote",
          cacheDir: f.cacheDir,
          publication: "localFirst",
          ref,
          remote: f.remote.url,
        }),
      })
      await localFirst.execute("INSERT INTO items (id, owner, qty) VALUES ('local', 'o', 1)")
      const bases = await remoteRefs(f)
      let called = false
      const error = await stageCrossDatabaseTransaction(
        participants(f.dbs),
        async () => {
          called = true
        },
        { publisher: f.publisher },
      ).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(NativeGitModeConflictError)
      expect(called).toBe(false)
      expect(await remoteRefs(f)).toEqual(bases)
    })
  })

  describe("failures before the group publication change nothing", () => {
    async function expectNothingChanged(
      f: Fleet,
      before: Awaited<ReturnType<typeof snapshotOf>>,
      bases: readonly (string | null)[],
      pushes: number,
    ) {
      expect(await snapshotOf(f.dbs)).toEqual(before)
      expect(await remoteRefs(f)).toEqual(bases)
      expect((await f.control.pushes()).length).toBe(pushes)
      expect(await heldCandidates(f.cacheDir)).toEqual([])
      // Every handle is released and writes again.
      for (const db of f.dbs) {
        await db.execute("INSERT INTO items (id, owner, qty) VALUES ('later', 'o', 1)")
      }
    }

    it("a callback error, a failed write the callback caught, and an unawaited write", async () => {
      const f = await fleet(3)
      const before = await snapshotOf(f.dbs)
      const bases = await remoteRefs(f)
      const pushes = (await f.control.pushes()).length
      const thrown = await stageCrossDatabaseTransaction(
        participants(f.dbs),
        async (tx) => {
          await tx["p0"]?.execute("INSERT INTO items (id, owner, qty) VALUES ('x', 'o', 1)")
          await tx["p1"]?.execute("INSERT INTO items (id, owner, qty) VALUES ('x', 'o', 1)")
          throw new Error("callback gave up")
        },
        { publisher: f.publisher },
      ).catch((caught: unknown) => caught)
      expect((thrown as Error).message).toBe("callback gave up")
      const caught = await stageCrossDatabaseTransaction(
        participants(f.dbs),
        async (tx) => {
          for (const p of Object.values(tx)) {
            await p.execute("INSERT INTO items (id, owner, qty) VALUES ('y', 'o', 1)")
          }
          // A write that fails; the callback swallows the error.
          await tx["p2"]
            ?.execute("INSERT INTO no_such_table (id) VALUES ('y')")
            .catch(() => undefined)
        },
        { publisher: f.publisher },
      ).catch((caught: unknown) => caught)
      expect(caught).toBeInstanceOf(Error)
      const unawaited = await stageCrossDatabaseTransaction(
        participants(f.dbs),
        async (tx) => {
          for (const p of Object.values(tx)) {
            void p
              .execute("INSERT INTO items (id, owner, qty) VALUES ('z', 'o', 1)")
              .catch(() => undefined)
          }
        },
        { publisher: f.publisher },
      )
      // Writes that never ran before the callback returned are not part of it.
      expect(unawaited.transactionId).toBeNull()
      expect(f.publisher.pushes).toBe(0)
      await expectNothingChanged(f, before, bases, pushes)
    })

    it("a snapshot encoding failure on one participant: no participant is published", async () => {
      const f = await fleet(3)
      const ref = "refs/gitdb-data/runs/tampered"
      await remoteGit(f.remote, ["update-ref", ref, f.unrelatedBase])
      const failing = await GitDb.open({
        initialize: "ifMissing",
        store: tampered(f.store(ref), {
          stage: async (stage, candidate) => {
            const snapshot = candidate.visibleSnapshot
            if (snapshot === undefined || candidate.transaction === undefined) {
              return await stage(candidate)
            }
            // A value the plaintext codec cannot encode, handed to the real store.
            return await stage({
              ...candidate,
              visibleSnapshot: {
                ...snapshot,
                tables: snapshot.tables.map((table) => ({
                  ...table,
                  rows: [{ id: 1n as unknown as string }],
                })),
              },
            })
          },
        }),
        syncSchema: true,
        tables: [Item],
      })
      const dbs = [...f.dbs, failing]
      const before = await snapshotOf(dbs)
      const bases = [...(await remoteRefs(f)), await refAt(f.remote, ref)]
      const pushesBefore = (await f.control.pushes()).length
      const error = await stageCrossDatabaseTransaction(
        participants(dbs),
        async (tx) => {
          for (const p of Object.values(tx)) {
            await p.execute("INSERT INTO items (id, owner, qty) VALUES ('g', 'o', 1)")
          }
        },
        { publisher: f.publisher },
      ).catch((caught: unknown) => caught)
      expect(String(error)).toMatch(/BigInt/)
      expect(f.publisher.publications).toHaveLength(0)
      expect((await f.control.pushes()).length).toBe(pushesBefore)
      expect(await snapshotOf(dbs)).toEqual(before)
      expect([...(await remoteRefs(f)), await refAt(f.remote, ref)]).toEqual(bases)
      expect(await heldCandidates(f.cacheDir)).toEqual([])
    })

    it("a group publication refused by the remote (one stale lease): no ref advances", async () => {
      const f = await fleet(3)
      const before = await snapshotOf(f.dbs)
      const competitor = await f.open(f.refs[2] as string)
      const gate = f.publisher.hold()
      const running = stageCrossDatabaseTransaction(
        participants(f.dbs),
        async (tx) => {
          for (const p of Object.values(tx)) {
            await p.execute("INSERT INTO items (id, owner, qty) VALUES ('g', 'o', 1)")
          }
        },
        { publisher: f.publisher },
      ).catch((caught: unknown) => caught)
      await gate.reached
      await competitor.execute("INSERT INTO items (id, owner, qty) VALUES ('c', 'o', 1)")
      const afterCompetitor = await remoteRefs(f)
      const candidates = (f.publisher.publications[0]?.candidates ?? []).map((c) => c.candidate)
      gate.open()
      expect(await running).toBeInstanceOf(HermeticGroupRejectedError)
      expect(await remoteRefs(f)).toEqual(afterCompetitor)
      for (const candidate of candidates) {
        const reachable = await remoteGit(f.remote, [
          "for-each-ref",
          "--contains",
          candidate,
          "--format=%(refname)",
        ]).catch(() => "")
        expect(reachable).toBe("")
      }
      expect(await snapshotOf(f.dbs)).toEqual(before)
      expect(await heldCandidates(f.cacheDir)).toEqual([])
    })
  })

  describe("read-only dependencies and write skew", () => {
    /** Two writers each reading one database and writing the other, from the same bases. */
    async function skew(guard: boolean) {
      const f = await fleet(2, { seed: false })
      await (f.dbs[0] as GitDb).execute(
        "INSERT INTO items (id, owner, qty) VALUES ('oncall', 'alice', 1)",
      )
      await (f.dbs[1] as GitDb).execute(
        "INSERT INTO items (id, owner, qty) VALUES ('oncall', 'bob', 1)",
      )
      const second = [await f.open(f.refs[0] as string), await f.open(f.refs[1] as string)]
      const bases = await remoteRefs(f)
      const gates = [f.publisher.hold()]
      // Invariant: at least one of the two is on call. Each writer reads the
      // other database and goes off call only if the other is still on call.
      const offCall = (handles: readonly GitDb[], read: number, write: number) =>
        stageCrossDatabaseTransaction(
          { a: handles[0] as GitDb, b: handles[1] as GitDb },
          async (tx) => {
            const reader = read === 0 ? tx.a : tx.b
            const writer = write === 0 ? tx.a : tx.b
            const [other] = await reader.query("SELECT qty FROM items WHERE id = 'oncall'")
            if (other?.["qty"] !== 1) return "kept"
            await writer.execute("UPDATE items SET qty = 0 WHERE id = 'oncall'")
            if (guard) {
              // A real conditional write on the read dependency: its lease guards the read.
              await reader.execute("UPDATE items SET qty = qty WHERE id = 'oncall'")
            }
            return "off call"
          },
          { publisher: f.publisher },
        ).catch((caught: unknown) => caught)
      const first = offCall(f.dbs, 1, 0)
      if (guard) await gates[0]?.reached
      const other = offCall(second, 0, 1)
      if (guard) {
        // Both staged on the same bases; the second publishes first.
        const result = await other
        gates[0]?.open()
        return { bases, f, results: [await first, result] }
      }
      return { bases, f, results: [await first, await other] }
    }

    it("refuses a read-only participant instead of publishing an unguarded write skew", async () => {
      const { bases, f, results } = await skew(false)
      for (const result of results) {
        expect(result).toBeInstanceOf(GitDbReadDependencyUnsupportedError)
        expect((result as GitDbReadDependencyUnsupportedError).refs).toHaveLength(1)
      }
      expect(f.publisher.publications).toHaveLength(0)
      expect(await remoteRefs(f)).toEqual(bases)
      expect(await heldCandidates(f.cacheDir)).toEqual([])
    })

    it("a guard write on the read dependency makes exactly one writer win", async () => {
      const { f, results } = await skew(true)
      const outcomes = results.map((result) => (result instanceof Error ? result.name : "ok"))
      expect(outcomes.sort()).toEqual(["HermeticGroupRejectedError", "ok"])
      const states = await Promise.all(
        f.refs.map(async (ref) => (await coldRows(f.remote, ref)).rows[0]?.["qty"]),
      )
      // The invariant holds: exactly one went off call.
      expect(states.sort()).toEqual([0, 1])
    })

    it("a transaction that writes nothing publishes nothing", async () => {
      const f = await fleet(2)
      const before = await snapshotOf(f.dbs)
      const result = await stageCrossDatabaseTransaction(
        participants(f.dbs),
        async (tx) => (await tx["p0"]?.query("SELECT * FROM items"))?.length,
        { publisher: f.publisher },
      )
      expect(result.value).toBe(1)
      expect(result.transactionId).toBeNull()
      expect(result.participants.every((p) => p.writes === 0 && p.revision === p.base)).toBe(true)
      expect(f.publisher.publications).toHaveLength(0)
      expect(await snapshotOf(f.dbs)).toEqual(before)
    })
  })

  describe("claims, queues and overlapping operations", () => {
    it("refuses direct writes and refreshes on held handles instead of deadlocking", async () => {
      const f = await fleet(2)
      const [a] = f.dbs as [GitDb, GitDb]
      const committed = await a.query("SELECT * FROM items ORDER BY id")
      const result = await stageCrossDatabaseTransaction(
        participants(f.dbs),
        async (tx) => {
          await tx["p0"]?.execute("INSERT INTO items (id, owner, qty) VALUES ('g', 'o', 1)")
          await tx["p1"]?.execute("INSERT INTO items (id, owner, qty) VALUES ('g', 'o', 1)")
          const write = await a
            .execute("INSERT INTO items (id, owner, qty) VALUES ('direct', 'o', 1)")
            .catch((caught: unknown) => caught)
          const crud = await a
            .table(Item)
            .insert({ id: "direct", owner: "o", qty: 1 })
            .catch((caught: unknown) => caught)
          const refresh = await a.refresh().catch((caught: unknown) => caught)
          const nested = await stageCrossDatabaseTransaction({ a }, async () => undefined, {
            publisher: f.publisher,
          }).catch((caught: unknown) => caught)
          return {
            errors: [write, crud, refresh, nested].map(
              (error) => error instanceof GitDbParticipantBusyError,
            ),
            read: await a.query("SELECT * FROM items ORDER BY id"),
          }
        },
        { publisher: f.publisher },
      )
      expect(result.value.errors).toEqual([true, true, true, true])
      expect(result.value.read).toEqual(committed)
      expect(f.publisher.pushes).toBe(1)
    })

    it("overlapping groups: the later claim is refused at once, disjoint groups both publish", async () => {
      const f = await fleet(4)
      const [a, b, c, d] = f.dbs as [GitDb, GitDb, GitDb, GitDb]
      const gate = f.publisher.hold()
      const write =
        (sql: string) => async (tx: Record<string, { execute(s: string): Promise<unknown> }>) => {
          for (const p of Object.values(tx)) await p.execute(sql)
        }
      const first = stageCrossDatabaseTransaction(
        { a, b },
        write("INSERT INTO items (id, owner, qty) VALUES ('g1', 'o', 1)"),
        { publisher: f.publisher },
      )
      await gate.reached
      const overlapping = await stageCrossDatabaseTransaction(
        { b, c },
        write("INSERT INTO items (id, owner, qty) VALUES ('g2', 'o', 1)"),
        { publisher: f.publisher },
      ).catch((caught: unknown) => caught)
      expect(overlapping).toBeInstanceOf(GitDbParticipantBusyError)
      // c was never claimed by the refused group.
      const disjoint = await stageCrossDatabaseTransaction(
        { c, d },
        write("INSERT INTO items (id, owner, qty) VALUES ('g3', 'o', 1)"),
        { publisher: f.publisher },
      )
      expect(disjoint.transactionId).not.toBeNull()
      gate.open()
      expect((await first).transactionId).not.toBeNull()
      expect(f.publisher.pushes).toBe(2)
      for (const [db, id] of [
        [a, "g1"],
        [b, "g1"],
        [c, "g3"],
        [d, "g3"],
      ] as const) {
        expect(await db.query(`SELECT id FROM items WHERE id = '${id}'`)).toHaveLength(1)
      }
      expect(await b.query("SELECT id FROM items WHERE id = 'g2'")).toHaveLength(0)
    })

    it("work queued before the claim, including a refresh racing a remote advance, finishes first", async () => {
      const f = await fleet(2)
      const [a, b] = f.dbs as [GitDb, GitDb]
      const other = await f.open(f.refs[1] as string)
      await other.execute("INSERT INTO items (id, owner, qty) VALUES ('remote', 'o', 1)")
      const advanced = await refAt(f.remote, f.refs[1] as string)
      // Queued before the claim: an ordinary write on a and a refresh of b.
      const queuedWrite = a.execute("INSERT INTO items (id, owner, qty) VALUES ('queued', 'o', 1)")
      const queuedRefresh = b.refresh()
      const result = await stageCrossDatabaseTransaction(
        { a, b },
        async (tx) => {
          const seen = [
            await tx.a.query("SELECT id FROM items WHERE id = 'queued'"),
            await tx.b.query("SELECT id FROM items WHERE id = 'remote'"),
          ]
          await tx.a.execute("INSERT INTO items (id, owner, qty) VALUES ('g', 'o', 1)")
          await tx.b.execute("INSERT INTO items (id, owner, qty) VALUES ('g', 'o', 1)")
          return seen
        },
        { publisher: f.publisher },
      )
      await queuedWrite
      expect((await queuedRefresh).revision).toBe(advanced)
      expect(result.value).toEqual([[{ id: "queued" }], [{ id: "remote" }]])
      expect(result.participants.find((p) => p.alias === "b")?.base).toBe(advanced)
      expect(await b.query("SELECT id FROM items ORDER BY id")).toEqual([
        { id: "g" },
        { id: "remote" },
        { id: "seed-1" },
      ])
    })
  })

  it("readers keep committed rows, revisions and indexes until the one group promotion", async () => {
    const f = await fleet(3)
    const before = await snapshotOf(f.dbs)
    const gate = f.publisher.hold()
    const running = stageCrossDatabaseTransaction(
      participants(f.dbs),
      async (tx) => {
        for (const p of Object.values(tx)) {
          await p.table(Item).upsert({ id: "seed-x", owner: "seed", qty: 7 })
        }
      },
      { publisher: f.publisher },
    )
    await gate.reached
    for (let round = 0; round < 3; round += 1) {
      expect(await snapshotOf(f.dbs)).toEqual(before)
    }
    gate.open()
    await running
    const after = await snapshotOf(f.dbs)
    for (const [index, state] of after.entries()) {
      expect(state.revision?.revision).toBe(await refAt(f.remote, f.refs[index] as string))
      expect(state.indexed).toHaveLength(2)
    }
  })

  it("invalidates every participant as a group when the acknowledgement cannot be installed", async () => {
    const f = await fleet(3)
    const before = await snapshotOf(f.dbs)
    // The group is pushed atomically, but one acknowledged pin is not its candidate.
    f.publisher.tamper = async (published, group) => {
      const stale = await (group.candidates[1]?.store.pinRevision?.({
        freshness: "cached",
      }) as Promise<GitDbPinnedRevision>)
      await published[1]?.release()
      return published.map((pin, index) => (index === 1 ? stale : pin))
    }
    const error = await stageCrossDatabaseTransaction(
      participants(f.dbs),
      async (tx) => {
        for (const p of Object.values(tx)) {
          await p.execute("INSERT INTO items (id, owner, qty) VALUES ('g', 'o', 1)")
        }
      },
      { publisher: f.publisher },
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(GitDbGroupPromotionError)
    expect((error as GitDbGroupPromotionError).refs).toEqual([...f.refs].sort())
    const heads = await remoteRefs(f)
    for (const [index, db] of f.dbs.entries()) {
      // Nothing was installed on any handle ...
      expect(db.getRevision()).toEqual(before[index]?.revision)
      // ... and every handle refuses to serve until it is refreshed.
      await expect(db.query("SELECT * FROM items")).rejects.toBeInstanceOf(
        GitDbHandleInvalidatedError,
      )
      await expect(
        db.execute("INSERT INTO items (id, owner, qty) VALUES ('w', 'o', 1)"),
      ).rejects.toBeInstanceOf(GitDbHandleInvalidatedError)
    }
    // A cached refresh would serve the pre-transaction base from the cache
    // (no acknowledged pin was confirmed): it is refused and changes nothing.
    for (const [index, db] of f.dbs.entries()) {
      const cached = await db.refresh({ freshness: "cached" }).catch((caught: unknown) => caught)
      expect(cached).toBeInstanceOf(GitDbHandleInvalidatedError)
      expect((cached as Error).cause).toBe(
        await db.query("SELECT 1").catch((caught: unknown) => caught),
      )
      expect(db.getRevision()).toEqual(before[index]?.revision)
      await expect(db.query("SELECT * FROM items")).rejects.toBeInstanceOf(
        GitDbHandleInvalidatedError,
      )
      // A target other than the acknowledged candidate is refused too.
      await expect(
        db.refresh({ target: before[index]?.revision?.revision as string }),
      ).rejects.toBeInstanceOf(GitDbHandleInvalidatedError)
    }
    // A validating refresh that does not reach the acknowledged candidate
    // (the remote rewound to the base) fails and keeps the handle invalidated.
    const rewound = f.refs[0] as string
    await remoteGit(f.remote, ["update-ref", rewound, before[0]?.revision?.revision as string])
    await expect(f.dbs[0]?.refresh()).rejects.toThrow()
    expect(f.dbs[0]?.getRevision()).toEqual(before[0]?.revision)
    await expect(f.dbs[0]?.query("SELECT * FROM items")).rejects.toBeInstanceOf(
      GitDbHandleInvalidatedError,
    )
    await remoteGit(f.remote, ["update-ref", rewound, heads[0] as string])
    for (const [index, db] of f.dbs.entries()) {
      const refreshed = await db.refresh()
      expect(refreshed.revision).toBe(heads[index])
      expect(await db.query("SELECT id FROM items WHERE id = 'g'")).toEqual([{ id: "g" }])
    }
    expect(await heldCandidates(f.cacheDir)).toEqual([])
  })

  it("a later acknowledgement whose install reads throw installs no participant", async () => {
    const f = await fleet(3)
    const before = await snapshotOf(f.dbs)
    // The group is pushed atomically and every acknowledgement is the right
    // candidate with the right manifest, but the last one cannot report its
    // segment identities.
    f.publisher.tamper = async (published) =>
      published.map((pin, index) =>
        index === published.length - 1
          ? {
              ...pin,
              segmentIdentity: () => {
                throw new Error("segment identity unavailable")
              },
            }
          : pin,
      )
    const error = await stageCrossDatabaseTransaction(
      participants(f.dbs),
      async (tx) => {
        for (const p of Object.values(tx)) {
          await p.execute("INSERT INTO items (id, owner, qty) VALUES ('g', 'o', 1)")
        }
      },
      { publisher: f.publisher },
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(GitDbGroupPromotionError)
    expect((error as Error).message).toContain("segment identity unavailable")
    const heads = await remoteRefs(f)
    for (const [index, db] of f.dbs.entries()) {
      // The remote holds the candidates, but no handle moved off its base ...
      expect(heads[index]).not.toBe(before[index]?.revision?.revision)
      expect(db.getRevision()).toEqual(before[index]?.revision)
      // ... and every handle fails closed.
      await expect(db.query("SELECT * FROM items")).rejects.toBeInstanceOf(
        GitDbHandleInvalidatedError,
      )
      await expect(
        db.execute("INSERT INTO items (id, owner, qty) VALUES ('w', 'o', 1)"),
      ).rejects.toBeInstanceOf(GitDbHandleInvalidatedError)
    }
    for (const [index, db] of f.dbs.entries()) {
      const refreshed = await db.refresh()
      expect(refreshed.revision).toBe(heads[index])
      expect(await db.query("SELECT id FROM items WHERE id = 'g'")).toEqual([{ id: "g" }])
      await db.execute("INSERT INTO items (id, owner, qty) VALUES ('after', 'o', 1)")
    }
    expect(await heldCandidates(f.cacheDir)).toEqual([])
  })
})
