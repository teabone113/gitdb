import { existsSync } from "node:fs"
import { chmod, cp, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import {
  cleanNativeGitCache,
  GitDb,
  GitDbGroupPublicationPendingError,
  GitDbGroupPublicationUncertainError,
  type GitDbParticipantTransaction,
  GitDbRevisionConflictError,
  type NativeGitGroupResolution,
  type NativeGitPendingGroupPublication,
  NativeGitPlaintextStore,
  readPendingGroupPublications,
  resolveGroupPublication,
  transactAcross,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { groupBlockRef } from "../src/native-git/native-git-group-journal.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { disconnect, KILL_PARENT, supportProcess, waitUntil } from "./support/git-control.js"
import {
  cleanup,
  coldRows,
  type Fleet,
  fleet,
  Item,
  participants,
  refAt,
  remoteGit,
  remoteRefs,
  scratch,
} from "./support/group-fleet.js"

/**
 * Durable group recovery (#32) through the public path: `transactAcross`
 * with the registered native publisher and its durable group journal,
 * `readPendingGroupPublications` and `resolveGroupPublication`, against real
 * temporary reftable bare remotes over `file://` (the certified #31
 * transport) and the shared #30/#31 fleet. Crash cases run the publication
 * in a separate Node process killed (SIGKILL) at an exact Git command.
 */

const CRASH_FAULTS = {
  killAfterBlock: { after: true, pattern: '*" gitdb-group:block "*', script: KILL_PARENT },
  killAfterPush: { after: true, pattern: '*" push --atomic "*', script: KILL_PARENT },
  killAfterRecord: { after: true, pattern: '*" gitdb-group:record "*', script: KILL_PARENT },
  killAtConfirm: { after: true, pattern: '*" gitdb-group:confirm "*', script: KILL_PARENT },
  killAtUnblock: { after: true, pattern: '*" gitdb-group:unblock "*', script: KILL_PARENT },
  killBeforePush: { pattern: '*" push --atomic "*', script: KILL_PARENT },
  killBeforeRecord: {
    pattern: '*" commit-tree "*" gitdb group publication attempt "*',
    script: KILL_PARENT,
  },
  /** The push never runs and reports a failure: a lost report with nothing sent. */
  noPush: { pattern: '*" push --atomic "*', script: "exit 128" },
  /** The local outcome record cannot be written (bookkeeping failure after the push). */
  failOutcome: { pattern: '*" gitdb-group:outcome "*', script: "exit 1" },
  /** Every fetch fails (an unavailable remote that is still certified). */
  noFetch: { pattern: '*" fetch "*', script: "exit 128" },
} as const

async function certified(n: number, options: Parameters<typeof fleet>[1] = {}): Promise<Fleet> {
  return await fleet(n, { faults: CRASH_FAULTS, refFormat: "reftable", ...options })
}

async function insertEach(tx: Readonly<Record<string, GitDbParticipantTransaction>>, id: string) {
  for (const [index, alias] of Object.keys(tx).entries()) {
    await tx[alias]?.table(Item).insert({ id: `${id}-${index}`, owner: "group", qty: index })
  }
}

/** Network operations a Git wrapper logged from `start` on. */
async function networkSince(f: { control: Fleet["control"] }, start: number) {
  return (await f.control.calls())
    .slice(start)
    .filter((line) => /(?:^| )(fetch|push|ls-remote|clone)(?: |$)/.test(line))
}

/** Every ref of the group journal in a cache, by name. */
async function journal(cacheDir: string): Promise<Readonly<Record<string, string>>> {
  const listed = (
    await runGit([
      "--git-dir",
      cacheDir,
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      "refs/gitdb/groups/",
    ])
  ).stdout
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
  return Object.fromEntries(listed.map((line) => line.split(" ") as [string, string]))
}

function kinds(refs: Readonly<Record<string, string>>) {
  const of = (kind: string) =>
    Object.keys(refs)
      .filter((name) => name.startsWith(`refs/gitdb/groups/${kind}/`))
      .sort()
  return {
    attempts: of("attempts"),
    blocks: of("blocks"),
    settled: of("settled"),
    violations: of("violations"),
  }
}

async function confirmedOf(f: Fleet, ref: string): Promise<string | null> {
  const store = new NativeGitPlaintextStore({
    cacheDir: f.cacheDir,
    publication: "remoteAuthoritative",
    ref,
    remote: f.remote.url,
  })
  const result = await runGitAllowFailure([
    "--git-dir",
    f.cacheDir,
    "rev-parse",
    "--verify",
    "--quiet",
    store.confirmedRevisionRef,
  ])
  return result.exitCode === 0 ? result.stdout.toString("utf8").trim() : null
}

async function resolveWith(
  f: Fleet,
  transactionId: string,
  extra: { readonly retry?: boolean; readonly remote?: string } = {},
): Promise<NativeGitGroupResolution> {
  return await resolveGroupPublication({
    cacheDir: f.cacheDir,
    gitBinary: f.control.binary,
    remote: extra.remote ?? f.remote.url,
    transactionId,
    ...(extra.retry === undefined ? {} : { retry: extra.retry }),
  })
}

/** A group whose outcome is unknown: `fault` armed around one `transactAcross`. */
async function unknownGroup(
  f: Fleet,
  fault: "lostAck" | "noPush",
  tag: string,
  dbs: readonly GitDb[] = f.dbs,
): Promise<GitDbGroupPublicationUncertainError> {
  await f.control.arm(fault)
  const error = await transactAcross(participants(dbs), async (tx) => await insertEach(tx, tag))
    .catch((caught: unknown) => caught)
    .finally(async () => await f.control.disarm(fault))
  expect(error).toBeInstanceOf(GitDbGroupPublicationUncertainError)
  return error as GitDbGroupPublicationUncertainError
}

/** Ids of the rows a cold reader of `ref` sees that carry `tag`. */
async function taggedRows(f: Fleet, ref: string, tag: string): Promise<readonly string[]> {
  const { rows } = await coldRows(f.remote, ref)
  return rows.map((row) => String(row["id"])).filter((id) => id.startsWith(`${tag}-`))
}

/** Commits on the remote carrying `GitDB-Transaction: <id>`. */
async function transactionCommits(f: Fleet, transactionId: string): Promise<number> {
  const out = await remoteGit(f.remote, [
    "log",
    "--all",
    "--format=%H %(trailers:key=GitDB-Transaction,valueonly,separator=)",
  ])
  return out.split("\n").filter((line) => line.trim().endsWith(` ${transactionId}`)).length
}

/** Commits a remote peer writes to `refs` from its own private cache. */
async function advanceFromPeer(f: Fleet, refs: readonly string[], id: string) {
  const peer = await f.peer(refs)
  for (const db of peer.dbs) {
    await db.execute(`INSERT INTO items (id, owner, qty) VALUES ('${id}', 'peer', 1)`)
  }
  return peer
}

function worker(f: Fleet, operation: string, ...args: string[]) {
  return supportProcess("group-recovery-worker.ts", [
    f.cacheDir,
    f.remote.url,
    f.control.binary,
    operation,
    ...args,
  ])
}

async function exists(cacheDir: string, oid: string): Promise<boolean> {
  return (await runGitAllowFailure(["--git-dir", cacheDir, "cat-file", "-e", oid])).exitCode === 0
}

describe("durable group recovery (#32)", { timeout: 600_000 }, () => {
  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  })

  describe.each([2, 5, 10])("%i refs", (n) => {
    it("happy path: one atomic push, durable committed outcome, nothing left blocked", async () => {
      const f = await certified(n)
      const bases = await remoteRefs(f)
      const start = (await f.control.calls()).length
      const result = await transactAcross(
        participants(f.dbs),
        async (tx) => await insertEach(tx, "ok"),
      )
      const network = await networkSince(f, start)
      expect(network.length).toBe(1)
      expect(network[0]).toMatch(/ push --atomic /)
      const tips = await remoteRefs(f)
      for (const [index, tip] of tips.entries()) expect(tip).not.toBe(bases[index])
      const refs = kinds(await journal(f.cacheDir))
      expect(refs).toEqual({
        attempts: [],
        blocks: [],
        settled: [`refs/gitdb/groups/settled/${result.transactionId}`],
        violations: [],
      })
      for (const [index, ref] of f.refs.entries()) {
        expect(await confirmedOf(f, ref)).toBe(tips[index])
      }
      const outcome = await resolveWith(f, result.transactionId as string)
      expect(outcome).toMatchObject({
        evidence: "acknowledgement",
        status: "committed",
        transactionId: result.transactionId,
      })
      expect((outcome as { participants: unknown }).participants).toEqual(
        f.refs.map((ref, index) => ({
          candidateRevision: tips[index],
          expectedRevision: bases[index],
          prefix: "gitdb/v1",
          ref,
        })),
      )
      // Reading a settled outcome is local.
      expect((await networkSince(f, start)).length).toBe(1)
      expect(await readPendingGroupPublications({ cacheDir: f.cacheDir })).toEqual([])
    })

    it("lost acknowledgement after acceptance: blocked, then resolved by one batched fetch", async () => {
      const f = await certified(n)
      const bases = await remoteRefs(f)
      const unknown = await unknownGroup(f, "lostAck", "lost")
      const id = unknown.transactionId
      const candidates = unknown.participants.map((entry) => entry.candidateRevision)
      expect(await remoteRefs(f)).toEqual(candidates)
      const refs = kinds(await journal(f.cacheDir))
      expect(refs.attempts).toEqual([`refs/gitdb/groups/attempts/${id}`])
      expect(refs.blocks).toEqual(f.refs.map(groupBlockRef).sort())
      expect(refs.settled).toEqual([])
      const [pending] = await readPendingGroupPublications({ cacheDir: f.cacheDir })
      expect(pending).toMatchObject({
        armed: true,
        outcome: null,
        repository: unknown.repository,
        transactionId: id,
      })
      expect((pending as NativeGitPendingGroupPublication).participants).toEqual(
        unknown.participants,
      )
      // The record pins every candidate and base.
      const parents = (
        await runGit([
          "--git-dir",
          f.cacheDir,
          "rev-list",
          "--parents",
          "-n",
          "1",
          (pending as NativeGitPendingGroupPublication).recordId,
        ])
      ).stdout
        .toString("utf8")
        .trim()
        .split(" ")
        .slice(1)
      expect(parents).toEqual([...candidates, ...new Set(bases)])
      for (const [index, ref] of f.refs.entries()) {
        expect(await confirmedOf(f, ref)).toBe(bases[index])
      }
      const start = (await f.control.calls()).length
      const resolved = await resolveWith(f, id)
      expect(resolved).toMatchObject({ evidence: "remoteHistory", status: "committed" })
      const network = await networkSince(f, start)
      expect(network.length).toBe(1)
      expect(network[0]).toMatch(/ fetch /)
      for (const ref of f.refs) expect(network[0]).toContain(`+${ref}:`)
      expect(kinds(await journal(f.cacheDir))).toEqual({
        attempts: [],
        blocks: [],
        settled: [`refs/gitdb/groups/settled/${id}`],
        violations: [],
      })
      for (const [index, ref] of f.refs.entries()) {
        expect(await confirmedOf(f, ref)).toBe(candidates[index])
        expect(await taggedRows(f, ref, "lost")).toEqual([`lost-${index}`])
      }
      expect(await transactionCommits(f, id)).toBe(n)
      // Idempotent and local.
      const again = (await f.control.calls()).length
      expect(await resolveWith(f, id)).toEqual(resolved)
      expect(await networkSince(f, again)).toEqual([])
    })
  })

  it("blocks every overlapping write on the cache while unresolved; unrelated refs stay usable", async () => {
    const f = await certified(3)
    const group = f.dbs.slice(0, 2)
    const unknown = await unknownGroup(f, "lostAck", "lost", group)
    const [r0, r1, r2] = f.refs as [string, string, string]
    // The same handles and a new handle on the same cache.
    const same = await (group[0] as GitDb)
      .execute("INSERT INTO items (id, owner, qty) VALUES ('x', 'x', 1)")
      .catch((caught: unknown) => caught)
    expect(same).toBeInstanceOf(GitDbGroupPublicationPendingError)
    expect((same as GitDbGroupPublicationPendingError).transactionId).toBe(unknown.transactionId)
    const reopened = await GitDb.open({ store: f.store(r0) })
    // An open serves the last confirmed view, not the unresolved candidate.
    expect(reopened.getRevision()?.revision).toBe(unknown.participants[0]?.expectedRevision)
    expect(
      await reopened
        .execute("INSERT INTO items (id, owner, qty) VALUES ('y', 'y', 1)")
        .catch((caught: unknown) => caught),
    ).toBeInstanceOf(GitDbGroupPublicationPendingError)
    expect(await reopened.refresh().catch((caught: unknown) => caught)).toBeInstanceOf(
      GitDbGroupPublicationPendingError,
    )
    // Another prefix on a blocked ref, another remote spelling, sync mode.
    const otherPrefix = await GitDb.open({
      initialize: "ifMissing",
      store: new NativeGitPlaintextStore({
        cacheDir: f.cacheDir,
        gitBinary: f.control.binary,
        prefix: "other/db",
        publication: "remoteAuthoritative",
        ref: r1,
        remote: f.remote.url,
      }),
    }).catch((caught: unknown) => caught)
    expect(otherPrefix).toBeInstanceOf(GitDbGroupPublicationPendingError)
    const spelled = await GitDb.open({
      store: new NativeGitPlaintextStore({
        cacheDir: f.cacheDir,
        gitBinary: f.control.binary,
        publication: "remoteAuthoritative",
        ref: r1,
        remote: f.remote.gitDir,
      }),
    })
    expect(
      await spelled
        .execute("INSERT INTO items (id, owner, qty) VALUES ('s', 's', 1)")
        .catch((caught: unknown) => caught),
    ).toBeInstanceOf(GitDbGroupPublicationPendingError)
    const sync = await GitDb.open({
      store: new NativeGitPlaintextStore({
        cacheDir: f.cacheDir,
        gitBinary: f.control.binary,
        publication: "sync",
        ref: r0,
        remote: f.remote.url,
      }),
    })
    expect(
      await sync
        .execute("INSERT INTO items (id, owner, qty) VALUES ('z', 'z', 1)")
        .catch((caught: unknown) => caught),
    ).toBeInstanceOf(GitDbGroupPublicationPendingError)
    // Another group overlapping the blocked refs is refused before its callback.
    let ran = false
    const start = (await f.control.calls()).length
    const overlap = await transactAcross(
      { a: f.dbs[1] as GitDb, b: f.dbs[2] as GitDb },
      async () => {
        ran = true
      },
    ).catch((caught: unknown) => caught)
    expect(overlap).toBeInstanceOf(GitDbGroupPublicationPendingError)
    expect(ran).toBe(false)
    expect(await networkSince(f, start)).toEqual([])
    // In another process too.
    const child = worker(f, "write", r0, "proc")
    await child.exited
    expect(child.stdout()).toContain('"name":"GitDbGroupPublicationPendingError"')
    // The remote kept the group's candidates on both refs, nothing else.
    expect(await refAt(f.remote, r0)).toBe(unknown.participants[0]?.candidateRevision)
    expect(await refAt(f.remote, r1)).toBe(unknown.participants[1]?.candidateRevision)
    // An unrelated ref stays usable, in this process and another one.
    const before = await refAt(f.remote, r2)
    await (f.dbs[2] as GitDb).execute("INSERT INTO items (id, owner, qty) VALUES ('free', 'f', 1)")
    const free = worker(f, "write", r2, "free-proc")
    await free.exited
    expect(free.stdout()).toContain('"event":"done"')
    expect(await refAt(f.remote, r2)).not.toBe(before)
    // Resolution unblocks every handle (the old handles refresh first).
    expect(await resolveWith(f, unknown.transactionId)).toMatchObject({ status: "committed" })
    await (group[0] as GitDb).refresh()
    await (group[0] as GitDb).execute("INSERT INTO items (id, owner, qty) VALUES ('after', 'a', 1)")
    expect(await taggedRows(f, r0, "lost")).toEqual(["lost-0"])
  })

  it("keeps local-first commits local while blocked and refuses their push", async () => {
    const f = await certified(2)
    const unknown = await unknownGroup(f, "lostAck", "lost")
    // The block is per cache: on the blocked cache a local-first commit
    // stays local (no network) and its push is refused.
    const blocked = new NativeGitPlaintextStore({
      bootstrap: "remote",
      cacheDir: f.cacheDir,
      gitBinary: f.control.binary,
      publication: "localFirst",
      ref: f.refs[0] as string,
      remote: f.remote.url,
    })
    const db = await GitDb.open({ store: blocked })
    const start = (await f.control.calls()).length
    await db.execute("INSERT INTO items (id, owner, qty) VALUES ('local', 'l', 1)")
    expect(await networkSince(f, start)).toEqual([])
    const flushed = await blocked.flush()
    expect(flushed.status).not.toBe("confirmed")
    const failure = (flushed as { publication?: { error?: Error } }).publication?.error
    expect(failure?.message).toContain("resolveGroupPublication")
    expect(failure?.cause).toBeInstanceOf(GitDbGroupPublicationPendingError)
    expect((await networkSince(f, start)).filter((line) => / push /.test(line))).toEqual([])
    expect(await refAt(f.remote, f.refs[0] as string)).toBe(
      unknown.participants[0]?.candidateRevision,
    )
  })

  it("keeps the typed outcome when local bookkeeping fails after the push", async () => {
    const f = await certified(2)
    await f.control.arm("failOutcome")
    // Acknowledged: the transaction succeeds and the handles serve the candidates.
    const result = await transactAcross(
      participants(f.dbs),
      async (tx) => await insertEach(tx, "kept"),
    ).finally(async () => await f.control.disarm("failOutcome"))
    const tips = await remoteRefs(f)
    expect(f.dbs.map((db) => db.getRevision()?.revision)).toEqual(tips)
    // The durable state stays recorded (armed, no outcome) and is resolved later.
    const [pending] = await readPendingGroupPublications({ cacheDir: f.cacheDir })
    expect(pending).toMatchObject({
      armed: true,
      outcome: null,
      transactionId: result.transactionId,
    })
    // A definite conflict stays a conflict when its bookkeeping fails too.
    const g = await certified(2)
    await advanceFromPeer(g, [g.refs[0] as string], "peer")
    await g.control.arm("failOutcome")
    const conflict = await transactAcross(
      participants(g.dbs),
      async (tx) => await insertEach(tx, "stale"),
    )
      .catch((caught: unknown) => caught)
      .finally(async () => await g.control.disarm("failOutcome"))
    expect((conflict as Error).name).toBe("GitDbMultiRefConflictError")
    expect(await resolveWith(f, result.transactionId as string)).toMatchObject({
      evidence: "remoteHistory",
      status: "committed",
    })
    for (const [index, ref] of f.refs.entries()) {
      expect(await confirmedOf(f, ref)).toBe(tips[index])
    }
  })

  it("subsequent advances of some or all refs: confirmed by candidate ancestry, not tips", async () => {
    const f = await certified(3)
    const unknown = await unknownGroup(f, "lostAck", "adv")
    await advanceFromPeer(f, [f.refs[0] as string], "later-0")
    await advanceFromPeer(f, f.refs, "later-all")
    const tips = await remoteRefs(f)
    for (const [index, tip] of tips.entries()) {
      expect(tip).not.toBe(unknown.participants[index]?.candidateRevision)
    }
    const resolved = await resolveWith(f, unknown.transactionId)
    expect(resolved).toMatchObject({ evidence: "remoteHistory", status: "committed" })
    expect((resolved as { observed: unknown }).observed).toEqual(
      Object.fromEntries(f.refs.map((ref, index) => [ref, tips[index]])),
    )
    for (const [index, ref] of f.refs.entries()) {
      // The confirmed revision is the candidate, never a later remote tip.
      expect(await confirmedOf(f, ref)).toBe(unknown.participants[index]?.candidateRevision)
      expect(await taggedRows(f, ref, "adv")).toEqual([`adv-${index}`])
    }
  })

  it("a lost report with unchanged tips stays unknown; the exact retry publishes in one push", async () => {
    const f = await certified(3)
    const bases = await remoteRefs(f)
    const unknown = await unknownGroup(f, "noPush", "retry")
    expect(await remoteRefs(f)).toEqual(bases)
    const start = (await f.control.calls()).length
    const first = await resolveWith(f, unknown.transactionId)
    expect(first).toMatchObject({ reason: "remoteAtExpected", retried: false, status: "unknown" })
    expect(
      (first as { participants: readonly { state: string }[] }).participants.map((p) => p.state),
    ).toEqual(["atExpected", "atExpected", "atExpected"])
    expect(await resolveWith(f, unknown.transactionId)).toMatchObject({ status: "unknown" })
    expect(kinds(await journal(f.cacheDir)).blocks.length).toBe(3)
    const network = await networkSince(f, start)
    expect(network.every((line) => / fetch /.test(line))).toBe(true)
    expect(network.length).toBe(2)
    const retryStart = (await f.control.calls()).length
    const retried = await resolveWith(f, unknown.transactionId, { retry: true })
    expect(retried).toMatchObject({ evidence: "acknowledgement", status: "committed" })
    const pushes = (await networkSince(f, retryStart)).filter((line) => / push /.test(line))
    expect(pushes.length).toBe(1)
    for (const [index, participant] of unknown.participants.entries()) {
      expect(pushes[0]).toContain(`--force-with-lease=${participant.ref}:${bases[index]}`)
      expect(pushes[0]).toContain(`${participant.candidateRevision}:${participant.ref}`)
    }
    expect(await remoteRefs(f)).toEqual(unknown.participants.map((p) => p.candidateRevision))
    for (const [index, ref] of f.refs.entries()) {
      expect(await taggedRows(f, ref, "retry")).toEqual([`retry-${index}`])
    }
    // A settled group is never retried again.
    const after = (await f.control.calls()).length
    expect(await resolveWith(f, unknown.transactionId, { retry: true })).toEqual(retried)
    expect(await networkSince(f, after)).toEqual([])
  })

  it("settles an exclusion (one ref advanced past its lease, nothing landed) under the guards", async () => {
    const f = await certified(2)
    const unknown = await unknownGroup(f, "noPush", "excl")
    await advanceFromPeer(f, [f.refs[0] as string], "peer-0")
    const start = (await f.control.calls()).length
    const resolved = await resolveWith(f, unknown.transactionId, { retry: true })
    expect(resolved).toMatchObject({ evidence: "excluded", status: "notCommitted" })
    // No retry of an excluded group, two observations (one under the guards).
    const network = await networkSince(f, start)
    expect(network.filter((line) => / push /.test(line))).toEqual([])
    expect(network.filter((line) => / fetch /.test(line)).length).toBe(2)
    expect(kinds(await journal(f.cacheDir)).blocks).toEqual([])
    expect(await taggedRows(f, f.refs[1] as string, "excl")).toEqual([])
    // The stale handle gets the ordinary typed conflict, never a replay.
    expect(
      await (f.dbs[0] as GitDb)
        .execute("INSERT INTO items (id, owner, qty) VALUES ('stale', 's', 1)")
        .catch((caught: unknown) => caught),
    ).toBeInstanceOf(GitDbRevisionConflictError)
    // Candidates are no longer pinned by the journal: gc reclaims them.
    await runGit(["--git-dir", f.cacheDir, "gc", "--quiet", "--prune=now"])
    for (const participant of unknown.participants) {
      expect(await exists(f.cacheDir, participant.candidateRevision as string)).toBe(false)
    }
  })

  describe("mixed, rewritten, deleted, unavailable and incomplete evidence stays unresolved", () => {
    it("mixed candidates: a durable violation, never retried, settled only by every candidate", async () => {
      const f = await certified(2)
      const bases = await remoteRefs(f)
      const unknown = await unknownGroup(f, "lostAck", "mixed")
      const [r0, r1] = f.refs as [string, string]
      await remoteGit(f.remote, ["update-ref", r1, bases[1] as string])
      const start = (await f.control.calls()).length
      const mixed = await resolveWith(f, unknown.transactionId, { retry: true })
      expect(mixed).toMatchObject({ status: "historyViolation", violation: { kind: "mixed" } })
      expect((await networkSince(f, start)).filter((line) => / push /.test(line))).toEqual([])
      const refs = kinds(await journal(f.cacheDir))
      expect(refs.violations).toEqual([`refs/gitdb/groups/violations/${unknown.transactionId}`])
      expect(refs.blocks.length).toBe(2)
      // Returning every ref to its original lease must not authorize a retry.
      await remoteGit(f.remote, ["update-ref", r0, bases[0] as string])
      const retryStart = (await f.control.calls()).length
      expect(await resolveWith(f, unknown.transactionId, { retry: true })).toMatchObject({
        status: "historyViolation",
        violation: { kind: "mixed" },
      })
      expect(await remoteRefs(f)).toEqual(bases)
      expect((await networkSince(f, retryStart)).filter((line) => / push /.test(line))).toEqual([])
      await remoteGit(f.remote, [
        "update-ref",
        r0,
        unknown.participants[0]?.candidateRevision as string,
      ])
      // r1 advanced append-only without its candidate: still no exclusion.
      await advanceFromPeer(f, [r1], "peer-1")
      expect(await resolveWith(f, unknown.transactionId)).toMatchObject({
        status: "historyViolation",
      })
      expect(await refAt(f.remote, r0)).toBe(unknown.participants[0]?.candidateRevision)
      // Every candidate back in its ref's history settles the group.
      await remoteGit(f.remote, [
        "update-ref",
        r1,
        unknown.participants[1]?.candidateRevision as string,
      ])
      expect(await resolveWith(f, unknown.transactionId)).toMatchObject({
        historyViolation: { kind: "mixed" },
        status: "committed",
      })
    })

    it("a deleted or rewritten ref without its candidate", async () => {
      const f = await certified(2)
      const unknown = await unknownGroup(f, "noPush", "gone")
      await remoteGit(f.remote, ["update-ref", "-d", f.refs[0] as string])
      expect(await resolveWith(f, unknown.transactionId)).toMatchObject({
        status: "historyViolation",
        violation: { kind: "deleted" },
      })
      const g = await certified(2)
      const other = await unknownGroup(g, "noPush", "rewritten")
      // A root commit: it does not descend from the expected revision.
      const root = await remoteGit(g.remote, [
        "commit-tree",
        `${g.unrelatedBase}^{tree}`,
        "-m",
        "unrelated",
      ])
      await remoteGit(g.remote, ["update-ref", g.refs[1] as string, root])
      expect(await resolveWith(g, other.transactionId, { retry: true })).toMatchObject({
        status: "historyViolation",
        violation: { kind: "rewritten" },
      })
      expect(kinds(await journal(g.cacheDir)).blocks.length).toBe(2)
    })

    it("an unavailable remote, a failing fetch and a shallow cache keep the group unknown", async () => {
      const f = await certified(2)
      const unknown = await unknownGroup(f, "lostAck", "dark")
      const reconnect = await disconnect(f.remote)
      let start = (await f.control.calls()).length
      expect(await resolveWith(f, unknown.transactionId, { retry: true })).toMatchObject({
        reason: "remoteUnavailable",
        status: "unknown",
      })
      expect(await networkSince(f, start)).toEqual([])
      await reconnect()
      await f.control.arm("noFetch")
      start = (await f.control.calls()).length
      const failing = await resolveWith(f, unknown.transactionId)
      await f.control.disarm("noFetch")
      expect(failing).toMatchObject({ reason: "remoteUnavailable", status: "unknown" })
      expect(
        (failing as { participants: readonly { state: string }[] }).participants.map(
          (entry) => entry.state,
        ),
      ).toEqual(["unavailable", "unavailable"])
      expect((await networkSince(f, start)).length).toBe(1)
      await writeFile(join(f.cacheDir, "shallow"), `${unknown.participants[0]?.expectedRevision}\n`)
      expect(await resolveWith(f, unknown.transactionId)).toMatchObject({
        reason: "historyIncomplete",
        status: "unknown",
      })
      await rm(join(f.cacheDir, "shallow"))
      expect(kinds(await journal(f.cacheDir)).blocks.length).toBe(2)
      expect(await resolveWith(f, unknown.transactionId)).toMatchObject({ status: "committed" })
    })

    it("binds verification to the recorded physical repository, not the remote spelling", async () => {
      const f = await certified(2, {
        remoteSpelling: (remote) => remote.gitDir,
      })
      const unknown = await unknownGroup(f, "lostAck", "bound")
      // Another repository with identical refs, at the same path.
      const parked = `${f.remote.gitDir}.original`
      await rename(f.remote.gitDir, parked)
      await cp(parked, f.remote.gitDir, { recursive: true })
      cleanup.push(() => rm(parked, { force: true, recursive: true }))
      const start = (await f.control.calls()).length
      expect(
        await resolveWith(f, unknown.transactionId, { remote: f.remote.gitDir, retry: true }),
      ).toMatchObject({ reason: "repositoryChanged", status: "unknown" })
      // A symlink re-pointed to that copy is refused the same way.
      const link = join(await scratch("link"), "repo.git")
      await symlink(f.remote.gitDir, link)
      expect(await resolveWith(f, unknown.transactionId, { remote: link })).toMatchObject({
        reason: "repositoryChanged",
      })
      expect(await networkSince(f, start)).toEqual([])
      // The recorded repository back at its path, reached through a symlink:
      // the same physical repository (real path, device, inode).
      await rm(f.remote.gitDir, { force: true, recursive: true })
      await rename(parked, f.remote.gitDir)
      const good = join(await scratch("good"), "repo.git")
      await symlink(f.remote.gitDir, good)
      expect(
        await resolveWith(f, unknown.transactionId, { remote: pathToFileURL(good).href }),
      ).toMatchObject({ evidence: "remoteHistory", status: "committed" })
    })
  })

  it("candidates and bases survive cache cleanup and gc while unresolved", async () => {
    const f = await certified(2)
    const unknown = await unknownGroup(f, "noPush", "gc")
    // Nothing else references the candidates: the staging refs are gone.
    const staged = Object.keys(
      await (async () => {
        const out = (
          await runGit(["--git-dir", f.cacheDir, "for-each-ref", "--format=%(refname)", "refs/"])
        ).stdout.toString("utf8")
        return Object.fromEntries(
          out
            .split("\n")
            .filter((name) => name.includes("/candidate/"))
            .map((name) => [name, true]),
        )
      })(),
    )
    expect(staged).toEqual([])
    await cleanNativeGitCache({ cacheDir: f.cacheDir })
    await runGit(["--git-dir", f.cacheDir, "gc", "--quiet", "--prune=now"])
    for (const participant of unknown.participants) {
      expect(await exists(f.cacheDir, participant.candidateRevision as string)).toBe(true)
      expect(await exists(f.cacheDir, participant.expectedRevision as string)).toBe(true)
    }
    expect(await resolveWith(f, unknown.transactionId, { retry: true })).toMatchObject({
      evidence: "acknowledgement",
      status: "committed",
    })
  })

  describe("process termination at every step (real SIGKILL), then restart", () => {
    async function crash(f: Fleet, fault: keyof typeof CRASH_FAULTS, tag: string) {
      await f.control.arm(fault)
      const run = worker(f, "publish", f.refs.join(","), tag)
      await run.exited
      await f.control.disarm(fault)
      expect(run.child.signalCode).toBe("SIGKILL")
      return run
    }

    it("before the durable record: nothing recorded, nothing sent, nothing blocked", async () => {
      const f = await certified(2)
      const bases = await remoteRefs(f)
      await crash(f, "killBeforeRecord", "pre")
      expect(await journal(f.cacheDir)).toEqual({})
      expect(await remoteRefs(f)).toEqual(bases)
      await (f.dbs[0] as GitDb).execute("INSERT INTO items (id, owner, qty) VALUES ('w', 'w', 1)")
    })

    it.each([
      ["after the attempt record, before any block", false],
      // The blocks are one ref transaction; the files backend can install
      // part of it when interrupted. That state is reproduced exactly: a
      // crash right after the blocks (before the push), minus one block.
      ["in the middle of the blocks (partly armed)", true],
    ] as const)("%s: settled notSent without any network operation", async (_label, partly) => {
      const f = await certified(2)
      const bases = await remoteRefs(f)
      await crash(f, partly ? "killAfterBlock" : "killAfterRecord", "part")
      if (partly) {
        await runGit([
          "--git-dir",
          f.cacheDir,
          "update-ref",
          "-d",
          groupBlockRef(f.refs[1] as string),
        ])
      }
      const recorded = kinds(await journal(f.cacheDir))
      expect(recorded.attempts.length).toBe(1)
      expect(recorded.blocks).toEqual(partly ? [groupBlockRef(f.refs[0] as string)] : [])
      const [pending] = await readPendingGroupPublications({ cacheDir: f.cacheDir })
      expect(pending?.armed).toBe(false)
      if (partly) {
        // The remaining block still blocks its ref.
        expect(
          await (f.dbs[0] as GitDb)
            .execute("INSERT INTO items (id, owner, qty) VALUES ('p', 'p', 1)")
            .catch((caught: unknown) => caught),
        ).toBeInstanceOf(GitDbGroupPublicationPendingError)
      }
      const start = (await f.control.calls()).length
      const resolved = await resolveWith(f, pending?.transactionId as string, { retry: true })
      expect(resolved).toMatchObject({ evidence: "notSent", status: "notCommitted" })
      expect(await networkSince(f, start)).toEqual([])
      expect(kinds(await journal(f.cacheDir))).toMatchObject({ attempts: [], blocks: [] })
      expect(await remoteRefs(f)).toEqual(bases)
      await (f.dbs[0] as GitDb).execute("INSERT INTO items (id, owner, qty) VALUES ('w', 'w', 1)")
    })

    it("after arming, before the push: unknown at expected; the exact retry lands once", async () => {
      const f = await certified(2)
      const bases = await remoteRefs(f)
      await crash(f, "killBeforePush", "armed")
      expect(await remoteRefs(f)).toEqual(bases)
      const [pending] = await readPendingGroupPublications({ cacheDir: f.cacheDir })
      expect(pending?.armed).toBe(true)
      const id = pending?.transactionId as string
      expect(await resolveWith(f, id)).toMatchObject({ reason: "remoteAtExpected" })
      expect(await resolveWith(f, id, { retry: true })).toMatchObject({ status: "committed" })
      for (const [index, ref] of f.refs.entries()) {
        expect(await taggedRows(f, ref, "armed")).toEqual([`armed-${index}`])
      }
      expect(await transactionCommits(f, id)).toBe(2)
    })

    it("during the send (an orphaned push lands after the crash): confirmed by recovery", async () => {
      const f = await certified(2)
      const marks = await scratch("send")
      const reached = join(marks, "reached")
      const gate = join(marks, "gate")
      await mkdir(join(f.remote.gitDir, "hooks"), { recursive: true })
      const hook = join(f.remote.gitDir, "hooks", "pre-receive")
      await writeFile(
        hook,
        `#!/bin/sh\ncat >/dev/null\ntouch '${reached}'\nwhile [ ! -e '${gate}' ]; do sleep 0.05; done\n`,
      )
      await chmod(hook, 0o755)
      const run = worker(f, "publish", f.refs.join(","), "send")
      await waitUntil(async () => existsSync(reached))
      run.child.kill("SIGKILL")
      await run.exited
      const [pending] = await readPendingGroupPublications({ cacheDir: f.cacheDir })
      expect(pending?.armed).toBe(true)
      const candidates = (pending as NativeGitPendingGroupPublication).participants.map(
        (entry) => entry.candidateRevision,
      )
      await writeFile(gate, "")
      await waitUntil(
        async () => JSON.stringify(await remoteRefs(f)) === JSON.stringify(candidates),
      )
      await rm(hook)
      expect(await resolveWith(f, pending?.transactionId as string)).toMatchObject({
        evidence: "remoteHistory",
        status: "committed",
      })
    })

    it("after acceptance, before the acknowledgement was processed", async () => {
      const f = await certified(2)
      await crash(f, "killAfterPush", "acc")
      const [pending] = await readPendingGroupPublications({ cacheDir: f.cacheDir })
      expect(pending).toMatchObject({ armed: true, outcome: null })
      const candidates = (pending as NativeGitPendingGroupPublication).participants.map(
        (entry) => entry.candidateRevision,
      )
      expect(await remoteRefs(f)).toEqual(candidates)
      // Concurrent recovery from two processes: one outcome, consistent journal.
      const a = worker(f, "resolve", pending?.transactionId as string)
      const b = worker(f, "resolve", pending?.transactionId as string)
      await Promise.all([a.exited, b.exited])
      for (const run of [a, b]) expect(run.stdout()).toContain('"status":"committed"')
      expect(kinds(await journal(f.cacheDir))).toEqual({
        attempts: [],
        blocks: [],
        settled: [`refs/gitdb/groups/settled/${pending?.transactionId}`],
        violations: [],
      })
      for (const [index, ref] of f.refs.entries()) {
        expect(await confirmedOf(f, ref)).toBe(candidates[index])
        expect(await taggedRows(f, ref, "acc")).toEqual([`acc-${index}`])
      }
    })

    it.each([
      ["during local promotion (confirmed revisions)", "killAtConfirm", true],
      ["during cleanup (after the blocks, before the attempt ref)", "killAtUnblock", false],
    ] as const)("%s: the recorded outcome is finished locally", async (_label, fault, blocked) => {
      const f = await certified(2)
      await crash(f, fault, "fin")
      const [pending] = await readPendingGroupPublications({ cacheDir: f.cacheDir })
      expect(pending?.outcome).toMatchObject({ evidence: "acknowledgement", status: "committed" })
      expect(kinds(await journal(f.cacheDir)).blocks.length).toBe(blocked ? 2 : 0)
      if (blocked) {
        // Still blocked until finished.
        expect(
          await (f.dbs[1] as GitDb)
            .execute("INSERT INTO items (id, owner, qty) VALUES ('b', 'b', 1)")
            .catch((caught: unknown) => caught),
        ).toBeInstanceOf(GitDbGroupPublicationPendingError)
      }
      const start = (await f.control.calls()).length
      expect(await resolveWith(f, pending?.transactionId as string)).toEqual(pending?.outcome)
      expect(await networkSince(f, start)).toEqual([])
      expect(kinds(await journal(f.cacheDir))).toMatchObject({ attempts: [], blocks: [] })
      const candidates = (pending as NativeGitPendingGroupPublication).participants.map(
        (entry) => entry.candidateRevision,
      )
      for (const [index, ref] of f.refs.entries()) {
        expect(await confirmedOf(f, ref)).toBe(candidates[index])
        expect(await taggedRows(f, ref, "fin")).toEqual([`fin-${index}`])
      }
      const reopened = await GitDb.open({ store: f.store(f.refs[0] as string) })
      expect(reopened.getRevision()?.revision).toBe(candidates[0])
    })
  })

  it("refuses a resolution through another repository's remote with nothing fetched", async () => {
    const f = await certified(2)
    const unknown = await unknownGroup(f, "lostAck", "elsewhere")
    const other = await BareGitHubRemote.create("main", { refFormat: "reftable" })
    cleanup.push(() => other.dispose())
    const start = (await f.control.calls()).length
    expect(await resolveWith(f, unknown.transactionId, { remote: other.url })).toMatchObject({
      reason: "repositoryChanged",
      status: "unknown",
    })
    expect(await networkSince(f, start)).toEqual([])
    expect(await resolveWith(f, "0".repeat(32))).toEqual({
      status: "notFound",
      transactionId: "0".repeat(32),
    })
  })
})
