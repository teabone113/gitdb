import { execFile } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import {
  deleteDatabase,
  GitDb,
  GitDbDatabaseLayoutError,
  GitDbGroupPublicationPendingError,
  GitDbGroupPublicationUncertainError,
  GitDbJournalFormatError,
  GitDbMultiRefConflictError,
  GitDbPublicationPendingError,
  GitDbRevisionConflictError,
  type GitDbStore,
  migrateSqlToStructured,
  migrateStructuredToSql,
  moveDatabase,
  type NativeGitPendingPublication,
  NativeGitPlaintextStore,
  type NativeGitPlaintextStoreConfig,
  type NativeGitSyncCycleEvent,
  openNativeGitDatabases,
  readPendingGroupPublications,
  refreshConflictedHandles,
  resolveGroupPublication,
  type SnapshotPolicy,
  transactAcross,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { replayStoredDatabase } from "./structured-journal-reference.js"
import {
  disconnect,
  type GitControl,
  gitControl,
  KILL_PARENT,
  NETWORK_COMMANDS,
  supportProcess,
  waitUntil,
} from "./support/git-control.js"
import { type GitHubShim, githubShim } from "./support/github-shim.js"
import {
  type Fleet,
  fleet,
  cleanup as fleetCleanup,
  participants,
  remoteRefs,
} from "./support/group-fleet.js"
import { cleanup, filesAt, PREFIX, scratch, storedDatabase } from "./support/structured-journal.js"

/**
 * Phase 5 final verification (#38): the structured journal under the Phase 2,
 * 3 and 4 publication guarantees, through the public API on real temporary
 * bare remotes, with narrow deterministic fault injection (the logging Git
 * wrapper of `support/git-control.ts`, SIGKILL of independent child
 * processes, the GitHub-shaped transport shim). Every scenario mirrors an
 * existing SQL-mode case (named in each `describe`) with the same fixture
 * shape and the same externally visible assertions, and adds the structured
 * evidence that nothing was duplicated or partially applied: the published
 * envelopes are contiguous, carry distinct ids, apply each logical effect
 * once, replay (independent reference reader) to the writer's logical-state
 * digest, and, where Python is available, the independent Python reader
 * (`scripts/structured-journal/reader`) agrees on the exported bytes.
 *
 * Also here: SQL→structured→SQL migration read back by the Python reader
 * with the same digest, refusals of unknown and malformed data by both
 * readers, unsupported structured operations failing before publication,
 * and the SQL default unchanged.
 */

const run = promisify(execFile)
const READER = join(
  import.meta.dirname,
  "..",
  "scripts",
  "structured-journal",
  "reader",
  "gitdb_structured_reader.py",
)
const PYTHON = await run("python3", ["--version"]).then(
  () => true,
  () => false,
)

const NEVER: SnapshotPolicy = { mode: "interval", mutations: 1_000_000_000 }
const STRUCTURED = { GITDB_TEST_JOURNAL: "structured" } as const
const ENVELOPE = /^log\/([0-9]{20})\.structured\.json$/

type Envelope = {
  readonly id: string
  readonly firstSequence: number
  readonly lastSequence: number
  readonly group?: { readonly id: string }
  readonly operations: readonly {
    readonly op: string
    readonly table?: string
    readonly row?: Record<string, unknown>
    readonly key?: Record<string, unknown>
  }[]
}

/** Every envelope stored under the prefix (listed or retained), in sequence order. */
function envelopes(files: ReadonlyMap<string, string>): readonly Envelope[] {
  return [...files]
    .filter(([path]) => ENVELOPE.test(path))
    .map(([, content]) => JSON.parse(content) as Envelope)
    .sort((a, b) => a.firstSequence - b.firstSequence)
}

/**
 * The stored history is one contiguous chain of envelopes with distinct ids
 * (no transaction applied twice or in part), it replays (reference reader)
 * to `digest`, and every `insert` of `table` carries a distinct `id`.
 * Returns the inserted ids in history order.
 */
function expectExactHistory(
  files: ReadonlyMap<string, string>,
  digest: string,
  table: string,
): readonly string[] {
  const all = envelopes(files)
  expect(new Set(all.map((envelope) => envelope.id)).size).toBe(all.length)
  let next = 1
  for (const envelope of all) {
    expect(envelope.firstSequence).toBe(next)
    next = envelope.lastSequence + 1
  }
  const replayed = replayStoredDatabase(storedDatabase(files))
  expect(replayed.sequence).toBe(next - 1)
  expect(replayed.digest).toBe(digest)
  const ids = all.flatMap((envelope) =>
    envelope.operations
      .filter((operation) => operation.op === "insert" && operation.table === table)
      .map((operation) => String(operation.row?.["id"])),
  )
  expect(new Set(ids).size).toBe(ids.length)
  return ids
}

/** Exports `commit`'s prefix from a bare repository with `git archive` (READER.md). */
async function exportPrefix(gitDir: string, commit: string): Promise<string> {
  const dir = await scratch("export")
  await run("/bin/sh", [
    "-c",
    `git --git-dir "$1" archive "$2" "$3" | tar -x -C "$4"`,
    "export",
    gitDir,
    commit,
    PREFIX,
    dir,
  ])
  return join(dir, PREFIX)
}

type PythonResult = { readonly exitCode: number; readonly output: Record<string, unknown> }

/** The independent Python reader (`replay <dir>`), exit status and JSON output. */
async function pythonReplay(dir: string, ...args: readonly string[]): Promise<PythonResult> {
  try {
    const { stdout } = await run("python3", ["-I", READER, "replay", dir, ...args], {
      maxBuffer: 64 * 1024 * 1024,
    })
    return { exitCode: 0, output: JSON.parse(stdout) as Record<string, unknown> }
  } catch (error: unknown) {
    const failed = error as { code?: number; stdout?: string }
    return {
      exitCode: failed.code ?? -1,
      output: JSON.parse(failed.stdout ?? "{}") as Record<string, unknown>,
    }
  }
}

/** Where Python is available, the Python reader reproduces `digest` from the exported tip. */
async function expectPythonDigest(gitDir: string, commit: string, digest: string): Promise<void> {
  if (!PYTHON) return
  const result = await pythonReplay(await exportPrefix(gitDir, commit))
  expect(result.output).toMatchObject({ ok: true, stateDigest: digest })
}

function isNetwork(line: string): boolean {
  return NETWORK_COMMANDS.some((command) => new RegExp(`(?:^| )${command}(?: |$)`).test(line))
}

async function networkSince(control: GitControl, start: number): Promise<readonly string[]> {
  return (await control.calls()).slice(start).filter(isNetwork)
}

async function gitOut(gitDir: string, args: readonly string[]): Promise<string> {
  return (await runGit(["--git-dir", gitDir, ...args])).stdout.toString("utf8").trim()
}

async function refAt(gitDir: string, ref: string): Promise<string | null> {
  const result = await runGitAllowFailure(["--git-dir", gitDir, "rev-parse", "--verify", "-q", ref])
  return result.exitCode === 0 ? result.stdout.toString("utf8").trim() : null
}

async function newRemote(options: { readonly refFormat?: "reftable" } = {}) {
  const remote = await BareGitHubRemote.create("main", options)
  cleanup.push(() => remote.dispose())
  await gitOut(remote.gitDir, ["config", "receive.autogc", "false"])
  return remote
}

function fail(): never {
  throw new Error("expected value to be present")
}

const TEAMS = "CREATE TABLE teams (id STRING PRIMARY KEY, name STRING)"
const TASKS = "CREATE TABLE tasks (id STRING PRIMARY KEY, status STRING, claimed_by STRING)"
const insertTask = (id: string) =>
  `INSERT INTO tasks (id, status, claimed_by) VALUES ('${id}', 'pending', '')`

beforeAll(() => {
  hermeticGitEnvironment()
})

const children: { kill(): void; exited: Promise<void> }[] = []
const stores: NativeGitPlaintextStore[] = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill()
    await child.exited
  }
  for (const store of stores.splice(0)) {
    if (store.publication === "localFirst") await store.stopSynchronization()
  }
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  for (const dispose of fleetCleanup.splice(0).reverse()) await dispose()
})

