import { access, mkdir, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import {
  cleanNativeGitCache,
  deleteDatabase,
  GitDb,
  GitDbGroupPublicationUncertainError,
  GitDbPublicationPendingError,
  GitDbPublicationUncertainError,
  moveDatabase,
  NativeGitModeConflictError,
  NativeGitPlaintextStore,
  readPendingGroupPublications,
  resolveGroupPublication,
  transactAcross,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { type BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import {
  cleanup,
  type Fleet,
  fleet,
  Item,
  refAt,
  remoteGit,
  scratch,
} from "./support/group-fleet.js"

/**
 * Review fixes of #39 through the public API, on real temporary reftable
 * bare remotes over `file://` (the certified #31 transport):
 *
 * 1. Lifecycle readiness covers every same-cache authority of the deleted or
 *    moved ref and of a move's destination: unpublished or unresolved
 *    local-first work and unresolved single-ref attempts under another
 *    remote spelling (raw path, symlink) or another prefix refuse the
 *    lifecycle group before anything is recorded or pushed, and a
 *    local-first commit of such a ref cannot land between that check and the
 *    push (it is refused at once, never waits).
 * 2. A verified absence of a deleted source is durable group evidence: once
 *    observed, a later observation of the ref present again (recreated, even
 *    at exactly the original lease) is a recorded history violation and is
 *    never retried or settled by exclusion.
 */

const GATE = (root: string) => ({
  /** Holds the group push until `release` exists, after touching `reached`. */
  gate: {
    pattern: '*" push --atomic "*',
    script: `: > '${join(root, "reached")}'; while [ ! -e '${join(root, "release")}' ]; do sleep 0.05; done`,
  },
})

const FAULTS = {
  /** The real push runs, then its report is lost (exit 128). */
  lostAck: { after: true, pattern: '*" push --atomic "*', script: "exit 128" },
  /** The group push never runs and reports a failure: a lost report with nothing sent. */
  noPush: { pattern: '*" push --atomic "*', script: "exit 128" },
  /** A single-ref push never runs and reports a failure: a pending attempt, remote unchanged. */
  singleNoPush: { pattern: '*" push --porcelain "*', script: "exit 128" },
} as const

const ARCHIVE = (index: number) => `refs/gitdb-data/archive/r${index}`

async function certified(n: number, root?: string): Promise<Fleet> {
  return await fleet(n, {
    faults: { ...FAULTS, ...(root === undefined ? {} : GATE(root)) },
    refFormat: "reftable",
  })
}

async function pushesSince(f: Fleet, start: number) {
  return (await f.control.calls()).slice(start).filter((line) => / push /.test(line))
}

async function caught<T>(promise: Promise<T>): Promise<unknown> {
  return await promise.then(
    () => new Error("expected a rejection"),
    (error: unknown) => error,
  )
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
  return { attempts: of("attempts"), blocks: of("blocks"), settled: of("settled") }
}

async function existsIn(gitDir: string, oid: string): Promise<boolean> {
  return (await runGitAllowFailure(["--git-dir", gitDir, "cat-file", "-e", oid])).exitCode === 0
}

/** Another spelling of the very same remote repository: its raw path, or a symlink to it. */
async function alias(remote: BareGitHubRemote, spelling: "path" | "symlink"): Promise<string> {
  if (spelling === "path") return remote.gitDir
  const link = join(await scratch("alias"), "remote.git")
  await symlink(remote.gitDir, link)
  return link
}

function localFirst(
  f: Fleet,
  ref: string,
  remote: string,
  bootstrap: "remote" | "initialize" = "remote",
) {
  return new NativeGitPlaintextStore({
    bootstrap,
    cacheDir: f.cacheDir,
    publication: "localFirst",
    ref,
    remote,
  })
}

async function waitFor(path: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (
      await access(path).then(
        () => true,
        () => false,
      )
    )
      return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe("database lifecycle review fixes (#39)", { timeout: 600_000 }, () => {
  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    while (cleanup.length > 0) await cleanup.pop()?.()
  })

  describe("same-cache readiness across remote spellings and prefixes", () => {
    for (const spelling of ["path", "symlink"] as const) {
      it(`refuses deleting a source with offline local-first work through its ${spelling} spelling`, async () => {
        const f = await certified(2)
        const [r0, r1] = f.refs as [string, string]
        const db = f.dbs[0] as GitDb
        const base = db.getRevision()?.revision as string
        const store = localFirst(f, r0, await alias(f.remote, spelling))
        const local = await GitDb.open({ store })
        await local.table(Item).insert({ id: "offline", owner: "local", qty: 1 })
        expect((await store.readSyncStatus()).pendingCommits).toBe(1)
        expect(await refAt(f.remote, r0)).toBe(base)
        const start = (await f.control.calls()).length
        const refused = await caught(deleteDatabase(db, { expectedRevision: base }))
        expect(refused).toBeInstanceOf(NativeGitModeConflictError)
        // Nothing recorded, nothing pushed, the ref and the local work kept.
        expect(await pushesSince(f, start)).toEqual([])
        expect(await refAt(f.remote, r0)).toBe(base)
        expect(await journal(f.cacheDir)).toEqual({ attempts: [], blocks: [], settled: [] })
        expect((await store.readSyncStatus()).pendingCommits).toBe(1)
        expect(await local.query("SELECT id FROM items WHERE id = 'offline'")).toEqual([
          { id: "offline" },
        ])
        // The handle is not retired and an unrelated ref is unaffected.
        expect(await db.query("SELECT id FROM items")).toEqual([{ id: "seed-0" }])
        const other = f.dbs[1] as GitDb
        await deleteDatabase(other, {
          expectedRevision: other.getRevision()?.revision as string,
        })
        expect(await refAt(f.remote, r1)).toBeNull()
        // Once the local-first work is published, the (refreshed) deletion proceeds.
        expect((await store.flush()).status).toBe("confirmed")
        await db.refresh()
        await deleteDatabase(db, { expectedRevision: db.getRevision()?.revision as string })
        expect(await refAt(f.remote, r0)).toBeNull()
      })
    }

    it("refuses a move whose destination has unpublished local-first work through another spelling", async () => {
      const f = await certified(1)
      const [r0] = f.refs as [string]
      const db = f.dbs[0] as GitDb
      const base = db.getRevision()?.revision as string
      const store = localFirst(f, ARCHIVE(0), await alias(f.remote, "symlink"), "initialize")
      const local = await GitDb.open({ store })
      await local.execute("CREATE TABLE notes (id STRING PRIMARY KEY)")
      expect((await store.readSyncStatus()).pendingCommits).toBeGreaterThan(0)
      const start = (await f.control.calls()).length
      const refused = await caught(moveDatabase(db, { expectedRevision: base, to: ARCHIVE(0) }))
      expect(refused).toBeInstanceOf(NativeGitModeConflictError)
      expect(await pushesSince(f, start)).toEqual([])
      expect(await refAt(f.remote, ARCHIVE(0))).toBeNull()
      expect(await refAt(f.remote, r0)).toBe(base)
      expect((await store.readSyncStatus()).pendingCommits).toBeGreaterThan(0)
      expect(await journal(f.cacheDir)).toEqual({ attempts: [], blocks: [], settled: [] })
    })

    it("refuses with an unresolved single-ref attempt under another prefix or spelling, on the source or the destination", async () => {
      const f = await certified(2)
      const [r0, r1] = f.refs as [string, string]
      const db0 = f.dbs[0] as GitDb
      const db1 = f.dbs[1] as GitDb
      const base0 = db0.getRevision()?.revision as string
      const base1 = db1.getRevision()?.revision as string
      // A pending attempt of another prefix of r0 (same spelling, nothing sent).
      await f.control.arm("singleNoPush")
      const otherPrefix = new NativeGitPlaintextStore({
        cacheDir: f.cacheDir,
        gitBinary: f.control.binary,
        prefix: "other/v1",
        publication: "remoteAuthoritative",
        ref: r0,
        remote: f.remote.url,
      })
      const lost = await caught(
        GitDb.open({
          initialize: "ifMissing",
          store: otherPrefix,
          syncSchema: true,
          tables: [Item],
        }),
      )
      // A pending attempt of the destination through the raw path spelling.
      const destination = new NativeGitPlaintextStore({
        cacheDir: f.cacheDir,
        gitBinary: f.control.binary,
        publication: "remoteAuthoritative",
        ref: ARCHIVE(1),
        remote: await alias(f.remote, "path"),
      })
      const lostDestination = await caught(
        GitDb.open({
          initialize: "ifMissing",
          store: destination,
          syncSchema: true,
          tables: [Item],
        }),
      )
      await f.control.disarm("singleNoPush")
      expect(lost).toBeInstanceOf(GitDbPublicationUncertainError)
      expect(lostDestination).toBeInstanceOf(GitDbPublicationUncertainError)
      const pending = await otherPrefix.readPendingPublication()
      const pendingDestination = await destination.readPendingPublication()
      expect(pending).not.toBeNull()
      expect(pendingDestination).not.toBeNull()
      let start = (await f.control.calls()).length
      const refused = await caught(deleteDatabase(db0, { expectedRevision: base0 }))
      expect(refused).toBeInstanceOf(GitDbPublicationPendingError)
      expect((refused as GitDbPublicationPendingError).attemptId).toBe(pending?.attemptId)
      expect(await pushesSince(f, start)).toEqual([])
      expect(await refAt(f.remote, r0)).toBe(base0)
      start = (await f.control.calls()).length
      const refusedMove = await caught(
        moveDatabase(db1, { expectedRevision: base1, to: ARCHIVE(1) }),
      )
      expect(refusedMove).toBeInstanceOf(GitDbPublicationPendingError)
      expect((refusedMove as GitDbPublicationPendingError).attemptId).toBe(
        pendingDestination?.attemptId,
      )
      expect(await pushesSince(f, start)).toEqual([])
      expect(await refAt(f.remote, r1)).toBe(base1)
      expect(await refAt(f.remote, ARCHIVE(1))).toBeNull()
      // Both attempts stay pending, their candidates pinned.
      expect((await otherPrefix.readPendingPublication())?.attemptId).toBe(pending?.attemptId)
      expect(await existsIn(f.cacheDir, pending?.candidateRevision as string)).toBe(true)
      expect((await destination.readPendingPublication())?.attemptId).toBe(
        pendingDestination?.attemptId,
      )
      expect(await journal(f.cacheDir)).toEqual({ attempts: [], blocks: [], settled: [] })
    })

    it("clean local-first spellings and local-first work on unrelated refs do not block", async () => {
      const f = await certified(2)
      const [r0, r1] = f.refs as [string, string]
      const db = f.dbs[0] as GitDb
      const base = db.getRevision()?.revision as string
      // A clean local-first spelling of r0 (bootstrapped, nothing unpublished).
      const clean = localFirst(f, r0, await alias(f.remote, "path"))
      await GitDb.open({ store: clean })
      expect((await clean.readSyncStatus()).pending).toBe(false)
      // Unpublished local-first work on another ref, through another spelling.
      const unrelated = localFirst(f, r1, await alias(f.remote, "symlink"))
      const other = await GitDb.open({ store: unrelated })
      await other.table(Item).insert({ id: "elsewhere", owner: "o", qty: 1 })
      await moveDatabase(db, { expectedRevision: base, to: ARCHIVE(0) })
      expect(await refAt(f.remote, r0)).toBeNull()
      expect(await refAt(f.remote, ARCHIVE(0))).toBe(base)
      expect((await unrelated.readSyncStatus()).pendingCommits).toBe(1)
      expect((await unrelated.flush()).status).toBe("confirmed")
    })

    it("a local-first commit through another spelling cannot land between the readiness check and the push, and never waits for it", async () => {
      const root = await scratch("gate")
      const f = await certified(2, root)
      const [r0, r1] = f.refs as [string, string]
      const db = f.dbs[0] as GitDb
      const base = db.getRevision()?.revision as string
      const store = localFirst(f, r0, await alias(f.remote, "path"))
      const local = await GitDb.open({ store })
      const neighbour = localFirst(f, r1, await alias(f.remote, "path"))
      const unrelated = await GitDb.open({ store: neighbour })
      await f.control.arm("gate")
      const deletion = deleteDatabase(db, { expectedRevision: base })
      await waitFor(join(root, "reached"))
      // The lifecycle push is in flight (after readiness, record and fence).
      const started = Date.now()
      const refused = await caught(local.table(Item).insert({ id: "late", owner: "l", qty: 1 }))
      expect(refused).toBeInstanceOf(Error)
      expect(Date.now() - started).toBeLessThan(10_000)
      expect((await store.readSyncStatus()).pendingCommits).toBe(0)
      // Local-first commits of other refs are not affected.
      await unrelated.table(Item).insert({ id: "free", owner: "o", qty: 1 })
      expect((await neighbour.readSyncStatus()).pendingCommits).toBe(1)
      await writeFile(join(root, "release"), "")
      await f.control.disarm("gate")
      await expect(deletion).resolves.toMatchObject({ ref: r0 })
      expect(await refAt(f.remote, r0)).toBeNull()
      expect((await store.readSyncStatus()).pendingCommits).toBe(0)
    })

    it("an ordinary remote push of the ref never delays a local-first commit through another spelling", async () => {
      const root = await scratch("gate-ordinary")
      await mkdir(root, { recursive: true })
      const f = await fleet(1, {
        faults: {
          gate: {
            pattern: '*" push --porcelain "*',
            script: `: > '${join(root, "reached")}'; while [ ! -e '${join(root, "release")}' ]; do sleep 0.05; done`,
          },
        },
        refFormat: "reftable",
      })
      const [r0] = f.refs as [string]
      const db = f.dbs[0] as GitDb
      const store = localFirst(f, r0, await alias(f.remote, "path"))
      const local = await GitDb.open({ store })
      await f.control.arm("gate")
      const write = db.table(Item).insert({ id: "remote", owner: "r", qty: 1 })
      await waitFor(join(root, "reached"))
      const started = Date.now()
      await local.table(Item).insert({ id: "local", owner: "l", qty: 1 })
      expect(Date.now() - started).toBeLessThan(10_000)
      expect((await store.readSyncStatus()).pendingCommits).toBe(1)
      await writeFile(join(root, "release"), "")
      await f.control.disarm("gate")
      await write
    })
  })

  describe("durable absence evidence of lifecycle groups", () => {
    const resolve = async (f: Fleet, id: string, retry: boolean) =>
      await resolveGroupPublication({
        cacheDir: f.cacheDir,
        gitBinary: f.control.binary,
        remote: f.remote.url,
        retry,
        transactionId: id,
      })

    it("an observed absence survives a restart: a deletion's source recreated at its exact lease is never deleted again", async () => {
      const f = await certified(2)
      const [r0] = f.refs as [string]
      const db = f.dbs[0] as GitDb
      const base = db.getRevision()?.revision as string
      await f.control.arm("lostAck")
      const error = await caught(deleteDatabase(db, { expectedRevision: base }))
      await f.control.disarm("lostAck")
      expect(error).toBeInstanceOf(GitDbGroupPublicationUncertainError)
      const id = (error as GitDbGroupPublicationUncertainError).transactionId
      expect(await refAt(f.remote, r0)).toBeNull()
      const first = await resolve(f, id, false)
      expect(first).toMatchObject({ reason: "lifecycleUnattributed", status: "unknown" })
      expect(first.status === "unknown" && first.participants[0]?.state).toBe("absent")
      // The observed absence is durable evidence of the pending group, tied to the lease.
      const [recorded] = await readPendingGroupPublications({ cacheDir: f.cacheDir })
      expect(recorded?.observedAbsent).toEqual([
        expect.objectContaining({ expectedRevision: base, ref: r0 }),
      ])
      // Someone recreates the source at exactly the original revision.
      await remoteGit(f.remote, ["update-ref", r0, base])
      const start = (await f.control.calls()).length
      for (const retry of [true, false, true]) {
        const resolved = await resolve(f, id, retry)
        expect(resolved.status).toBe("historyViolation")
        expect(resolved.status === "historyViolation" && resolved.violation.kind).toBe("recreated")
        expect(resolved.status === "historyViolation" && resolved.participants[0]?.state).toBe(
          "atExpected",
        )
      }
      expect(await pushesSince(f, start)).toEqual([])
      expect(await refAt(f.remote, r0)).toBe(base)
      // Still pending and pinned (also through cleanup and gc), still blocking.
      const [pending] = await readPendingGroupPublications({ cacheDir: f.cacheDir })
      expect(pending?.transactionId).toBe(id)
      expect(pending?.historyViolation?.kind).toBe("recreated")
      await cleanNativeGitCache({ cacheDir: f.cacheDir })
      await runGit(["--git-dir", f.cacheDir, "gc", "--quiet", "--prune=now"])
      expect(await existsIn(f.cacheDir, base)).toBe(true)
      expect((await journal(f.cacheDir)).blocks.length).toBe(1)
      // Advancing the recreated ref never turns it into an exclusion either.
      const peer = await f.peer([r0])
      await (peer.dbs[0] as GitDb).table(Item).insert({ id: "after", owner: "p", qty: 1 })
      const excluded = await resolve(f, id, true)
      expect(excluded.status).toBe("historyViolation")
      expect(await pushesSince(f, start)).toEqual([])
    })

    it("a move without writes: source absent, then everything back at its lease, is never retried", async () => {
      const f = await certified(1)
      const [r0] = f.refs as [string]
      const db = f.dbs[0] as GitDb
      const base = db.getRevision()?.revision as string
      await f.control.arm("lostAck")
      const error = await caught(moveDatabase(db, { expectedRevision: base, to: ARCHIVE(0) }))
      await f.control.disarm("lostAck")
      const id = (error as GitDbGroupPublicationUncertainError).transactionId
      expect(await resolve(f, id, false)).toMatchObject({
        reason: "lifecycleUnattributed",
        status: "unknown",
      })
      // Golden: the destination is removed and the source recreated at the lease.
      await remoteGit(f.remote, ["update-ref", "-d", ARCHIVE(0)])
      await remoteGit(f.remote, ["update-ref", r0, base])
      const start = (await f.control.calls()).length
      const resolved = await resolve(f, id, true)
      expect(resolved.status).toBe("historyViolation")
      expect(resolved.status === "historyViolation" && resolved.violation.kind).toBe("recreated")
      expect(await pushesSince(f, start)).toEqual([])
      expect(await refAt(f.remote, r0)).toBe(base)
      expect(await refAt(f.remote, ARCHIVE(0))).toBeNull()
    })

    it("a mixed write-and-archive: never retried after an observed absence, still committed once its unique candidate is demonstrable", async () => {
      for (const later of ["recreated", "landed"] as const) {
        const f = await certified(2)
        const [r0, r1] = f.refs as [string, string]
        const log = f.dbs[0] as GitDb
        const base = log.getRevision()?.revision as string
        await f.control.arm("lostAck")
        // The moved database is written: the destination candidate is the
        // group's only unique candidate.
        const error = await caught(
          transactAcross({ log }, async (tx) => {
            await tx.log.table(Item).insert({ id: "archived", owner: "log", qty: 1 })
            tx.log.moveTo(ARCHIVE(0))
          }),
        )
        await f.control.disarm("lostAck")
        if (!(error instanceof GitDbGroupPublicationUncertainError)) throw error
        const uncertain = error as GitDbGroupPublicationUncertainError
        const id = uncertain.transactionId
        const candidate = uncertain.participants.find((entry) => entry.ref === ARCHIVE(0))
          ?.candidateRevision as string
        expect(await refAt(f.remote, ARCHIVE(0))).toBe(candidate)
        // Golden: the destination disappears before anyone resolves.
        await remoteGit(f.remote, ["update-ref", "-d", ARCHIVE(0)])
        const first = await resolve(f, id, false)
        expect(first).toMatchObject({ reason: "lifecycleUnattributed", status: "unknown" })
        const start = (await f.control.calls()).length
        if (later === "recreated") {
          // The source comes back at its lease: every ref at its lease again.
          await remoteGit(f.remote, ["update-ref", r0, base])
          const resolved = await resolve(f, id, true)
          expect(resolved.status).toBe("historyViolation")
          expect(await pushesSince(f, start)).toEqual([])
          expect(await refAt(f.remote, r0)).toBe(base)
          expect(await refAt(f.remote, ARCHIVE(0))).toBeNull()
        } else {
          // The unique destination candidate is demonstrably on the remote again.
          await remoteGit(f.remote, ["update-ref", ARCHIVE(0), candidate])
          const resolved = await resolve(f, id, true)
          expect(resolved).toMatchObject({ evidence: "remoteHistory", status: "committed" })
          expect(await pushesSince(f, start)).toEqual([])
          expect(await journal(f.cacheDir)).toMatchObject({ attempts: [], blocks: [] })
          expect(await refAt(f.remote, r1)).not.toBeNull()
        }
        while (cleanup.length > 0) await cleanup.pop()?.()
      }
    })

    it("an unknown send with no observed absence still retries the original leases on request", async () => {
      const f = await certified(1)
      const [r0] = f.refs as [string]
      const db = f.dbs[0] as GitDb
      const base = db.getRevision()?.revision as string
      await f.control.arm("noPush")
      const error = await caught(deleteDatabase(db, { expectedRevision: base }))
      await f.control.disarm("noPush")
      const id = (error as GitDbGroupPublicationUncertainError).transactionId
      expect(await resolve(f, id, false)).toMatchObject({
        reason: "remoteAtExpected",
        status: "unknown",
      })
      const [pending] = await readPendingGroupPublications({ cacheDir: f.cacheDir })
      expect(pending?.observedAbsent).toEqual([])
      const start = (await f.control.calls()).length
      expect(await resolve(f, id, true)).toMatchObject({
        evidence: "acknowledgement",
        status: "committed",
      })
      expect((await pushesSince(f, start)).length).toBe(1)
      expect(await refAt(f.remote, r0)).toBeNull()
      expect(await journal(f.cacheDir)).toMatchObject({ attempts: [], blocks: [] })
    })
  })
})
