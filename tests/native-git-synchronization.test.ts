import { access, chmod, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import alasql from "alasql"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import { EXPECTED_FINAL, runBackendSwitch } from "../examples/backend-switching/round-trip.mjs"
import { ConfigError } from "../src/errors.js"
import {
  defineTable,
  GitDb,
  NativeGitLocalRefConflictError,
  NativeGitPlaintextStore,
  type NativeGitPlaintextStoreConfig,
  NativeGitRemoteStateInvalidError,
  NativeGitReopenRequiredError,
  type NativeGitSyncCycleEvent,
  type NativeGitSynchronizationPolicy,
  type SnapshotPolicy,
} from "../src/index.js"
import { runGit } from "../src/native-git/git-cli.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"

const TeamTable = defineTable({
  columns: { id: "STRING", name: "STRING" },
  name: "teams",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string() }),
})

const PersonTable = defineTable({
  columns: { id: "STRING", name: "STRING", team_id: "STRING" },
  name: "people",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string(), team_id: z.string() }),
})

const UNRELATED_FILES = {
  "docs/notes.md": "# Shared notes\n",
  "gitdb/NOTICE": "owned by another tool\n",
} as const
const NETWORK_COMMANDS = ["fetch", "push", "ls-remote", "clone"]
/** Holds the wrapped command until its fault file is removed. `$F` is the fault file. */
const HOLD = 'touch "$F.entered"; while [ -e "$F" ]; do sleep 0.02; done'
/** Fails the wrapped command without running Git. */
const FAIL = "cat > /dev/null 2>&1; finish 1"
/** The ref transaction that confirms an attempt (and, unarmed, adoption and bootstrap). */
const REF_TRANSACTION = "*' update-ref --stdin '*"

type Fault = { readonly after?: boolean; readonly pattern: string; readonly script: string }