function native(config: NativeGitPlaintextStoreConfig): NativeGitPlaintextStore {
  const store = new NativeGitPlaintextStore(config)
  stores.push(store)
  return store
}

// ---------------------------------------------------------------------------
// Phase 2: local-first offline durability and synchronization
// ---------------------------------------------------------------------------

describe("Phase 2 local-first durability in structured mode (#38; SQL: local-first-durability)", {
  timeout: 300_000,
}, () => {
  function localFirst(
    remote: BareGitHubRemote,
    cacheDir: string,
    options: Partial<NativeGitPlaintextStoreConfig> = {},
  ): NativeGitPlaintextStore {
    return native({
      bootstrap: "remote",
      cacheDir,
      journal: "structured",
      publication: "localFirst",
      remote: remote.url,
      ...options,
    })
  }

  async function teamIds(store: GitDbStore): Promise<readonly string[]> {
    const db = await GitDb.open({ store })
    return (await db.query("SELECT id FROM teams")).map((row) => String(row["id"])).sort()
  }

  async function insert(db: GitDb, ...ids: readonly string[]): Promise<void> {
    for (const id of ids) await db.execute(`INSERT INTO teams VALUES ('${id}', 'Team ${id}')`)
  }

  /** The digest of the local committed state, opened offline from the cache. */
  async function localDigest(remote: BareGitHubRemote, cacheDir: string): Promise<string> {
    const db = await GitDb.open({ store: localFirst(remote, cacheDir) })
    return await db.getEngine().logicalStateDigest()
  }

  /**
   * The SQL suite's exact-publication check, in structured terms: the remote
   * ends at the local tip, gained exactly the local commits (append-only, no
   * merge), and its envelopes are one exact history that replays to the
   * local state, each inserted id once.
   */
  async function expectPublishedExactly(
    remote: BareGitHubRemote,
    cacheDir: string,
    base: string,
    ids: readonly string[],
  ): Promise<void> {
    const status = await localFirst(remote, cacheDir).readSyncStatus()
    expect(status).toMatchObject({ inFlight: null, lastError: null, pending: false })
    const local = status.local ?? fail()
    await expect(remote.head()).resolves.toBe(local)
    expect(await gitOut(remote.gitDir, ["rev-list", "--reverse", `${base}..${local}`])).toBe(
      await gitOut(cacheDir, ["rev-list", "--reverse", `${base}..${local}`]),
    )
    expect(await gitOut(remote.gitDir, ["rev-list", "--merges", `${base}..${local}`])).toBe("")
    const digest = await localDigest(remote, cacheDir)
    const files = await filesAt(remote.gitDir, local)
    expect([...expectExactHistory(files, digest, "teams")].sort()).toEqual([...ids].sort())
    // A cold reader of the remote (fresh cache, sync) sees the same state.
    const cold = await GitDb.open({
      store: native({
        cacheDir: join(await scratch("cold"), "cache.git"),
        journal: "structured",
        remote: remote.url,
      }),
    })
    expect(await cold.getEngine().logicalStateDigest()).toBe(digest)
    await expectPythonDigest(remote.gitDir, local, digest)
  }

  it.each([
    { landed: false, name: "before its push reaches the remote" },
    { landed: true, name: "after its push landed, before the acknowledgement" },
  ])("offline writes and restarts lose and duplicate nothing when the publisher dies $name", async ({
    landed,
  }) => {
    // Given: a published structured local-first database (default snapshot policy).
    const remote = await newRemote()
    const cacheDir = join(await scratch("cache"), "cache.git")
    const git = await gitControl(await scratch("git"), {
      killPush: { after: landed, pattern: "*' push '*", script: KILL_PARENT },
    })
    const first = localFirst(remote, cacheDir, { gitBinary: git.binary })
    const db = await GitDb.open({ store: first })
    await db.execute(TEAMS)
    await expect(first.flush()).resolves.toMatchObject({ status: "confirmed" })
    const base = await remote.head()
    const reconnect = await disconnect(remote)
    cleanup.push(reconnect)
    const networkBefore = (await git.networkCalls()).length

    // When: commits are acknowledged offline (a single statement and a transaction).
    await insert(db, "t1")
    await db.transaction(async (tx) => {
      await tx.execute("INSERT INTO teams VALUES ('t2', 'Team t2')")
      await tx.execute("INSERT INTO teams VALUES ('t3', 'Team t3')")
    })
    expect(await git.networkCalls()).toHaveLength(networkBefore)

    // When: a separate process opens offline, acknowledges a commit and is killed.
    const writer = supportProcess(
      "local-first-writer.ts",
      [cacheDir, remote.url, git.binary, "t4", "Team t4"],
      STRUCTURED,
    )
    children.push({ exited: writer.exited, kill: () => writer.child.kill("SIGKILL") })
    const acknowledged = (await writer.waitFor(/^ACK ([0-9a-f]+)$/m))[1] ?? fail()
    writer.child.kill("SIGKILL")
    await writer.exited
    expect(await git.networkCalls()).toHaveLength(networkBefore)

    // Then: a restarted handle reopens every acknowledged commit offline (structured replay).
    const restarted = localFirst(remote, cacheDir, { gitBinary: git.binary })
    expect(await teamIds(restarted)).toEqual(["t1", "t2", "t3", "t4"])
    expect(await restarted.readSyncStatus()).toMatchObject({
      local: acknowledged,
      pending: true,
      pendingCommits: 3,
      upstream: base,
    })
    const offlineFlush = await restarted.flush()
    expect(offlineFlush.status).toBe("indeterminate")
    expect((await restarted.readSyncStatus()).inFlight ?? fail()).toMatchObject({
      candidate: acknowledged,
      expectedUpstream: base,
    })

    // When: the remote returns; a publisher process commits t5, flushes and dies in its push.
    await reconnect()
    await git.arm("killPush")
    const publisher = supportProcess(
      "local-first-publisher.ts",
      [cacheDir, remote.url, git.binary, "t5", "remote", "main"],
      STRUCTURED,
    )
    children.push({ exited: publisher.exited, kill: () => publisher.child.kill("SIGKILL") })
    await publisher.exited
    expect(publisher.child.signalCode).toBe("SIGKILL")
    expect(publisher.stdout()).not.toContain("FLUSHED")
    await git.disarm("killPush")
    await expect(remote.head()).resolves.toBe(landed ? acknowledged : base)
    const pushesBefore = (await git.pushes()).length

    // When: the database restarts again and flushes.
    const recovered = localFirst(remote, cacheDir, { gitBinary: git.binary })
    expect(await teamIds(recovered)).toEqual(["t1", "t2", "t3", "t4", "t5"])
    const recoveredStatus = await recovered.readSyncStatus()
    expect(recoveredStatus.inFlight?.candidate).toBe(acknowledged)
    await expect(recovered.flush()).resolves.toMatchObject({
      status: "confirmed",
      target: recoveredStatus.local,
    })

    // Then: the landed candidate is confirmed by identity, never pushed again.
    expect((await git.pushes()).length - pushesBefore).toBe(landed ? 1 : 2)
    await expectPublishedExactly(remote, cacheDir, base, ["t1", "t2", "t3", "t4", "t5"])
  })

  it("publishes offline work in the background after reconnecting, without a new write", async () => {
    const remote = await newRemote()
    const cacheDir = join(await scratch("cache"), "cache.git")
    const events: NativeGitSyncCycleEvent[] = []
    const store = localFirst(remote, cacheDir, {
      synchronization: {
        delayMs: 0,
        mode: "automatic",
        onCycle: (event) => events.push(event),
        retry: { initialDelayMs: 40, maxDelayMs: 160 },
      },
    })
    const db = await GitDb.open({ store })
    await db.execute(TEAMS)
    await waitUntil(async () => !(await store.readSyncStatus()).pending)
    const base = await remote.head()
    const reconnect = await disconnect(remote)
    cleanup.push(reconnect)
    await insert(db, "t1", "t2")
    await waitUntil(async () =>
      events.some((event) => event.publication.status === "indeterminate"),
    )
    await insert(db, "t3")
    expect(await store.readSyncStatus()).toMatchObject({ pending: true, upstream: base })
    await reconnect()
    await waitUntil(async () => {
      const status = await store.readSyncStatus()
      return !status.pending && status.inFlight === null
    })
    const statuses = events.map((event) => event.publication.status)
    expect(statuses).toContain("indeterminate")
    expect(statuses.at(-1)).toBe("confirmed")
    expect(statuses.filter((status) => status === "rejected" || status === "failed")).toEqual([])
    await expectPublishedExactly(remote, cacheDir, base, ["t1", "t2", "t3"])
  })

  it("keeps both histories when another writer advanced the remote, and never pushes over it", async () => {
    const remote = await newRemote()
    const cacheDir = join(await scratch("cache"), "cache.git")
    const git = await gitControl(await scratch("git"))
    const owner = localFirst(remote, cacheDir, { gitBinary: git.binary })
    const db = await GitDb.open({ store: owner })
    await db.execute(TEAMS)
    await expect(owner.flush()).resolves.toMatchObject({ status: "confirmed" })
    await insert(db, "t1", "t2")
    const localTip = (await owner.readRevisions()).local ?? fail()

    // Another structured writer (sync, its own cache) advances the same ref.
    const other = await GitDb.open({
      store: native({
        cacheDir: join(await scratch("other"), "cache.git"),
        journal: "structured",
        remote: remote.url,
      }),
    })
    await insert(other, "t9")
    const otherTip = await remote.head()
    const rejected = await owner.flush()
    expect(rejected.status).toBe("rejected")
    if (rejected.status !== "rejected") fail()
    expect(rejected.publication).toMatchObject({
      divergence: { local: localTip, reason: "remoteAdvanced", remote: otherTip },
      reason: "remoteMoved",
    })
    await expect(remote.head()).resolves.toBe(otherTip)

    // After a restart the conflict is still reported offline, and nothing is pushed again.
    const reconnect = await disconnect(remote)
    cleanup.push(reconnect)
    const restarted = localFirst(remote, cacheDir, { gitBinary: git.binary })
    expect(await teamIds(restarted)).toEqual(["t1", "t2"])
    expect(await restarted.readSyncStatus()).toMatchObject({
      lastError: { conflict: { reason: "remoteAdvanced", remote: otherTip } },
      local: localTip,
      pendingCommits: 2,
    })
    await reconnect()
    const pushes = (await git.pushes()).length
    await expect(restarted.flush()).resolves.toMatchObject({ status: "rejected" })
    expect(await git.pushes()).toHaveLength(pushes)
    await expect(remote.head()).resolves.toBe(otherTip)
    expect(await teamIds(await coldStore(remote))).toEqual(["t9"])

    // The documented manual resolution re-applies the local rows on a fresh cache.
    const resolverCache = join(await scratch("resolver"), "cache.git")
    const resolver = localFirst(remote, resolverCache)
    const resolved = await GitDb.open({ store: resolver })
    await insert(resolved, "t1", "t2")
    await expect(resolver.flush()).resolves.toMatchObject({ status: "confirmed" })
    await expectPublishedExactly(remote, resolverCache, otherTip, ["t1", "t2", "t9"])
    // The old cache still holds its unpublished history for inspection.
    expect(await refAt(cacheDir, owner.localCommittedRef)).toBe(localTip)
  })

  async function coldStore(remote: BareGitHubRemote): Promise<NativeGitPlaintextStore> {
    return native({
      cacheDir: join(await scratch("cold"), "cache.git"),
      journal: "structured",
      remote: remote.url,
    })
  }
})

