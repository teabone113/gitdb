import { readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { logicalState } from "../examples/backend-switching/round-trip.mjs"
import { SqlExecutionError } from "../src/errors.js"
import {
  defineTable,
  GitDb,
  type GitDbPinnedRevision,
  GitDbPublicationPendingError,
  GitDbPublicationRejectedError,
  GitDbPublicationUncertainError,
  GitDbRevisionConflictError,
  type GitDbStore,
  type GitDbTransaction,
  NativeGitLocalRefConflictError,
  NativeGitModeConflictError,
  type NativeGitPlaintextStore,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { type BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { DATABASE_REFS } from "./support/database-refs.js"
import { gitControl, supportProcess, waitUntil } from "./support/git-control.js"
import {
  PublicationModeLab,
  publishedJournal,
  UNRELATED_FILES,
} from "./support/publication-modes.js"

/**
 * Exact-base publication of writes (#10): every standalone SQL or CRUD write
 * and every explicit transaction on a remote-authoritative database is staged
 * off to the side and published as one candidate whose parent and lease are
 * exactly the revision the handle has installed. The staged rows, indexes,
 * manifest and revision become visible together only once the remote
 * acknowledged the ref update; conflicts are typed and never retried. Every
 * scenario runs on real temporary bare remotes.
 */

const github = vi.hoisted(() => ({ remote: undefined as { octokit(): unknown } | undefined }))

vi.mock("@octokit/rest", () => ({
  Octokit: vi.fn(function MockOctokit() {
    if (github.remote === undefined) {
      throw new Error("no bare GitHub remote configured for this test")
    }
    return github.remote.octokit()
  }),
}))

const Team = defineTable({
  columns: { id: "STRING", name: "STRING" },
  name: "teams",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string() }),
})

const Person = defineTable({
  columns: { id: "STRING", name: "STRING", team_id: "STRING" },
  name: "people",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string(), team_id: z.string() }),
})

const Task = defineTable({
  columns: { claimed_by: "STRING", id: "STRING", status: "STRING" },
  name: "tasks",
  primaryKey: "id",
  row: z.object({ claimed_by: z.string(), id: z.string(), status: z.string() }),
})

const TABLES = [Team, Person, Task]
const PREFIX = "gitdb/v1"
const MANIFEST = `${PREFIX}/manifest.json`
const PERSON_P1 = "SELECT * FROM people WHERE id = 'p1'"
const TASK = (id: string) => `SELECT * FROM tasks WHERE id = '${id}'`

const state = async (db: GitDb) => ({
  ...(await logicalState(db, Team, Person)),
  tasks: await db.query("SELECT * FROM tasks ORDER BY id"),
})

type Deferred = { readonly promise: Promise<void>; resolve(): void }

