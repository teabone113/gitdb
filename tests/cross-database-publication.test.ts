import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { basename, dirname, join, relative } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import {
  type GitDbGroupPublication,
  type GitDbGroupPublisher,
  stageCrossDatabaseTransaction,
} from "../src/gitdb/cross-database.js"
import {
  GitDb,
  GitDbGroupPublicationRejectedError,
  GitDbGroupPublicationUncertainError,
  GitDbGroupTransportUnsupportedError,
  GitDbMultiRefConflictError,
  type GitDbParticipantTransaction,
  GitDbPublicationPendingError,
  GitDbPublicationUncertainError,
  GitDbReadDependencyUnsupportedError,
  GitDbRevisionConflictError,
  GitDbRevisionWriteUnavailableError,
  NativeGitModeConflictError,
  NativeGitPlaintextStore,
  refreshConflictedHandles,
  transactAcross,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import {
  classifyGroupPush,
  type NativeGitGroupAttempt,
  type NativeGitGroupAttemptOutcome,
  type NativeGitGroupAttemptRecorder,
  NativeGitGroupPublisher,
} from "../src/native-git/native-git-group-publication.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { gitControl } from "./support/git-control.js"
import {
  cleanup,
  coldRows,
  type Fleet,
  fleet,
  heldCandidates,
  Item,
  participants,
  refAt,
  remoteGit,
  remoteRefs,
  scratch,
  snapshotOf,
} from "./support/group-fleet.js"
import { UNRELATED_FILES } from "./support/publication-modes.js"

/**
 * Atomic publication of cross-database transactions (#31) through the real
 * native publisher registered for `transactAcross`: one `git push --atomic`
 * with an exact lease per ref from the participants' shared cache, against
 * real temporary bare remotes. The certified transport is Git's local
 * transport to stock receive-pack on a reftable bare repository; every
 * other transport fails closed before the callback runs.
 */

/** A fleet on a reftable remote: the certified group transport. */
async function certified(n: number, options: Parameters<typeof fleet>[1] = {}): Promise<Fleet> {
  return await fleet(n, { refFormat: "reftable", ...options })
}

/** Every remote ref outside the fleet's participant refs. */
async function otherRefs(f: Fleet): Promise<Readonly<Record<string, string>>> {
  const all = await f.remote.allRefs()
  return Object.fromEntries(Object.entries(all).filter(([ref]) => !f.refs.includes(ref)))
}

/** Network operations a Git wrapper logged from `start` on. */
async function networkSince(f: { control: Fleet["control"] }, start: number) {
  return (await f.control.calls())
    .slice(start)
    .filter((line) => /(?:^| )(fetch|push|ls-remote|clone)(?: |$)/.test(line))
}

/** Commits on the remote that carry any GitDB transaction trailer. */
async function transactionCommits(remote: BareGitHubRemote): Promise<readonly string[]> {
  const out = await remoteGit(remote, [
    "log",
    "--all",
    "--format=%H %(trailers:key=GitDB-Transaction,valueonly,separator=)",
  ])
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.split(" ").length > 1 && line.split(" ")[1] !== "")
}

/** A recorder that pauses every group right before its push (inside its guards) until opened. */
function gatedRecorder() {
  const attempts: NativeGitGroupAttempt[] = []
  const outcomes: NativeGitGroupAttemptOutcome[] = []
  let reached: (attempt: NativeGitGroupAttempt) => void = () => undefined
  const reachedPromise = new Promise<NativeGitGroupAttempt>((resolve) => {
    reached = resolve
  })
  let open: () => void = () => undefined
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  const recorder: NativeGitGroupAttemptRecorder = {
    record: async (attempt) => {
      attempts.push(attempt)
      reached(attempt)
      await opened
    },
    settle: async (_attempt, outcome) => {
      outcomes.push(outcome)
    },
  }
  return { attempts, open, outcomes, reached: reachedPromise, recorder }
}

/** A recorder that releases every recorded group only once `count` groups reached their push. */
function barrierRecorder(count: number) {
  const outcomes: NativeGitGroupAttemptOutcome[] = []
  let arrived = 0
  let release: () => void = () => undefined
  const all = new Promise<void>((resolve) => {
    release = resolve
  })
  const recorder: NativeGitGroupAttemptRecorder = {
    record: async () => {
      arrived += 1
      if (arrived === count) release()
      await all
    },
    settle: async (_attempt, outcome) => {
      outcomes.push(outcome)
    },
  }
  return { outcomes, recorder }
}

async function insertEach(tx: Readonly<Record<string, GitDbParticipantTransaction>>, id: string) {
  for (const [index, alias] of Object.keys(tx).entries()) {
    await tx[alias]?.table(Item).insert({ id: `${id}-${index}`, owner: "group", qty: index })
  }
}

async function installHook(remote: BareGitHubRemote, name: string, script: string) {
  const path = join(remote.gitDir, "hooks", name)
  await mkdir(join(remote.gitDir, "hooks"), { recursive: true })
  await writeFile(path, `#!/bin/sh\n${script}\n`)
  await chmod(path, 0o755)
}