// ---------------------------------------------------------------------------
// Phase 3: remote-authoritative exact-base conflicts and restart recovery
// ---------------------------------------------------------------------------

describe("Phase 3 exact-base publication and restart recovery in structured mode (#38; SQL: revision-aware-transactions, revision-aware-recovery)", {
  timeout: 300_000,
}, () => {
  const CRASHES = {
    beforeCandidate: { pattern: '*" --stdin-paths "*', script: KILL_PARENT },
    beforePush: { pattern: '*" push "*', script: KILL_PARENT },
    afterAccept: { after: true, pattern: '*" push "*', script: KILL_PARENT },
  } as const
  type Crash = keyof typeof CRASHES

  function authoritative(
    remote: BareGitHubRemote,
    cacheDir: string,
    gitBinary?: string,
  ): NativeGitPlaintextStore {
    return native({
      cacheDir,
      journal: "structured",
      publication: "remoteAuthoritative",
      remote: remote.url,
      ...(gitBinary === undefined ? {} : { gitBinary }),
    })
  }

  /** A remote holding a structured database with two pending tasks. */
  async function seeded(): Promise<BareGitHubRemote> {
    const remote = await newRemote()
    const db = await GitDb.open({
      initialize: "ifMissing",
      store: authoritative(remote, join(await scratch("seed"), "cache.git")),
    })
    await db.execute(TASKS)
    await db.transaction(async (tx) => {
      await tx.execute(insertTask("task-1"))
      await tx.execute(insertTask("task-2"))
    })
    return remote
  }

  async function digestOf(remote: BareGitHubRemote): Promise<string> {
    const db = await GitDb.open({
      store: authoritative(remote, join(await scratch("cold"), "cache.git")),
    })
    return await db.getEngine().logicalStateDigest()
  }

  /** The remote tip's envelopes are one exact history; returns the inserted task ids. */
  async function remoteHistory(remote: BareGitHubRemote): Promise<readonly string[]> {
    const tip = await remote.head()
    const digest = await digestOf(remote)
    const ids = expectExactHistory(await filesAt(remote.gitDir, tip), digest, "tasks")
    await expectPythonDigest(remote.gitDir, tip, digest)
    return ids
  }

  it("two independent caches race one claim: one wins, the loser publishes nothing and retries explicitly", async () => {
    const remote = await seeded()
    const base = await remote.head()
    // No checkpoint is due on these writes, so the loser's refresh can replay incrementally.
    const a = await GitDb.open({
      snapshotPolicy: NEVER,
      store: authoritative(remote, join(await scratch("a"), "c.git")),
    })
    const b = await GitDb.open({
      snapshotPolicy: NEVER,
      store: authoritative(remote, join(await scratch("b"), "c.git")),
    })
    expect(a.getRevision()?.revision).toBe(base)
    expect(b.getRevision()?.revision).toBe(base)
    const claim = (db: GitDb, who: string) =>
      db.execute(
        `UPDATE tasks SET status = 'claimed', claimed_by = '${who}' WHERE id = 'task-1' AND status = 'pending'`,
      )
    const settled = await Promise.allSettled([claim(a, "a"), claim(b, "b")])
    const winners = settled.filter((result) => result.status === "fulfilled")
    const losers = settled.filter((result) => result.status === "rejected")
    expect(winners).toHaveLength(1)
    expect(losers).toHaveLength(1)
    expect((losers[0] as PromiseRejectedResult).reason).toBeInstanceOf(GitDbRevisionConflictError)
    const [winner, loser, loserName] =
      settled[0]?.status === "fulfilled" ? [a, b, "b"] : [b, a, "a"]
    // Exactly one commit with exactly one envelope landed; the loser kept its state.
    const gained = await gitOut(remote.gitDir, ["rev-list", `${base}..${remote.ref}`])
    expect(gained.split("\n")).toHaveLength(1)
    expect(winner.getRevision()?.revision).toBe(await remote.head())
    expect(loser.getRevision()?.revision).toBe(base)
    expect(await loser.query("SELECT status FROM tasks WHERE id = 'task-1'")).toEqual([
      { status: "pending" },
    ])
    // The loser refreshes the same handle (incremental structured replay), re-reads and retries explicitly.
    const refreshed = await loser.refresh()
    expect(refreshed.materialization).toMatchObject({ kind: "incremental", replayedMutations: 1 })
    expect(await loser.query("SELECT status FROM tasks WHERE id = 'task-1'")).toEqual([
      { status: "claimed" },
    ])
    await loser.execute(
      `UPDATE tasks SET status = 'claimed', claimed_by = '${loserName}' WHERE id = 'task-2' AND status = 'pending'`,
    )
    expect(await remoteHistory(remote)).toEqual(["task-1", "task-2"])
    const tip = await remote.head()
    const updates = envelopes(await filesAt(remote.gitDir, tip)).flatMap((envelope) =>
      envelope.operations.filter((operation) => operation.op === "update"),
    )
    expect(updates.map((operation) => operation.key)).toEqual([["task-1"], ["task-2"]])
    expect(await winner.getEngine().logicalStateDigest()).not.toBe(await digestOf(remote))
    await winner.refresh()
    expect(await winner.getEngine().logicalStateDigest()).toBe(await digestOf(remote))
    expect(await loser.getEngine().logicalStateDigest()).toBe(await digestOf(remote))
  })

  /** A shared cache, a fault-injecting Git wrapper and an independent worker process per operation. */
  async function harness(remote: BareGitHubRemote) {
    const cache = join(await scratch("shared"), "cache.git")
    const control = await gitControl(await scratch("git"), CRASHES)
    // Confirm the base through the shared cache first.
    await GitDb.open({ store: authoritative(remote, cache, control.binary) })
    const worker = async (operation: string, arg?: string, crash?: Crash) => {
      if (crash !== undefined) await control.arm(crash)
      const child = supportProcess(
        "remote-recovery-worker.ts",
        [cache, remote.url, control.binary, operation, ...(arg === undefined ? [] : [arg])],
        STRUCTURED,
      )
      await child.exited
      if (crash !== undefined) await control.disarm(crash)
      return child
    }
    return { cache, control, store: () => authoritative(remote, cache, control.binary), worker }
  }

  const BASE = [
    { id: "task-1", status: "pending" },
    { id: "task-2", status: "pending" },
  ]
  const WITH_X = [...BASE, { id: "task-x", status: "pending" }]
  const ROWS = "SELECT id, status FROM tasks ORDER BY id"

  async function expectConfirmedView(
    store: NativeGitPlaintextStore,
    revision: string,
    rows: readonly unknown[],
  ) {
    for (const freshness of ["validate", "cached"] as const) {
      const db = await GitDb.open({ freshness, store })
      expect(db.getRevision()?.revision).toBe(revision)
      expect(await db.query(ROWS)).toEqual(rows)
    }
  }

  it("killed before its candidate: nothing recorded or pushed, the write is repeated once", async () => {
    const remote = await seeded()
    const run = await harness(remote)
    const base = await remote.head()
    const crashed = await run.worker("write", "task-x", "beforeCandidate")
    expect(crashed.child.signalCode).toBe("SIGKILL")
    expect(await run.control.pushes()).toHaveLength(0)
    expect(await run.store().readPendingPublication()).toBeNull()
    await expectConfirmedView(run.store(), base, BASE)
    const db = await GitDb.open({ store: run.store() })
    await db.execute(insertTask("task-x"))
    expect(await remoteHistory(remote)).toEqual(["task-1", "task-2", "task-x"])
  })

  it("killed after its durable record, before the push: unknown until an explicit exact retry, applied once", async () => {
    const remote = await seeded()
    const run = await harness(remote)
    const base = await remote.head()
    const crashed = await run.worker("write", "task-x", "beforePush")
    expect(crashed.child.signalCode).toBe("SIGKILL")
    expect(await remote.head()).toBe(base)
    const pending = (await run.store().readPendingPublication()) as NativeGitPendingPublication
    expect(pending).toMatchObject({ expectedRevision: base, operation: "write", outcome: null })
    // Reads keep the confirmed view; writes and refresh are refused while pending.
    await expectConfirmedView(run.store(), base, BASE)
    const db = await GitDb.open({ store: run.store() })
    await expect(db.execute(insertTask("task-y"))).rejects.toBeInstanceOf(
      GitDbPublicationPendingError,
    )
    await expect(db.refresh()).rejects.toBeInstanceOf(GitDbPublicationPendingError)
    await expect(run.store().resolvePendingPublication()).resolves.toMatchObject({
      reason: "remoteAtExpected",
      status: "unknown",
    })
    const settled = await run.store().resolvePendingPublication({ retry: true })
    expect(settled).toMatchObject({
      candidateRevision: pending.candidateRevision,
      evidence: "acknowledgement",
      status: "committed",
    })
    expect(await remote.head()).toBe(pending.candidateRevision)
    expect(await run.control.pushes()).toHaveLength(2)
    await expectConfirmedView(run.store(), pending.candidateRevision, WITH_X)
    await db.refresh()
    await db.execute(insertTask("task-y"))
    expect(await remoteHistory(remote)).toEqual(["task-1", "task-2", "task-x", "task-y"])
  })

  it("killed after the remote accepted: committed from remote ancestry after another writer advanced", async () => {
    const remote = await seeded()
    const run = await harness(remote)
    const base = await remote.head()
    const crashed = await run.worker("write", "task-x", "afterAccept")
    expect(crashed.child.signalCode).toBe("SIGKILL")
    const pending = (await run.store().readPendingPublication()) as NativeGitPendingPublication
    expect(await remote.head()).toBe(pending.candidateRevision)
    await expectConfirmedView(run.store(), base, BASE)
    const other = await GitDb.open({
      store: authoritative(remote, join(await scratch("other"), "cache.git")),
    })
    await other.execute(insertTask("task-z"))
    const settled = await run.store().resolvePendingPublication()
    expect(settled).toMatchObject({ evidence: "remoteAncestry", status: "committed" })
    expect(await refAt(run.cache, run.store().confirmedRevisionRef)).toBe(pending.candidateRevision)
    expect(await run.control.pushes()).toHaveLength(1)
    expect(await remoteHistory(remote)).toEqual(["task-1", "task-2", "task-x", "task-z"])
  })
})