describe("NativeGitPlaintextStore local-first synchronization", { timeout: 120_000 }, () => {
  const cleanup: (() => Promise<void>)[] = []
  /** Releases held commands and reconnects remotes; runs before background loops are awaited. */
  const releases: (() => Promise<void>)[] = []
  const stores: NativeGitPlaintextStore[] = []

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    // In order: no new background cycle starts, held commands are released and
    // remotes restored, every cycle in flight finishes, then directories are removed.
    const open = stores.splice(0)
    const stopped = open.map(async (target) => await target.stopSynchronization())
    for (const release of releases.splice(0)) {
      await release()
    }
    await Promise.all(stopped)
    for (const dispose of cleanup.splice(0)) {
      await dispose()
    }
  })

  async function scratch(label: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), `gitdb-synchronization-${label}-`))
    cleanup.push(() => rm(root, { force: true, recursive: true }))
    return root
  }

  async function bareRemote(): Promise<BareGitHubRemote> {
    const remote = await BareGitHubRemote.create()
    cleanup.push(() => remote.dispose())
    // No detached auto maintenance after a received push, which would still be
    // writing into the remote when the test removes it.
    await remoteGit(remote, ["config", "receive.autogc", "false"])
    await remoteGit(remote, ["config", "maintenance.auto", "false"])
    await remote.commitFiles(UNRELATED_FILES, "unrelated content")
    return remote
  }

  async function cacheDir(): Promise<string> {
    return join(await scratch("cache"), "cache.git")
  }

  /** A local-first store that bootstraps from the remote on an empty cache. Manual unless overridden. */
  function store(
    remote: BareGitHubRemote,
    cache: string,
    options: Partial<NativeGitPlaintextStoreConfig> = {},
  ): NativeGitPlaintextStore {
    const target = new NativeGitPlaintextStore({
      bootstrap: "remote",
      cacheDir: cache,
      publication: "localFirst",
      remote: remote.url,
      ...options,
    })
    stores.push(target)
    return target
  }

  /** An automatic store whose background cycles are collected in `events`. */
  function automatic(
    remote: BareGitHubRemote,
    cache: string,
    options: Partial<NativeGitPlaintextStoreConfig> & {
      readonly delayMs?: number
      readonly retry?: { readonly initialDelayMs?: number; readonly maxDelayMs?: number }
    } = {},
  ): { readonly events: NativeGitSyncCycleEvent[]; readonly target: NativeGitPlaintextStore } {
    const events: NativeGitSyncCycleEvent[] = []
    const { delayMs, retry, ...rest } = options
    const target = store(remote, cache, {
      ...rest,
      synchronization: {
        delayMs: delayMs ?? 0,
        mode: "automatic",
        onCycle: (event) => events.push(event),
        ...(retry === undefined ? {} : { retry }),
      },
    })
    return { events, target }
  }

  async function openDb(target: NativeGitPlaintextStore): Promise<GitDb> {
    return await GitDb.open({ store: target, syncSchema: true, tables: [TeamTable] })
  }

  async function insertTeams(db: GitDb, ...ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      await db.table(TeamTable).insert({ id, name: `Team ${id}` })
    }
  }

  async function teamIds(db: GitDb): Promise<readonly string[]> {
    return (await db.table(TeamTable).select()).map((row) => row.id).sort()
  }

  /** Team ids published on the remote, read by a Phase 1 sync store on a fresh cache. */
  async function publishedTeamIds(remote: BareGitHubRemote): Promise<readonly string[]> {
    const reader = new NativeGitPlaintextStore({
      cacheDir: await cacheDir(),
      publication: "sync",
      remote: remote.url,
    })
    return await teamIds(await GitDb.open({ store: reader }))
  }

  async function cacheGit(cache: string, args: readonly string[]): Promise<string> {
    return (await runGit(["--git-dir", cache, ...args])).stdout.toString("utf8").trim()
  }

  async function remoteGit(remote: BareGitHubRemote, args: readonly string[]): Promise<string> {
    return (await runGit(["--git-dir", remote.gitDir, ...args])).stdout.toString("utf8").trim()
  }

  /** Local commits, oldest first, that the confirmed upstream `from` does not contain. */
  async function localCommits(cache: string, tip: string, from: string): Promise<string[]> {
    const listed = await cacheGit(cache, ["rev-list", "--reverse", tip, `^${from}`])
    return listed === "" ? [] : listed.split("\n")
  }

  async function remoteContains(remote: BareGitHubRemote, commit: string): Promise<boolean> {
    const listed = await remoteGit(remote, ["rev-list", "refs/heads/main"])
    return listed.split("\n").includes(commit)
  }

  /** Makes the remote unreachable until the returned function restores it. */
  async function disconnect(remote: BareGitHubRemote): Promise<() => Promise<void>> {
    const parked = `${remote.gitDir}.offline`
    await rename(remote.gitDir, parked)
    let restored = false
    const restore = async () => {
      if (!restored) {
        restored = true
        await rename(parked, remote.gitDir)
      }
    }
    releases.push(restore)
    return restore
  }

  /** Appends a commit to the remote with plain Git that removes `path` (a file or directory). */
  async function removeRemoteFile(remote: BareGitHubRemote, path: string): Promise<string> {
    const index = join(await scratch("index"), "index")
    const env = { GIT_INDEX_FILE: index }
    const head = await remote.head()
    const zero = "0".repeat(head.length)
    const paths = (await remoteGit(remote, ["ls-tree", "-r", "--name-only", head, "--", path]))
      .split("\n")
      .filter((line) => line !== "")
    await runGit(["--git-dir", remote.gitDir, "read-tree", head], { env })
    await runGit(["--git-dir", remote.gitDir, "update-index", "--index-info"], {
      env,
      input: paths.map((removed) => `0 ${zero}\t${removed}\n`).join(""),
    })
    const tree = (await runGit(["--git-dir", remote.gitDir, "write-tree"], { env })).stdout
      .toString("utf8")
      .trim()
    const commit = await remoteGit(remote, [
      "commit-tree",
      tree,
      "-p",
      head,
      "-m",
      `remove ${path}`,
    ])
    await remoteGit(remote, ["update-ref", "refs/heads/main", commit, head])
    return commit
  }

  /** Advances the remote append-only as another writer would (a Phase 1 sync store on its own cache). */
  async function advanceRemote(
    remote: BareGitHubRemote,
    ...ids: readonly string[]
  ): Promise<string> {
    const writer = new NativeGitPlaintextStore({
      cacheDir: await cacheDir(),
      publication: "sync",
      remote: remote.url,
    })
    await insertTeams(await openDb(writer), ...ids)
    return await remote.head()
  }

  /**
   * A git wrapper that logs every invocation, detects overlapping network
   * commands, and while `<root>/<fault>` exists runs that fault's script for
   * matching commands, before Git runs or (`after`) once it has finished.
   */
  async function gitControl(faults: Readonly<Record<string, Fault>> = {}): Promise<{
    readonly binary: string
    arm(fault: string): Promise<void>
    entered(fault: string): Promise<void>
    release(fault: string): Promise<void>
    networkCalls(): Promise<readonly string[]>
    pushes(): Promise<readonly string[]>
    overlapped(): Promise<boolean>
  }> {
    const root = await scratch("git-wrap")
    const log = join(root, "calls.log")
    await writeFile(log, "")
    const realGit = `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
    const binary = join(root, "git")
    const busy = join(root, "net.busy")
    const overlap = join(root, "net.overlap")
    const run = (after: boolean) =>
      Object.entries(faults)
        .filter(([, fault]) => (fault.after ?? false) === after)
        .map(
          ([name, fault]) =>
            `if [ -e '${join(root, name)}' ]; then case " $* " in ${fault.pattern}) F='${join(root, name)}'; ${fault.script} ;; esac; fi`,
        )
    await writeFile(
      binary,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> '${log}'`,
        "network=0",
        `case " $* " in ${NETWORK_COMMANDS.map((command) => `*' ${command} '*`).join("|")}) network=1 ;; esac`,
        `finish() { if [ "$network" = 1 ]; then rm -f '${busy}'; fi; exit "$1"; }`,
        `if [ "$network" = 1 ]; then if [ -e '${busy}' ]; then touch '${overlap}'; fi; touch '${busy}'; fi`,
        ...run(false),
        `'${realGit}' "$@"`,
        "status=$?",
        ...run(true),
        'finish "$status"',
        "",
      ].join("\n"),
    )
    await chmod(binary, 0o755)
    const calls = async () =>
      (await readFile(log, "utf8")).split("\n").filter((line) => line !== "")
    releases.push(async () => {
      for (const name of Object.keys(faults)) {
        await rm(join(root, name), { force: true })
      }
    })
    return {
      arm: async (fault) => {
        await rm(join(root, `${fault}.entered`), { force: true })
        await writeFile(join(root, fault), "")
      },
      binary,
      entered: async (fault) => await waitForFile(join(root, `${fault}.entered`)),
      networkCalls: async () =>
        (await calls()).filter((line) =>
          NETWORK_COMMANDS.some((command) => ` ${line} `.includes(` ${command} `)),
        ),
      overlapped: async () => await exists(overlap),
      pushes: async () => (await calls()).filter((line) => ` ${line} `.includes(" push ")),
      release: async (fault) => await rm(join(root, fault), { force: true }),
    }
  }

  describe("manual publication", () => {
    it("runs no background network operation and publishes accumulated commits with one push", async () => {
      // Given: a manual local-first database opened through an instrumented git.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const git = await gitControl()
      const target = store(remote, cache, { gitBinary: git.binary })
      const db = await openDb(target)
      const opened = await git.networkCalls()
      expect(opened).toHaveLength(1) // the bootstrap fetch of an empty cache
      const upstream = (await target.readRevisions()).upstream ?? fail()

      // When: several transactions commit and time passes.
      await insertTeams(db, "t1", "t2")
      await db.transaction(async (tx) => {
        await tx.execute("INSERT INTO teams VALUES ('t3', 'Team t3')")
        await tx.execute("UPDATE teams SET name = 'Renamed' WHERE id = 't1'")
      })
      await db.execute("DELETE FROM teams WHERE id = 't2'")
      await delay(300)

      // Then: nothing reached for the network, and the commits are pending.
      expect(await git.networkCalls()).toEqual(opened)
      const tip = (await target.readRevisions()).local ?? fail()
      const pending = await localCommits(cache, tip, upstream)
      expect(pending.length).toBeGreaterThanOrEqual(4)
      expect((await target.readSyncStatus()).pendingCommits).toBe(pending.length)
      await expect(remote.head()).resolves.toBe(upstream)

      // When: the application flushes.
      const flushed = await target.flush()

      // Then: one push published the captured tip with every intermediate commit.
      expect(flushed).toEqual({ status: "confirmed", target: tip, upstream: tip })
      const calls = await git.networkCalls()
      expect(calls.slice(opened.length)).toHaveLength(1)
      expect(calls.at(-1)).toContain(" push ")
      await expect(remote.head()).resolves.toBe(tip)
      for (const commit of pending) {
        await expect(remoteContains(remote, commit), commit).resolves.toBe(true)
      }
      await expect(remote.fileAt("gitdb/NOTICE")).resolves.toBe(UNRELATED_FILES["gitdb/NOTICE"])
      expect(await publishedTeamIds(remote)).toEqual(["t1", "t3"])
      const status = await target.readSyncStatus()
      expect(status).toMatchObject({ inFlight: null, local: tip, pending: false, upstream: tip })

      // Then: flushing again with nothing pending is confirmed without any network operation.
      await expect(target.flush()).resolves.toEqual({
        status: "confirmed",
        target: tip,
        upstream: tip,
      })
      expect(await git.networkCalls()).toHaveLength(calls.length)
    })

    it("keeps writing offline, reports an indeterminate flush and retains its attempt", async () => {
      // Given: a manual database with a pending commit and an unreachable remote.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const target = store(remote, cache)
      const db = await openDb(target)
      const upstream = (await target.readRevisions()).upstream
      const reconnect = await disconnect(remote)

      // When: commits complete offline and a flush is attempted.
      await insertTeams(db, "t1")
      const captured = (await target.readRevisions()).local ?? fail()
      const flushed = await target.flush()

      // Then: the flush is explicitly indeterminate and nothing is lost or confirmed.
      expect(flushed.status).toBe("indeterminate")
      if (flushed.status === "confirmed") fail()
      expect(flushed.target).toBe(captured)
      expect(flushed.publication.attempt).toMatchObject({
        candidate: captured,
        expectedUpstream: upstream,
      })
      const status = await target.readSyncStatus()
      expect(status.upstream).toBe(upstream)
      expect(status.inFlight?.candidate).toBe(captured)
      expect(status.lastError?.message).toMatch(/publication to main/)

      // When: another commit lands offline, the remote returns and the application flushes.
      await insertTeams(db, "t2")
      const tip = (await target.readRevisions()).local ?? fail()
      await reconnect()
      const retried = await target.flush()

      // Then: the retained attempt is published first, then the later commit; both confirmed.
      expect(retried).toEqual({ status: "confirmed", target: tip, upstream: tip })
      await expect(remote.head()).resolves.toBe(tip)
      await expect(remoteContains(remote, captured)).resolves.toBe(true)
      expect(await target.readSyncStatus()).toMatchObject({
        inFlight: null,
        lastError: null,
        pending: false,
      })
      expect(await publishedTeamIds(remote)).toEqual(["t1", "t2"])
    })
  })

  describe("flush boundaries", () => {
    it("confirms the tip captured at invocation and leaves a write made during the push pending", async () => {
      // Given: a manual database with one pending commit and pushes that can be held.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const git = await gitControl({ hold: { pattern: "*' push '*", script: HOLD } })
      const target = store(remote, cache, { gitBinary: git.binary })
      const db = await openDb(target)
      await insertTeams(db, "t1")
      const captured = (await target.readRevisions()).local ?? fail()

      // When: a flush is in flight and another transaction commits meanwhile.
      await git.arm("hold")
      const flushing = target.flush()
      await git.entered("hold")
      await insertTeams(db, "t2")
      const later = (await target.readRevisions()).local ?? fail()
      await git.release("hold")
      const flushed = await flushing

      // Then: the flush confirms exactly its captured tip; the later write is still pending.
      expect(flushed).toEqual({ status: "confirmed", target: captured, upstream: captured })
      await expect(remote.head()).resolves.toBe(captured)
      expect(await target.readSyncStatus()).toMatchObject({
        inFlight: null,
        local: later,
        pending: true,
        pendingCommits: 1,
        upstream: captured,
      })
      await expect(remoteContains(remote, later)).resolves.toBe(false)

      // Then: the next flush publishes it.
      await expect(target.flush()).resolves.toMatchObject({ status: "confirmed", target: later })
      await expect(remote.head()).resolves.toBe(later)
    })

    it("reports a rejected flush when the remote moved, retaining local commits and the attempt", async () => {
      // Given: pending local commits and a remote advanced independently.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const target = store(remote, cache)
      const db = await openDb(target)
      await insertTeams(db, "t1", "t2")
      const tip = (await target.readRevisions()).local ?? fail()
      const moved = await remote.commitFiles({ "docs/other.md": "other writer\n" }, "other")

      // When: the application flushes, twice.
      const first = await target.flush()
      const second = await target.flush()

      // Then: both are rejected without force; the remote and local work are untouched.
      for (const flushed of [first, second]) {
        expect(flushed).toMatchObject({
          publication: { reason: "remoteMoved", status: "rejected" },
          status: "rejected",
          target: tip,
        })
      }
      if (first.status === "confirmed" || second.status === "confirmed") fail()
      // The same durable attempt is kept as evidence, never replaced by a new candidate.
      expect(second.publication.attempt?.id).toBe(first.publication.attempt?.id)
      await expect(remote.head()).resolves.toBe(moved)
      const status = await target.readSyncStatus()
      expect(status.local).toBe(tip)
      expect(status.inFlight?.candidate).toBe(tip)
      expect(await teamIds(db)).toEqual(["t1", "t2"])
    })

    it("keeps the attempt when a confirmed push cannot be recorded, then confirms it on retry", async () => {
      // Given: a pending commit and a confirm transaction that fails locally.
      const remote = await bareRemote()
      const cache = await cacheDir()
      // The push's group publication fence (#32) is also an `update-ref
      // --stdin` lock; only the confirmation transaction fails here.
      const git = await gitControl({
        fail: {
          pattern: REF_TRANSACTION,
          script: `case " $* " in *gitdb.lock=fence*) ;; *) ${FAIL} ;; esac`,
        },
      })
      const target = store(remote, cache, { gitBinary: git.binary })
      const db = await openDb(target)
      await insertTeams(db, "t1")
      const before = await target.readRevisions()
      await git.arm("fail")

      // When: the push succeeds but its confirmation cannot be written.
      const flushed = await target.flush()

      // Then: the result says so; the remote has the candidate; no evidence was cleared.
      expect(flushed).toMatchObject({ status: "unrecorded", target: before.local })
      if (flushed.status === "confirmed") fail()
      await expect(remote.head()).resolves.toBe(before.local)
      const status = await target.readSyncStatus()
      expect(status.upstream).toBe(before.upstream)
      expect(status.inFlight?.id).toBe(flushed.publication.attempt?.id)

      // When: local storage recovers and the application flushes again.
      await git.release("fail")
      const pushes = (await git.pushes()).length
      const retried = await target.flush()

      // Then: the remote is verified to hold the candidate, which is confirmed
      // exactly once without being pushed again.
      expect(retried).toEqual({ status: "confirmed", target: before.local, upstream: before.local })
      expect(await git.pushes()).toHaveLength(pushes)
      await expect(remote.head()).resolves.toBe(before.local)
      expect(await target.readSyncStatus()).toMatchObject({ inFlight: null, pending: false })
    })
  })

  describe("automatic publication", () => {
    it("acknowledges local writes while a push is held, without holding the local ref", async () => {
      // Given: an automatic database whose pushes can be held.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const git = await gitControl({ hold: { pattern: "*' push '*", script: HOLD } })
      const { events, target } = automatic(remote, cache, { gitBinary: git.binary })
      const db = await openDb(target)
      await waitUntil(async () => !(await target.readSyncStatus()).pending)
      const opened = (await git.networkCalls()).length
      const initialPushes = (await git.pushes()).length

      // When: a write starts a background push that the remote does not answer.
      await git.arm("hold")
      await insertTeams(db, "t1")
      await git.entered("hold")
      const inFlight = (await target.readSyncStatus()).inFlight ?? fail()

      // Then: further transactions are acknowledged while that push is still held.
      await insertTeams(db, "t2", "t3")
      await db.transaction(async (tx) => {
        await tx.execute("INSERT INTO teams VALUES ('t4', 'Team t4')")
        await tx.execute("INSERT INTO teams VALUES ('t5', 'Team t5')")
      })
      const tip = (await target.readRevisions()).local ?? fail()
      expect(await teamIds(db)).toEqual(["t1", "t2", "t3", "t4", "t5"])
      // The only network operation since open is the held push; writes started none.
      expect(await git.networkCalls()).toHaveLength(opened + 1)
      expect(await target.readSyncStatus()).toMatchObject({
        inFlight: { candidate: inFlight.candidate },
        queuedCommits: 3,
      })

      // When: the remote answers.
      await git.release("hold")
      await waitUntil(async () => (await remote.head()) === tip)

      // Then: one more push published all later commits; nothing was lost.
      await waitUntil(async () => !(await target.readSyncStatus()).pending)
      expect(await git.pushes()).toHaveLength(initialPushes + 2)
      expect(await git.overlapped()).toBe(false)
      expect(await publishedTeamIds(remote)).toEqual(["t1", "t2", "t3", "t4", "t5"])
      expect(events.map((event) => event.publication.status)).toContain("confirmed")
    })

    it("resumes pending work and an unresolved attempt after reopening", async () => {
      // Given: a manual process left pending commits and an indeterminate attempt.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const first = store(remote, cache)
      const db = await openDb(first)
      await insertTeams(db, "t1")
      const reconnect = await disconnect(remote)
      await expect(first.flush()).resolves.toMatchObject({ status: "indeterminate" })
      await insertTeams(db, "t2")
      const tip = (await first.readRevisions()).local ?? fail()
      await reconnect()

      // When: the database is reopened with automatic publication and nothing is written.
      const { events, target } = automatic(remote, cache)
      const reopened = await GitDb.open({ store: target })

      // Then: the background loop publishes the retained attempt and the later commit.
      await waitUntil(async () => (await remote.head()) === tip)
      await waitUntil(async () => !(await target.readSyncStatus()).pending)
      const confirmed = events.filter((event) => event.publication.status === "confirmed")
      expect(
        confirmed.map(
          (event) => event.publication.status === "confirmed" && event.publication.resumed,
        ),
      ).toEqual([true, false])
      expect(await teamIds(reopened)).toEqual(["t1", "t2"])
      expect(await publishedTeamIds(remote)).toEqual(["t1", "t2"])
    })

    it("backs off transient failures with bounded delays and stops cleanly", async () => {
      // Given: an automatic database with short retry delays and an unreachable remote.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const git = await gitControl()
      const { events, target } = automatic(remote, cache, {
        gitBinary: git.binary,
        retry: { initialDelayMs: 40, maxDelayMs: 160 },
      })
      const db = await openDb(target)
      await waitUntil(async () => !(await target.readSyncStatus()).pending)
      const opened = (await git.networkCalls()).length
      const reconnect = await disconnect(remote)

      const failures = () => events.filter((event) => event.publication.status === "indeterminate")
      const before = events.length

      // When: a commit is made while the remote stays unreachable, and later the loop is stopped.
      const started = Date.now()
      await insertTeams(db, "t1")
      await waitUntil(async () => failures().length >= 5)
      const elapsed = Date.now() - started
      await target.stopSynchronization()
      const stopped = (await git.networkCalls()).length

      // Then: every cycle since the commit failed, pushed once, and scheduled a doubling, capped delay.
      const cycles = events.slice(before)
      expect(cycles.every((event) => event.publication.status === "indeterminate")).toBe(true)
      expect(cycles.slice(0, 5).map((event) => event.nextDelayMs)).toEqual([40, 80, 160, 160, 160])
      expect(cycles.map((event) => event.consecutiveFailures)).toEqual(
        cycles.map((_, index) => index + 1),
      )
      expect(elapsed).toBeGreaterThanOrEqual(40 + 80 + 160 + 160)
      expect(stopped - opened).toBe(cycles.length)
      await insertTeams(db, "t2")
      await delay(400)

      // Then: no further network operation runs, and pending work and the attempt remain.
      expect(await git.networkCalls()).toHaveLength(stopped)
      const status = await target.readSyncStatus()
      expect(status.pending).toBe(true)
      expect(status.inFlight).not.toBeNull()
      expect(status.queuedCommits).toBe(1)

      // Then: once the remote is back, an explicit flush still publishes everything.
      await reconnect()
      await expect(target.flush()).resolves.toMatchObject({ status: "confirmed" })
      expect(await publishedTeamIds(remote)).toEqual(["t1", "t2"])
    })

    it("waits for the cycle in flight on stop and starts no further cycle", async () => {
      // Given: an automatic database with a held background push.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const git = await gitControl({ hold: { pattern: "*' push '*", script: HOLD } })
      const { target } = automatic(remote, cache, { gitBinary: git.binary })
      const db = await openDb(target)
      await waitUntil(async () => !(await target.readSyncStatus()).pending)
      await git.arm("hold")
      await insertTeams(db, "t1")
      await git.entered("hold")
      await insertTeams(db, "t2")

      // When: synchronization is stopped while the push is held.
      let stopped = false
      const stopping = target.stopSynchronization().then(() => {
        stopped = true
      })
      await delay(200)
      expect(stopped).toBe(false)
      await git.release("hold")
      await stopping

      // Then: the held cycle finished, and the commit made during it stays pending.
      const pushes = (await git.pushes()).length
      await delay(300)
      expect(await git.pushes()).toHaveLength(pushes)
      expect(await target.readSyncStatus()).toMatchObject({
        inFlight: null,
        pendingCommits: 1,
      })
    })

    it("pauses after a rejected publication instead of retrying it", async () => {
      // Given: an automatic database and a remote advanced by another writer.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const git = await gitControl()
      const { events, target } = automatic(remote, cache, {
        gitBinary: git.binary,
        retry: { initialDelayMs: 20, maxDelayMs: 40 },
      })
      const db = await openDb(target)
      await waitUntil(async () => !(await target.readSyncStatus()).pending)
      const moved = await remote.commitFiles({ "docs/other.md": "other\n" }, "other writer")

      // When: commits are made.
      await insertTeams(db, "t1")
      await waitUntil(async () => events.some((event) => event.publication.status === "rejected"))
      const pushes = (await git.pushes()).length
      await insertTeams(db, "t2")
      await delay(300)

      // Then: the loop is blocked; later commits start no further push and nothing is forced.
      expect(events.at(-1)).toMatchObject({ blocked: true, nextDelayMs: null })
      expect(await git.pushes()).toHaveLength(pushes)
      await expect(remote.head()).resolves.toBe(moved)
      expect((await target.readSyncStatus()).pendingCommits).toBeGreaterThanOrEqual(2)
    })
  })

  describe("serialized cycles", () => {
    it("never overlaps a background cycle with explicit flush and sync calls on the same database", async () => {
      // Given: an automatic store with a held background push, and a second handle on the cache.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const git = await gitControl({ hold: { pattern: "*' push '*", script: HOLD } })
      const { target } = automatic(remote, cache, { gitBinary: git.binary })
      const db = await openDb(target)
      await waitUntil(async () => !(await target.readSyncStatus()).pending)
      const other = store(remote, cache, { gitBinary: git.binary })
      const initialPushes = (await git.pushes()).length
      await git.arm("hold")
      await insertTeams(db, "t1")
      await git.entered("hold")
      await insertTeams(db, "t2")
      const tip = (await target.readRevisions()).local ?? fail()

      // When: explicit flushes and a sync race the held background cycle.
      const racing = [target.flush(), other.flush(), target.sync()] as const
      await delay(200)
      // Then: none of them pushed while the background push is held.
      expect(await git.pushes()).toHaveLength(initialPushes + 1)
      await git.release("hold")
      const [flushed, otherFlushed, synced] = await Promise.all(racing)

      // Then: all succeed, network commands never overlapped, and the tip is published once.
      expect(flushed).toMatchObject({ status: "confirmed", target: tip })
      expect(otherFlushed).toMatchObject({ status: "confirmed", target: tip })
      // Whichever explicit call reaches the cycle lock first publishes the tip; a sync
      // that finds it already published reads the remote and reports it current.
      expect(synced).toMatchObject({ local: tip, upstream: tip })
      expect(["published", "upToDate"]).toContain(synced.status)
      expect(await git.overlapped()).toBe(false)
      await expect(remote.head()).resolves.toBe(tip)
      expect(await git.pushes()).toHaveLength(initialPushes + 2)
    })

    it("does not publish again for a queued flush whose captured tip another cycle confirmed", async () => {
      // Given: two handles on one cache; the first handle's pushes can be held, the
      // second handle's pushes always fail, and its upstream reads are observable.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const first = await gitControl({ hold: { pattern: "*' push '*", script: HOLD } })
      const target = store(remote, cache, { gitBinary: first.binary })
      const db = await openDb(target)
      await insertTeams(db, "t1")
      const captured = (await target.readRevisions()).local ?? fail()
      const second = await gitControl({
        fail: { pattern: "*' push '*", script: FAIL },
        upstream: { after: true, pattern: "*/upstream/main*", script: 'touch "$F.entered"' },
      })
      const other = store(remote, cache, { gitBinary: second.binary })
      await second.arm("fail")

      // When: the first flush is held in its push of the captured tip, the second
      // flush reads the same tip and the (still unpublished) upstream and queues.
      await first.arm("hold")
      const flushing = target.flush()
      await first.entered("hold")
      await second.arm("upstream")
      const queued = other.flush()
      await second.entered("upstream")
      await second.release("upstream")
      // Then a later local commit lands before the first push is released.
      await insertTeams(db, "t2")
      const later = (await target.readRevisions()).local ?? fail()
      await first.release("hold")
      const [flushed, otherFlushed] = await Promise.all([flushing, queued])

      // Then: both flushes confirm the captured tip; the queued one ran no push,
      // so the later commit is still pending and was never sent.
      expect(flushed).toEqual({ status: "confirmed", target: captured, upstream: captured })
      expect(otherFlushed).toEqual({ status: "confirmed", target: captured, upstream: captured })
      expect(await first.pushes()).toHaveLength(1)
      expect(await second.pushes()).toEqual([])
      await expect(remote.head()).resolves.toBe(captured)
      expect(await target.readSyncStatus()).toMatchObject({
        inFlight: null,
        lastError: null,
        local: later,
        pending: true,
        pendingCommits: 1,
        upstream: captured,
      })
    })

    it("serializes cycles of stores that reach the same cache through a symlink", async () => {
      // Given: a store with a held push, and a second store opened through a directory
      // symlink to the same physical cache, remote and branch.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const first = await gitControl({ hold: { pattern: "*' push '*", script: HOLD } })
      const target = store(remote, cache, { gitBinary: first.binary })
      const db = await openDb(target)
      await insertTeams(db, "t1")
      const tip = (await target.readRevisions()).local ?? fail()
      const alias = join(await scratch("alias"), "cache.git")
      await symlink(cache, alias, "dir")
      const second = await gitControl()
      const aliased = store(remote, alias, { gitBinary: second.binary })
      // A genuinely separate cache, remote and ref is not serialized with them.
      const separateRemote = await bareRemote()
      const separate = store(separateRemote, await cacheDir())
      const separateDb = await openDb(separate)
      await insertTeams(separateDb, "s1")

      // When: the aliased store flushes while the first push is held.
      await first.arm("hold")
      const flushing = target.flush()
      await first.entered("hold")
      const queued = aliased.flush()
      // Then: the separate store publishes meanwhile, but the aliased one runs no network operation.
      await expect(separate.flush()).resolves.toMatchObject({ status: "confirmed" })
      await delay(200)
      expect(await second.networkCalls()).toEqual([])
      await first.release("hold")
      const [flushed, aliasedFlushed] = await Promise.all([flushing, queued])

      // Then: one push published the tip; the aliased flush confirmed it without any network operation.
      expect(flushed).toEqual({ status: "confirmed", target: tip, upstream: tip })
      expect(aliasedFlushed).toEqual({ status: "confirmed", target: tip, upstream: tip })
      expect(await first.pushes()).toHaveLength(1)
      expect(await second.networkCalls()).toEqual([])
      await expect(remote.head()).resolves.toBe(tip)
      expect(await target.readSyncStatus()).toMatchObject({ inFlight: null, pending: false })
    })
  })

  describe("sync and remote adoption", () => {
    it("publishes pending work, reports an unchanged remote, and adopts an append-only advance", async () => {
      // Given: a manual database with a pending commit.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const git = await gitControl()
      const target = store(remote, cache, { gitBinary: git.binary })
      const db = await openDb(target)
      await insertTeams(db, "t1")
      const tip = (await target.readRevisions()).local ?? fail()

      // When/Then: sync publishes it with one push and no fetch.
      const calls = (await git.networkCalls()).length
      await expect(target.sync()).resolves.toEqual({
        local: tip,
        status: "published",
        upstream: tip,
      })
      expect((await git.networkCalls()).slice(calls)).toEqual([expect.stringContaining(" push ")])

      // When/Then: with nothing pending and an unchanged remote, sync changes nothing.
      await expect(target.sync()).resolves.toEqual({
        local: tip,
        status: "upToDate",
        upstream: tip,
      })
      // Its fetch leaves no detached Git maintenance running in the authoritative cache.
      const fetches = (await git.networkCalls()).filter((line) => ` ${line} `.includes(" fetch "))
      expect(fetches.length).toBeGreaterThanOrEqual(2)
      for (const fetch of fetches) {
        expect(fetch).toContain("--no-auto-maintenance")
      }

      // When: another writer advances the remote append-only and the clean database syncs.
      const advanced = await advanceRemote(remote, "t9")
      const synced = await target.sync()

      // Then: the advance is adopted into the local committed and confirmed upstream refs.
      expect(synced).toEqual({
        from: tip,
        reopenRequired: true,
        status: "adopted",
        to: advanced,
        upstream: advanced,
      })
      expect(await target.readSyncStatus()).toMatchObject({
        local: advanced,
        pending: false,
        upstream: advanced,
      })
      expect(await cacheGit(cache, ["for-each-ref", "refs/gitdb/local/*/fetch/*/*"])).toBe("")

      // Then: the already-open database keeps its state but refuses writes, and the
      // adopting store refuses to be reopened; nothing was committed.
      expect(await teamIds(db)).toEqual(["t1"])
      const write = db.table(TeamTable).insert({ id: "t2", name: "Stale" })
      await expect(write).rejects.toBeInstanceOf(NativeGitReopenRequiredError)
      await expect(write).rejects.toBeInstanceOf(NativeGitLocalRefConflictError)
      await expect(GitDb.open({ store: target })).rejects.toBeInstanceOf(
        NativeGitReopenRequiredError,
      )
      await expect(target.readRevisions()).resolves.toEqual({ local: advanced, upstream: advanced })

      // Then: a new store on the cache opens the adopted state offline and publishes on it.
      const reconnect = await disconnect(remote)
      const reopened = store(remote, cache)
      const next = await GitDb.open({ store: reopened })
      expect(await teamIds(next)).toEqual(["t1", "t9"])
      await insertTeams(next, "t2")
      await reconnect()
      await expect(reopened.flush()).resolves.toMatchObject({ status: "confirmed" })
      await expect(remoteContains(remote, advanced)).resolves.toBe(true)
      expect(await publishedTeamIds(remote)).toEqual(["t1", "t2", "t9"])
    })

    it("does not adopt a fetched advance when a local commit lands after the clean state was inspected", async () => {
      // Given: a clean database, a remote advanced by another writer, and fetches that pause after fetching.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const git = await gitControl({ hold: { after: true, pattern: "*' fetch '*", script: HOLD } })
      const target = store(remote, cache, { gitBinary: git.binary })
      const db = await openDb(target)
      await expect(target.flush()).resolves.toMatchObject({ status: "confirmed" })
      const clean = await target.readRevisions()
      const advanced = await advanceRemote(remote, "t9")

      // When: sync has fetched the newer revision and is paused before adopting it.
      await git.arm("hold")
      const syncing = target.sync()
      await git.entered("hold")

      // Then: the fetched revision is isolated in a staging ref; the confirmed upstream is unchanged.
      const staged = await cacheGit(cache, [
        "for-each-ref",
        "--format=%(objectname)",
        "refs/gitdb/local/*/fetch/*/*",
      ])
      expect(staged).toBe(advanced)
      await expect(target.readRevisions()).resolves.toEqual(clean)

      // When: a local commit lands, then sync resumes.
      await insertTeams(db, "t1")
      const local = (await target.readRevisions()).local ?? fail()
      await git.release("hold")
      const synced = await syncing

      // Then: nothing was adopted; the new local commit and the remote are both preserved.
      expect(synced).toEqual({
        local,
        reason: "remoteAdvanced",
        remote: advanced,
        status: "conflict",
        upstream: clean.upstream,
      })
      const status = await target.readSyncStatus()
      expect(status).toMatchObject({
        inFlight: null,
        lastError: null,
        local,
        pendingCommits: 1,
        upstream: clean.upstream,
      })
      await expect(remote.head()).resolves.toBe(advanced)
      expect(await cacheGit(cache, ["for-each-ref", "refs/gitdb/local/*/fetch/*/*"])).toBe("")
      // The open database was not retired: it keeps committing on its own state.
      await insertTeams(db, "t2")
      expect(await teamIds(db)).toEqual(["t1", "t2"])
    })

    it("reports a rewritten or deleted remote branch without changing local state", async () => {
      // Given: a clean, published database.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const target = store(remote, cache)
      const db = await openDb(target)
      await insertTeams(db, "t1")
      await expect(target.flush()).resolves.toMatchObject({ status: "confirmed" })
      const clean = await target.readRevisions()

      // When: the remote history is rewritten to an unrelated commit.
      const tree = await remoteGit(remote, ["mktree"])
      const rewritten = await remoteGit(remote, ["commit-tree", tree, "-m", "rewritten"])
      await remoteGit(remote, ["update-ref", "refs/heads/main", rewritten])

      // Then: sync reports it and changes nothing.
      await expect(target.sync()).resolves.toEqual({
        local: clean.local,
        reason: "remoteRewritten",
        remote: rewritten,
        status: "conflict",
        upstream: clean.upstream,
      })
      await expect(target.readRevisions()).resolves.toEqual(clean)

      // When/Then: the remote branch is deleted; sync reports it and changes nothing.
      await remoteGit(remote, ["update-ref", "-d", "refs/heads/main"])
      await expect(target.sync()).resolves.toEqual({
        local: clean.local,
        reason: "remoteBranchMissing",
        remote: null,
        status: "conflict",
        upstream: clean.upstream,
      })
      await expect(target.readRevisions()).resolves.toEqual(clean)
      expect(await teamIds(db)).toEqual(["t1"])
    })

    it.each([
      {
        corrupt: async (remote: BareGitHubRemote) =>
          await remote.commitFiles({ "gitdb/v1/manifest.json": "{ not json" }, "bad manifest"),
        name: "a malformed manifest",
      },
      {
        corrupt: async (remote: BareGitHubRemote) =>
          await removeRemoteFile(remote, "gitdb/v1/manifest.json"),
        name: "a deleted manifest",
      },
      {
        corrupt: async (remote: BareGitHubRemote) => await removeRemoteFile(remote, "gitdb/v1"),
        name: "every database file deleted",
      },
      {
        corrupt: async (remote: BareGitHubRemote) =>
          await remote.commitFiles(await advancedManifest(remote), "missing segment"),
        name: "a manifest listing a missing journal segment past its snapshot",
      },
      {
        corrupt: async (remote: BareGitHubRemote) =>
          await remote.commitFiles(
            await advancedManifest(remote, "{ not a mutation"),
            "malformed segment",
          ),
        name: "a malformed journal segment past its snapshot",
      },
    ])("does not adopt an append-only advance with $name", async ({ corrupt }) => {
      // Given: a clean, published database.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const target = store(remote, cache)
      const db = await openDb(target)
      await insertTeams(db, "t1")
      await expect(target.flush()).resolves.toMatchObject({ status: "confirmed" })
      const clean = await target.readRevisions()
      const refs = await cacheGit(cache, ["for-each-ref", "refs/gitdb/"])

      // When: ordinary Git appends a descendant that is not a usable GitDB revision, and the database syncs.
      const invalid = await corrupt(remote)
      const databases = Object.keys(alasql.databases)
      const synced = await target.sync()

      // Then: the fetched data is reported invalid; no ref changed and the store is not retired.
      expect(synced).toMatchObject({
        local: clean.local,
        remote: invalid,
        status: "invalidRemote",
        upstream: clean.upstream,
      })
      if (synced.status !== "invalidRemote") fail()
      expect(synced.error).toBeInstanceOf(NativeGitRemoteStateInvalidError)
      expect(synced.error.message).toContain(invalid)
      expect(Object.keys(alasql.databases)).toEqual(databases)
      await expect(target.readRevisions()).resolves.toEqual(clean)
      expect(await cacheGit(cache, ["for-each-ref", "refs/gitdb/"])).toBe(refs)
      await insertTeams(db, "t2")
      expect(await teamIds(db)).toEqual(["t1", "t2"])

      // Then: a fresh store reopens the healthy local database offline.
      await disconnect(remote)
      const reopened = await GitDb.open({ store: store(remote, cache) })
      expect(await teamIds(reopened)).toEqual(["t1", "t2"])
    })

    it("adopts an advance whose visible snapshot is stale by replaying its journal", async () => {
      // Given: a clean, published database and a remote writer that snapshots rarely.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const target = store(remote, cache)
      await insertTeams(await openDb(target), "t1")
      await expect(target.flush()).resolves.toMatchObject({ status: "confirmed" })
      const writer = new NativeGitPlaintextStore({
        cacheDir: await cacheDir(),
        publication: "sync",
        remote: remote.url,
      })
      const writerDb = await GitDb.open({
        snapshotPolicy: { mode: "interval", mutations: 100 },
        store: writer,
      })
      await insertTeams(writerDb, "t8", "t9")
      const advanced = await remote.head()

      // When/Then: sync adopts it, and a fresh store reopens it offline with every row.
      const databases = Object.keys(alasql.databases)
      await expect(target.sync()).resolves.toMatchObject({ status: "adopted", to: advanced })
      expect(Object.keys(alasql.databases)).toEqual(databases)
      await disconnect(remote)
      const reopened = await GitDb.open({ store: store(remote, cache) })
      expect(await teamIds(reopened)).toEqual(["t1", "t8", "t9"])
    })

    it("returns fetchFailed when the remote cannot be read", async () => {
      const remote = await bareRemote()
      const cache = await cacheDir()
      const target = store(remote, cache)
      await openDb(target)
      await target.flush()
      const clean = await target.readRevisions()
      await disconnect(remote)
      await expect(target.sync()).resolves.toMatchObject({ status: "fetchFailed" })
      await expect(target.readRevisions()).resolves.toEqual(clean)
    })
  })

  describe("application-level equivalence", () => {
    it.each([
      { name: "manual with flush", policy: { mode: "interval", mutations: 3 } as SnapshotPolicy },
      { name: "automatic", policy: { mode: "everyMutation" } as SnapshotPolicy },
    ])("publishes the backend-switching scenario with the same final state ($name)", async ({
      name,
      policy,
    }) => {
      // Given: a shared ref with unrelated files and one persistent local-first cache.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const mode = name === "automatic" ? "automatic" : "manual"
      const open = () =>
        store(remote, cache, {
          synchronization: mode === "automatic" ? { delayMs: 0, mode } : { mode },
        })

      // When: the full CRUD, upsert, transaction and rollback scenario runs and reopens.
      const result = await runBackendSwitch({
        gitdb: { defineTable, GitDb },
        openStore: open,
        snapshotPolicy: policy,
      })
      expect(result.finalState).toEqual(EXPECTED_FINAL)
      const final = open()
      await GitDb.open({ store: final })
      if (mode === "automatic") {
        await waitUntil(async () => !(await final.readSyncStatus()).pending)
      } else {
        await expect(final.flush()).resolves.toMatchObject({ status: "confirmed" })
      }

      // Then: the remote holds the whole local history and a Phase 1 reader sees the final state.
      const { local } = await final.readRevisions()
      await expect(remote.head()).resolves.toBe(local)
      const reader = new NativeGitPlaintextStore({
        cacheDir: await cacheDir(),
        publication: "sync",
        remote: remote.url,
      })
      const published = await GitDb.open({ store: reader })
      expect([...(await published.table(TeamTable).select())].sort(byId)).toEqual(
        EXPECTED_FINAL.teams,
      )
      expect([...(await published.table(PersonTable).select())].sort(byId)).toEqual(
        EXPECTED_FINAL.people,
      )
      await expect(remote.fileAt("gitdb/NOTICE")).resolves.toBe(UNRELATED_FILES["gitdb/NOTICE"])
    })
  })

  describe("configuration", () => {
    it("rejects synchronization options outside local-first and invalid retry bounds", async () => {
      const remote = await bareRemote()
      const cache = await cacheDir()
      expect(
        () =>
          new NativeGitPlaintextStore({
            cacheDir: cache,
            remote: remote.url,
            synchronization: { mode: "manual" },
          }),
      ).toThrow(ConfigError)
      const phase1 = new NativeGitPlaintextStore({ cacheDir: cache, remote: remote.url })
      await expect(phase1.flush()).rejects.toBeInstanceOf(ConfigError)
      await expect(phase1.sync()).rejects.toBeInstanceOf(ConfigError)
      for (const retry of [{ initialDelayMs: 0 }, { initialDelayMs: 100, maxDelayMs: 50 }]) {
        expect(() =>
          store(remote, cache, { synchronization: { mode: "automatic", retry } }),
        ).toThrow(ConfigError)
      }
      expect(() =>
        store(remote, cache, {
          synchronization: {
            mode: "sometimes",
          } as unknown as NativeGitSynchronizationPolicy,
        }),
      ).toThrow(ConfigError)
    })
  })
})

/**
 * Files for an append-only commit whose manifest lists one more journal segment
 * than the remote head, without a matching visible snapshot. The segment is
 * absent unless `segment` gives its content.
 */
async function advancedManifest(
  remote: BareGitHubRemote,
  segment?: string,
): Promise<Record<string, string>> {
  const manifest = JSON.parse((await remote.fileAt("gitdb/v1/manifest.json")) ?? fail()) as {
    logSegments: string[]
    sequence: number
  }
  const sequence = manifest.sequence + 1
  const id = sequence.toString().padStart(20, "0")
  const files: Record<string, string> = {
    "gitdb/v1/manifest.json": JSON.stringify(
      { ...manifest, logSegments: [...manifest.logSegments, id], sequence },
      null,
      2,
    ),
  }
  if (segment !== undefined) {
    files[`gitdb/v1/log/${id}.json`] = segment
  }
  return files
}

async function waitForFile(path: string, timeoutMs = 30_000): Promise<void> {
  await waitUntil(async () => await exists(path), timeoutMs)
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function waitUntil(condition: () => Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition")
    await delay(20)
  }
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

function byId(a: { readonly id: string }, b: { readonly id: string }): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function fail(): never {
  throw new Error("expected value to be present")
}