describe("atomic cross-database publication (#31)", { timeout: 600_000 }, () => {
  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  })

  describe.each([2, 5, 10])("%i refs", (n) => {
    it("publishes every candidate in one atomic push and promotes every handle", async () => {
      const f = await certified(n)
      const bases = await remoteRefs(f)
      const others = await otherRefs(f)
      const start = (await f.control.calls()).length
      const result = await transactAcross(participants(f.dbs), async (tx) => {
        await insertEach(tx, "claim")
        for (const [index, alias] of Object.keys(tx).entries()) {
          await tx[alias]?.execute(`UPDATE items SET qty = 10 WHERE id = 'seed-${index}'`)
        }
        return "done"
      })
      expect(result.value).toBe("done")
      // Exactly one network operation: the group's atomic push. No
      // observation, no fetch, no per-ref push.
      const network = await networkSince(f, start)
      expect(network).toHaveLength(1)
      expect(network[0]).toMatch(/ push --atomic /)
      const transactionId = result.transactionId as string
      expect(transactionId).toMatch(/^[0-9a-f]{32}$/)
      for (const [index, ref] of f.refs.entries()) {
        const head = (await refAt(f.remote, ref)) as string
        const outcome = result.participants.find((p) => p.ref === ref)
        expect(outcome?.revision).toBe(head)
        expect(head).not.toBe(bases[index])
        expect(await remoteGit(f.remote, ["rev-list", "--parents", "-n", "1", head])).toBe(
          `${head} ${bases[index]}`,
        )
        expect(await remoteGit(f.remote, ["log", "-1", "--format=%B", head])).toContain(
          `GitDB-Transaction: ${transactionId}`,
        )
        for (const [path, content] of Object.entries(UNRELATED_FILES)) {
          expect(await remoteGit(f.remote, ["cat-file", "blob", `${ref}:${path}`])).toBe(
            content.trimEnd(),
          )
        }
        const db = f.dbs[index] as GitDb
        expect(db.getRevision()?.revision).toBe(head)
        expect(db.getRevision()?.materialization.kind).toBe("published")
        const rows = await db.query("SELECT * FROM items ORDER BY id")
        expect(rows).toEqual([
          { id: `claim-${index}`, owner: "group", qty: index },
          { id: `seed-${index}`, owner: "seed", qty: 10 },
        ])
        expect(await coldRows(f.remote, ref)).toEqual({
          revision: expect.objectContaining({ revision: head }),
          rows,
        })
      }
      expect(await otherRefs(f)).toEqual(others)
      expect(await heldCandidates(f.cacheDir)).toEqual([])
      // Released: an ordinary write publishes on the promoted revision.
      await (f.dbs[0] as GitDb).execute(
        "INSERT INTO items (id, owner, qty) VALUES ('after', 'x', 1)",
      )
    })

    it("refuses the whole group when one lease is stale: no ref advances, typed #29 conflict, explicit retry", async () => {
      const f = await certified(n)
      const last = f.refs[n - 1] as string
      const peer = await f.peer([last])
      const bases = await remoteRefs(f)
      const before = await snapshotOf(f.dbs)
      const start = (await f.control.calls()).length
      let calls = 0
      const error = await transactAcross(participants(f.dbs), async (tx) => {
        calls += 1
        await insertEach(tx, "claim")
        // Another writer advances one participant after the claim.
        await (peer.dbs[0] as GitDb).table(Item).insert({ id: "external", owner: "peer", qty: 1 })
      }).catch((caught: unknown) => caught)
      expect(calls).toBe(1)
      expect(error).toBeInstanceOf(GitDbMultiRefConflictError)
      const conflict = error as GitDbMultiRefConflictError
      const external = (await refAt(f.remote, last)) as string
      expect(external).not.toBe(bases[n - 1])
      expect(await remoteRefs(f)).toEqual([...bases.slice(0, -1), external])
      // No candidate of the refused group reached the remote.
      expect(await transactionCommits(f.remote)).toEqual([])
      expect(conflict.repository).toBe(
        (await (f.dbs[0] as GitDb).resolveDatabaseIdentity())?.repository,
      )
      expect(conflict.participants.map((p) => p.identity.ref)).toEqual([...f.refs].sort())
      expect(conflict.stale.map((p) => p.identity.ref)).toEqual([last])
      expect(conflict.stale[0]?.observed).toEqual({ revision: external, status: "observed" })
      expect(conflict.stale[0]?.expectedRevision).toBe(bases[n - 1])
      expect(conflict.notShownStale).toHaveLength(n - 1)
      expect(conflict.unavailable).toEqual([])
      // One push and one batched observation fetch.
      const network = await networkSince(f, start)
      expect(network.filter((line) => / push /.test(line))).toHaveLength(1)
      expect(network.filter((line) => / fetch /.test(line))).toHaveLength(1)
      expect(await snapshotOf(f.dbs)).toEqual(before)
      expect(await heldCandidates(f.cacheDir)).toEqual([])
      // #29: refresh the affected handles, re-evaluate, retry explicitly.
      const refreshed = await refreshConflictedHandles(conflict, f.dbs)
      expect(refreshed.refreshes.filter((r) => r.outcome === "installed")).toHaveLength(1)
      expect((f.dbs[n - 1] as GitDb).getRevision()?.revision).toBe(external)
      const retried = await transactAcross(participants(f.dbs), async (tx) => {
        await insertEach(tx, "retry")
      })
      expect(calls).toBe(1)
      for (const ref of f.refs) {
        expect(retried.participants.find((p) => p.ref === ref)?.revision).toBe(
          await refAt(f.remote, ref),
        )
      }
      expect(await (f.dbs[n - 1] as GitDb).query("SELECT id FROM items ORDER BY id")).toEqual([
        { id: "external" },
        { id: `retry-${n - 1}` },
        { id: `seed-${n - 1}` },
      ])
    })
  })

  it("classifies a lease lost in receive-pack's own transaction as a definite conflict", async () => {
    const f = await certified(2)
    const bases = await remoteRefs(f)
    // A third commit for the race, reachable on the remote.
    const peer = await f.peer([f.refs[0] as string])
    const moved = await (async () => {
      await (peer.dbs[0] as GitDb).table(Item).insert({ id: "race", owner: "peer", qty: 1 })
      const head = (await refAt(f.remote, f.refs[0] as string)) as string
      await remoteGit(f.remote, ["update-ref", "refs/keep/race", head])
      await remoteGit(f.remote, ["update-ref", f.refs[0] as string, bases[0] as string])
      return head
    })()
    // The client's lease check passes; the ref moves inside receive-pack
    // before its transaction (a real server-side race).
    await installHook(
      f.remote,
      "pre-receive",
      `unset GIT_QUARANTINE_PATH\ngit update-ref ${f.refs[0]} ${moved} ${bases[0]}\ncat >/dev/null\nexit 0`,
    )
    const error = await transactAcross(participants(f.dbs), async (tx) => {
      await insertEach(tx, "claim")
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(GitDbMultiRefConflictError)
    const conflict = error as GitDbMultiRefConflictError
    expect(conflict.stale.map((p) => p.identity.ref)).toEqual([f.refs[0]])
    expect(conflict.stale[0]?.observed).toEqual({ revision: moved, status: "observed" })
    expect(await remoteRefs(f)).toEqual([moved, bases[1]])
    expect(await transactionCommits(f.remote)).toEqual([])
  })

  it("creates absent refs under create-only leases, and refuses the group when one was created meanwhile", async () => {
    const f = await certified(1)
    const absent = ["refs/gitdb-data/new/a", "refs/gitdb-data/new/b"]
    const open = async (ref: string) => await GitDb.open({ store: f.store(ref) })
    const dbs = [await open(absent[0] as string), await open(absent[1] as string)]
    expect(dbs.map((db) => db.getRevision()?.revision)).toEqual([null, null])
    const created = await transactAcross({ a: dbs[0] as GitDb, b: dbs[1] as GitDb }, async (tx) => {
      for (const p of [tx.a, tx.b]) {
        await p.execute("CREATE TABLE notes (id STRING PRIMARY KEY, body STRING)")
        await p.execute("INSERT INTO notes (id, body) VALUES ('n1', 'hello')")
      }
    })
    for (const [index, ref] of absent.entries()) {
      const head = (await refAt(f.remote, ref)) as string
      expect(created.participants[index]?.revision).toBe(head)
      expect(created.participants[index]?.base).toBeNull()
      // A root commit: created, not built on anything.
      expect(await remoteGit(f.remote, ["rev-list", "--parents", "-n", "1", head])).toBe(head)
      expect(await (dbs[index] as GitDb).query("SELECT * FROM notes")).toEqual([
        { body: "hello", id: "n1" },
      ])
    }
    // A create-only lease is stale once another writer created the ref.
    const more = ["refs/gitdb-data/new/c", "refs/gitdb-data/new/d"]
    const late = [await open(more[0] as string), await open(more[1] as string)]
    const error = await transactAcross({ c: late[0] as GitDb, d: late[1] as GitDb }, async (tx) => {
      for (const p of [tx.c, tx.d]) {
        await p.execute("CREATE TABLE notes (id STRING PRIMARY KEY, body STRING)")
      }
      await remoteGit(f.remote, ["update-ref", more[1] as string, f.unrelatedBase])
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(GitDbMultiRefConflictError)
    const conflict = error as GitDbMultiRefConflictError
    expect(conflict.stale.map((p) => [p.identity.ref, p.expectedRevision, p.observed])).toEqual([
      [more[1], null, { revision: f.unrelatedBase, status: "observed" }],
    ])
    expect(conflict.notShownStale.map((p) => [p.identity.ref, p.observed])).toEqual([
      [more[0], { revision: null, status: "observed" }],
    ])
    expect(await refAt(f.remote, more[0] as string)).toBeNull()
  })

  it("keeps readers on committed state until the acknowledged group is promoted in one step", async () => {
    const f = await certified(3)
    const before = await snapshotOf(f.dbs)
    const bases = await remoteRefs(f)
    const gate = gatedRecorder()
    const running = stageCrossDatabaseTransaction(
      participants(f.dbs),
      async (tx) => await insertEach(tx, "held"),
      { publisher: new NativeGitGroupPublisher({ recorder: gate.recorder }) },
    )
    const attempt = await gate.reached
    // The attempt #32 will record: group id, repository and every exact lease and candidate.
    expect(attempt.transactionId).toMatch(/^[0-9a-f]{32}$/)
    expect(attempt.cacheDir).toBe(f.cacheDir)
    expect(attempt.repository).toBe(
      (await (f.dbs[0] as GitDb).resolveDatabaseIdentity())?.repository,
    )
    expect(attempt.participants.map((p) => [p.ref, p.prefix, p.expectedRevision])).toEqual(
      f.refs.map((ref, index) => [ref, "gitdb/v1", bases[index]]),
    )
    // Held inside the guards before the push: nothing visible anywhere.
    expect(await snapshotOf(f.dbs)).toEqual(before)
    expect(await remoteRefs(f)).toEqual(bases)
    gate.open()
    const result = await running
    expect(gate.outcomes).toEqual(["acknowledged"])
    expect(result.participants.map((p) => p.revision)).toEqual(
      attempt.participants.map((p) => p.candidateRevision),
    )
    for (const [index, db] of f.dbs.entries()) {
      expect(db.getRevision()?.revision).toBe(attempt.participants[index]?.candidateRevision)
    }
  })

  it("gives exactly one winner to overlapping groups and lets disjoint groups both publish", async () => {
    const f = await certified(4)
    const [r0, r1, r2, r3] = f.refs as [string, string, string, string]
    const peer = await f.peer([r1, r2])
    const disjoint = await f.peer([r2, r3])
    for (let round = 0; round < 3; round += 1) {
      const barrier = barrierRecorder(2)
      const publisher = new NativeGitGroupPublisher({ recorder: barrier.recorder })
      const bases = await remoteRefs(f)
      const [mine, theirs] = await Promise.allSettled([
        stageCrossDatabaseTransaction(
          { a: f.dbs[0] as GitDb, b: f.dbs[1] as GitDb },
          async (tx) => await insertEach(tx, `mine-${round}`),
          { publisher },
        ),
        stageCrossDatabaseTransaction(
          { b: peer.dbs[0] as GitDb, c: peer.dbs[1] as GitDb },
          async (tx) => await insertEach(tx, `theirs-${round}`),
          { publisher },
        ),
      ])
      const winners = [mine, theirs].filter((r) => r.status === "fulfilled")
      expect(winners).toHaveLength(1)
      const loser = [mine, theirs].find((r) => r.status === "rejected") as PromiseRejectedResult
      expect(loser.reason).toBeInstanceOf(GitDbMultiRefConflictError)
      const after = await remoteRefs(f)
      if (mine.status === "fulfilled") {
        expect(after).toEqual([
          mine.value.participants[0]?.revision,
          mine.value.participants[1]?.revision,
          bases[2],
          bases[3],
        ])
      } else if (theirs.status === "fulfilled") {
        expect(after).toEqual([
          bases[0],
          theirs.value.participants[0]?.revision,
          theirs.value.participants[1]?.revision,
          bases[3],
        ])
      }
      expect(barrier.outcomes.sort()).toEqual(["acknowledged", "conflict"])
      // The loser refreshes everything it holds and goes on.
      for (const db of [...f.dbs, ...peer.dbs]) await db.refresh()
    }
    // Disjoint groups from the same moment both publish.
    for (const db of [...f.dbs, ...disjoint.dbs]) await db.refresh()
    const barrier = barrierRecorder(2)
    const publisher = new NativeGitGroupPublisher({ recorder: barrier.recorder })
    const [left, right] = await Promise.all([
      stageCrossDatabaseTransaction(
        { a: f.dbs[0] as GitDb, b: f.dbs[1] as GitDb },
        async (tx) => await insertEach(tx, "left"),
        { publisher },
      ),
      stageCrossDatabaseTransaction(
        { c: disjoint.dbs[0] as GitDb, d: disjoint.dbs[1] as GitDb },
        async (tx) => await insertEach(tx, "right"),
        { publisher },
      ),
    ])
    expect(await remoteRefs(f)).toEqual([
      ...left.participants.map((p) => p.revision),
      ...right.participants.map((p) => p.revision),
    ])
    expect(barrier.outcomes).toEqual(["acknowledged", "acknowledged"])
    void r0
  })

  it("guards a read dependency only by a real write: write skew is refused, a guarded invariant has one winner", async () => {
    const f = await certified(2)
    const peer = await f.peer()
    const start = (await f.control.calls()).length
    // Write skew: read one participant, write the other.
    const skew = await transactAcross(participants(f.dbs), async (tx) => {
      await tx["p0"]?.query("SELECT * FROM items")
      await tx["p1"]?.table(Item).insert({ id: "skew", owner: "x", qty: 1 })
    }).catch((caught: unknown) => caught)
    expect(skew).toBeInstanceOf(GitDbReadDependencyUnsupportedError)
    expect(await networkSince(f, start)).toEqual([])
    // Guarded: both claim r1 only if r0's quota allows it, bumping r0 as the guard.
    const barrier = barrierRecorder(2)
    const publisher = new NativeGitGroupPublisher({ recorder: barrier.recorder })
    const claim = (dbs: readonly GitDb[], who: string) =>
      stageCrossDatabaseTransaction(
        { quota: dbs[0] as GitDb, claims: dbs[1] as GitDb },
        async (tx) => {
          const used = await tx.claims.query("SELECT * FROM items WHERE owner = 'claim'")
          if (used.length > 0) return "full"
          await tx.claims.table(Item).insert({ id: `claim-${who}`, owner: "claim", qty: 1 })
          await tx.quota.execute("UPDATE items SET qty = qty + 1 WHERE id = 'seed-0'")
          return "claimed"
        },
        { publisher },
      )
    const results = await Promise.allSettled([claim(f.dbs, "a"), claim(peer.dbs, "b")])
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
    const cold = await coldRows(f.remote, f.refs[1] as string)
    expect(cold.rows.filter((row) => row["owner"] === "claim")).toHaveLength(1)
  })

  it("refuses the whole group when receive-pack refuses one update (hooks)", async () => {
    const f = await certified(3)
    const bases = await remoteRefs(f)
    const before = await snapshotOf(f.dbs)
    await installHook(
      f.remote,
      "update",
      `[ "$1" = "${f.refs[1]}" ] && { echo "declined by policy" >&2; exit 1; }\nexit 0`,
    )
    const start = (await f.control.calls()).length
    const error = await transactAcross(participants(f.dbs), async (tx) => {
      await insertEach(tx, "hook")
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(GitDbGroupPublicationRejectedError)
    const rejected = error as GitDbGroupPublicationRejectedError
    expect(rejected.reasons[f.refs[1] as string]).toBe("[remote rejected] (hook declined)")
    expect(rejected.participants.map((p) => p.ref)).toEqual(f.refs)
    expect(await remoteRefs(f)).toEqual(bases)
    expect(await transactionCommits(f.remote)).toEqual([])
    const network = await networkSince(f, start)
    expect(network).toHaveLength(1)
    expect(await snapshotOf(f.dbs)).toEqual(before)
    // pre-receive refusing the push refuses every update as well.
    await rm(join(f.remote.gitDir, "hooks", "update"))
    await installHook(f.remote, "pre-receive", "exit 1")
    const again = await transactAcross(participants(f.dbs), async (tx) => {
      await insertEach(tx, "hook2")
    }).catch((caught: unknown) => caught)
    expect(again).toBeInstanceOf(GitDbGroupPublicationRejectedError)
    expect(Object.values((again as GitDbGroupPublicationRejectedError).reasons)).toEqual(
      f.refs.map(() => "[remote rejected] (pre-receive hook declined)"),
    )
    expect(await remoteRefs(f)).toEqual(bases)
  })

  describe("unknown outcomes install nothing and are never inferred", () => {
    it("a lost acknowledgement after the push landed", async () => {
      const f = await certified(2)
      const bases = await remoteRefs(f)
      const before = await snapshotOf(f.dbs)
      const gate = gatedRecorder()
      gate.open()
      await f.control.arm("lostAck")
      const error = await stageCrossDatabaseTransaction(
        participants(f.dbs),
        async (tx) => await insertEach(tx, "lost"),
        { publisher: new NativeGitGroupPublisher({ recorder: gate.recorder }) },
      ).catch((caught: unknown) => caught)
      await f.control.disarm("lostAck")
      expect(error).toBeInstanceOf(GitDbGroupPublicationUncertainError)
      const unknown = error as GitDbGroupPublicationUncertainError
      const attempt = gate.attempts[0] as NativeGitGroupAttempt
      expect(unknown.transactionId).toBe(attempt.transactionId)
      expect(unknown.repository).toBe(attempt.repository)
      expect(unknown.participants).toEqual(attempt.participants)
      expect(gate.outcomes).toEqual(["unknown"])
      // The push landed (whole), but nothing was installed or confirmed.
      expect(await remoteRefs(f)).toEqual(attempt.participants.map((p) => p.candidateRevision))
      expect(await snapshotOf(f.dbs)).toEqual(before)
      // A stale writer cannot overwrite it; refreshing shows the candidate.
      const stale = await (f.dbs[0] as GitDb)
        .execute("INSERT INTO items (id, owner, qty) VALUES ('stale', 'x', 1)")
        .catch((caught: unknown) => caught)
      expect(stale).toBeInstanceOf(GitDbRevisionConflictError)
      await (f.dbs[0] as GitDb).refresh({
        target: attempt.participants[0]?.candidateRevision as string,
      })
      expect((f.dbs[0] as GitDb).getRevision()?.revision).toBe(
        attempt.participants[0]?.candidateRevision,
      )
      void bases
    })

    it("a lost report when nothing landed is still unknown, not a non-commit", async () => {
      const f = await certified(2, {
        faults: { noPush: { pattern: '*" push --atomic "*', script: "exit 128" } },
      })
      const bases = await remoteRefs(f)
      await f.control.arm("noPush")
      const error = await transactAcross(participants(f.dbs), async (tx) => {
        await insertEach(tx, "never")
      }).catch((caught: unknown) => caught)
      await f.control.disarm("noPush")
      expect(error).toBeInstanceOf(GitDbGroupPublicationUncertainError)
      expect(await remoteRefs(f)).toEqual(bases)
      expect(f.dbs.map((db) => db.getRevision()?.revision)).toEqual(bases)
    })

    it("a receive-pack that dies without a report (reference-transaction abort)", async () => {
      const f = await certified(2)
      const bases = await remoteRefs(f)
      await installHook(f.remote, "reference-transaction", '[ "$1" = prepared ] && exit 1\nexit 0')
      const error = await transactAcross(participants(f.dbs), async (tx) => {
        await insertEach(tx, "abort")
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GitDbGroupPublicationUncertainError)
      expect(await remoteRefs(f)).toEqual(bases)
    })

    it("classifies mixed, incomplete and unreliable reports as unknown", () => {
      const parts = [
        {
          candidateRevision: "c".repeat(40),
          expectedRevision: "a".repeat(40),
          prefix: "p",
          ref: "refs/x/a",
        },
        { candidateRevision: "d".repeat(40), expectedRevision: null, prefix: "p", ref: "refs/x/b" },
      ]
      const report = (exitCode: number, lines: readonly string[], stderr = "") => ({
        exitCode,
        stderr,
        stdout: Buffer.from(`To /r.git\n${lines.join("\n")}\nDone\n`),
      })
      const a = (flag: string, summary: string) => `${flag}\t${"c".repeat(40)}:refs/x/a\t${summary}`
      const b = (flag: string, summary: string) => `${flag}\t${"d".repeat(40)}:refs/x/b\t${summary}`
      expect(
        classifyGroupPush(report(0, [a(" ", "aaa..ccc"), b("*", "[new reference]")]), parts),
      ).toEqual({ kind: "acknowledged" })
      // Stock receive-pack with a hidden ref (and GitHub probe 11): one applied, one refused.
      expect(
        classifyGroupPush(
          report(1, [a(" ", "aaa..ccc"), b("!", "[remote rejected] (deny updating a hidden ref)")]),
          parts,
        ).kind,
      ).toBe("unknown")
      // GitHub probe 12: one refused, the other reported updated although it did not land.
      expect(
        classifyGroupPush(
          report(1, [
            a("!", "[remote rejected] (cannot lock ref 'refs/x/a': is at 1 but expected 2)"),
            b(" ", "aaa..ddd"),
          ]),
          parts,
        ).kind,
      ).toBe("unknown")
      expect(
        classifyGroupPush(
          report(1, [
            a("!", "[remote failure] (remote failed to report status)"),
            b("!", "[remote failure] (remote failed to report status)"),
          ]),
          parts,
        ).kind,
      ).toBe("unknown")
      expect(classifyGroupPush(report(128, []), parts).kind).toBe("unknown")
      expect(classifyGroupPush(report(0, [a(" ", "aaa..ccc")]), parts).kind).toBe("unknown")
      expect(
        classifyGroupPush(report(0, [a("=", "[up to date]"), b("*", "[new reference]")]), parts)
          .kind,
      ).toBe("unknown")
      expect(
        classifyGroupPush(
          report(1, [a("!", "[rejected] (atomic push failed)"), b("!", "[rejected] (stale info)")]),
          parts,
        ).kind,
      ).toBe("conflict")
      expect(
        classifyGroupPush(
          report(
            1,
            [
              a("!", "[remote rejected] (atomic transaction failed)"),
              b("!", "[remote rejected] (atomic transaction failed)"),
            ],
            "remote: error: cannot lock ref 'refs/x/a': is at 1111 but expected aaaa",
          ),
          parts,
        ).kind,
      ).toBe("conflict")
      expect(
        classifyGroupPush(
          report(1, [
            a("!", "[remote rejected] (atomic push failure)"),
            b("!", "[remote rejected] (hook declined)"),
          ]),
          parts,
        ),
      ).toEqual({
        kind: "rejected",
        reasons: {
          "refs/x/a": "[remote rejected] (atomic push failure)",
          "refs/x/b": "[remote rejected] (hook declined)",
        },
      })
      // A refusal without a definite cause, but a lock message about another ref, is not a conflict.
      expect(
        classifyGroupPush(
          report(
            1,
            [
              a("!", "[remote rejected] (atomic transaction failed)"),
              b("!", "[remote rejected] (atomic transaction failed)"),
            ],
            "cannot lock ref 'refs/x/other': is at 1 but expected 2",
          ),
          parts,
        ).kind,
      ).toBe("rejected")
    })
  })

  describe("same-cache guards are rechecked under the publication locks", () => {
    it("a pending single-ref attempt recorded after the claim refuses the group before its push", async () => {
      const f = await certified(2)
      const other = await GitDb.open({ store: f.store(f.refs[0] as string) })
      const bases = await remoteRefs(f)
      const start = (await f.control.calls()).length
      const error = await transactAcross(participants(f.dbs), async (tx) => {
        await insertEach(tx, "group")
        await f.control.arm("lostAck")
        const lost = await other
          .execute("INSERT INTO items (id, owner, qty) VALUES ('single', 'x', 1)")
          .catch((caught: unknown) => caught)
        await f.control.disarm("lostAck")
        expect(lost).toBeInstanceOf(GitDbPublicationUncertainError)
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GitDbPublicationPendingError)
      // Only the single-ref push ran; the group pushed nothing.
      expect((await networkSince(f, start)).filter((line) => / push --atomic /.test(line))).toEqual(
        [],
      )
      expect(await refAt(f.remote, f.refs[1] as string)).toBe(bases[1])
    })

    it("local-first commits on the same cache after the claim refuse the group before its push", async () => {
      const f = await certified(2)
      const local = await GitDb.open({
        store: new NativeGitPlaintextStore({
          bootstrap: "remote",
          cacheDir: f.cacheDir,
          gitBinary: f.control.binary,
          publication: "localFirst",
          ref: f.refs[0] as string,
          remote: f.remote.url,
        }),
      })
      const bases = await remoteRefs(f)
      const start = (await f.control.calls()).length
      const error = await transactAcross(participants(f.dbs), async (tx) => {
        await insertEach(tx, "group")
        await local.execute("INSERT INTO items (id, owner, qty) VALUES ('local', 'x', 1)")
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(NativeGitModeConflictError)
      expect((await networkSince(f, start)).filter((line) => / push /.test(line))).toEqual([])
      expect(await remoteRefs(f)).toEqual(bases)
    })

    it("serializes with a single-ref publication of a participant on the same cache", async () => {
      const f = await certified(2)
      const other = await GitDb.open({ store: f.store(f.refs[0] as string) })
      const gate = gatedRecorder()
      const running = stageCrossDatabaseTransaction(
        participants(f.dbs),
        async (tx) => await insertEach(tx, "group"),
        { publisher: new NativeGitGroupPublisher({ recorder: gate.recorder }) },
      )
      await gate.reached
      // The single-ref write waits for the group's guard, then loses its lease.
      const single = other
        .execute("INSERT INTO items (id, owner, qty) VALUES ('single', 'x', 1)")
        .catch((caught: unknown) => caught)
      await new Promise((resolve) => setTimeout(resolve, 300))
      gate.open()
      const result = await running
      expect(await single).toBeInstanceOf(GitDbRevisionConflictError)
      expect(await refAt(f.remote, f.refs[0] as string)).toBe(result.participants[0]?.revision)
    })
  })

  describe("uncertified transports fail closed before the callback (no claim, no push)", () => {
    async function refusedBeforeCallback(
      f: Fleet,
      options: { readonly writeAfter?: boolean } = {},
    ) {
      const bases = await remoteRefs(f)
      const start = (await f.control.calls()).length
      let called = false
      const error = await transactAcross(participants(f.dbs), async () => {
        called = true
      }).catch((caught: unknown) => caught)
      expect(called).toBe(false)
      expect(error).toBeInstanceOf(GitDbGroupTransportUnsupportedError)
      expect(error).toBeInstanceOf(GitDbRevisionWriteUnavailableError)
      expect(await networkSince(f, start)).toEqual([])
      expect(await remoteRefs(f)).toEqual(bases)
      expect(await heldCandidates(f.cacheDir)).toEqual([])
      // Never claimed: an ordinary write still works.
      if (options.writeAfter !== false) {
        await (f.dbs[0] as GitDb).execute(
          "INSERT INTO items (id, owner, qty) VALUES ('ok', 'x', 1)",
        )
      }
      return (error as GitDbGroupTransportUnsupportedError).requirement
    }

    it("the files ref backend (multi-ref commits are not atomic)", async () => {
      expect(await refusedBeforeCallback(await fleet(2))).toBe("refStorage")
    })

    it.each([
      ["receive.hideRefs", "refs/hidden", "hiddenRefs"],
      ["transfer.hideRefs", "refs/hidden", "hiddenRefs"],
      ["receive.procReceiveRefs", "refs/for", "procReceive"],
      ["receive.advertiseAtomic", "false", "atomicDisabled"],
    ])("%s=%s", async (key, value, requirement) => {
      const f = await certified(2)
      await runGit(["--git-dir", f.remote.gitDir, "config", key, value])
      expect(await refusedBeforeCallback(f)).toBe(requirement)
    })

    it("a participant that is a symbolic ref, and a shallow repository", async () => {
      const f = await certified(2)
      await remoteGit(f.remote, ["symbolic-ref", f.refs[1] as string, f.refs[0] as string])
      expect(await refusedBeforeCallback(f)).toBe("symbolicRef")
      const g = await certified(2)
      await writeFile(join(g.remote.gitDir, "shallow"), `${g.unrelatedBase}\n`)
      expect(await refusedBeforeCallback(g)).toBe("shallow")
    })

    it("stock receive-pack applies part of an atomic push with a hidden ref (why hideRefs is refused)", async () => {
      const remote = await BareGitHubRemote.create("main", { refFormat: "reftable" })
      cleanup.push(() => remote.dispose())
      const base = await remote.head()
      await remoteGit(remote, ["update-ref", "refs/x/one", base])
      await remoteGit(remote, ["config", "receive.hideRefs", "refs/hidden"])
      const work = await scratch("hidden")
      await runGit(["clone", "--quiet", "--bare", remote.url, join(work, "c.git")])
      const next = (
        await runGit([
          "--git-dir",
          join(work, "c.git"),
          "commit-tree",
          `${base}^{tree}`,
          "-p",
          base,
          "-m",
          "next",
        ])
      ).stdout
        .toString("utf8")
        .trim()
      const pushed = await runGitAllowFailure([
        "--git-dir",
        join(work, "c.git"),
        "push",
        "--atomic",
        "--porcelain",
        `--force-with-lease=refs/x/one:${base}`,
        "--force-with-lease=refs/hidden/new:",
        remote.url,
        `${next}:refs/x/one`,
        `${next}:refs/hidden/new`,
      ])
      expect(pushed.exitCode).not.toBe(0)
      // The "atomic" push applied refs/x/one while refusing the hidden ref.
      expect(await refAt(remote, "refs/x/one")).toBe(next)
      expect(pushed.stdout.toString("utf8")).toMatch(/deny updating a hidden ref/)
    })

    it("GitHub and other hosted endpoints, with zero network operations", async () => {
      const root = await scratch("hosted")
      const control = await gitControl(root)
      const cacheDir = join(root, "cache.git")
      await runGit(["init", "--bare", "--quiet", cacheDir])
      const publisher = new NativeGitGroupPublisher()
      for (const remote of [
        "https://github.com/teabone113/gitdb_store.git",
        "git@github.com:teabone113/gitdb_store.git",
        "ssh://git@github.com/teabone113/gitdb_store.git",
        "https://git.example.invalid/team/store.git",
      ]) {
        const stores = ["refs/gitdb-data/a", "refs/gitdb-data/b"].map(
          (ref) =>
            new NativeGitPlaintextStore({
              cacheDir,
              gitBinary: control.binary,
              publication: "remoteAuthoritative",
              ref,
              remote,
            }),
        )
        const error = await publisher
          .admit({
            cache: cacheDir,
            participants: stores.map((store, index) => ({
              alias: `p${index}`,
              prefix: store.prefix,
              ref: store.ref,
              store,
            })),
            repository: "unused",
          })
          .catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(GitDbGroupTransportUnsupportedError)
        expect((error as GitDbGroupTransportUnsupportedError).requirement).toBe("provider")
        if (remote.includes("github.com")) {
          expect((error as Error).message).toMatch(/GitHub.*#27 probes 11 and 12/)
        }
      }
      expect(await control.networkCalls()).toEqual([])
    })

    it("a pushurl split or a rewritten endpoint", async () => {
      const split = await certified(2, {
        configure: (remote) => [["remote", "add", "origin", remote.url]],
        remoteSpelling: () => "origin",
      })
      await runGit([
        "--git-dir",
        split.cacheDir,
        "config",
        "remote.origin.pushurl",
        `${split.remote.url}.elsewhere`,
      ])
      expect(await refusedBeforeCallback(split, { writeAfter: false })).toBe("unverifiedRepository")
    })
  })

  describe("the ambient Git environment and raw symbolic refs cannot split a group (#31 review)", () => {
    const saved = new Map<string, string | undefined>()
    /** Sets an ambient variable for this process (and every Git it runs) until the test ends. */
    function ambient(name: string, value: string) {
      if (!saved.has(name)) saved.set(name, process.env[name])
      process.env[name] = value
    }
    afterEach(() => {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      saved.clear()
    })

    /** One existing participant (the fleet's `r0`, at its exact base) and one absent ref. */
    async function visibleAndAbsent(f: Fleet, absent: string) {
      return {
        absent: await GitDb.open({ store: f.store(absent) }),
        visible: f.dbs[0] as GitDb,
      }
    }

    /** A real write to every participant: `visible` gets a row, every other (absent) one a table. */
    async function writeBoth(tx: Readonly<Record<string, GitDbParticipantTransaction>>) {
      for (const [alias, participant] of Object.entries(tx)) {
        if (alias === "visible") {
          await participant.table(Item).insert({ id: "v", owner: "group", qty: 1 })
        } else {
          await participant.execute("CREATE TABLE notes (id STRING PRIMARY KEY, body STRING)")
        }
      }
    }

    /**
     * `group` is refused with `requirement` before its callback, with no
     * network operation and every remote ref (any namespace, symbolic refs
     * included) exactly as before.
     */
    async function refusedAtAdmission(
      f: Fleet,
      group: Readonly<Record<string, GitDb>>,
      requirement: string,
    ) {
      const before = await f.remote.allRefs()
      const symbolic = await symbolicRefs(f.remote)
      const start = (await f.control.calls()).length
      let called = false
      // A real write: were the group admitted, its push would show what the
      // transport does with it (stock Git splits it in every case below).
      const error = await transactAcross(group, async (tx) => {
        called = true
        await writeBoth(tx)
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GitDbGroupTransportUnsupportedError)
      expect((error as GitDbGroupTransportUnsupportedError).requirement).toBe(requirement)
      expect(called).toBe(false)
      expect(await networkSince(f, start)).toEqual([])
      expect(await f.remote.allRefs()).toEqual(before)
      expect(await symbolicRefs(f.remote)).toEqual(symbolic)
      expect(await heldCandidates(f.cacheDir)).toEqual([])
    }

    /** `group` runs its callback, then is refused with `requirement` before any push. */
    async function refusedBeforePush(
      f: Fleet,
      group: Readonly<Record<string, GitDb>>,
      requirement: string,
      during: () => Promise<void>,
    ) {
      const before = await f.remote.allRefs()
      const start = (await f.control.calls()).length
      const error = await transactAcross(group, async (tx) => {
        await writeBoth(tx)
        await during()
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GitDbGroupTransportUnsupportedError)
      expect((error as GitDbGroupTransportUnsupportedError).requirement).toBe(requirement)
      expect((await networkSince(f, start)).filter((line) => / push /.test(line))).toEqual([])
      return before
    }

    async function symbolicRefs(
      remote: BareGitHubRemote,
    ): Promise<Readonly<Record<string, string>>> {
      const out: Record<string, string> = {}
      for (const ref of ["refs/gitdb-data/alias"]) {
        const raw = await runGitAllowFailure([
          "--git-dir",
          remote.gitDir,
          "symbolic-ref",
          "--quiet",
          "--no-recurse",
          ref,
        ])
        if (raw.exitCode === 0) out[ref] = raw.stdout.toString("utf8").trim()
      }
      return out
    }

    it("GIT_CONFIG cannot hide the repository's receive.hideRefs from certification", async () => {
      const f = await certified(1)
      const group = await visibleAndAbsent(f, "refs/gitdb-data/hidden/new")
      await remoteGit(f.remote, ["config", "receive.hideRefs", "refs/gitdb-data/hidden"])
      // `git config` then reads /dev/null; receive-pack still reads the repository's file.
      ambient("GIT_CONFIG", "/dev/null")
      await refusedAtAdmission(f, group, "hiddenRefs")
    })

    it("GIT_CONFIG cannot hide the insteadOf rule that routes an explicit endpoint elsewhere", async () => {
      // The stores spell a clean certified decoy; the cache rewrites it to the
      // fleet's remote, which hides refs. Git pushes through the rewrite.
      const decoy = await BareGitHubRemote.create("main", { refFormat: "reftable" })
      cleanup.push(() => decoy.dispose())
      const f = await certified(1, {
        configure: (remote) => [["config", `url.${remote.url}.insteadOf`, decoy.url]],
        remoteSpelling: () => decoy.url,
      })
      const group = await visibleAndAbsent(f, "refs/gitdb-data/hidden/new")
      await remoteGit(f.remote, ["config", "receive.hideRefs", "refs/gitdb-data/hidden"])
      const decoyRefs = await decoy.allRefs()
      ambient("GIT_CONFIG", "/dev/null")
      await refusedAtAdmission(f, group, "hiddenRefs")
      expect(await decoy.allRefs()).toEqual(decoyRefs)
    })

    it("GIT_CONFIG and hideRefs introduced after admission are refused under the guards, before the push", async () => {
      const f = await certified(1)
      const group = await visibleAndAbsent(f, "refs/gitdb-data/hidden/new")
      const before = await refusedBeforePush(f, group, "hiddenRefs", async () => {
        await remoteGit(f.remote, ["config", "receive.hideRefs", "refs/gitdb-data/hidden"])
        ambient("GIT_CONFIG", "/dev/null")
      })
      expect(await f.remote.allRefs()).toEqual(before)
      expect(await refAt(f.remote, "refs/gitdb-data/hidden/new")).toBeNull()
    })

    it("an ambient GIT_CONFIG is otherwise ignored: the group still publishes in one push", async () => {
      const f = await certified(2)
      ambient("GIT_CONFIG", "/dev/null")
      const start = (await f.control.calls()).length
      const result = await transactAcross(participants(f.dbs), async (tx) => {
        await insertEach(tx, "cfg")
      })
      expect((await networkSince(f, start)).filter((line) => / push /.test(line))).toHaveLength(1)
      expect(await remoteRefs(f)).toEqual(result.participants.map((p) => p.revision))
    })

    it("a participant that is a symbolic ref to an unselected existing ref", async () => {
      const f = await certified(1)
      const unselected = "refs/gitdb-data/unselected"
      const target = (await refAt(f.remote, f.refs[0] as string)) as string
      await remoteGit(f.remote, ["update-ref", unselected, target])
      await remoteGit(f.remote, ["symbolic-ref", "refs/gitdb-data/alias", unselected])
      const group = {
        alias: await GitDb.open({ store: f.store("refs/gitdb-data/alias") }),
        absent: await GitDb.open({ store: f.store("refs/gitdb-data/new/b") }),
      }
      await refusedAtAdmission(f, group, "symbolicRef")
      expect(await refAt(f.remote, unselected)).toBe(target)
      expect(await refAt(f.remote, "refs/gitdb-data/new/b")).toBeNull()
    })

    it("a participant that is a dangling symbolic ref (for-each-ref does not list it)", async () => {
      const f = await certified(1)
      const unselected = "refs/gitdb-data/unselected"
      await remoteGit(f.remote, ["symbolic-ref", "refs/gitdb-data/alias", unselected])
      const group = {
        alias: await GitDb.open({ store: f.store("refs/gitdb-data/alias") }),
        absent: await GitDb.open({ store: f.store("refs/gitdb-data/new/b") }),
      }
      expect([group.alias.getRevision()?.revision, group.absent.getRevision()?.revision]).toEqual([
        null,
        null,
      ])
      await refusedAtAdmission(f, group, "symbolicRef")
      expect(await refAt(f.remote, unselected)).toBeNull()
      expect(await refAt(f.remote, "refs/gitdb-data/new/b")).toBeNull()
      expect(await symbolicRefs(f.remote)).toEqual({ "refs/gitdb-data/alias": unselected })
    })

    it("a dangling symbolic ref created during staging is refused before the push", async () => {
      const f = await certified(1)
      const unselected = "refs/gitdb-data/unselected"
      const group = await visibleAndAbsent(f, "refs/gitdb-data/alias")
      const before = await refusedBeforePush(f, group, "symbolicRef", async () => {
        await remoteGit(f.remote, ["symbolic-ref", "refs/gitdb-data/alias", unselected])
      })
      expect(await f.remote.allRefs()).toEqual(before)
      expect(await refAt(f.remote, unselected)).toBeNull()
    })

    it("reads raw symbolic refs only for participants the batch listing does not show", async () => {
      const f = await certified(2)
      const existing = (await f.control.calls()).length
      await transactAcross(participants(f.dbs), async (tx) => {
        await insertEach(tx, "listed")
      })
      const rawReads = (from: number) =>
        f.control.calls().then((calls) => calls.slice(from).filter((l) => / symbolic-ref /.test(l)))
      // Existing participants: no Git process per participant.
      expect(await rawReads(existing)).toEqual([])
      const absent = ["refs/gitdb-data/new/a", "refs/gitdb-data/new/b"]
      const dbs = [
        await GitDb.open({ store: f.store(absent[0] as string) }),
        await GitDb.open({ store: f.store(absent[1] as string) }),
      ]
      const start = (await f.control.calls()).length
      const created = await transactAcross(
        { a: dbs[0] as GitDb, b: dbs[1] as GitDb },
        async (tx) => {
          for (const p of [tx.a, tx.b]) {
            await p.execute("CREATE TABLE notes (id STRING PRIMARY KEY, body STRING)")
          }
        },
      )
      // One raw read per absent participant at admission and again under the guards.
      expect(await rawReads(start)).toHaveLength(4)
      for (const [index, ref] of absent.entries()) {
        expect(await refAt(f.remote, ref)).toBe(created.participants[index]?.revision)
      }
    })

    it("a nondefault GIT_NAMESPACE is refused at admission: no namespaced or original ref changes", async () => {
      const f = await certified(1)
      // Two create-only participants: stock Git would report both created
      // while writing only refs/namespaces/fixture/refs/gitdb-data/new/*.
      const group = {
        a: await GitDb.open({ store: f.store("refs/gitdb-data/new/a") }),
        b: await GitDb.open({ store: f.store("refs/gitdb-data/new/b") }),
      }
      ambient("GIT_NAMESPACE", "fixture")
      await refusedAtAdmission(f, group, "namespace")
      expect(
        Object.keys(await f.remote.allRefs()).filter((ref) => ref.startsWith("refs/namespaces/")),
      ).toEqual([])
    })

    it("a GIT_NAMESPACE introduced during staging is refused under the guards, before the push", async () => {
      const f = await certified(1)
      const group = await visibleAndAbsent(f, "refs/gitdb-data/new/b")
      const before = await refusedBeforePush(f, group, "namespace", async () => {
        ambient("GIT_NAMESPACE", "fixture")
      })
      expect(await f.remote.allRefs()).toEqual(before)
    })

    it("a GIT_NAMESPACE introduced after the certification is not passed to the push", async () => {
      const f = await certified(1)
      const group = await visibleAndAbsent(f, "refs/gitdb-data/new/b")
      const recorder: NativeGitGroupAttemptRecorder = {
        // Under the guards, after the transport was certified, right before the push.
        record: async () => ambient("GIT_NAMESPACE", "fixture"),
        settle: async () => undefined,
      }
      const result = await stageCrossDatabaseTransaction(group, writeBoth, {
        publisher: new NativeGitGroupPublisher({ recorder }),
      })
      delete process.env["GIT_NAMESPACE"]
      for (const participant of result.participants) {
        expect(participant.revision).not.toBeNull()
        expect(await refAt(f.remote, participant.ref)).toBe(participant.revision)
      }
      expect(
        Object.keys(await f.remote.allRefs()).filter((ref) => ref.startsWith("refs/namespaces/")),
      ).toEqual([])
    })
  })

  describe("the push reaches exactly the repository the remote resolves to", () => {
    it.each([
      "relative path",
      "file URL",
    ])("refuses a %s that can resolve differently after a symlink", async (spelling) => {
      const f = await certified(1)
      const root = await scratch("endpoint")
      const name = basename(f.remote.gitDir)
      const decoy = join(root, name)
      await runGit(["init", "--bare", "--ref-format=reftable", decoy])
      const anchor = join(dirname(f.remote.gitDir), "anchor")
      await mkdir(anchor)
      await symlink(anchor, join(root, "link"))
      const prefix =
        spelling === "file URL" ? pathToFileURL(root).href : relative(process.cwd(), root)
      const endpoint = `${prefix}/link/../${name}`
      const hiddenRef = "refs/gitdb-data/hidden"
      await remoteGit(f.remote, ["config", "receive.hideRefs", hiddenRef])
      const dbs = await Promise.all(
        [f.refs[0] as string, hiddenRef].map((ref) =>
          GitDb.open({
            store: new NativeGitPlaintextStore({
              cacheDir: f.cacheDir,
              gitBinary: f.control.binary,
              publication: "remoteAuthoritative",
              ref,
              remote: endpoint,
            }),
          }),
        ),
      )
      const before = await f.remote.allRefs()
      const start = (await f.control.calls()).length
      let ran = false
      await expect(
        transactAcross(participants(dbs), async (tx) => {
          ran = true
          await tx["p0"]?.table(Item).insert({ id: "endpoint", owner: "group", qty: 1 })
          await tx["p1"]?.execute("CREATE TABLE items (id STRING)")
        }),
      ).rejects.toMatchObject({ requirement: "endpoint" })
      expect(ran).toBe(false)
      expect(await networkSince(f, start)).toEqual([])
      expect(await f.remote.allRefs()).toEqual(before)
    })

    it("refuses a bare endpoint with a nested .git that receive-pack would prefer", async () => {
      const f = await certified(1)
      const hiddenRef = "refs/gitdb-data/hidden"
      const absent = await GitDb.open({ store: f.store(hiddenRef) })
      const ref = f.refs[0] as string
      const base = await refAt(f.remote, ref)
      const nested = join(f.remote.gitDir, ".git")
      await runGit(["init", "--bare", "--ref-format=reftable", nested])
      await runGit(["--git-dir", f.cacheDir, "push", "--", nested, `${base}:${ref}`])
      await runGit(["--git-dir", nested, "config", "receive.hideRefs", hiddenRef])
      const before = await f.remote.allRefs()
      const start = (await f.control.calls()).length
      let ran = false
      await expect(
        transactAcross(participants([...f.dbs, absent]), async (tx) => {
          ran = true
          await tx["p0"]?.table(Item).insert({ id: "endpoint", owner: "group", qty: 1 })
          await tx["p1"]?.execute("CREATE TABLE items (id STRING)")
        }),
      ).rejects.toMatchObject({ requirement: "endpoint" })
      expect(ran).toBe(false)
      expect(await networkSince(f, start)).toEqual([])
      expect(await f.remote.allRefs()).toEqual(before)
      const listing = await runGit([
        "--git-dir",
        nested,
        "for-each-ref",
        "--format=%(objectname) %(refname)",
      ])
      expect(listing.stdout.toString("utf8").trim()).toBe(`${base} ${ref}`)
    })

    it("publishes through a named remote rewritten by insteadOf, to the resolved endpoint", async () => {
      const alias = "gitdb-test-alias:runs.git"
      const f = await certified(2, {
        configure: (remote) => [
          ["config", `url.${remote.url}.insteadOf`, alias],
          ["remote", "add", "origin", alias],
        ],
        remoteSpelling: () => "origin",
      })
      const start = (await f.control.calls()).length
      const result = await transactAcross(participants(f.dbs), async (tx) => {
        await insertEach(tx, "named")
      })
      const pushes = (await networkSince(f, start)).filter((line) => / push /.test(line))
      expect(pushes).toHaveLength(1)
      expect(pushes[0]).toContain(` -- ${f.remote.url} `)
      expect(await remoteRefs(f)).toEqual(result.participants.map((p) => p.revision))
    })

    it("refuses before the push when the remote is re-pointed after admission", async () => {
      const f = await certified(2, {
        configure: (remote) => [["remote", "add", "origin", remote.url]],
        remoteSpelling: () => "origin",
      })
      // A mirror with exactly the same refs: the leases alone would pass there.
      const mirrorRoot = await scratch("mirror")
      const mirror = join(mirrorRoot, "mirror.git")
      await runGit(["clone", "--quiet", "--mirror", "--ref-format=reftable", f.remote.url, mirror])
      const bases = await remoteRefs(f)
      const start = (await f.control.calls()).length
      const error = await transactAcross(participants(f.dbs), async (tx) => {
        await insertEach(tx, "moved")
        await runGit(["--git-dir", f.cacheDir, "remote", "set-url", "origin", `file://${mirror}`])
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GitDbGroupTransportUnsupportedError)
      expect((error as GitDbGroupTransportUnsupportedError).requirement).toBe("endpoint")
      expect((await networkSince(f, start)).filter((line) => / push /.test(line))).toEqual([])
      expect(await remoteRefs(f)).toEqual(bases)
      for (const ref of f.refs) {
        expect(
          (await runGit(["--git-dir", mirror, "rev-parse", ref])).stdout.toString("utf8").trim(),
        ).toBe(bases[f.refs.indexOf(ref)])
      }
    })

    it("an endpoint rewritten again is refused (Git would push it elsewhere)", async () => {
      const other = await BareGitHubRemote.create("main", { refFormat: "reftable" })
      cleanup.push(() => other.dispose())
      const alias = "gitdb-test-alias:runs.git"
      const f = await certified(2, {
        configure: (remote) => [
          ["config", `url.${remote.url}.insteadOf`, alias],
          ["remote", "add", "origin", alias],
        ],
        remoteSpelling: () => "origin",
      })
      await runGit(["--git-dir", f.cacheDir, "config", `url.${other.url}.insteadOf`, f.remote.url])
      const error = await transactAcross(participants(f.dbs), async () => undefined).catch(
        (caught: unknown) => caught,
      )
      expect(error).toBeInstanceOf(GitDbGroupTransportUnsupportedError)
      expect(["endpoint", "unverifiedRepository"]).toContain(
        (error as GitDbGroupTransportUnsupportedError).requirement,
      )
      await runGit(["--git-dir", f.cacheDir, "config", "--unset", `url.${other.url}.insteadOf`])
    })

    it("reports every participant unavailable when the endpoint no longer verifies after a refusal", async () => {
      const f = await certified(2, {
        configure: (remote) => [["remote", "add", "origin", remote.url]],
        remoteSpelling: () => "origin",
      })
      const elsewhere = await BareGitHubRemote.create("main", { refFormat: "reftable" })
      cleanup.push(() => elsewhere.dispose())
      const peer = await f.peer([f.refs[0] as string])
      const recorder: NativeGitGroupAttemptRecorder = {
        record: async () => undefined,
        // After the refused push, before the observation: origin is re-pointed.
        settle: async () => {
          await runGit(["--git-dir", f.cacheDir, "remote", "set-url", "origin", elsewhere.url])
        },
      }
      const start = (await f.control.calls()).length
      const error = await stageCrossDatabaseTransaction(
        participants(f.dbs),
        async (tx) => {
          await insertEach(tx, "x")
          await (peer.dbs[0] as GitDb).table(Item).insert({ id: "ext", owner: "p", qty: 1 })
        },
        { publisher: new NativeGitGroupPublisher({ recorder }) },
      ).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GitDbMultiRefConflictError)
      const conflict = error as GitDbMultiRefConflictError
      expect(conflict.unavailable).toHaveLength(2)
      // Nothing was fetched from the other repository (or at all).
      expect((await networkSince(f, start)).filter((line) => / fetch /.test(line))).toEqual([])
    })
  })

  it("refuses a group whose candidates are not exactly its staged participants", async () => {
    const f = await certified(2)
    const bases = await remoteRefs(f)
    const real = new NativeGitGroupPublisher()
    const swapping: GitDbGroupPublisher = {
      admit: async (group) => await real.admit(group),
      publish: async (group: GitDbGroupPublication) =>
        await real.publish({
          ...group,
          candidates: group.candidates.map((candidate, index, all) => ({
            ...candidate,
            candidate: (all[(index + 1) % all.length] as typeof candidate).candidate,
          })),
        }),
    }
    const start = (await f.control.calls()).length
    const error = await stageCrossDatabaseTransaction(
      participants(f.dbs),
      async (tx) => await insertEach(tx, "swap"),
      { publisher: swapping },
    ).catch((caught: unknown) => caught)
    expect((error as Error).message).toMatch(/not its staged participant/)
    expect(await networkSince(f, start)).toEqual([])
    expect(await remoteRefs(f)).toEqual(bases)
  })
})