// ---------------------------------------------------------------------------
// Phase 4: multi-ref atomic publication and recovery
// ---------------------------------------------------------------------------

describe("Phase 4 multi-ref atomicity and recovery in structured mode (#38; SQL: multi-database-verification, cross-database-recovery, github-atomic-groups)", {
  timeout: 600_000,
}, () => {
  const FAULTS = {
    lostAck: { after: true, pattern: '*" push --atomic "*', script: "exit 128" },
    noPush: { pattern: '*" push --atomic "*', script: "exit 128" },
    killAfterPush: { after: true, pattern: '*" push --atomic "*', script: KILL_PARENT },
  } as const

  async function structuredFleet(n: number): Promise<Fleet> {
    return await fleet(n, {
      faults: FAULTS,
      refFormat: "reftable",
      snapshotPolicy: NEVER,
      storeConfig: { journal: "structured" },
    })
  }

  /** Every structured envelope of `ref`'s tip that carries `group.id`. */
  async function groupEnvelopes(remote: BareGitHubRemote, ref: string, id: string) {
    const tip = (await remote.refAt(ref)) ?? fail()
    const files = await filesAt(remote.gitDir, tip)
    return envelopes(files).filter((envelope) => envelope.group?.id === id)
  }

  /** A cold structured reader of `ref`: digest equals the reference and Python replays of its bytes. */
  async function expectRefExact(remote: BareGitHubRemote, ref: string): Promise<readonly string[]> {
    const db = await GitDb.open({
      store: new NativeGitPlaintextStore({
        cacheDir: join(await scratch("cold"), "cache.git"),
        journal: "structured",
        publication: "remoteAuthoritative",
        ref,
        remote: remote.url,
      }),
    })
    const digest = await db.getEngine().logicalStateDigest()
    const tip = (await remote.refAt(ref)) ?? fail()
    const ids = expectExactHistory(await filesAt(remote.gitDir, tip), digest, "items")
    await expectPythonDigest(remote.gitDir, tip, digest)
    return ids
  }

  async function transactionCommits(remote: BareGitHubRemote, id: string): Promise<number> {
    const out = await gitOut(remote.gitDir, [
      "log",
      "--all",
      "--format=%H %(trailers:key=GitDB-Transaction,valueonly,separator=)",
    ])
    return out.split("\n").filter((line) => line.trim().endsWith(` ${id}`)).length
  }

  const insertAll =
    (tag: string) => async (tx: Record<string, { execute(sql: string): unknown }>) => {
      for (const [index, alias] of Object.keys(tx).entries()) {
        await tx[alias]?.execute(
          `INSERT INTO items (id, owner, qty) VALUES ('${tag}-${index}', 'group', ${index})`,
        )
      }
    }

  it.each([
    2, 5,
  ])("%i refs: overlapping groups from independent caches, one winner exactly once; explicit retry", async (n) => {
    const f = await structuredFleet(n + 1)
    const ours = f.dbs.slice(0, n)
    const peer = await f.peer(f.refs.slice(1, n + 1))
    const bases = await remoteRefs(f)
    const settled = await Promise.allSettled([
      transactAcross(participants(ours), insertAll("ours")),
      transactAcross(participants(peer.dbs), insertAll("peer")),
    ])
    const won = settled.filter((result) => result.status === "fulfilled")
    expect(won).toHaveLength(1)
    const lost = settled.find((result) => result.status === "rejected") as PromiseRejectedResult
    expect(lost.reason).toBeInstanceOf(GitDbMultiRefConflictError)
    const oursWon = settled[0]?.status === "fulfilled"
    const winner = oursWon ? "ours" : "peer"
    const winnerRefs = oursWon ? f.refs.slice(0, n) : f.refs.slice(1, n + 1)
    const loserDbs = oursWon ? peer.dbs : ours
    const transactionId = (won[0] as PromiseFulfilledResult<{ transactionId: string }>).value
      .transactionId
    expect(await transactionCommits(f.remote, transactionId)).toBe(n)
    const tips = await remoteRefs(f)
    for (const [index, ref] of f.refs.entries()) {
      const touched = winnerRefs.includes(ref)
      expect(tips[index] === bases[index], ref).toBe(!touched)
      const ids = await expectRefExact(f.remote, ref)
      expect(ids.filter((id) => id.startsWith(`${winner}-`))).toHaveLength(touched ? 1 : 0)
      expect(ids.filter((id) => !id.startsWith(`${winner}-`) && !id.startsWith("seed-"))).toEqual(
        [],
      )
      if (touched) {
        expect(await groupEnvelopes(f.remote, ref, transactionId)).toHaveLength(1)
      }
    }
    // The loser refreshes its own handles and retries explicitly; it lands exactly once.
    const refreshed = await refreshConflictedHandles(
      lost.reason as GitDbMultiRefConflictError,
      loserDbs,
    )
    expect(refreshed.refreshes.every((entry) => entry.outcome !== "failed")).toBe(true)
    const retried = await transactAcross(participants(loserDbs), insertAll("retry"))
    for (const ref of oursWon ? f.refs.slice(1, n + 1) : f.refs.slice(0, n)) {
      expect(await groupEnvelopes(f.remote, ref, retried.transactionId as string)).toHaveLength(1)
      expect(
        (await expectRefExact(f.remote, ref)).filter((id) => id.startsWith("retry-")),
      ).toHaveLength(1)
    }
    expect(await readPendingGroupPublications({ cacheDir: f.cacheDir })).toEqual([])
  })

  it("lost acknowledgement: blocked for a restarted handle, resolved committed, each envelope once", async () => {
    const f = await structuredFleet(3)
    const bases = await remoteRefs(f)
    await f.control.arm("lostAck")
    const error = await transactAcross(participants(f.dbs), insertAll("lost"))
      .catch((caught: unknown) => caught)
      .finally(async () => await f.control.disarm("lostAck"))
    expect(error).toBeInstanceOf(GitDbGroupPublicationUncertainError)
    const unknown = error as GitDbGroupPublicationUncertainError
    const candidates = unknown.participants.map((entry) => entry.candidateRevision)
    expect(await remoteRefs(f)).toEqual(candidates)
    for (const [index, db] of f.dbs.entries()) {
      expect(db.getRevision()?.revision).toBe(bases[index])
    }
    // A restarted handle on the same cache is refused while the group is unresolved.
    const restarted = await f.open(f.refs[0] as string)
    await expect(
      restarted.execute("INSERT INTO items (id, owner, qty) VALUES ('blocked', 'x', 1)"),
    ).rejects.toBeInstanceOf(GitDbGroupPublicationPendingError)
    const pending = await readPendingGroupPublications({ cacheDir: f.cacheDir })
    expect(pending.map((entry) => entry.transactionId)).toEqual([unknown.transactionId])
    const resolved = await resolveGroupPublication({
      cacheDir: f.cacheDir,
      gitBinary: f.control.binary,
      remote: f.remote.url,
      transactionId: unknown.transactionId,
    })
    expect(resolved).toMatchObject({ evidence: "remoteHistory", status: "committed" })
    expect(await transactionCommits(f.remote, unknown.transactionId)).toBe(3)
    for (const ref of f.refs) {
      expect(await groupEnvelopes(f.remote, ref, unknown.transactionId)).toHaveLength(1)
      expect(
        (await expectRefExact(f.remote, ref)).filter((id) => id.startsWith("lost-")),
      ).toHaveLength(1)
    }
    expect(await readPendingGroupPublications({ cacheDir: f.cacheDir })).toEqual([])
  })

  it("an unknown outcome with nothing sent stays unknown; the exact retry publishes once", async () => {
    const f = await structuredFleet(2)
    const bases = await remoteRefs(f)
    await f.control.arm("noPush")
    const error = await transactAcross(participants(f.dbs), insertAll("held"))
      .catch((caught: unknown) => caught)
      .finally(async () => await f.control.disarm("noPush"))
    expect(error).toBeInstanceOf(GitDbGroupPublicationUncertainError)
    const id = (error as GitDbGroupPublicationUncertainError).transactionId
    expect(await remoteRefs(f)).toEqual(bases)
    const resolve = (retry?: boolean) =>
      resolveGroupPublication({
        cacheDir: f.cacheDir,
        gitBinary: f.control.binary,
        remote: f.remote.url,
        transactionId: id,
        ...(retry === undefined ? {} : { retry }),
      })
    await expect(resolve()).resolves.toMatchObject({
      reason: "remoteAtExpected",
      status: "unknown",
    })
    expect(await remoteRefs(f)).toEqual(bases)
    await expect(resolve(true)).resolves.toMatchObject({
      evidence: "acknowledgement",
      status: "committed",
    })
    for (const ref of f.refs) {
      expect(await groupEnvelopes(f.remote, ref, id)).toHaveLength(1)
      expect(
        (await expectRefExact(f.remote, ref)).filter((x) => x.startsWith("held-")),
      ).toHaveLength(1)
    }
  })

  it("a publisher process killed (SIGKILL) after the atomic push: the restart resolves it committed once", async () => {
    const f = await structuredFleet(2)
    await f.control.arm("killAfterPush")
    const child = supportProcess(
      "group-recovery-worker.ts",
      [f.cacheDir, f.remote.url, f.control.binary, "publish", f.refs.join(","), "crash"],
      STRUCTURED,
    )
    await child.exited
    await f.control.disarm("killAfterPush")
    expect(child.child.signalCode).toBe("SIGKILL")
    const [pending] = await readPendingGroupPublications({ cacheDir: f.cacheDir })
    const id = pending?.transactionId ?? fail()
    const resolved = await resolveGroupPublication({
      cacheDir: f.cacheDir,
      gitBinary: f.control.binary,
      remote: f.remote.url,
      transactionId: id,
    })
    expect(resolved).toMatchObject({ status: "committed" })
    expect(await transactionCommits(f.remote, id)).toBe(2)
    for (const ref of f.refs) {
      expect(await groupEnvelopes(f.remote, ref, id)).toHaveLength(1)
      expect(
        (await expectRefExact(f.remote, ref)).filter((x) => x.startsWith("crash-")),
      ).toHaveLength(1)
    }
    // The restarted fleet handles refresh to the committed group and keep writing.
    for (const db of f.dbs) await db.refresh()
    await transactAcross(participants(f.dbs), insertAll("after"))
    for (const ref of f.refs) {
      expect(
        (await expectRefExact(f.remote, ref)).filter((x) => x.startsWith("after-")),
      ).toHaveLength(1)
    }
  })

  it("lifecycle: a structured database moves (identical commit, reopens with its digest) and is deleted under its lease", async () => {
    const f = await structuredFleet(2)
    const [source, other] = f.dbs as [GitDb, GitDb]
    const sourceRef = f.refs[0] as string
    const base = (await f.remote.refAt(sourceRef)) ?? fail()
    const digest = await source.getEngine().logicalStateDigest()
    const destination = "refs/gitdb-data/archive/r0"
    const moved = await moveDatabase(source, { expectedRevision: base, to: destination })
    expect(moved.destination).toEqual({ ref: destination, revision: base })
    expect(await f.remote.refAt(sourceRef)).toBeNull()
    expect(await f.remote.refAt(destination)).toBe(base)
    const reopened = await GitDb.open({
      store: new NativeGitPlaintextStore({
        cacheDir: join(await scratch("cold"), "cache.git"),
        journal: "structured",
        publication: "remoteAuthoritative",
        ref: destination,
        remote: f.remote.url,
      }),
    })
    expect(await reopened.getEngine().logicalStateDigest()).toBe(digest)
    await expectRefExact(f.remote, destination)
    const otherRef = f.refs[1] as string
    const otherBase = (await f.remote.refAt(otherRef)) ?? fail()
    await deleteDatabase(other, { expectedRevision: otherBase })
    expect(await f.remote.refAt(otherRef)).toBeNull()
    expect(await readPendingGroupPublications({ cacheDir: f.cacheDir })).toEqual([])
  })

  it("a SQL and a structured participant publish together in one atomic push", async () => {
    const remote = await newRemote({ refFormat: "reftable" })
    const head = await remote.head()
    const refs = ["refs/gitdb-data/runs/sql", "refs/gitdb-data/runs/structured"] as const
    for (const ref of refs) await gitOut(remote.gitDir, ["update-ref", ref, head])
    const cacheDir = join(await scratch("cache"), "cache.git")
    const control = await gitControl(await scratch("git"))
    const open = async (ref: string, journal: "sql" | "structured") => {
      const db = await GitDb.open({
        initialize: "ifMissing",
        snapshotPolicy: NEVER,
        store: native({
          cacheDir,
          gitBinary: control.binary,
          journal,
          publication: "remoteAuthoritative",
          ref,
          remote: remote.url,
        }),
      })
      await db.execute("CREATE TABLE items (id STRING PRIMARY KEY, owner STRING, qty INT)")
      return db
    }
    const sql = await open(refs[0], "sql")
    const structured = await open(refs[1], "structured")
    const start = (await control.calls()).length
    const result = await transactAcross({ sql, structured }, insertAll("mixed"))
    const network = await networkSince(control, start)
    expect(network).toHaveLength(1)
    expect(network[0]).toMatch(/ push --atomic /)
    const id = result.transactionId as string
    expect(await transactionCommits(remote, id)).toBe(2)
    expect(await groupEnvelopes(remote, refs[1], id)).toHaveLength(1)
    expect(await expectRefExact(remote, refs[1])).toEqual(["mixed-1"])
    const sqlFiles = await filesAt(remote.gitDir, (await remote.refAt(refs[0])) ?? fail())
    expect(JSON.parse(sqlFiles.get("manifest.json") ?? "{}")).toMatchObject({ version: 2 })
    expect([...sqlFiles.keys()].some((path) => path.endsWith(".structured.json"))).toBe(false)
    const cold = await GitDb.open({
      store: native({
        cacheDir: join(await scratch("cold"), "cache.git"),
        publication: "remoteAuthoritative",
        ref: refs[0],
        remote: remote.url,
      }),
    })
    expect(await cold.query("SELECT id FROM items")).toEqual([{ id: "mixed-0" }])
  })

  describe("GitHub-shaped transport (shim; SQL: github-atomic-groups)", () => {
    const URL = "https://github.com/acme/data.git"
    const NAMESPACE = "refs/gitdb-data/"

    async function githubFleet(n: number): Promise<Fleet & { readonly shim: GitHubShim }> {
      let shim: GitHubShim | undefined
      const f = await fleet(n, {
        faults: FAULTS,
        refFormat: "reftable",
        remoteSpelling: () => URL,
        snapshotPolicy: NEVER,
        storeConfig: { githubAtomicRefPrefix: NAMESPACE, journal: "structured" },
        wrapGit: async (binary, remote) => {
          shim = await githubShim(await scratch("github-shim"), binary, remote)
          return shim.binary
        },
      })
      return { ...f, shim: shim ?? fail() }
    }

    it("one fenced atomic push and one read-back; a lost report is recovered committed once", async () => {
      const f = await githubFleet(2)
      const start = (await f.shim.calls()).length
      const ok = await transactAcross(participants(f.dbs), insertAll("claim"))
      const network = (await f.shim.calls()).slice(start).filter(isNetwork)
      expect(network).toHaveLength(2)
      expect(network[0]).toMatch(/ push --atomic /)
      expect(network[1]).toMatch(/ ls-remote /)
      for (const ref of f.refs) {
        expect(await groupEnvelopes(f.remote, ref, ok.transactionId as string)).toHaveLength(1)
      }
      await f.shim.arm("lostAck")
      const error = await transactAcross(participants(f.dbs), insertAll("lost")).catch(
        (caught: unknown) => caught,
      )
      await f.shim.disarm("lostAck")
      expect(error).toBeInstanceOf(GitDbGroupPublicationUncertainError)
      const id = (error as GitDbGroupPublicationUncertainError).transactionId
      const resolved = await resolveGroupPublication({
        cacheDir: f.cacheDir,
        githubAtomicRefPrefix: NAMESPACE,
        gitBinary: f.gitBinary,
        remote: URL,
        transactionId: id,
      })
      expect(resolved).toMatchObject({ evidence: "remoteHistory", status: "committed" })
      for (const ref of f.refs) {
        expect(await groupEnvelopes(f.remote, ref, id)).toHaveLength(1)
        const ids = await expectRefExact(f.remote, ref)
        expect(ids.filter((x) => x.startsWith("claim-") || x.startsWith("lost-"))).toHaveLength(2)
      }
    })
  })
})

