import { chmod, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { ConfigError } from "../src/errors.js"
import {
  cleanNativeGitCache,
  deleteDatabase,
  discoverNativeGitRefs,
  GitDb,
  GitDbDatabaseExistsError,
  GitDbDatabaseNotFoundError,
  GitDbGroupPublicationPendingError,
  GitDbGroupPublicationUncertainError,
  GitDbGroupTransportUnsupportedError,
  GitDbMultiRefConflictError,
  GitDbParticipantSetError,
  GitDbPublicationPendingError,
  GitDbPublicationUncertainError,
  GitDbRevisionConflictError,
  moveDatabase,
  NativeGitModeConflictError,
  NativeGitPlaintextStore,
  readPendingGroupPublications,
  resolveGroupPublication,
  transactAcross,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { classifyGroupPush } from "../src/native-git/native-git-group-publication.js"
import { type BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { KILL_PARENT, supportProcess } from "./support/git-control.js"
import {
  cleanup,
  coldRows,
  type Fleet,
  fleet,
  Item,
  refAt,
  remoteGit,
  scratch,
} from "./support/group-fleet.js"

/**
 * Database lifecycle (#39) through the public API: conditional deletion,
 * atomic archive/restore moves, lifecycle participants of cross-database
 * transactions (including writing the moved database in the same
 * transaction), durable recovery of lifecycle groups, the lifecycle-aware
 * open and safe cache cleanup, against real temporary reftable bare remotes
 * over `file://` (the certified #31 transport) and the shared #30/#31 fleet.
 */

const FAULTS = {
  /** The real push runs, then its report is lost (exit 128). */
  lostAck: { after: true, pattern: '*" push --atomic "*', script: "exit 128" },
  /** The push never runs and reports a failure: a lost report with nothing sent. */
  noPush: { pattern: '*" push --atomic "*', script: "exit 128" },
  killAfterPush: { after: true, pattern: '*" push --atomic "*', script: KILL_PARENT },
  /** The push fence cannot run (its probe fails). */
  noFence: { pattern: '*" hook run pre-push "*', script: "exit 1" },
  killBeforePush: { pattern: '*" push --atomic "*', script: KILL_PARENT },
  /** A single-ref push's report is lost after it ran (Phase 3 pending attempt). */
  singleLostAck: {
    after: true,
    pattern: '*" push --porcelain "*',
    script: "exit 128",
  },
  singleNoPush: { pattern: '*" push --porcelain "*', script: "exit 128" },
} as const

const ARCHIVE = (index: number) => `refs/gitdb-data/archive/r${index}`
const ACTIVE = "refs/gitdb-data/runs/"
const ARCHIVED = "refs/gitdb-data/archive/"

async function certified(n: number, options: Parameters<typeof fleet>[1] = {}): Promise<Fleet> {
  return await fleet(n, { faults: FAULTS, refFormat: "reftable", ...options })
}

async function networkSince(f: { control: Fleet["control"] }, start: number) {
  return (await f.control.calls())
    .slice(start)
    .filter((line) => /(?:^| )(fetch|push|ls-remote|clone)(?: |$)/.test(line))
}

async function allRefs(remote: BareGitHubRemote): Promise<Readonly<Record<string, string>>> {
  const listed = (await remoteGit(remote, ["for-each-ref", "--format=%(refname) %(objectname)"]))
    .split("\n")
    .filter(Boolean)
  return Object.fromEntries(listed.map((line) => line.split(" ") as [string, string]))
}

async function journal(cacheDir: string) {
  const listed = (
    await runGit([
      "--git-dir",
      cacheDir,
      "for-each-ref",
      "--format=%(refname)",
      "refs/gitdb/groups/",
    ])
  ).stdout
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
  const of = (kind: string) => listed.filter((ref) => ref.startsWith(`refs/gitdb/groups/${kind}/`))
  return {
    attempts: of("attempts"),
    blocks: of("blocks"),
    settled: of("settled"),
    violations: of("violations"),
  }
}

async function confirmedOf(f: Fleet, ref: string, cacheDir = f.cacheDir): Promise<string | null> {
  const store = new NativeGitPlaintextStore({
    cacheDir,
    publication: "remoteAuthoritative",
    ref,
    remote: f.remote.url,
  })
  const result = await runGitAllowFailure([
    "--git-dir",
    cacheDir,
    "rev-parse",
    "--verify",
    "--quiet",
    store.confirmedRevisionRef,
  ])
  return result.exitCode === 0 ? result.stdout.toString("utf8").trim() : null
}

async function revList(remote: BareGitHubRemote, ref: string): Promise<string> {
  return await remoteGit(remote, ["rev-list", "--topo-order", ref])
}

async function parentsOf(remote: BareGitHubRemote, commit: string): Promise<readonly string[]> {
  return (await remoteGit(remote, ["rev-list", "--parents", "-n", "1", commit])).split(" ").slice(1)
}

async function messageOf(remote: BareGitHubRemote, commit: string): Promise<string> {
  return await remoteGit(remote, ["log", "-1", "--format=%B", commit])
}

async function existsIn(gitDir: string, oid: string): Promise<boolean> {
  return (await runGitAllowFailure(["--git-dir", gitDir, "cat-file", "-e", oid])).exitCode === 0
}

async function installHook(remote: BareGitHubRemote, name: string, script: string) {
  const path = join(remote.gitDir, "hooks", name)
  await mkdir(join(remote.gitDir, "hooks"), { recursive: true })
  await writeFile(path, `#!/bin/sh\n${script}\n`)
  await chmod(path, 0o755)
}

/** A store of `ref` on the fleet's cache, through its logging Git wrapper. */
function storeOf(f: Fleet, ref: string, cacheDir = f.cacheDir) {
  return new NativeGitPlaintextStore({
    cacheDir,
    gitBinary: f.control.binary,
    publication: "remoteAuthoritative",
    ref,
    remote: f.remote.url,
  })
}

async function rowsOf(db: GitDb) {
  return await db.query("SELECT * FROM items ORDER BY id")
}

async function caught<T>(promise: Promise<T>): Promise<unknown> {
  return await promise.then(
    () => new Error("expected a rejection"),
    (error: unknown) => error,
  )
}

describe("database lifecycle (#39)", { timeout: 600_000 }, () => {
  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    while (cleanup.length > 0) await cleanup.pop()?.()
  })

  describe("conditional deletion", () => {
    it("deletes at the exact expected revision in one push and retires the handle", async () => {
      const f = await certified(3)
      const [r0] = f.refs as [string]
      const db = f.dbs[0] as GitDb
      const before = await allRefs(f.remote)
      const base = db.getRevision()?.revision as string
      expect(await confirmedOf(f, r0)).toBe(base)
      const start = (await f.control.calls()).length
      const result = await deleteDatabase(db, { expectedRevision: base })
      expect(result).toMatchObject({ destination: null, expectedRevision: base, ref: r0 })
      const network = await networkSince(f, start)
      expect(network.length).toBe(1)
      expect(network[0]).toMatch(/ push --atomic /)
      expect(network[0]).toContain(`--force-with-lease=${r0}:${base}`)
      expect(network[0]).toContain(` :${r0}`)
      // Only r0 changed on the remote.
      const after = await allRefs(f.remote)
      const { [r0]: deleted, ...rest } = before
      expect(deleted).toBe(base)
      expect(after).toEqual(rest)
      // The handle is retired: no query, write or refresh.
      for (const attempt of [
        db.query("SELECT * FROM items") as Promise<unknown>,
        db.execute("INSERT INTO items (id, owner, qty) VALUES ('x', 'x', 1)"),
        db.refresh(),
      ]) {
        const error = await caught(attempt)
        expect(error).toBeInstanceOf(GitDbDatabaseNotFoundError)
        expect((error as GitDbDatabaseNotFoundError).reason).toBe("retired")
      }
      expect(db.getRevision()?.revision).toBe(base)
      // Settled durably; no attempt or block; the source's confirmed pin released.
      expect(await journal(f.cacheDir)).toEqual({
        attempts: [],
        blocks: [],
        settled: [`refs/gitdb/groups/settled/${result.transactionId}`],
        violations: [],
      })
      expect(await confirmedOf(f, r0)).toBeNull()
      expect(await readPendingGroupPublications({ cacheDir: f.cacheDir })).toEqual([])
      // Other databases keep working.
      await (f.dbs[1] as GitDb).table(Item).insert({ id: "after", owner: "o", qty: 1 })
    })

    it("refuses a stale expected revision with the #29 conflict and changes nothing", async () => {
      const f = await certified(2)
      const [r0] = f.refs as [string]
      const db = f.dbs[0] as GitDb
      const base = db.getRevision()?.revision as string
      const peer = await f.peer([r0])
      await (peer.dbs[0] as GitDb).table(Item).insert({ id: "peer", owner: "p", qty: 1 })
      const advanced = await refAt(f.remote, r0)
      const before = await allRefs(f.remote)
      const start = (await f.control.calls()).length
      const error = await caught(deleteDatabase(db, { expectedRevision: base }))
      expect(error).toBeInstanceOf(GitDbMultiRefConflictError)
      const conflict = error as GitDbMultiRefConflictError
      expect(conflict.participants).toEqual([
        expect.objectContaining({
          expectedRevision: base,
          identity: expect.objectContaining({ ref: r0 }),
          observed: { revision: advanced, status: "observed" },
          state: "stale",
        }),
      ])
      expect(await allRefs(f.remote)).toEqual(before)
      // One fenced push attempt (nothing sent) and one observation fetch.
      const network = await networkSince(f, start)
      expect(network.filter((line) => / push /.test(line)).length).toBe(1)
      expect(network.filter((line) => / fetch /.test(line)).length).toBe(1)
      // Not retired: refresh, re-evaluate and delete explicitly at the new revision.
      await db.refresh({ target: advanced as string })
      const deleted = await deleteDatabase(db, { expectedRevision: advanced as string })
      expect(deleted.expectedRevision).toBe(advanced)
      expect(await refAt(f.remote, r0)).toBeNull()
    })

    it("defines missing, uninitialized, mismatched and repeated requests", async () => {
      const f = await certified(2)
      const [r0, r1] = f.refs as [string, string]
      const base = f.dbs[0]?.getRevision()?.revision as string
      // A handle of a ref that does not exist: not found, nothing sent.
      const absent = await GitDb.open({ store: storeOf(f, "refs/gitdb-data/runs/never") })
      let start = (await f.control.calls()).length
      const missing = await caught(deleteDatabase(absent, { expectedRevision: "a".repeat(40) }))
      expect(missing).toBeInstanceOf(GitDbDatabaseNotFoundError)
      expect((missing as GitDbDatabaseNotFoundError).reason).toBe("absent")
      // A ref without a database (only unrelated files): not found.
      await remoteGit(f.remote, ["update-ref", "refs/gitdb-data/runs/plain", f.unrelatedBase])
      const plain = await GitDb.open({ store: storeOf(f, "refs/gitdb-data/runs/plain") })
      const uninitialized = await caught(
        moveDatabase(plain, { expectedRevision: f.unrelatedBase, to: ARCHIVE(9) }),
      )
      expect((uninitialized as GitDbDatabaseNotFoundError).reason).toBe("uninitialized")
      // Exact-only expectations, checked before anything is published.
      for (const expectedRevision of [base.slice(0, 12), "b".repeat(40)]) {
        expect(
          await caught(deleteDatabase(f.dbs[0] as GitDb, { expectedRevision })),
        ).toBeInstanceOf(ConfigError)
      }
      expect(
        await caught(deleteDatabase(f.dbs[0] as GitDb, {} as { expectedRevision: string })),
      ).toBeInstanceOf(ConfigError)
      expect((await networkSince(f, start)).filter((line) => / push /.test(line))).toEqual([])
      expect(await refAt(f.remote, r0)).toBe(base)
      // A stale handle of r0 on another cache, opened before the deletion.
      const peer = await f.peer([r0])
      await deleteDatabase(f.dbs[0] as GitDb, { expectedRevision: base })
      // Repeated through the same (retired) handle: not found, no network.
      start = (await f.control.calls()).length
      const repeated = await caught(deleteDatabase(f.dbs[0] as GitDb, { expectedRevision: base }))
      expect((repeated as GitDbDatabaseNotFoundError).reason).toBe("retired")
      expect(await networkSince(f, start)).toEqual([])
      // Repeated through the stale handle: the #29 conflict (observed absent), nothing changed.
      const stale = peer.dbs[0] as GitDb
      const again = await caught(deleteDatabase(stale, { expectedRevision: base }))
      expect(again).toBeInstanceOf(GitDbMultiRefConflictError)
      expect((again as GitDbMultiRefConflictError).participants[0]).toMatchObject({
        observed: { revision: null, status: "observed" },
        state: "stale",
      })
      // A stale writer cannot recreate it.
      const write = await caught(stale.table(Item).insert({ id: "zombie", owner: "z", qty: 1 }))
      expect(write).toBeInstanceOf(GitDbRevisionConflictError)
      expect(await refAt(f.remote, r0)).toBeNull()
      // The lifecycle-aware open reports it missing (deleted for the cache that had verified it).
      const reopened = await caught(GitDb.openExisting({ store: storeOf(f, r0) }))
      expect((reopened as GitDbDatabaseNotFoundError).reason).toBe("absent")
      const verified = await caught(
        GitDb.openExisting({
          store: new NativeGitPlaintextStore({
            cacheDir: peer.cacheDir,
            publication: "remoteAuthoritative",
            ref: r0,
            remote: f.remote.url,
          }),
        }),
      )
      expect((verified as GitDbDatabaseNotFoundError).reason).toBe("deleted")
      expect(await refAt(f.remote, r0)).toBeNull()
      expect(await refAt(f.remote, r1)).not.toBeNull()
    })
  })

  describe("atomic archive and restore", () => {
    it("moves in one atomic push with the identical commit and history, and restores", async () => {
      const f = await certified(3)
      const [r0] = f.refs as [string]
      const db = f.dbs[0] as GitDb
      const base = db.getRevision()?.revision as string
      const history = await revList(f.remote, r0)
      const rows = await rowsOf(db)
      const others = await allRefs(f.remote)
      const start = (await f.control.calls()).length
      const moved = await moveDatabase(db, { expectedRevision: base, to: ARCHIVE(0) })
      expect(moved.destination).toEqual({ ref: ARCHIVE(0), revision: base })
      const network = await networkSince(f, start)
      expect(network.length).toBe(1)
      expect(network[0]).toMatch(/ push --atomic /)
      expect(network[0]).toContain(`--force-with-lease=${ARCHIVE(0)}:`)
      expect(network[0]).toContain(`--force-with-lease=${r0}:${base}`)
      expect(await refAt(f.remote, r0)).toBeNull()
      expect(await refAt(f.remote, ARCHIVE(0))).toBe(base)
      expect(await revList(f.remote, ARCHIVE(0))).toBe(history)
      const { [r0]: _source, ...unchanged } = others
      expect(await allRefs(f.remote)).toEqual({ ...unchanged, [ARCHIVE(0)]: base })
      expect((await caught(db.query("SELECT 1"))) as GitDbDatabaseNotFoundError).toMatchObject({
        movedTo: ARCHIVE(0),
        reason: "retired",
      })
      // Discovery: the active prefix excludes it, the archive prefix lists it.
      const active = await discoverNativeGitRefs({ prefix: ACTIVE, remote: f.remote.url })
      const archived = await discoverNativeGitRefs({ prefix: ARCHIVED, remote: f.remote.url })
      expect(active.refs.map((entry) => entry.ref)).toEqual(f.refs.slice(1))
      expect(archived.refs).toEqual([{ advertised: base, ref: ARCHIVE(0) }])
      // The cache confirmed the destination and released the source.
      expect(await confirmedOf(f, ARCHIVE(0))).toBe(base)
      expect(await confirmedOf(f, r0)).toBeNull()
      // An explicit archive open, cached (zero network) and validated.
      const cachedStart = (await f.control.calls()).length
      const cached = await GitDb.openExisting({
        freshness: "cached",
        store: storeOf(f, ARCHIVE(0)),
      })
      expect(await networkSince(f, cachedStart)).toEqual([])
      expect(await rowsOf(cached)).toEqual(rows)
      const archive = await GitDb.openExisting({ store: storeOf(f, ARCHIVE(0)) })
      expect(archive.getRevision()?.revision).toBe(base)
      // Restore: back to active discovery with the same commit.
      const restored = await moveDatabase(archive, { expectedRevision: base, to: r0 })
      expect(restored.destination).toEqual({ ref: r0, revision: base })
      expect(await refAt(f.remote, ARCHIVE(0))).toBeNull()
      expect(await refAt(f.remote, r0)).toBe(base)
      expect(
        (await discoverNativeGitRefs({ prefix: ACTIVE, remote: f.remote.url })).refs.map(
          (entry) => entry.ref,
        ),
      ).toEqual(f.refs)
      const back = await GitDb.openExisting({ store: storeOf(f, r0) })
      expect(await rowsOf(back)).toEqual(rows)
      await back.table(Item).insert({ id: "restored", owner: "o", qty: 1 })
      expect(await refAt(f.remote, r0)).not.toBe(base)
    })

    it("refuses an existing destination, also at the same revision, and a stale or absent source, changing neither ref", async () => {
      const f = await certified(2)
      const [r0, r1] = f.refs as [string, string]
      const db = f.dbs[0] as GitDb
      const base = db.getRevision()?.revision as string
      const other = await refAt(f.remote, r1)
      const expectConflict = async (states: Readonly<Record<string, string>>) => {
        const before = await allRefs(f.remote)
        const start = (await f.control.calls()).length
        const error = await caught(moveDatabase(db, { expectedRevision: base, to: ARCHIVE(0) }))
        expect(error).toBeInstanceOf(GitDbMultiRefConflictError)
        const conflict = error as GitDbMultiRefConflictError
        for (const [ref, state] of Object.entries(states)) {
          expect(conflict.participants.find((entry) => entry.identity.ref === ref)?.state).toBe(
            state,
          )
        }
        expect(await allRefs(f.remote)).toEqual(before)
        expect(
          (await networkSince(f, start)).filter((line) => / push /.test(line)).length,
        ).toBeLessThanOrEqual(1)
      }
      // The destination exists at another revision.
      await remoteGit(f.remote, ["update-ref", ARCHIVE(0), other as string])
      await expectConflict({ [ARCHIVE(0)]: "stale", [r0]: "notShownStale" })
      // The destination exists at exactly the moved revision: Git would skip
      // it as up to date without checking its lease; the push fence refuses.
      await remoteGit(f.remote, ["update-ref", ARCHIVE(0), base])
      await expectConflict({ [ARCHIVE(0)]: "stale", [r0]: "notShownStale" })
      await remoteGit(f.remote, ["update-ref", "-d", ARCHIVE(0)])
      // The source was deleted (already absent): no destination is created.
      await remoteGit(f.remote, ["update-ref", "-d", r0])
      await expectConflict({ [r0]: "stale" })
      expect(await refAt(f.remote, ARCHIVE(0))).toBeNull()
      // The source moved on.
      await remoteGit(f.remote, ["update-ref", r0, other as string])
      await expectConflict({ [r0]: "stale" })
      await remoteGit(f.remote, ["update-ref", r0, base])
      // A server-side race after the client's checks: the source deleted,
      // the source recreated elsewhere, the destination created at the same
      // revision, between the advertisement and receive-pack's transaction.
      for (const [kind, race] of [
        ["sourceDeleted", `git update-ref -d ${r0}`],
        ["sourceMoved", `git update-ref ${r0} ${other}`],
        ["destinationCreated", `git update-ref ${ARCHIVE(0)} ${base}`],
      ] as const) {
        await installHook(
          f.remote,
          "pre-receive",
          `unset GIT_QUARANTINE_PATH\n${race}\ncat >/dev/null\nexit 0`,
        )
        const before = await allRefs(f.remote)
        const error = await caught(moveDatabase(db, { expectedRevision: base, to: ARCHIVE(0) }))
        expect(error).toBeInstanceOf(GitDbMultiRefConflictError)
        // Exactly the hook's change, nothing of the move.
        const after = await allRefs(f.remote)
        if (kind === "sourceDeleted") {
          const { [r0]: _gone, ...rest } = before
          expect(after).toEqual(rest)
        } else if (kind === "destinationCreated") {
          expect(after).toEqual({ ...before, [ARCHIVE(0)]: base })
        } else {
          expect(after).toEqual({ ...before, [r0]: other })
        }
        await installHook(f.remote, "pre-receive", "exit 0")
        await remoteGit(f.remote, ["update-ref", r0, base])
        await runGitAllowFailure(["--git-dir", f.remote.gitDir, "update-ref", "-d", ARCHIVE(0)])
      }
      // The handle was never retired: the move succeeds once the remote is back.
      await moveDatabase(db, { expectedRevision: base, to: ARCHIVE(0) })
      expect(await refAt(f.remote, ARCHIVE(0))).toBe(base)
    })

    it("refuses a destination that is a participant, the source itself, or nested", async () => {
      const f = await certified(2)
      const [r0, r1] = f.refs as [string, string]
      const base = f.dbs[0]?.getRevision()?.revision as string
      const start = (await f.control.calls()).length
      for (const to of [r0, `${r0}/nested`, r0.toUpperCase().replace("REFS/", "refs/")]) {
        const error = await caught(moveDatabase(f.dbs[0] as GitDb, { expectedRevision: base, to }))
        expect(error instanceof ConfigError || error instanceof GitDbParticipantSetError).toBe(true)
      }
      const error = await caught(
        transactAcross({ a: f.dbs[0] as GitDb, b: f.dbs[1] as GitDb }, async (tx) => {
          tx.a.moveTo(r1)
          await tx.b.table(Item).insert({ id: "x", owner: "x", qty: 1 })
        }),
      )
      expect(error).toBeInstanceOf(GitDbParticipantSetError)
      expect((error as GitDbParticipantSetError).problem).toBe("duplicateRef")
      for (const bad of ["main", "refs/gitdb/x", "refs/tags/x"]) {
        expect(
          await caught(moveDatabase(f.dbs[0] as GitDb, { expectedRevision: base, to: bad })),
        ).toBeInstanceOf(ConfigError)
      }
      expect((await networkSince(f, start)).filter((line) => / push /.test(line))).toEqual([])
      expect(await refAt(f.remote, r0)).toBe(base)
    })
  })

  describe("lifecycle participants of cross-database transactions", () => {
    for (const direction of ["archive", "restore"] as const) {
      it(`writes and ${direction}s the same database with an index update in one atomic push`, async () => {
        const f = await certified(2)
        const [, r1] = f.refs as [string, string]
        let log = f.dbs[0] as GitDb
        const index = f.dbs[1] as GitDb
        let from = f.refs[0] as string
        let to = ARCHIVE(0)
        if (direction === "restore") {
          await moveDatabase(log, {
            expectedRevision: log.getRevision()?.revision as string,
            to: ARCHIVE(0),
          })
          log = await GitDb.openExisting({ store: storeOf(f, ARCHIVE(0)) })
          ;[from, to] = [ARCHIVE(0), f.refs[0] as string]
        }
        const base = log.getRevision()?.revision as string
        const indexBase = index.getRevision()?.revision as string
        const history = await revList(f.remote, from)
        const start = (await f.control.calls()).length
        const result = await transactAcross({ index, log }, async (tx) => {
          await tx.log.table(Item).insert({ id: direction, owner: "log", qty: 1 })
          tx.log.moveTo(to, { expectedRevision: base })
          await tx.index.table(Item).insert({ id: `${direction}-entry`, owner: "index", qty: 1 })
        })
        const network = await networkSince(f, start)
        expect(network.length).toBe(1)
        expect(network[0]).toMatch(/ push --atomic /)
        const id = result.transactionId as string
        const moved = result.participants.find((entry) => entry.alias === "log")
        expect(moved).toMatchObject({
          base,
          lifecycle: { operation: "move", ref: to },
          revision: null,
        })
        const candidate = (moved?.lifecycle as { revision: string }).revision
        // The destination is the newly staged commit, a direct child of the
        // exact source revision, carrying the transaction trailer.
        expect(await refAt(f.remote, from)).toBeNull()
        expect(await refAt(f.remote, to)).toBe(candidate)
        expect(await parentsOf(f.remote, candidate)).toEqual([base])
        expect(await messageOf(f.remote, candidate)).toContain(`GitDB-Transaction: ${id}`)
        expect(await revList(f.remote, to)).toBe(`${candidate}\n${history}`)
        const indexTip = (await refAt(f.remote, r1)) as string
        expect(await parentsOf(f.remote, indexTip)).toEqual([indexBase])
        expect(await messageOf(f.remote, indexTip)).toContain(`GitDB-Transaction: ${id}`)
        // Committed state.
        const atDestination = await coldRows(f.remote, to)
        expect(atDestination.rows.map((row) => row["id"])).toContain(direction)
        expect((await rowsOf(index)).map((row) => row["id"])).toContain(`${direction}-entry`)
        expect(index.getRevision()?.revision).toBe(indexTip)
        expect((await caught(log.query("SELECT 1"))) as GitDbDatabaseNotFoundError).toMatchObject({
          movedTo: to,
          reason: "retired",
        })
        expect(await confirmedOf(f, to)).toBe(candidate)
        expect(await confirmedOf(f, from)).toBeNull()
        expect((await journal(f.cacheDir)).blocks).toEqual([])
      })
    }

    it("a stale other participant, a stale source or an existing destination fails the whole group", async () => {
      const f = await certified(3)
      const [r0, r1, r2] = f.refs as [string, string, string]
      const log = f.dbs[0] as GitDb
      const index = f.dbs[1] as GitDb
      const base = log.getRevision()?.revision as string
      const run = async () =>
        await caught(
          transactAcross({ index, log }, async (tx) => {
            await tx.log.table(Item).insert({ id: "archived", owner: "log", qty: 1 })
            tx.log.moveTo(ARCHIVE(0))
            await tx.index.table(Item).insert({ id: "entry", owner: "index", qty: 1 })
          }),
        )
      const peer = await f.peer([r0, r1])
      const scenarios: readonly (readonly [string, () => Promise<void>, () => Promise<void>])[] = [
        [
          r1,
          async () => {
            await (peer.dbs[1] as GitDb).table(Item).insert({ id: "p1", owner: "p", qty: 1 })
          },
          async () => {
            await index.refresh()
          },
        ],
        [
          ARCHIVE(0),
          async () => {
            await remoteGit(f.remote, ["update-ref", ARCHIVE(0), base])
          },
          async () => {
            await remoteGit(f.remote, ["update-ref", "-d", ARCHIVE(0)])
          },
        ],
        [
          r0,
          async () => {
            await (peer.dbs[0] as GitDb).table(Item).insert({ id: "p0", owner: "p", qty: 1 })
          },
          async () => undefined,
        ],
      ]
      for (const [stale, make, undo] of scenarios) {
        await make()
        const before = await allRefs(f.remote)
        const error = await run()
        expect(error).toBeInstanceOf(GitDbMultiRefConflictError)
        const conflict = error as GitDbMultiRefConflictError
        expect(conflict.participants.find((entry) => entry.identity.ref === stale)?.state).toBe(
          "stale",
        )
        expect(conflict.participants.map((entry) => entry.identity.ref).sort()).toEqual(
          [ARCHIVE(0), r0, r1].sort(),
        )
        expect(await allRefs(f.remote)).toEqual(before)
        expect(await refAt(f.remote, r2)).toBe(before[r2])
        await undo()
      }
      // The log handle stays usable (it is behind the peer now).
      expect(log.getRevision()?.revision).toBe(base)
      expect((await journal(f.cacheDir)).blocks).toEqual([])
    })

    it("contention with an ordinary writer: the writer wins, or the move wins and the stale writer cannot recreate the source", async () => {
      for (const direction of ["archive", "restore"] as const) {
        const f = await certified(1)
        let source = f.refs[0] as string
        let destination = ARCHIVE(0)
        let db = f.dbs[0] as GitDb
        if (direction === "restore") {
          await moveDatabase(db, {
            expectedRevision: db.getRevision()?.revision as string,
            to: ARCHIVE(0),
          })
          ;[source, destination] = [ARCHIVE(0), f.refs[0] as string]
          db = await GitDb.openExisting({ store: storeOf(f, source) })
        }
        const base = db.getRevision()?.revision as string
        // 1. The ordinary writer (another cache) wins: the whole move is refused.
        const writer = await f.peer([source])
        const writerDb = writer.dbs[0] as GitDb
        await writerDb.table(Item).insert({ id: "writer-1", owner: "w", qty: 1 })
        const won = (await refAt(f.remote, source)) as string
        const refused = await caught(
          transactAcross({ db }, async (tx) => {
            await tx.db.table(Item).insert({ id: "mover", owner: "m", qty: 1 })
            tx.db.moveTo(destination)
          }),
        )
        expect(refused).toBeInstanceOf(GitDbMultiRefConflictError)
        expect(await refAt(f.remote, source)).toBe(won)
        expect(await refAt(f.remote, destination)).toBeNull()
        // 2. The move wins (after an explicit refresh and re-evaluation); the
        // writer's stale handle then cannot recreate the source.
        await db.refresh({ target: won })
        const result = await transactAcross({ db }, async (tx) => {
          await tx.db.table(Item).insert({ id: "mover", owner: "m", qty: 1 })
          tx.db.moveTo(destination)
        })
        const created = (await refAt(f.remote, destination)) as string
        expect(result.participants[0]?.lifecycle).toEqual({
          operation: "move",
          ref: destination,
          revision: created,
        })
        expect(await parentsOf(f.remote, created)).toEqual([won])
        const stale = await caught(
          writerDb.table(Item).insert({ id: "writer-2", owner: "w", qty: 1 }),
        )
        expect(stale).toBeInstanceOf(GitDbRevisionConflictError)
        expect(await refAt(f.remote, source)).toBeNull()
        const ids = (await coldRows(f.remote, destination)).rows.map((row) => row["id"])
        expect(ids).toEqual(expect.arrayContaining(["mover", "writer-1"]))
        expect(ids).not.toContain("writer-2")
        expect(base).not.toBe(won)
        while (cleanup.length > 0) await cleanup.pop()?.()
      }
    })

    it("completes a run record and retires its lease in one push; deletion, archive and restore participants all succeed or none do", async () => {
      const f = await certified(5)
      const [run, lease, done, archived, unrelated] = f.dbs as [GitDb, GitDb, GitDb, GitDb, GitDb]
      const [, leaseRef, doneRef, archivedRef, unrelatedRef] = f.refs as [
        string,
        string,
        string,
        string,
        string,
      ]
      // Prepare one database in the archive to restore.
      await moveDatabase(archived, {
        expectedRevision: archived.getRevision()?.revision as string,
        to: ARCHIVE(3),
      })
      const restoring = await GitDb.openExisting({ store: storeOf(f, ARCHIVE(3)) })
      const unrelatedTip = await refAt(f.remote, unrelatedRef)
      const start = (await f.control.calls()).length
      const result = await transactAcross({ done, lease, restoring, run }, async (tx) => {
        await tx.run.table(Item).insert({ id: "completed", owner: "run", qty: 1 })
        tx.lease.delete()
        tx.done.moveTo(ARCHIVE(2))
        tx.restoring.moveTo(archivedRef)
      })
      const network = await networkSince(f, start)
      expect(network.length).toBe(1)
      expect(network[0]).toMatch(/ push --atomic /)
      expect(await refAt(f.remote, leaseRef)).toBeNull()
      expect(await refAt(f.remote, doneRef)).toBeNull()
      expect(await refAt(f.remote, ARCHIVE(2))).not.toBeNull()
      expect(await refAt(f.remote, ARCHIVE(3))).toBeNull()
      expect(await refAt(f.remote, archivedRef)).not.toBeNull()
      expect(await refAt(f.remote, unrelatedRef)).toBe(unrelatedTip)
      // Group order (by ref): restoring (archive/r3), run (r0), lease (r1), done (r2).
      expect(
        result.participants.map((entry) => [entry.alias, entry.lifecycle?.operation ?? "write"]),
      ).toEqual([
        ["restoring", "move"],
        ["run", "write"],
        ["lease", "delete"],
        ["done", "move"],
      ])
      expect((await rowsOf(run)).map((row) => row["id"])).toContain("completed")
      expect(unrelated.getRevision()?.revision).toBe(unrelatedTip)
      // Overlapping writers: a second transaction on the retired handles is refused.
      expect(
        await caught(
          transactAcross({ lease }, async (tx) => {
            tx.lease.delete()
          }),
        ),
      ).toBeInstanceOf(GitDbDatabaseNotFoundError)
    })

    it("a deliberately stale participant refuses the whole lifecycle group (no sequential fallback)", async () => {
      const f = await certified(4)
      const [run, lease, done, other] = f.dbs as [GitDb, GitDb, GitDb, GitDb]
      const [, , , otherRef] = f.refs as [string, string, string, string]
      const peer = await f.peer([otherRef])
      await (peer.dbs[0] as GitDb).table(Item).insert({ id: "advance", owner: "p", qty: 1 })
      const before = await allRefs(f.remote)
      const start = (await f.control.calls()).length
      const error = await caught(
        transactAcross({ done, lease, other, run }, async (tx) => {
          await tx.run.table(Item).insert({ id: "completed", owner: "run", qty: 1 })
          tx.lease.delete()
          tx.done.moveTo(ARCHIVE(2))
          await tx.other.table(Item).insert({ id: "stale", owner: "o", qty: 1 })
        }),
      )
      expect(error).toBeInstanceOf(GitDbMultiRefConflictError)
      expect(await allRefs(f.remote)).toEqual(before)
      expect((await networkSince(f, start)).filter((line) => / push /.test(line)).length).toBe(1)
      // Nothing retired, nothing installed; every handle writes again.
      for (const db of [run, lease, done]) {
        await db.table(Item).insert({ id: `again-${Math.random()}`, owner: "a", qty: 1 })
      }
    })

    it("refuses deleting a written participant and a lifecycle request outside the callback", async () => {
      const f = await certified(1)
      const db = f.dbs[0] as GitDb
      const base = db.getRevision()?.revision as string
      expect(
        await caught(
          transactAcross({ db }, async (tx) => {
            await tx.db.table(Item).insert({ id: "x", owner: "x", qty: 1 })
            tx.db.delete()
          }),
        ),
      ).toBeInstanceOf(ConfigError)
      let kept: { db: { delete(): void } } | undefined
      await transactAcross({ db }, async (tx) => {
        kept = tx
        await tx.db.table(Item).insert({ id: "y", owner: "y", qty: 1 })
      })
      expect(() => kept?.db.delete()).toThrow(ConfigError)
      expect(
        await caught(
          transactAcross({ db }, async (tx) => {
            tx.db.delete()
            tx.db.moveTo(ARCHIVE(0))
          }),
        ),
      ).toBeInstanceOf(ConfigError)
      expect(await refAt(f.remote, f.refs[0] as string)).not.toBe(base)
    })
  })

  describe("pending and local-first refusals", () => {
    it("refuses with an unresolved single-ref attempt or unpublished local-first work, on the source or the destination", async () => {
      const f = await certified(2)
      const [r0, r1] = f.refs as [string, string]
      // A pending single-ref attempt on r0 (lost acknowledgement).
      await f.control.arm("singleLostAck")
      const lost = await caught(
        (f.dbs[0] as GitDb).table(Item).insert({ id: "lost", owner: "l", qty: 1 }),
      )
      await f.control.disarm("singleLostAck")
      expect(lost).toBeInstanceOf(GitDbPublicationUncertainError)
      const reopened = await GitDb.open({ store: storeOf(f, r0) })
      let start = (await f.control.calls()).length
      const pending = await caught(
        deleteDatabase(reopened, {
          expectedRevision: reopened.getRevision()?.revision as string,
        }),
      )
      expect(pending).toBeInstanceOf(GitDbPublicationPendingError)
      expect(await networkSince(f, start)).toEqual([])
      await storeOf(f, r0).resolvePendingPublication()
      // Unpublished local-first commits on the destination's authority (same cache).
      const destination = ARCHIVE(1)
      const local = await GitDb.open({
        store: new NativeGitPlaintextStore({
          bootstrap: "initialize",
          cacheDir: f.cacheDir,
          gitBinary: f.control.binary,
          publication: "localFirst",
          ref: destination,
          remote: f.remote.url,
        }),
      })
      await local.execute("CREATE TABLE notes (id STRING PRIMARY KEY)")
      const db1 = f.dbs[1] as GitDb
      start = (await f.control.calls()).length
      const blocked = await caught(
        moveDatabase(db1, {
          expectedRevision: db1.getRevision()?.revision as string,
          to: destination,
        }),
      )
      expect(blocked).toBeInstanceOf(NativeGitModeConflictError)
      expect((await networkSince(f, start)).filter((line) => / push /.test(line))).toEqual([])
      expect(await refAt(f.remote, destination)).toBeNull()
      expect(await refAt(f.remote, r1)).toBe(db1.getRevision()?.revision)
      // Unpublished local-first commits on the source's authority.
      const sourceLocal = await GitDb.open({
        store: new NativeGitPlaintextStore({
          bootstrap: "remote",
          cacheDir: f.cacheDir,
          gitBinary: f.control.binary,
          publication: "localFirst",
          ref: r1,
          remote: f.remote.url,
        }),
      })
      await sourceLocal.table(Item).insert({ id: "local", owner: "l", qty: 1 })
      const refused = await caught(
        deleteDatabase(db1, { expectedRevision: db1.getRevision()?.revision as string }),
      )
      expect(refused).toBeInstanceOf(NativeGitModeConflictError)
      expect(await refAt(f.remote, r1)).toBe(db1.getRevision()?.revision)
    })
  })

  describe("durable recovery of lifecycle groups", () => {
    it("resolves a lost acknowledgement of a write-and-archive from the exact staged destination candidate", async () => {
      const f = await certified(3)
      const [r0, r1] = f.refs as [string, string]
      const log = f.dbs[0] as GitDb
      const index = f.dbs[1] as GitDb
      const base = log.getRevision()?.revision as string
      const indexBase = index.getRevision()?.revision as string
      await f.control.arm("lostAck")
      const error = await caught(
        transactAcross({ index, log }, async (tx) => {
          await tx.log.table(Item).insert({ id: "archived", owner: "log", qty: 1 })
          tx.log.moveTo(ARCHIVE(0))
          await tx.index.table(Item).insert({ id: "entry", owner: "index", qty: 1 })
        }),
      )
      await f.control.disarm("lostAck")
      expect(error).toBeInstanceOf(GitDbGroupPublicationUncertainError)
      const unknown = error as GitDbGroupPublicationUncertainError
      const destination = unknown.participants.find((entry) => entry.ref === ARCHIVE(0))
      const source = unknown.participants.find((entry) => entry.ref === r0)
      expect(source).toEqual({
        candidateRevision: null,
        expectedRevision: base,
        move: { from: r0, to: ARCHIVE(0) },
        operation: "moveFrom",
        prefix: "gitdb/v1",
        ref: r0,
      })
      expect(destination).toMatchObject({ expectedRevision: null, operation: "moveTo" })
      const candidate = destination?.candidateRevision as string
      expect(candidate).not.toBe(base)
      // The record pins the staged destination candidate separately from the source revision.
      const [pending] = await readPendingGroupPublications({ cacheDir: f.cacheDir })
      const parents = (
        await runGit([
          "--git-dir",
          f.cacheDir,
          "rev-list",
          "--parents",
          "-n",
          "1",
          pending?.recordId as string,
        ])
      ).stdout
        .toString("utf8")
        .trim()
        .split(" ")
        .slice(1)
      expect(parents).toEqual(expect.arrayContaining([candidate, base, indexBase]))
      expect((await journal(f.cacheDir)).blocks.length).toBe(3)
      // Every participant, the destination included, is blocked on the cache.
      expect(
        await caught(GitDb.open({ initialize: "ifMissing", store: storeOf(f, ARCHIVE(0)) })),
      ).toBeInstanceOf(GitDbGroupPublicationPendingError)
      // Later the destination advances past the candidate (another writer):
      // resolution still finds the candidate in its verified history.
      const archive = await GitDb.open({
        store: new NativeGitPlaintextStore({
          cacheDir: join(await scratch("other"), "cache.git"),
          publication: "remoteAuthoritative",
          ref: ARCHIVE(0),
          remote: f.remote.url,
        }),
      })
      await archive.table(Item).insert({ id: "later", owner: "x", qty: 1 })
      const start = (await f.control.calls()).length
      const resolved = await resolveGroupPublication({
        cacheDir: f.cacheDir,
        gitBinary: f.control.binary,
        remote: f.remote.url,
        transactionId: unknown.transactionId,
      })
      expect(resolved).toMatchObject({ evidence: "remoteHistory", status: "committed" })
      const network = await networkSince(f, start)
      expect(network.filter((line) => / push /.test(line))).toEqual([])
      expect(await confirmedOf(f, ARCHIVE(0))).toBe(candidate)
      expect(await confirmedOf(f, r0)).toBeNull()
      expect(await confirmedOf(f, r1)).toBe(await refAt(f.remote, r1))
      expect(await journal(f.cacheDir)).toMatchObject({ attempts: [], blocks: [] })
      // Idempotent and local.
      const again = (await f.control.calls()).length
      expect(
        await resolveGroupPublication({
          cacheDir: f.cacheDir,
          gitBinary: f.control.binary,
          remote: f.remote.url,
          transactionId: unknown.transactionId,
        }),
      ).toEqual(resolved)
      expect(await networkSince(f, again)).toEqual([])
    })

    it("never settles an ambiguous deletion or identical-revision move from absence alone", async () => {
      for (const operation of ["delete", "move"] as const) {
        const f = await certified(2)
        const [r0, r1] = f.refs as [string, string]
        const db = f.dbs[0] as GitDb
        const base = db.getRevision()?.revision as string
        await f.control.arm("lostAck")
        const error = await caught(
          operation === "delete"
            ? deleteDatabase(db, { expectedRevision: base })
            : moveDatabase(db, { expectedRevision: base, to: ARCHIVE(0) }),
        )
        await f.control.disarm("lostAck")
        expect(error).toBeInstanceOf(GitDbGroupPublicationUncertainError)
        const id = (error as GitDbGroupPublicationUncertainError).transactionId
        // It landed (the report was lost after the push).
        expect(await refAt(f.remote, r0)).toBeNull()
        for (const retry of [false, true]) {
          const start = (await f.control.calls()).length
          const resolved = await resolveGroupPublication({
            cacheDir: f.cacheDir,
            gitBinary: f.control.binary,
            remote: f.remote.url,
            retry,
            transactionId: id,
          })
          expect(resolved).toMatchObject({ reason: "lifecycleUnattributed", status: "unknown" })
          expect((await networkSince(f, start)).filter((line) => / push /.test(line))).toEqual([])
        }
        // Evidence, pins and blocks are kept.
        const [pending] = await readPendingGroupPublications({ cacheDir: f.cacheDir })
        expect(pending?.transactionId).toBe(id)
        expect(await existsIn(f.cacheDir, base)).toBe(true)
        await cleanNativeGitCache({ cacheDir: f.cacheDir })
        await runGit(["--git-dir", f.cacheDir, "gc", "--quiet", "--prune=now"])
        expect(await existsIn(f.cacheDir, base)).toBe(true)
        // The ref stays blocked on the cache: an open serves the last
        // confirmed view (#32) and every write, refresh or creation is refused.
        const blocked = await GitDb.open({ store: storeOf(f, r0) })
        expect(blocked.getRevision()?.revision).toBe(base)
        expect(
          await caught(blocked.table(Item).insert({ id: "blocked", owner: "b", qty: 1 })),
        ).toBeInstanceOf(GitDbGroupPublicationPendingError)
        expect(await caught(blocked.refresh())).toBeInstanceOf(GitDbGroupPublicationPendingError)
        expect(await refAt(f.remote, r0)).toBeNull()
        // An unrelated ref is unaffected.
        await (f.dbs[1] as GitDb).table(Item).insert({ id: "free", owner: "o", qty: 1 })
        expect(await refAt(f.remote, r1)).not.toBeNull()
        while (cleanup.length > 0) await cleanup.pop()?.()
      }
    })

    it("a lost report with nothing sent stays unknown, retries exactly once on request, and never retries against a recreated ref", async () => {
      const f = await certified(2)
      const [r0] = f.refs as [string]
      const db = f.dbs[0] as GitDb
      const base = db.getRevision()?.revision as string
      await f.control.arm("noPush")
      const error = await caught(moveDatabase(db, { expectedRevision: base, to: ARCHIVE(0) }))
      await f.control.disarm("noPush")
      const id = (error as GitDbGroupPublicationUncertainError).transactionId
      const resolve = async (retry: boolean) =>
        await resolveGroupPublication({
          cacheDir: f.cacheDir,
          gitBinary: f.control.binary,
          remote: f.remote.url,
          retry,
          transactionId: id,
        })
      expect(await resolve(false)).toMatchObject({ reason: "remoteAtExpected", status: "unknown" })
      const start = (await f.control.calls()).length
      expect(await resolve(true)).toMatchObject({
        evidence: "acknowledgement",
        status: "committed",
      })
      expect((await networkSince(f, start)).filter((line) => / push /.test(line)).length).toBe(1)
      expect(await refAt(f.remote, r0)).toBeNull()
      expect(await refAt(f.remote, ARCHIVE(0))).toBe(base)

      // An ambiguous deletion whose ref was meanwhile recreated by an
      // explicit creation (a new root): a violation, never retried.
      const g = await certified(1)
      const [s0] = g.refs as [string]
      const target = g.dbs[0] as GitDb
      await g.control.arm("lostAck")
      const deletion = await caught(
        deleteDatabase(target, { expectedRevision: target.getRevision()?.revision as string }),
      )
      await g.control.disarm("lostAck")
      const deletionId = (deletion as GitDbGroupPublicationUncertainError).transactionId
      const creator = await GitDb.create({
        store: new NativeGitPlaintextStore({
          cacheDir: join(await scratch("creator"), "cache.git"),
          publication: "remoteAuthoritative",
          ref: s0,
          remote: g.remote.url,
        }),
      })
      const recreated = creator.getRevision()?.revision as string
      const before = (await g.control.calls()).length
      const resolved = await resolveGroupPublication({
        cacheDir: g.cacheDir,
        gitBinary: g.control.binary,
        remote: g.remote.url,
        retry: true,
        transactionId: deletionId,
      })
      expect(resolved.status).toBe("historyViolation")
      expect((await networkSince(g, before)).filter((line) => / push /.test(line))).toEqual([])
      expect(await refAt(g.remote, s0)).toBe(recreated)
    })

    it("settles an ambiguous deletion as excluded once the source advanced past its lease", async () => {
      const f = await certified(1)
      const [r0] = f.refs as [string]
      const db = f.dbs[0] as GitDb
      const base = db.getRevision()?.revision as string
      await f.control.arm("noPush")
      const error = await caught(deleteDatabase(db, { expectedRevision: base }))
      await f.control.disarm("noPush")
      const id = (error as GitDbGroupPublicationUncertainError).transactionId
      const peer = await f.peer([r0])
      await (peer.dbs[0] as GitDb).table(Item).insert({ id: "advance", owner: "p", qty: 1 })
      const resolved = await resolveGroupPublication({
        cacheDir: f.cacheDir,
        gitBinary: f.control.binary,
        remote: f.remote.url,
        retry: true,
        transactionId: id,
      })
      expect(resolved).toMatchObject({ evidence: "excluded", status: "notCommitted" })
      expect(await refAt(f.remote, r0)).not.toBeNull()
      expect((await journal(f.cacheDir)).blocks).toEqual([])
      // The handle was never retired; it gets the ordinary conflict.
      expect(await caught(deleteDatabase(db, { expectedRevision: base }))).toBeInstanceOf(
        GitDbMultiRefConflictError,
      )
    })

    it("process termination before and after the push of a write-and-archive keeps the evidence it needs", async () => {
      for (const [fault, landed] of [
        ["killBeforePush", false],
        ["killAfterPush", true],
      ] as const) {
        const f = await certified(2)
        const [r0, r1] = f.refs as [string, string]
        const base = (await refAt(f.remote, r0)) as string
        await f.control.arm(fault)
        const child = supportProcess("group-recovery-worker.ts", [
          f.cacheDir,
          f.remote.url,
          f.control.binary,
          "archive",
          r0,
          ARCHIVE(0),
          r1,
        ])
        await child.exited
        await f.control.disarm(fault)
        expect(child.stdout()).not.toContain('"event":"done"')
        const [pending] = await readPendingGroupPublications({ cacheDir: f.cacheDir })
        expect(pending?.armed).toBe(true)
        expect(pending?.participants.map((entry) => entry.ref).sort()).toEqual(
          [ARCHIVE(0), r0, r1].sort(),
        )
        expect(await refAt(f.remote, r0)).toBe(landed ? null : base)
        const resolved = await resolveGroupPublication({
          cacheDir: f.cacheDir,
          gitBinary: f.control.binary,
          remote: f.remote.url,
          transactionId: pending?.transactionId as string,
        })
        if (landed) {
          expect(resolved).toMatchObject({ evidence: "remoteHistory", status: "committed" })
          const candidate = pending?.participants.find((entry) => entry.ref === ARCHIVE(0))
            ?.candidateRevision as string
          expect(await refAt(f.remote, ARCHIVE(0))).toBe(candidate)
          expect(await confirmedOf(f, ARCHIVE(0))).toBe(candidate)
        } else {
          expect(resolved).toMatchObject({ reason: "remoteAtExpected", status: "unknown" })
          const retried = await resolveGroupPublication({
            cacheDir: f.cacheDir,
            gitBinary: f.control.binary,
            remote: f.remote.url,
            retry: true,
            transactionId: pending?.transactionId as string,
          })
          expect(retried).toMatchObject({ evidence: "acknowledgement", status: "committed" })
          expect(await refAt(f.remote, r0)).toBeNull()
        }
        // The moved database is readable at the destination either way.
        const archive = await GitDb.openExisting({ store: storeOf(f, ARCHIVE(0)) })
        expect((await rowsOf(archive)).map((row) => row["id"])).toContain("archived")
        while (cleanup.length > 0) await cleanup.pop()?.()
      }
    })
  })

  describe("lifecycle-aware open, explicit creation and cache cleanup", () => {
    it("explicitly recreates a ref deleted by another cache with a create-only lease", async () => {
      const f = await certified(1)
      const ref = f.refs[0] as string
      const original = f.dbs[0] as GitDb
      const before = original.getRevision()?.revision as string
      const peer = await f.peer([ref])
      await deleteDatabase(peer.dbs[0] as GitDb, { expectedRevision: before })

      expect(await caught(GitDb.openExisting({ store: storeOf(f, ref) }))).toMatchObject({
        reason: "deleted",
      })
      expect(
        await caught(GitDb.open({ initialize: "ifMissing", store: storeOf(f, ref) })),
      ).toMatchObject({ kind: "deleted" })
      expect(await confirmedOf(f, ref)).toBe(before)
      const start = (await f.control.calls()).length
      const recreated = await GitDb.create({ store: storeOf(f, ref) })
      const revision = recreated.getRevision()?.revision as string
      expect(await refAt(f.remote, ref)).toBe(revision)
      expect(await confirmedOf(f, ref)).toBe(revision)
      expect(await parentsOf(f.remote, revision)).toEqual([])
      const pushes = (await networkSince(f, start)).filter((line) => / push /.test(line))
      expect(pushes).toHaveLength(1)
      expect(pushes[0]).toContain(`--force-with-lease=${ref}: `)
      expect(await caught(original.refresh())).toMatchObject({ kind: "rewritten" })
      expect(
        await caught(original.table(Item).insert({ id: "stale", owner: "old", qty: 1 })),
      ).toBeInstanceOf(GitDbRevisionConflictError)
      expect(await refAt(f.remote, ref)).toBe(revision)
      expect((await GitDb.openExisting({ store: storeOf(f, ref) })).getRevision()?.revision).toBe(
        revision,
      )
    })

    it.each([
      "singleLostAck",
      "singleNoPush",
    ] as const)("recovers a create-only recreation after %s without clearing the old confirmation first", async (fault) => {
      const f = await certified(1)
      const ref = f.refs[0] as string
      const before = f.dbs[0]?.getRevision()?.revision as string
      const peer = await f.peer([ref])
      await deleteDatabase(peer.dbs[0] as GitDb, { expectedRevision: before })
      await f.control.arm(fault)
      const error = await caught(GitDb.create({ store: storeOf(f, ref) }))
      await f.control.disarm(fault)
      expect(error).toBeInstanceOf(GitDbPublicationUncertainError)
      expect(await confirmedOf(f, ref)).toBe(before)

      const restarted = storeOf(f, ref)
      const pending = await restarted.readPendingPublication()
      expect(pending).toMatchObject({ expectedRevision: null, replacesConfirmed: before })
      const candidate = pending?.candidateRevision
      const start = (await f.control.calls()).length
      if (fault === "singleNoPush") {
        expect(await restarted.resolvePendingPublication()).toMatchObject({
          reason: "remoteAtExpected",
          status: "unknown",
        })
        expect(await confirmedOf(f, ref)).toBe(before)
      }
      const outcome = await restarted.resolvePendingPublication({ retry: true })
      expect(outcome).toMatchObject({ candidateRevision: candidate, status: "committed" })
      expect((await networkSince(f, start)).filter((line) => / push /.test(line))).toHaveLength(
        fault === "singleNoPush" ? 1 : 0,
      )
      expect(await restarted.readPendingPublication()).toBeNull()
      expect(await confirmedOf(f, ref)).toBe(candidate)
      expect(await refAt(f.remote, ref)).toBe(candidate)
    })

    it("refuses schema synchronization before opening an existing database", async () => {
      const f = await certified(1)
      const ref = f.refs[0] as string
      const before = await refAt(f.remote, ref)
      const start = (await f.control.calls()).length
      const options = { store: storeOf(f, ref), syncSchema: true, tables: [Item] }

      await expect(GitDb.openExisting(options)).rejects.toThrow(ConfigError)
      expect(await networkSince(f, start)).toEqual([])
      expect(await refAt(f.remote, ref)).toBe(before)
    })

    it("distinguishes not found from explicit creation; the legacy open stays compatible", async () => {
      const f = await certified(1)
      const ref = "refs/gitdb-data/runs/new"
      const start = (await f.control.calls()).length
      const missing = await caught(GitDb.openExisting({ store: storeOf(f, ref) }))
      expect(missing).toBeInstanceOf(GitDbDatabaseNotFoundError)
      expect((missing as GitDbDatabaseNotFoundError).reason).toBe("absent")
      expect((await networkSince(f, start)).filter((line) => / push /.test(line))).toEqual([])
      expect(await refAt(f.remote, ref)).toBeNull()
      expect(
        await caught(
          GitDb.openExisting({ initialize: "ifMissing", store: storeOf(f, ref) } as never),
        ),
      ).toBeInstanceOf(ConfigError)
      const created = await GitDb.create({
        store: storeOf(f, ref),
        syncSchema: true,
        tables: [Item],
      })
      expect(await refAt(f.remote, ref)).toBe(created.getRevision()?.revision)
      const exists = await caught(GitDb.create({ store: storeOf(f, ref) }))
      expect(exists).toBeInstanceOf(GitDbDatabaseExistsError)
      expect(await refAt(f.remote, ref)).toBe(created.getRevision()?.revision)
      const opened = await GitDb.openExisting({ store: storeOf(f, ref) })
      expect(opened.getRevision()?.revision).toBe(created.getRevision()?.revision)
      // Legacy behavior after a deletion, documented: GitDb.open of the
      // absent ref opens an empty handle; nothing is written by the open.
      await deleteDatabase(opened, { expectedRevision: opened.getRevision()?.revision as string })
      const legacy = await GitDb.open({ store: storeOf(f, ref) })
      expect(legacy.getRevision()?.revision).toBeNull()
      expect(await refAt(f.remote, ref)).toBeNull()
      // A retired store cannot be reopened.
      const store = storeOf(f, f.refs[0] as string)
      const db = await GitDb.open({ store })
      await deleteDatabase(db, { expectedRevision: db.getRevision()?.revision as string })
      expect(((await caught(GitDb.open({ store }))) as GitDbDatabaseNotFoundError).reason).toBe(
        "retired",
      )
      // Lifecycle operations need the certified transport (files backend refused).
      const files = await fleet(1)
      const filesDb = files.dbs[0] as GitDb
      expect(
        await caught(
          deleteDatabase(filesDb, {
            expectedRevision: filesDb.getRevision()?.revision as string,
          }),
        ),
      ).toBeInstanceOf(GitDbGroupTransportUnsupportedError)
    })

    it("releases only obsolete pins after a confirmed outcome; archived history and unrelated databases stay readable after gc", async () => {
      const f = await certified(3)
      const [r0, r1, r2] = f.refs as [string, string, string]
      const deletedTip = f.dbs[0]?.getRevision()?.revision as string
      const movedTip = f.dbs[1]?.getRevision()?.revision as string
      const rows1 = await rowsOf(f.dbs[1] as GitDb)
      await deleteDatabase(f.dbs[0] as GitDb, { expectedRevision: deletedTip })
      await moveDatabase(f.dbs[1] as GitDb, { expectedRevision: movedTip, to: ARCHIVE(1) })
      // No group record keeps the deleted revision reachable.
      const settled = (await journal(f.cacheDir)).settled
      for (const outcome of settled) {
        const parents = (
          await runGit(["--git-dir", f.cacheDir, "rev-list", "--parents", "-n", "1", outcome])
        ).stdout
          .toString("utf8")
          .trim()
          .split(" ")
          .slice(1)
        expect(parents).not.toContain(deletedTip)
      }
      expect(await confirmedOf(f, r0)).toBeNull()
      expect(await confirmedOf(f, r1)).toBeNull()
      expect(await confirmedOf(f, ARCHIVE(1))).toBe(movedTip)
      await cleanNativeGitCache({ cacheDir: f.cacheDir })
      await runGit(["--git-dir", f.cacheDir, "gc", "--quiet", "--prune=now"])
      // Archived history and the unrelated database, cached (zero network).
      const start = (await f.control.calls()).length
      const archive = await GitDb.openExisting({
        freshness: "cached",
        store: storeOf(f, ARCHIVE(1)),
      })
      expect(await rowsOf(archive)).toEqual(rows1)
      const unrelated = await GitDb.openExisting({ freshness: "cached", store: storeOf(f, r2) })
      expect((await rowsOf(unrelated)).length).toBeGreaterThan(0)
      expect(await networkSince(f, start)).toEqual([])
      // The deletion is not erasure: the remote may still hold the objects.
      expect(await existsIn(f.remote.gitDir, deletedTip)).toBe(true)
    })
  })

  it("refuses a lifecycle group before anything is recorded or pushed when the push fence cannot run", async () => {
    const f = await certified(2)
    const [r0] = f.refs as [string]
    const db = f.dbs[0] as GitDb
    const base = db.getRevision()?.revision as string
    await f.control.arm("noFence")
    const start = (await f.control.calls()).length
    const error = await caught(moveDatabase(db, { expectedRevision: base, to: ARCHIVE(0) }))
    await f.control.disarm("noFence")
    expect(error).toBeInstanceOf(GitDbGroupTransportUnsupportedError)
    expect((await networkSince(f, start)).filter((line) => / push /.test(line))).toEqual([])
    expect(await journal(f.cacheDir)).toEqual({
      attempts: [],
      blocks: [],
      settled: [],
      violations: [],
    })
    expect(await refAt(f.remote, r0)).toBe(base)
    expect(await refAt(f.remote, ARCHIVE(0))).toBeNull()
    // Nothing was retired; with the fence available it moves.
    await moveDatabase(db, { expectedRevision: base, to: ARCHIVE(0) })
    expect(await refAt(f.remote, ARCHIVE(0))).toBe(base)
  })

  describe("push report classification with the push fence", () => {
    const participants = [
      {
        candidateRevision: null,
        expectedRevision: "a".repeat(40),
        move: { from: "refs/x/a", to: "refs/x/b" },
        operation: "moveFrom" as const,
        prefix: "p",
        ref: "refs/x/a",
      },
      {
        candidateRevision: "a".repeat(40),
        expectedRevision: null,
        move: { from: "refs/x/a", to: "refs/x/b" },
        operation: "moveTo" as const,
        prefix: "p",
        ref: "refs/x/b",
      },
    ]
    const report = (lines: readonly string[], exitCode: number) => ({
      exitCode,
      stderr: "",
      stdout: Buffer.from(`${lines.join("\n")}\n`),
    })
    it("acknowledges only every deletion and creation applied with the fence passed", () => {
      const applied = report(
        ["-\t:refs/x/a\t[deleted]", `*\t${"a".repeat(40)}:refs/x/b\t[new reference]`, "Done"],
        0,
      )
      expect(classifyGroupPush(applied, participants, "ok")).toEqual({ kind: "acknowledged" })
      expect(classifyGroupPush(applied, participants, null).kind).toBe("unknown")
      const skipped = report(
        ["-\t:refs/x/a\t[deleted]", `=\t${"a".repeat(40)}:refs/x/b\t[up to date]`, "Done"],
        0,
      )
      expect(classifyGroupPush(skipped, participants, "ok").kind).toBe("unknown")
      expect(classifyGroupPush(report([], 1), participants, "refused").kind).toBe("conflict")
      expect(classifyGroupPush(report([], 128), participants, "ok").kind).toBe("unknown")
    })
  })
})