function deferred(): Deferred {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** Holds the next conditional publication after its candidate was staged and checked. */
type Gate = {
  /** Candidates staged through the gated store, in order. */
  readonly candidates: string[]
  /** Holds the next `publish()` until `open()`; `reached` resolves once it waits. */
  arm(): { readonly reached: Promise<void>; open(): void }
}

describe.each(DATABASE_REFS)("exact-base publication of writes (remoteAuthoritative) ($name)", {
  timeout: 300_000,
}, ({ ref }) => {
  const lab = new PublicationModeLab(
    (remote) => {
      github.remote = remote
    },
    { ref },
  )

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    await lab.dispose()
    github.remote = undefined
  })

  function authoritative(
    remote: BareGitHubRemote,
    cacheDir: string,
    options: { readonly gitBinary?: string } = {},
  ): NativeGitPlaintextStore {
    return lab.native({
      cacheDir,
      publication: "remoteAuthoritative",
      remote: remote.url,
      ...options,
    })
  }

  /** An authoritative store on a cache whose Git invocations are logged and can fail on demand. */
  async function controlled(remote: BareGitHubRemote, cacheDir?: string) {
    const gitDir = await lab.scratch("git")
    const control = await gitControl(gitDir, {
      // The push runs, then its outcome is lost.
      lostAck: { after: true, pattern: '*" push "*', script: "exit 128" },
      // The push never reaches the remote and reports nothing.
      noPush: { pattern: '*" push "*', script: "exit 128" },
      // The ref cannot be observed (fetch fails).
      noFetch: { pattern: '*" fetch "*', script: "exit 128" },
      // Hold the push (and its same-cache publication lock) until disarmed.
      holdPush: {
        pattern: '*" push "*',
        script: `while [ -e '${join(gitDir, "holdPush")}' ]; do sleep 0.02; done`,
      },
    })
    const cache = cacheDir ?? (await lab.cacheDir())
    return {
      cache,
      control,
      store: () => authoritative(remote, cache, { gitBinary: control.binary }),
    }
  }

  /** A Phase 1 synchronous writer on its own cache, with the shared schema. */
  async function writer(remote: BareGitHubRemote) {
    const store = lab.native({ cacheDir: await lab.cacheDir(), remote: remote.url })
    return await GitDb.open({ store, syncSchema: true, tables: TABLES })
  }

  async function seeded() {
    const remote = await lab.remote()
    const db = await writer(remote)
    await db.table(Team).insertMany([
      { id: "t1", name: "Storage" },
      { id: "t2", name: "Runtime" },
    ])
    await db.table(Person).insert({ id: "p1", name: "Lin", team_id: "t1" })
    await db.table(Task).insertMany([
      { claimed_by: "", id: "task-1", status: "pending" },
      { claimed_by: "", id: "task-2", status: "pending" },
    ])
    return { remote, writer: db }
  }

  async function coldOpen(remote: BareGitHubRemote): Promise<GitDb> {
    return await GitDb.open({ store: authoritative(remote, await lab.cacheDir()) })
  }

  async function remoteGit(remote: BareGitHubRemote, args: readonly string[]): Promise<string> {
    return (await runGit(["--git-dir", remote.gitDir, ...args])).stdout.toString("utf8").trim()
  }

  async function parents(remote: BareGitHubRemote, commit: string): Promise<readonly string[]> {
    return (await remoteGit(remote, ["rev-list", "--parents", "-n", "1", commit]))
      .split(" ")
      .slice(1)
  }

  async function changedPaths(remote: BareGitHubRemote, commit: string) {
    return (
      await remoteGit(remote, [
        "diff-tree",
        "--root",
        "--no-commit-id",
        "--name-only",
        "-r",
        commit,
      ])
    )
      .split("\n")
      .filter((path) => path !== "")
  }

  async function onRemote(remote: BareGitHubRemote, commit: string): Promise<boolean> {
    const result = await runGitAllowFailure([
      "--git-dir",
      remote.gitDir,
      "cat-file",
      "-e",
      `${commit}^{commit}`,
    ])
    return result.exitCode === 0
  }

  async function confirmed(store: NativeGitPlaintextStore, cacheDir: string) {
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

  async function expectUnrelatedFilesIntact(remote: BareGitHubRemote): Promise<void> {
    for (const [path, content] of Object.entries(UNRELATED_FILES)) {
      await expect(remote.fileAt(path), path).resolves.toBe(content)
    }
    await expect(remote.fileAt("README.md")).resolves.toBe("# GitDB fixture\n")
  }

  /** The journal SQL the remote holds, in sequence order, read by a Phase 1 reader. */
  async function journalSql(remote: BareGitHubRemote): Promise<readonly string[]> {
    const reader = await lab.phase1Reader(remote)
    return (await publishedJournal(reader)).sql
  }

  /**
   * Delegates to `store`, holding an armed conditional publication after its
   * candidate was staged and checked, on pinned and published revisions alike.
   */
  function gated(store: NativeGitPlaintextStore): {
    readonly gate: Gate
    readonly store: GitDbStore
  } {
    const candidates: string[] = []
    let next: { readonly reached: Deferred; readonly released: Deferred } | null = null
    const wrap = (pinned: GitDbPinnedRevision): GitDbPinnedRevision => {
      const stage = pinned.stage
      if (stage === undefined) return pinned
      return {
        ...pinned,
        stage: async (candidate) => {
          const staged = await stage(candidate)
          candidates.push(staged.revision)
          return {
            ...staged,
            publish: async () => {
              const held = next
              next = null
              if (held !== null) {
                held.reached.resolve()
                await held.released.promise
              }
              return wrap(await staged.publish())
            },
          }
        },
      }
    }
    return {
      gate: {
        arm: () => {
          const reached = deferred()
          const released = deferred()
          next = { reached, released }
          return { open: released.resolve, reached: reached.promise }
        },
        candidates,
      },
      store: {
        appendMutation: async (mutation) => await store.appendMutation(mutation),
        capabilities: store.capabilities,
        pinRevision: async (input) => wrap(await store.pinRevision(input)),
        readManifest: async () => await store.readManifest(),
        readMutations: async (segments) => await store.readMutations(segments),
        writeManifest: async (manifest) => await store.writeManifest(manifest),
      },
    }
  }

  /** Claims a task if it is still pending; counts how often the callback ran. */
  function claimer(worker: string) {
    const counter = { callbacks: 0 }
    const claim = (id: string) => async (tx: GitDbTransaction) => {
      counter.callbacks += 1
      const [task] = (await tx.execute(TASK(id))).rows
      if (task?.["status"] !== "pending") return false
      await tx.execute(
        `UPDATE tasks SET status = 'claimed', claimed_by = '${worker}' WHERE id = '${id}' AND status = 'pending'`,
      )
      return true
    }
    return { claim, counter }
  }

  it("publishes SQL, CRUD and transactions on exactly the installed revision", async () => {
    const { remote } = await seeded()
    const { cache, control, store } = await controlled(remote)
    const authoritativeStore = store()
    const db = await GitDb.open({ store: authoritativeStore })
    const writes: readonly (readonly [string, () => Promise<unknown>, unknown, number])[] = [
      [
        "table insert",
        async () => await db.table(Person).insert({ id: "p2", name: "Mara", team_id: "t2" }),
        { inserted: 1 },
        1,
      ],
      [
        "standalone UPDATE",
        async () => (await db.execute("UPDATE people SET name = 'Lin Q' WHERE id = 'p1'")).rowCount,
        1,
        1,
      ],
      [
        "explicit transaction",
        async () =>
          await db.transaction(async (tx) => {
            await tx.execute("BEGIN")
            await tx.execute("INSERT INTO teams VALUES ('t3', 'Docs')")
            await tx.execute("INSERT INTO people VALUES ('p3', 'Ola', 't3')")
            const seen = (await tx.execute("SELECT COUNT(*) AS n FROM people")).rows
            await tx.execute("COMMIT")
            return seen
          }),
        [{ n: 3 }],
        2,
      ],
      [
        "upsert",
        async () => await db.table(Team).upsert({ id: "t2", name: "Runtime II" }),
        { upserted: 1 },
        2,
      ],
      ["deleteWhere", async () => await db.table(Person).deleteWhere({ id: "p2" }), 1, 1],
      [
        "write after a read in one call",
        async () =>
          (await db.execute("SELECT id FROM teams; DELETE FROM tasks WHERE id = 'task-2'"))
            .rowCount,
        1,
        1,
      ],
    ]
    for (const [name, write, expected, segments] of writes) {
      const before = db.getRevision()
      const calls = (await control.networkCalls()).length
      await expect(write(), name).resolves.toEqual(expected)
      const head = await remote.head()
      const sequence = (before?.sequence ?? 0) + segments
      // The default snapshot policy (every mutation) publishes the due
      // visible snapshot in the same candidate (#11).
      expect(db.getRevision(), name).toEqual({
        materialization: {
          checkpoint: { sequence, trust: "published" },
          kind: "published",
          replayedMutations: 0,
        },
        revision: head,
        sequence,
      })
      // Exactly the installed revision as parent and as the lease, in one push;
      // a successful uncontended write runs no other network operation.
      expect(await parents(remote, head), name).toEqual([before?.revision])
      const network = (await control.networkCalls()).slice(calls)
      expect(network, name).toHaveLength(1)
      expect(network[0], name).toContain(`--force-with-lease=${remote.ref}:${before?.revision}`)
      const paths = await changedPaths(remote, head)
      const journal = [
        MANIFEST,
        ...Array.from(
          { length: segments },
          (_, index) =>
            `${PREFIX}/log/${String((before?.sequence ?? 0) + index + 1).padStart(20, "0")}.json`,
        ),
      ]
      expect(paths.filter((path) => journal.includes(path)).sort(), name).toEqual(journal.sort())
      // Everything else the commit changed is the visible snapshot of the new sequence.
      const snapshotPaths = paths.filter((path) => !journal.includes(path))
      expect(snapshotPaths, name).toContain(`${PREFIX}/snapshot.json`)
      for (const path of snapshotPaths) {
        expect(path, name).toMatch(/^gitdb\/v1\/(snapshot\.json|(teams|people|tasks)\/.+)$/)
      }
      expect(JSON.parse((await remote.fileAt(`${PREFIX}/snapshot.json`)) as string), name).toEqual({
        sequence,
      })
      expect(await confirmed(authoritativeStore, cache), name).toBe(head)
    }
    expect(await journalSql(remote)).toContain(
      "SELECT id FROM teams; DELETE FROM tasks WHERE id = 'task-2'",
    )
    // Reads are local and never publish, including read-only transactions.
    const calls = (await control.calls()).length
    const revision = db.getRevision()
    await expect(
      db.transaction(async (tx) => (await tx.execute("SELECT COUNT(*) AS n FROM teams")).rows),
    ).resolves.toEqual([{ n: 3 }])
    expect(await db.query(PERSON_P1)).toEqual([{ id: "p1", name: "Lin Q", team_id: "t1" }])
    expect((await control.calls()).slice(calls)).toEqual([])
    expect(db.getRevision()).toEqual(revision)

    // Every reader of the remote sees exactly the installed state: a cold
    // revision-aware open, a Phase 1 reader and the legacy REST adapter.
    const expected = await state(db)
    expect(await state(await coldOpen(remote))).toEqual(expected)
    expect(await state(await GitDb.open({ store: await lab.phase1Reader(remote) }))).toEqual(
      expected,
    )
    expect(await state(await GitDb.open({ store: lab.restStore(remote) }))).toEqual(expected)
    await expectUnrelatedFilesIntact(remote)

    // The legacy writer continues the same history, and the handle refreshes onto it.
    const legacy = await writer(remote)
    await legacy.table(Person).insert({ id: "p4", name: "Kai", team_id: "t1" })
    const refreshed = await db.refresh()
    expect(refreshed.revision).toBe(await remote.head())
    expect(await state(db)).toEqual(await state(legacy))
    await db.table(Person).insert({ id: "p5", name: "Ivo", team_id: "t3" })
    expect(await state(await GitDb.open({ store: lab.restStore(remote) }))).toEqual(await state(db))
  })

  it("keeps queries on the committed state while a publication waits", async () => {
    const { remote } = await seeded()
    const { control, store } = await controlled(remote)
    const { gate, store: gatedStore } = gated(store())
    const db = await GitDb.open({ store: gatedStore })
    const before = await state(db)
    const revision = db.getRevision()

    const hold = gate.arm()
    let inside: unknown
    const writing = db.transaction(async (tx) => {
      await tx.execute("INSERT INTO people VALUES ('p2', 'Mara', 't2')")
      await tx.execute("UPDATE people SET name = 'Lin Q' WHERE id = 'p1'")
      inside = {
        count: (await tx.execute("SELECT COUNT(*) AS n FROM people")).rows,
        p1: (await tx.execute(PERSON_P1)).rows,
      }
      return "done"
    })
    await hold.reached
    // Transaction-local reads saw the staged state ...
    expect(inside).toEqual({
      count: [{ n: 2 }],
      p1: [{ id: "p1", name: "Lin Q", team_id: "t1" }],
    })
    // ... while ordinary queries, including equality-index lookups, keep the committed state.
    expect(await db.query(PERSON_P1)).toEqual([{ id: "p1", name: "Lin", team_id: "t1" }])
    expect(await db.query("SELECT * FROM people WHERE id = 'p2'")).toEqual([])
    expect(await state(db)).toEqual(before)
    expect(db.getRevision()).toEqual(revision)

    // Refresh and the next write wait behind the publication on this handle.
    const order: string[] = []
    const refreshing = db.refresh().then((result) => {
      order.push("refresh")
      return result
    })
    const second = db.execute("INSERT INTO teams VALUES ('t3', 'Docs')").then((result) => {
      order.push("second write")
      return result
    })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(order).toEqual([])
    expect(await control.pushes()).toEqual([])
    expect(await db.query("SELECT * FROM teams WHERE id = 't3'")).toEqual([])

    hold.open()
    await expect(writing).resolves.toBe("done")
    order.push("first write")
    const published = (await refreshing).previousRevision
    await second
    expect(order).toEqual(["first write", "refresh", "second write"])
    // The refresh found the handle's own publication already installed.
    expect((await refreshing).materialization.kind).toBe("unchanged")
    const head = await remote.head()
    expect(await parents(remote, head)).toEqual([published])
    expect(await parents(remote, published as string)).toEqual([revision?.revision])
    expect(await state(db)).toEqual(await state(await coldOpen(remote)))
    expect(await control.pushes()).toHaveLength(2)
  })

  describe("a write that is not acknowledged changes nothing visible", () => {
    async function opened() {
      const { remote, writer: legacy } = await seeded()
      const harness = await controlled(remote)
      const { gate, store: gatedStore } = gated(harness.store())
      const db = await GitDb.open({ store: gatedStore })
      const indexed = await db.query(PERSON_P1)
      return {
        ...harness,
        before: { indexed, revision: db.getRevision(), state: await state(db) },
        db,
        gate,
        legacy,
        remote,
      }
    }

    async function expectUnchanged(run: Awaited<ReturnType<typeof opened>>) {
      expect(run.db.getRevision()).toEqual(run.before.revision)
      expect(await state(run.db)).toEqual(run.before.state)
      expect(await run.db.query(PERSON_P1)).toEqual(run.before.indexed)
      expect(await confirmed(run.store(), run.cache)).toBe(run.before.revision?.revision)
    }

    const write = async (db: GitDb, counter: { calls: number }) =>
      await db
        .transaction(async (tx) => {
          counter.calls += 1
          await tx.execute("UPDATE people SET name = 'Lin Q' WHERE id = 'p1'")
          await tx.execute("INSERT INTO people VALUES ('p2', 'Mara', 't2')")
        })
        .catch((e) => e)

    it("a stale base: a typed conflict with the verified observation, no retry", async () => {
      const run = await opened()
      const base = run.before.revision?.revision
      const counter = { calls: 0 }
      const hold = run.gate.arm()
      const losing = write(run.db, counter)
      await hold.reached
      await run.legacy.table(Team).insert({ id: "t9", name: "Competitor" })
      const competitor = await run.remote.head()
      const networkBefore = (await run.control.networkCalls()).length
      hold.open()

      const conflict = await losing
      expect(conflict).toBeInstanceOf(GitDbRevisionConflictError)
      expect(conflict).toBeInstanceOf(GitDbPublicationRejectedError)
      expect(conflict).toMatchObject({
        expectedRevision: base,
        observed: { revision: competitor, status: "observed" },
        ref: run.remote.ref,
      })
      expect(conflict.message).toMatch(/afterwards it held/)
      // One push, then one fetch to report the observation; nothing else.
      const network = (await run.control.networkCalls()).slice(networkBefore)
      expect(network.map((line) => (line.includes(" push ") ? "push" : "fetch"))).toEqual([
        "push",
        "fetch",
      ])
      expect(counter.calls).toBe(1)
      const [candidate] = run.gate.candidates
      expect(candidate).toBeDefined()
      expect(await onRemote(run.remote, candidate as string)).toBe(false)
      expect(await run.remote.head()).toBe(competitor)
      await expectUnchanged(run)
    })

    it("a stale base whose observation fails reports the observation as unknown", async () => {
      const run = await opened()
      const hold = run.gate.arm()
      const losing = write(run.db, { calls: 0 })
      await hold.reached
      await run.legacy.table(Team).insert({ id: "t9", name: "Competitor" })
      await run.control.arm("noFetch")
      hold.open()
      const conflict = await losing
      await run.control.disarm("noFetch")
      expect(conflict).toBeInstanceOf(GitDbRevisionConflictError)
      expect(conflict.observed).toMatchObject({ status: "unknown" })
      expect(conflict.observed.reason).toEqual(expect.any(String))
      expect(conflict.expectedRevision).toBe(run.before.revision?.revision)
      expect(conflict.message).toMatch(/could not be observed/)
      await expectUnchanged(run)
    })

    it("a definite rejection by the remote", async () => {
      const run = await opened()
      const hook = join(run.remote.gitDir, "hooks", "pre-receive")
      await writeFile(hook, "#!/bin/sh\necho 'refused by policy' >&2\nexit 1\n", { mode: 0o755 })
      const rejected = await write(run.db, { calls: 0 })
      expect(rejected).toBeInstanceOf(GitDbPublicationRejectedError)
      expect(rejected).not.toBeInstanceOf(GitDbRevisionConflictError)
      expect(rejected).toMatchObject({ expectedRevision: run.before.revision?.revision })
      expect(await run.remote.head()).toBe(run.before.revision?.revision)
      expect(await run.control.pushes()).toHaveLength(1)
      await expectUnchanged(run)
    })

    it("an unknown outcome: nothing promoted; the same handle never applies it twice", async () => {
      const run = await opened()
      const base = run.before.revision?.revision
      await run.control.arm("noPush")
      const quiet = await write(run.db, { calls: 0 })
      await run.control.disarm("noPush")
      expect(quiet).toBeInstanceOf(GitDbPublicationUncertainError)
      expect(await run.remote.head()).toBe(base)
      await expectUnchanged(run)

      // Restart-safe recovery (#12): the attempt is durably pending, so a
      // further write through this cache is refused before anything is pushed.
      const recovery = run.store()
      const pending = await recovery.readPendingPublication()
      expect(pending).toMatchObject({
        candidateRevision: quiet.candidateRevision,
        expectedRevision: base,
        operation: "write",
        outcome: null,
      })
      const blocked = await write(run.db, { calls: 0 })
      expect(blocked).toBeInstanceOf(GitDbPublicationPendingError)
      expect(blocked).toMatchObject({ attemptId: pending?.attemptId })
      expect(await run.control.pushes()).toHaveLength(1)
      await expectUnchanged(run)
      // The remote still at the expected base does not settle it.
      await expect(recovery.resolvePendingPublication()).resolves.toMatchObject({
        reason: "remoteAtExpected",
        retried: false,
        status: "unknown",
      })

      // An explicit retry pushes exactly the recorded candidate on the
      // original lease; it lands, its acknowledgement is lost.
      await run.control.arm("lostAck")
      const lost = await recovery.resolvePendingPublication({ retry: true })
      await run.control.disarm("lostAck")
      expect(lost).toMatchObject({ reason: "retryUncertain", retried: true, status: "unknown" })
      expect(await run.remote.head()).toBe(quiet.candidateRevision)
      expect(await parents(run.remote, quiet.candidateRevision)).toEqual([base])
      expect((await run.control.pushes()).at(-1)).toContain(
        `--force-with-lease=${run.remote.ref}:${base}`,
      )
      await expectUnchanged(run)
      const settled = await recovery.resolvePendingPublication()
      expect(settled).toMatchObject({
        attemptId: pending?.attemptId,
        candidateRevision: quiet.candidateRevision,
        evidence: "remoteTip",
        status: "committed",
      })
      await expect(
        run.store().resolvePendingPublication({ attemptId: pending?.attemptId as string }),
      ).resolves.toEqual(settled)
      expect(await recovery.readPendingPublication()).toBeNull()
      expect(await confirmed(run.store(), run.cache)).toBe(quiet.candidateRevision)
      expect(run.db.getRevision()).toEqual(run.before.revision)

      // A further write on the stale base cannot land on top of it unnoticed.
      const stale = await write(run.db, { calls: 0 })
      expect(stale).toBeInstanceOf(GitDbRevisionConflictError)
      expect(stale.observed).toEqual({ revision: quiet.candidateRevision, status: "observed" })
      expect(await state(run.db)).toEqual(run.before.state)
      // An explicit refresh installs the landed write exactly once.
      const refreshed = await run.db.refresh({ target: stale.observed.revision })
      expect(refreshed).toMatchObject({
        materialization: { kind: "incremental", replayedMutations: 2 },
        revision: quiet.candidateRevision,
      })
      expect(await run.db.query("SELECT id, name FROM people ORDER BY id")).toEqual([
        { id: "p1", name: "Lin Q" },
        { id: "p2", name: "Mara" },
      ])
      expect(await run.control.pushes()).toHaveLength(3)
    })
  })

  it("never leaks tentative mutations from failed, refused or aborted writes", async () => {
    const { remote } = await seeded()
    const { control, store } = await controlled(remote)
    const db = await GitDb.open({ store: store() })
    await db.execute("CREATE TABLE ledger (id STRING PRIMARY KEY, amount INT)")
    const before = { revision: db.getRevision(), state: await state(db) }
    const pushes = (await control.pushes()).length
    const ledger = async () => await db.query("SELECT * FROM ledger ORDER BY id")

    // A statement that fails part-way (its first row was inserted) poisons the
    // transaction, even when the callback catches the error and writes on.
    const partial = await db
      .transaction(async (tx) => {
        await tx.execute("INSERT INTO ledger VALUES ('a', 1), ('a', 2)").catch(() => undefined)
        await tx.execute("INSERT INTO ledger VALUES ('b', 3)").catch(() => undefined)
        return (await tx.execute("SELECT * FROM ledger")).rows
      })
      .catch((e) => e)
    expect(partial).toBeInstanceOf(SqlExecutionError)
    // A standalone statement that fails part-way.
    await expect(db.execute("INSERT INTO ledger VALUES ('c', 1), ('c', 2)")).rejects.toBeInstanceOf(
      SqlExecutionError,
    )
    // The callback aborts after writing.
    const abort = new Error("user abort")
    await expect(
      db.transaction(async (tx) => {
        await tx.execute("INSERT INTO ledger VALUES ('d', 4)")
        throw abort
      }),
    ).rejects.toBe(abort)
    // Unparseable, ambiguous or unreproducible SQL is refused before it runs.
    for (const sql of [
      "INSERT INTO ledger VALUES ('e',",
      "SELECT 1 AS x; DROP TABLE ledger",
      "INSERT INTO ledger VALUES ('e', 5); SHOW TABLES",
      "INSERT INTO ledger SELECT * FROM CSV('/etc/hosts')",
      "UPDATE ledger SET amount = RANDOM()",
      "INSERT INTO ledger VALUES (?, ?)",
    ]) {
      await expect(db.execute(sql), sql).rejects.toBeInstanceOf(SqlExecutionError)
      await expect(db.query(sql), sql).rejects.toBeInstanceOf(SqlExecutionError)
    }
    // Refused SQL inside a transaction executes nothing; the rest commits.
    await expect(
      db.transaction(async (tx) => {
        await tx.execute("DELETE FROM ledger; SET @x = 1").catch(() => undefined)
        return (await tx.execute("SELECT COUNT(*) AS n FROM ledger")).rows
      }),
    ).resolves.toEqual([{ n: 0 }])
    // A transaction handle kept after the transaction finished is dead.
    let leaked: GitDbTransaction | undefined
    await db.transaction(async (tx) => {
      leaked = tx
      await tx.execute("INSERT INTO ledger VALUES ('f', 6)")
    })
    const published = { revision: db.getRevision(), state: await state(db) }
    await expect(leaked?.execute("DELETE FROM ledger")).rejects.toThrow(/already finished/)
    await expect(leaked?.execute("SELECT * FROM ledger")).rejects.toThrow(/already finished/)

    expect(await ledger()).toEqual([{ amount: 6, id: "f" }])
    expect(db.getRevision()).toEqual(published.revision)
    expect(await state(db)).toEqual(published.state)
    expect(published.state).toEqual(before.state)
    // Only the one successful transaction was published.
    expect(await control.pushes()).toHaveLength(pushes + 1)
    const cold = await coldOpen(remote)
    expect(await cold.query("SELECT * FROM ledger ORDER BY id")).toEqual(await ledger())
    expect((await journalSql(remote)).filter((sql) => sql.includes("ledger"))).toEqual([
      "CREATE TABLE ledger (id STRING PRIMARY KEY, amount INT)",
      "INSERT INTO ledger VALUES ('f', 6)",
    ])
    // The staged schema kept its primary key through every staged copy.
    await expect(db.execute("INSERT INTO ledger VALUES ('f', 7)")).rejects.toBeInstanceOf(
      SqlExecutionError,
    )
  })

  it("lets the losing claimant refresh, re-read, re-evaluate and retry explicitly", async () => {
    const { remote } = await seeded()
    const base = await remote.head()
    const a = await GitDb.open({ store: authoritative(remote, await lab.cacheDir()) })
    const harness = await controlled(remote)
    const { gate, store: gatedStore } = gated(harness.store())
    const b = await GitDb.open({ store: gatedStore })
    expect(await a.query(TASK("task-1"))).toEqual(await b.query(TASK("task-1")))
    const workerA = claimer("a")
    const workerB = claimer("b")

    const hold = gate.arm()
    const losing = b.transaction(workerB.claim("task-1")).catch((e) => e)
    await hold.reached
    await expect(a.transaction(workerA.claim("task-1"))).resolves.toBe(true)
    const won = await remote.head()
    const network = (await harness.control.networkCalls()).length
    hold.open()

    const conflict = await losing
    expect(conflict).toBeInstanceOf(GitDbRevisionConflictError)
    expect(conflict).toMatchObject({
      expectedRevision: base,
      observed: { revision: won, status: "observed" },
    })
    // The loser's handle still serves the base, where the task looks pending.
    expect(b.getRevision()?.revision).toBe(base)
    expect((await b.query(TASK("task-1")))[0]).toMatchObject({ status: "pending" })

    // Explicit refresh of the same handle to the observed revision.
    const refreshed = await b.refresh({ target: conflict.observed.revision })
    expect(refreshed).toMatchObject({
      materialization: { kind: "incremental", replayedMutations: 1 },
      newerThanRequested: false,
      previousRevision: base,
      requestedRevision: won,
      revision: won,
    })
    // Re-read and re-evaluate: the winner's claim is visible, so b declines it.
    expect((await b.query(TASK("task-1")))[0]).toEqual({
      claimed_by: "a",
      id: "task-1",
      status: "claimed",
    })
    expect(workerB.counter.callbacks).toBe(1)
    // The caller decides to start a new attempt, on another task.
    await expect(b.transaction(workerB.claim("task-1"))).resolves.toBe(false)
    expect(b.getRevision()?.revision).toBe(won)
    await expect(b.transaction(workerB.claim("task-2"))).resolves.toBe(true)
    expect(workerB.counter.callbacks).toBe(3)
    const head = await remote.head()
    expect(await parents(remote, head)).toEqual([won])
    expect(await parents(remote, won)).toEqual([base])
    // The losing claim was published by nobody; each task has one claimant.
    const claims = (await journalSql(remote)).filter((sql) => sql.includes("claimed_by ="))
    expect(claims).toEqual([
      expect.stringContaining("claimed_by = 'a' WHERE id = 'task-1'"),
      expect.stringContaining("claimed_by = 'b' WHERE id = 'task-2'"),
    ])
    expect((await state(await coldOpen(remote))).tasks).toEqual([
      { claimed_by: "a", id: "task-1", status: "claimed" },
      { claimed_by: "b", id: "task-2", status: "claimed" },
    ])
    // Conflict detection cost one observation fetch; refresh one fetch; the retry one push.
    const calls = (await harness.control.networkCalls()).slice(network)
    expect(calls.map((line) => (line.includes(" push ") ? "push" : "fetch"))).toEqual([
      "push",
      "fetch",
      "fetch",
      "push",
    ])
  })

  it("keeps the Phase 2 same-cache boundary with pending local-first work", async () => {
    const { remote } = await seeded()
    const { cache, control, store } = await controlled(remote)
    const db = await GitDb.open({ store: store() })
    const base = await remote.head()
    const localFirst = lab.native({
      bootstrap: "remote",
      cacheDir: cache,
      publication: "localFirst",
      remote: remote.url,
    })
    const local = await GitDb.open({ store: localFirst })
    await local.table(Team).insert({ id: "t7", name: "Local" })
    expect((await localFirst.readSyncStatus()).pending).toBe(true)
    const before = { revision: db.getRevision(), state: await state(db) }

    const refused = await db
      .table(Team)
      .insert({ id: "t8", name: "Remote" })
      .catch((e) => e)
    expect(refused).toBeInstanceOf(NativeGitModeConflictError)
    expect(await control.pushes()).toEqual([])
    expect(await remote.head()).toBe(base)
    expect(db.getRevision()).toEqual(before.revision)
    expect(await state(db)).toEqual(before.state)
    expect((await localFirst.readSyncStatus()).pending).toBe(true)

    // Once published, the handle must still build on a base holding that work.
    expect((await localFirst.flush()).status).toBe("confirmed")
    await expect(db.table(Team).insert({ id: "t8", name: "Remote" })).rejects.toBeInstanceOf(
      NativeGitModeConflictError,
    )
    await db.refresh()
    await db.table(Team).insert({ id: "t8", name: "Remote" })
    expect(await control.pushes()).toHaveLength(1)
    expect(
      (await db.query("SELECT id FROM teams WHERE id IN ('t7', 't8') ORDER BY id")).length,
    ).toBe(2)

    // A local-first commit cannot slip in on the same cache while a publication pushes.
    await control.arm("holdPush")
    const pushing = db.table(Team).insert({ id: "t9", name: "Remote" })
    try {
      await waitUntil(async () => (await control.pushes()).length === 2)
      await expect(local.table(Team).insert({ id: "t10", name: "Local" })).rejects.toBeInstanceOf(
        NativeGitLocalRefConflictError,
      )
    } finally {
      await control.disarm("holdPush")
      await pushing
    }
  })

  it("creates the database with its first write on an uninitialized or absent branch", async () => {
    const remote = await lab.remote()
    const base = await remote.head()
    const { control, store } = await controlled(remote)
    // syncSchema publishes every missing table in one exact-base write ...
    const db = await GitDb.open({ store: store(), syncSchema: true, tables: TABLES })
    const head = await remote.head()
    expect(await parents(remote, head)).toEqual([base])
    expect(db.getRevision()).toMatchObject({ revision: head, sequence: 3 })
    expect(await control.pushes()).toHaveLength(1)
    await expectUnrelatedFilesIntact(remote)
    // ... and nothing when the installed revision already has them.
    await GitDb.open({ store: store(), syncSchema: true, tables: TABLES })
    expect(await control.pushes()).toHaveLength(1)
    await db.table(Team).insert({ id: "t1", name: "Storage" })
    expect(await state(await GitDb.open({ store: lab.restStore(remote) }))).toEqual(await state(db))

    const absent = await lab.remote()
    await remoteGit(absent, ["update-ref", "-d", absent.ref])
    const fresh = await GitDb.open({ store: authoritative(absent, await lab.cacheDir()) })
    expect(fresh.getRevision()?.revision).toBeNull()
    await fresh.execute("CREATE TABLE teams (id STRING, name STRING)")
    const root = await absent.head()
    expect(await parents(absent, root)).toEqual([])
    expect(fresh.getRevision()).toMatchObject({ revision: root, sequence: 1 })
    // The root commit holds the journal, manifest and the due visible snapshot (#11).
    expect([...(await absent.paths())].sort()).toEqual([
      `${PREFIX}/log/00000000000000000001.json`,
      MANIFEST,
      `${PREFIX}/snapshot.json`,
      `${PREFIX}/teams/indexes.json`,
      `${PREFIX}/teams/pages.json`,
      `${PREFIX}/teams/schema.json`,
    ])
  })

  it("matches the legacy stores for the same application workload", async () => {
    const workload = async (db: GitDb) => {
      const results: unknown[] = []
      results.push(
        await db.table(Team).insertMany([
          { id: "t1", name: "Storage" },
          { id: "t2", name: "Runtime" },
        ]),
      )
      results.push(await db.table(Person).insert({ id: "p1", name: "Lin", team_id: "t1" }))
      results.push(await db.table(Person).upsert({ id: "p1", name: "Lin Q", team_id: "t2" }))
      results.push(
        await db.transaction(async (tx) => {
          await tx.execute("INSERT INTO people VALUES ('p2', 'Mara', 't1')")
          await tx.execute("UPDATE teams SET name = 'Storage II' WHERE id = 't1'")
          return (await tx.execute("SELECT COUNT(*) AS n FROM people")).rows
        }),
      )
      results.push((await db.execute("DELETE FROM people WHERE id = 'p2'")).rowCount)
      results.push(await db.table(Team).deleteWhere({ id: "t2" }))
      results.push(await db.table(Person).select({ team_id: "t2" }))
      return results
    }
    const legacy = async (store: GitDbStore, remote: BareGitHubRemote) => {
      const db = await GitDb.open({ store, syncSchema: true, tables: TABLES })
      return { remote, results: await workload(db), state: await state(db) }
    }
    const rest = await (async () => {
      const remote = await lab.remote()
      return await legacy(lab.restStore(remote), remote)
    })()
    const sync = await (async () => {
      const remote = await lab.remote()
      return await legacy(
        lab.native({ cacheDir: await lab.cacheDir(), remote: remote.url }),
        remote,
      )
    })()
    const remote = await lab.remote()
    const db = await GitDb.open({
      store: authoritative(remote, await lab.cacheDir()),
      syncSchema: true,
      tables: TABLES,
    })
    const exact = { remote, results: await workload(db), state: await state(db) }

    for (const reference of [rest, sync]) {
      expect(exact.results).toEqual(reference.results)
      expect(exact.state).toEqual(reference.state)
      expect(await journalSql(exact.remote)).toEqual(await journalSql(reference.remote))
    }
    // Every store reads the remote-authoritative result back identically.
    expect(await state(await GitDb.open({ store: lab.restStore(remote) }))).toEqual(exact.state)
    expect(await state(await GitDb.open({ store: await lab.phase1Reader(remote) }))).toEqual(
      exact.state,
    )
    expect(await state(await GitDb.open({ store: lab.browserStore(remote) }))).toEqual(exact.state)
  })

  describe.each([
    { name: "separate caches", shared: false },
    { name: "one shared persistent bare cache", shared: true },
  ])("two independent processes with $name", ({ shared }) => {
    it("confirm at most one claim of the same pending task", async () => {
      const { remote } = await seeded()
      const base = await remote.head()
      const sharedCache = await lab.cacheDir()
      const go = join(await lab.scratch("barrier"), "go")
      const workers = await Promise.all(
        ["w1", "w2"].map(async (name) => {
          const cache = shared ? sharedCache : await lab.cacheDir()
          const control = await gitControl(await lab.scratch(`git-${name}`))
          const child = supportProcess(
            "remote-claim-worker.ts",
            [cache, remote.url, control.binary, name, go],
            ref === undefined ? {} : { GITDB_TEST_DATABASE_REF: ref },
          )
          return { cache, child, control, name }
        }),
      )
      try {
        for (const worker of workers) await worker.child.waitFor(/"event":"read"/)
        await writeFile(go, "")
        for (const worker of workers) await worker.child.waitFor(/"event":"done"/, 120_000)
      } finally {
        for (const worker of workers) worker.child.child.kill()
      }
      const events = workers.map((worker) =>
        worker.child
          .stdout()
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      )
      for (const list of events) {
        expect(list[0]).toMatchObject({
          event: "read",
          revision: base,
          task: { claimed_by: "", id: "task-1", status: "pending" },
        })
      }
      const head = await remote.head()
      const winners = events.filter((list) =>
        list.some((event) => event["event"] === "claimed" && event["claimed"] === true),
      )
      expect(winners).toHaveLength(1)
      const winner = winners[0]?.[0]?.["worker"]
      const losers = events.filter((list) => list[0]?.["worker"] !== winner)
      expect(losers).toHaveLength(1)
      const loser = losers[0] ?? []
      expect(loser.find((event) => event["event"] === "conflict")).toMatchObject({
        callbacks: 1,
        expectedRevision: base,
        observed: { revision: head, status: "observed" },
        ref: remote.ref,
        revision: base,
        task: { status: "pending" },
      })
      expect(loser.find((event) => event["event"] === "refreshed")).toMatchObject({
        callbacks: 1,
        decision: "decline",
        materialization: { kind: "incremental", replayedMutations: 1 },
        revision: head,
        task: { claimed_by: winner, status: "claimed" },
      })
      // Exact remote history: one claim commit, directly on the base.
      expect(await remoteGit(remote, ["rev-list", "--count", `${base}..${head}`])).toBe("1")
      expect(await parents(remote, head)).toEqual([base])
      expect((await state(await coldOpen(remote))).tasks[0]).toEqual({
        claimed_by: winner,
        id: "task-1",
        status: "claimed",
      })
      // Each worker pushed exactly once; nobody retried.
      for (const worker of workers) expect(await worker.control.pushes()).toHaveLength(1)

      const caches = [...new Set(workers.map((worker) => worker.cache))]
      expect(caches).toHaveLength(shared ? 1 : 2)
      for (const cache of caches) {
        // Staging is isolated and cleaned up: no candidate or fetch staging
        // refs, no ref locks, no index file in the bare cache.
        const refs = (
          await runGit(["--git-dir", cache, "for-each-ref", "--format=%(refname)", "refs/gitdb/"])
        ).stdout
          .toString("utf8")
          .split("\n")
          .filter((ref) => ref !== "")
        expect(refs.filter((ref) => /\/(candidate|fetch)\//.test(ref))).toEqual([])
        expect(await readdir(cache)).not.toContain("index")
        const files = await readdir(cache, { recursive: true })
        expect(files.filter((file) => file.endsWith(".lock"))).toEqual([])
        // The cache is reusable: a cache-only open serves the confirmed head without network.
        const control = await gitControl(await lab.scratch("reuse"))
        const reused = await GitDb.open({
          freshness: "cached",
          store: authoritative(remote, cache, { gitBinary: control.binary }),
        })
        expect(reused.getRevision()?.revision).toBe(head)
        expect(await control.networkCalls()).toEqual([])
        expect((await reused.query(TASK("task-1")))[0]).toMatchObject({ claimed_by: winner })
      }
    })
  })
})