// ---------------------------------------------------------------------------
// Unsupported structured operations fail before publication
// ---------------------------------------------------------------------------

describe("unsupported structured combinations fail before anything is written (#38)", {
  timeout: 300_000,
}, () => {
  async function structuredRemote() {
    const remote = await newRemote()
    const db = await GitDb.open({
      initialize: "ifMissing",
      snapshotPolicy: NEVER,
      store: native({
        cacheDir: join(await scratch("w"), "cache.git"),
        journal: "structured",
        publication: "remoteAuthoritative",
        remote: remote.url,
      }),
    })
    await db.execute("CREATE TABLE t (id INT PRIMARY KEY, v STRING)")
    await db.execute("INSERT INTO t VALUES (1, 'a')")
    return { db, remote }
  }

  it("a batched open (SQL stores only) refuses a structured database and writes nothing", async () => {
    const { remote } = await structuredRemote()
    const before = await remote.allRefs()
    const observed: Record<string, { batched: string; single: string }> = {}
    for (const publication of ["remoteAuthoritative", "sync"] as const) {
      const result = await openNativeGitDatabases({
        cacheDir: join(await scratch("batch"), "cache.git"),
        publication,
        refs: [remote.ref],
        remote: remote.url,
      })
      expect(result.entries[0]).toMatchObject({ stage: "open", status: "failed" })
      // The SQL-mode stores of a batched open refuse the version 3 manifest before
      // anything is installed (SPEC.md §17).
      const entry = result.entries[0] as { readonly error: Error }
      // A single GitDb.open of the same ref through the same SQL-mode store kind.
      const single = await GitDb.open({
        store: new NativeGitPlaintextStore({
          cacheDir: join(await scratch("single"), "cache.git"),
          publication,
          remote: remote.url,
        }),
      }).catch((caught: unknown) => caught)
      expect(single).toBeInstanceOf(Error)
      observed[publication] = { batched: entry.error.name, single: (single as Error).name }
    }
    // As SPEC.md §17 records for the pre-Phase-5 readers: the remote-authoritative
    // layout check refuses it typed, the sync reader with the manifest schema's ZodError;
    // a batched open refuses exactly as a single open of the same mode does.
    expect(observed).toEqual({
      remoteAuthoritative: {
        batched: "GitDbDatabaseLayoutError",
        single: "GitDbDatabaseLayoutError",
      },
      sync: { batched: "ZodError", single: "ZodError" },
    })
    expect(await remote.allRefs()).toEqual(before)
  })

  it("compaction and statements outside the structured subset are refused with nothing published", async () => {
    const { db, remote } = await structuredRemote()
    const head = await remote.head()
    await expect(db.compact()).rejects.toThrow(/structured/)
    for (const sql of [
      "ALTER TABLE t RENAME COLUMN v TO w",
      "ALTER TABLE t DROP COLUMN v",
      "DROP INDEX nope",
      "CREATE VIEW tv AS SELECT * FROM t",
      "INSERT INTO t SELECT 2, 'b' INTO u",
    ]) {
      await expect(db.execute(sql), sql).rejects.toThrow()
    }
    expect(await remote.head()).toBe(head)
    expect(await db.query("SELECT * FROM t")).toEqual([{ id: 1, v: "a" }])
  })

  it("the SQL journal stays the default: a store without `journal` writes version 2 and SQL segments", async () => {
    const remote = await newRemote()
    const store = new NativeGitPlaintextStore({
      cacheDir: join(await scratch("default"), "cache.git"),
      remote: remote.url,
    })
    expect(store.capabilities.structuredJournal).toBeFalsy()
    const db = await GitDb.open({ store })
    await db.execute("CREATE TABLE t (id INT PRIMARY KEY)")
    await db.execute("INSERT INTO t VALUES (1)")
    const files = await filesAt(remote.gitDir, await remote.head())
    expect(JSON.parse(files.get("manifest.json") ?? "{}")).toMatchObject({
      sequence: 2,
      version: 2,
    })
    expect([...files.keys()].filter((path) => path.startsWith("log/")).sort()).toEqual([
      "log/00000000000000000001.json",
      "log/00000000000000000002.json",
    ])
    expect([...files.keys()].some((path) => path.includes("structured"))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Migration read back by the independent Python reader; refusals by both readers
// ---------------------------------------------------------------------------

describe.skipIf(!PYTHON)(
  "migration output and refusals through the independent Python reader (#38)",
  {
    timeout: 300_000,
  },
  () => {
    const SOURCE_SQL = [
      "CREATE TABLE teams (id INT PRIMARY KEY, name STRING NOT NULL UNIQUE)",
      "CREATE TABLE people (id INT IDENTITY(1,1) PRIMARY KEY, team INT REFERENCES teams(id), name STRING, score FLOAT DEFAULT 1.5, CHECK (score >= 0))",
      "CREATE TABLE events (kind STRING, at INT)",
      "CREATE INDEX people_team ON people (team)",
      "INSERT INTO teams VALUES (1, 'red'), (2, 'blue')",
      "INSERT INTO people (team, name) VALUES (1, 'ann'), (2, 'bo'), (1, 'cy')",
      "UPDATE people SET score = 2.25 WHERE name = 'bo'",
      "DELETE FROM people WHERE name = 'ann'",
      "INSERT INTO events VALUES ('x', 1), ('x', 1), ('y', 2)",
      "DELETE FROM events WHERE kind = 'y'",
    ]

    function store(
      remote: BareGitHubRemote,
      ref: string,
      journal: "sql" | "structured",
      publication: "remoteAuthoritative" | "sync" = "remoteAuthoritative",
    ): NativeGitPlaintextStore {
      return new NativeGitPlaintextStore({
        cacheDir: join(dirname(remote.gitDir), `cache-${Math.random().toString(16).slice(2)}.git`),
        journal,
        publication,
        ref,
        remote: remote.url,
      })
    }

    it("SQL → structured: the Python reader replays the published checkpoint to the migration digest; structured → SQL cold-opens to it", async () => {
      const remote = await newRemote()
      const source = await GitDb.open({
        initialize: "ifMissing",
        store: store(remote, remote.ref, "sql"),
      })
      for (const sql of SOURCE_SQL) await source.execute(sql)
      const sourceDigest = await source.getEngine().logicalStateDigest()
      const sourceHead = await remote.head()

      const forward = await migrateSqlToStructured({
        source: store(remote, remote.ref, "sql"),
        target: store(remote, "refs/gitdb-data/structured", "structured"),
      })
      expect(forward.stateDigest).toBe(sourceDigest)
      expect(await remote.head()).toBe(sourceHead)
      const structuredTip = (await remote.refAt("refs/gitdb-data/structured")) ?? fail()
      const exported = await exportPrefix(remote.gitDir, structuredTip)
      const python = await pythonReplay(exported, "--state")
      expect(python.exitCode).toBe(0)
      expect(python.output).toMatchObject({
        ok: true,
        origin: { history: "checkpoint", kind: "migrated" },
        sequence: SOURCE_SQL.length,
        stateDigest: sourceDigest,
      })
      expect(
        replayStoredDatabase(storedDatabase(await filesAt(remote.gitDir, structuredTip))).digest,
      ).toBe(sourceDigest)

      // Reverse: structured → SQL on a new ref, read by a plain SQL cold open (sync, fresh cache).
      const back = await migrateStructuredToSql({
        source: store(remote, "refs/gitdb-data/structured", "structured"),
        target: store(remote, "refs/gitdb-data/sql", "sql"),
      })
      expect(back.stateDigest).toBe(sourceDigest)
      const cold = await GitDb.open({ store: store(remote, "refs/gitdb-data/sql", "sql", "sync") })
      expect(await cold.getEngine().logicalStateDigest()).toBe(sourceDigest)
      expect(await cold.query("SELECT name, score FROM people ORDER BY id")).toEqual([
        { name: "bo", score: 2.25 },
        { name: "cy", score: 1.5 },
      ])
      // The SQL target is not a structured database for the Python reader.
      const sqlExport = await exportPrefix(
        remote.gitDir,
        (await remote.refAt("refs/gitdb-data/sql")) ?? fail(),
      )
      const refused = await pythonReplay(sqlExport)
      expect(refused.exitCode).toBe(2)
      expect(refused.output).toMatchObject({ ok: false })
      // A write after migration keeps the origin and both readers agree on the tail.
      const writer = await GitDb.open({
        store: store(remote, "refs/gitdb-data/structured", "structured"),
      })
      await writer.execute("INSERT INTO teams VALUES (3, 'green')")
      const tailDigest = await writer.getEngine().logicalStateDigest()
      const tailTip = (await remote.refAt("refs/gitdb-data/structured")) ?? fail()
      const tail = await pythonReplay(await exportPrefix(remote.gitDir, tailTip))
      expect(tail.output).toMatchObject({
        ok: true,
        origin: { kind: "migrated" },
        sequence: SOURCE_SQL.length + 1,
        stateDigest: tailDigest,
      })
    })

    /** Where the runtime's refusal differs in kind from the SPEC.md §12 category (see below). */
    // Observed (#38 finding V3): the runtime's layout check runs before replay and reports
    // these two as GitDbDatabaseLayoutError problems rather than SPEC.md §12 categories.
    const RUNTIME_CATEGORY: Readonly<Record<string, string>> = {
      sequence: "layout:journalIncomplete",
      unsupportedVersion: "layout:manifestMalformed",
    }

    /**
     * Bad and unknown data, each committed to its own remote: both the Python
     * reader (on the exported files) and a cold structured open refuse it with
     * the same SPEC.md §12 category, and the open writes nothing.
     */
    it.each([
      ["an unknown format version", "unsupportedVersion"],
      ["an unknown operation", "unknownOperation"],
      ["a non-canonical envelope", "nonCanonical"],
      ["a tampered checkpoint page", "digest"],
      ["an interrupted tree (envelope missing)", "sequence"],
      ["a truncated envelope", "malformed"],
    ] as const)("%s is refused as %s by both readers", async (label, category) => {
      // A migrated database with a checkpoint and one envelope after it.
      const remote = await newRemote()
      const source = await GitDb.open({
        initialize: "ifMissing",
        store: store(remote, remote.ref, "sql"),
      })
      for (const sql of SOURCE_SQL) await source.execute(sql)
      await migrateSqlToStructured({
        source: store(remote, remote.ref, "sql"),
        target: store(remote, "refs/gitdb-data/structured", "structured"),
      })
      const writer = await GitDb.open({
        snapshotPolicy: NEVER,
        store: store(remote, "refs/gitdb-data/structured", "structured"),
      })
      await writer.execute("INSERT INTO teams VALUES (3, 'green')")
      const tip = (await remote.refAt("refs/gitdb-data/structured")) ?? fail()
      const files = new Map(await filesAt(remote.gitDir, tip))
      const envelopePath = [...files.keys()].find((path) => ENVELOPE.test(path)) ?? fail()
      const pagePath =
        [...files.keys()].find((path) => path.startsWith("log/checkpoint/")) ?? fail()
      const edit = (path: string, change: (text: string) => string) =>
        files.set(path, change(files.get(path) ?? fail()))
      switch (label) {
        case "an unknown format version":
          edit("manifest.json", (text) => text.replace('"formatVersion":1', '"formatVersion":2'))
          break
        case "an unknown operation":
          edit(envelopePath, (text) => text.replace('"op":"insert"', '"op":"upsert"'))
          break
        case "a non-canonical envelope":
          edit(envelopePath, (text) => `${text.slice(0, -1)} }`)
          break
        case "a tampered checkpoint page":
          edit(pagePath, (text) => `${text} `)
          break
        case "an interrupted tree (envelope missing)":
          files.delete(envelopePath)
          break
        case "a truncated envelope":
          edit(envelopePath, (text) => text.slice(0, Math.floor(text.length / 2)))
          break
      }
      // Python on the bytes.
      const dir = await scratch("tampered")
      for (const [path, content] of files) {
        await mkdir(dirname(join(dir, path)), { recursive: true })
        await writeFile(join(dir, path), content)
      }
      const python = await pythonReplay(dir)
      expect(python.exitCode).toBe(2)
      expect(python.output).toMatchObject({ category, ok: false })
      // The runtime: the same bytes on a fresh remote's ref, opened cold in structured mode.
      const bad = await newRemote()
      const commit = await bad.commitFiles(
        Object.fromEntries([...files].map(([path, content]) => [`${PREFIX}/${path}`, content])),
        "tampered structured database",
      )
      const refsBefore = await bad.allRefs()
      const error = await GitDb.open({
        store: new NativeGitPlaintextStore({
          cacheDir: join(await scratch("cold"), "cache.git"),
          journal: "structured",
          publication: "remoteAuthoritative",
          remote: bad.url,
        }),
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(Error)
      // The runtime checks the stored layout (every listed envelope present) before it
      // replays, so a missing envelope is a layout refusal there; the Python reader
      // reports the same defect as SPEC.md §12 `sequence`.
      const runtimeCategory =
        error instanceof GitDbJournalFormatError
          ? error.category
          : error instanceof GitDbDatabaseLayoutError
            ? `layout:${error.problem}`
            : (error as Error).name
      expect({ category: runtimeCategory, label }).toEqual({
        category: RUNTIME_CATEGORY[category] ?? category,
        label,
      })
      expect(await bad.allRefs()).toEqual(refsBefore)
      expect(await bad.head()).toBe(commit)
    })
  },
)
