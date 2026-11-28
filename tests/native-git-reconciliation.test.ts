import { type ChildProcess, spawn } from "node:child_process"
import { chmod, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import {
  defineTable,
  GitDb,
  NativeGitPlaintextStore,
  type NativeGitPlaintextStoreConfig,
  NativeGitRefConflictError,
  type NativeGitSyncCycleEvent,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"

const SUPPORT = fileURLToPath(new URL("./support/", import.meta.url))

const TeamTable = defineTable({
  columns: { id: "STRING", name: "STRING" },
  name: "teams",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string() }),
})

const NETWORK_COMMANDS = ["fetch", "push", "ls-remote", "clone"]
/**
 * Runs after a push has finished on the remote: kills the Node process that
 * ran it before it can read the acknowledgement or record the confirmation.
 */
const KILL_AFTER_PUSH = 'kill -9 "$PPID"; exit 128'

type Fault = { readonly after?: boolean; readonly pattern: string; readonly script: string }

/**
 * Remote divergence and uncertain-synchronization reconciliation (#19), on
 * temporary bare remotes. Lost acknowledgements are real: a child process
 * pushes, and the Git wrapper kills it once the remote has applied the push.
 */
describe("NativeGitPlaintextStore local-first reconciliation", { timeout: 120_000 }, () => {
  const cleanup: (() => Promise<void>)[] = []
  const releases: (() => Promise<void>)[] = []
  const stores: NativeGitPlaintextStore[] = []

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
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
    const root = await mkdtemp(join(tmpdir(), `gitdb-reconcile-${label}-`))
    cleanup.push(() => rm(root, { force: true, recursive: true }))
    return root
  }

  async function bareRemote(): Promise<BareGitHubRemote> {
    const remote = await BareGitHubRemote.create()
    cleanup.push(() => remote.dispose())
    await remoteGit(remote, ["config", "receive.autogc", "false"])
    await remoteGit(remote, ["config", "maintenance.auto", "false"])
    await remote.commitFiles({ "docs/notes.md": "# Shared notes\n" }, "unrelated content")
    return remote
  }

  async function cacheDir(): Promise<string> {
    return join(await scratch("cache"), "cache.git")
  }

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

  /** Team ids published on `branch`, read by a Phase 1 sync store on a fresh cache. */
  async function publishedTeamIds(
    remote: BareGitHubRemote,
    branch = "main",
  ): Promise<readonly string[]> {
    const reader = new NativeGitPlaintextStore({
      branch,
      cacheDir: await cacheDir(),
      publication: "sync",
      remote: remote.url,
    })
    return await teamIds(await GitDb.open({ store: reader }))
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

  async function remoteGit(remote: BareGitHubRemote, args: readonly string[]): Promise<string> {
    return (await runGit(["--git-dir", remote.gitDir, ...args])).stdout.toString("utf8").trim()
  }

  async function cacheGit(cache: string, args: readonly string[]): Promise<string> {
    return (await runGit(["--git-dir", cache, ...args])).stdout.toString("utf8").trim()
  }

  async function remoteRef(remote: BareGitHubRemote, branch: string): Promise<string | null> {
    const result = await runGitAllowFailure([
      "--git-dir",
      remote.gitDir,
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ])
    return result.exitCode === 0 ? result.stdout.toString("utf8").trim() : null
  }

  async function remoteContains(remote: BareGitHubRemote, commit: string): Promise<boolean> {
    const result = await runGitAllowFailure([
      "--git-dir",
      remote.gitDir,
      "merge-base",
      "--is-ancestor",
      commit,
      "refs/heads/main",
    ])
    return result.exitCode === 0
  }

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

  /** A git wrapper that logs every invocation and runs armed faults for matching commands. */
  async function gitControl(faults: Readonly<Record<string, Fault>> = {}): Promise<{
    readonly binary: string
    arm(fault: string): Promise<void>
    disarm(fault: string): Promise<void>
    networkCalls(): Promise<readonly string[]>
    pushes(): Promise<readonly string[]>
    fetches(): Promise<readonly string[]>
  }> {
    const root = await scratch("git-wrap")
    const log = join(root, "calls.log")
    await writeFile(log, "")
    const realGit = `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
    const binary = join(root, "git")
    const run = (after: boolean) =>
      Object.entries(faults)
        .filter(([, fault]) => (fault.after ?? false) === after)
        .map(
          ([name, fault]) =>
            `if [ -e '${join(root, name)}' ]; then case " $* " in ${fault.pattern}) ${fault.script} ;; esac; fi`,
        )
    await writeFile(
      binary,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> '${log}'`,
        ...run(false),
        `'${realGit}' "$@"`,
        "status=$?",
        ...run(true),
        'exit "$status"',
        "",
      ].join("\n"),
    )
    await chmod(binary, 0o755)
    const calls = async () =>
      (await readFile(log, "utf8")).split("\n").filter((line) => line !== "")
    const matching = async (commands: readonly string[]) =>
      (await calls()).filter((line) =>
        commands.some((command) => ` ${line} `.includes(` ${command} `)),
      )
    return {
      arm: async (fault) => await writeFile(join(root, fault), ""),
      binary,
      disarm: async (fault) => await rm(join(root, fault), { force: true }),
      fetches: async () => await matching(["fetch"]),
      networkCalls: async () => await matching(NETWORK_COMMANDS),
      pushes: async () => await matching(["push"]),
    }
  }

  /**
   * Runs a child process that commits team `id` and flushes it, with a Git
   * wrapper that kills the child as soon as its push has landed. Resolves with
   * the acknowledged local tip once the child is dead.
   */
  async function publishAndLoseAcknowledgement(
    remote: BareGitHubRemote,
    cache: string,
    id: string,
    options: { readonly bootstrap?: "remote" | "initialize"; readonly branch?: string } = {},
  ): Promise<string> {
    const git = await gitControl({
      lostAck: { after: true, pattern: "*' push '*", script: KILL_AFTER_PUSH },
    })
    await git.arm("lostAck")
    const child = spawn(
      process.execPath,
      [
        "--no-warnings",
        "--experimental-transform-types",
        "--import",
        join(SUPPORT, "ts-register.mjs"),
        join(SUPPORT, "local-first-publisher.ts"),
        cache,
        remote.url,
        git.binary,
        id,
        options.bootstrap ?? "remote",
        options.branch ?? "main",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    )
    const output = await collect(child)
    cleanup.push(async () => {
      child.kill("SIGKILL")
      await output.exited
    })
    await output.exited
    const ack = /^ACK ([0-9a-f]+)$/m.exec(output.stdout())
    if (ack?.[1] === undefined || child.signalCode !== "SIGKILL") {
      throw new Error(`publisher did not die after its push: ${output.stdout()} ${output.stderr()}`)
    }
    // The flush never reported back: the process died with the push applied.
    expect(output.stdout()).not.toContain("FLUSHED")
    expect(await git.pushes()).toHaveLength(1)
    return ack[1]
  }

  /** A clean, published database whose schema exists upstream. Returns its revisions. */
  async function published(remote: BareGitHubRemote, cache: string): Promise<string> {
    const target = store(remote, cache)
    await openDb(target)
    await expect(target.flush()).resolves.toMatchObject({ status: "confirmed" })
    return (await target.readRevisions()).upstream ?? fail()
  }

  describe("lost push acknowledgement after restart", () => {
    it("confirms the candidate at the remote tip without pushing it or applying it again", async () => {
      // Given: a process whose push landed but which died before it was acknowledged.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const base = await published(remote, cache)
      const candidate = await publishAndLoseAcknowledgement(remote, cache, "t1")
      await expect(remote.head()).resolves.toBe(candidate)
      const remoteCommits = await remoteGit(remote, ["rev-list", "--count", "refs/heads/main"])
      const git = await gitControl()
      const target = store(remote, cache, { gitBinary: git.binary })
      const before = await target.readSyncStatus()
      expect(before).toMatchObject({
        inFlight: { candidate, expectedUpstream: base },
        local: candidate,
        upstream: base,
      })

      // When: a restarted process reopens the database and flushes.
      const db = await GitDb.open({ store: target })
      expect(await teamIds(db)).toEqual(["t1"])
      const flushed = await target.flush()

      // Then: the candidate is confirmed by identity at the remote tip; nothing was pushed.
      expect(flushed).toEqual({ status: "confirmed", target: candidate, upstream: candidate })
      expect(await git.pushes()).toEqual([])
      expect(await git.fetches()).toHaveLength(1)
      expect(await target.readSyncStatus()).toMatchObject({
        inFlight: null,
        lastError: null,
        local: candidate,
        pending: false,
        upstream: candidate,
      })
      // No new commit and no replayed mutation reached the remote.
      await expect(remote.head()).resolves.toBe(candidate)
      expect(await remoteGit(remote, ["rev-list", "--count", "refs/heads/main"])).toBe(
        remoteCommits,
      )
      expect(await publishedTeamIds(remote)).toEqual(["t1"])

      // Then: a later commit publishes normally with one push.
      await insertTeams(db, "t2")
      await expect(target.flush()).resolves.toMatchObject({ status: "confirmed" })
      expect(await git.pushes()).toHaveLength(1)
      expect(await publishedTeamIds(remote)).toEqual(["t1", "t2"])
    })

    it("settles the candidate by ancestry, keeps a newer local commit and reports divergent tips", async () => {
      // Given: a push that landed and lost its acknowledgement ...
      const remote = await bareRemote()
      const cache = await cacheDir()
      await published(remote, cache)
      const candidate = await publishAndLoseAcknowledgement(remote, cache, "t1")
      // ... a newer local commit made offline by the next process ...
      const offline = await disconnect(remote)
      const writer = store(remote, cache)
      await insertTeams(await GitDb.open({ store: writer }), "t2")
      const local = (await writer.readRevisions()).local ?? fail()
      await offline()
      // ... and a separate upstream advance built on the pushed candidate.
      const advanced = await advanceRemote(remote, "r1")
      await expect(remoteContains(remote, candidate)).resolves.toBe(true)

      // When: a restarted process flushes.
      const git = await gitControl()
      const target = store(remote, cache, { gitBinary: git.binary })
      const db = await GitDb.open({ store: target })
      const flushed = await target.flush()

      // Then: the original candidate is confirmed by ancestry and only it is settled;
      // the divergent tips are reported and nothing was pushed.
      const divergence = {
        local,
        reason: "remoteAdvanced",
        remote: advanced,
        upstream: candidate,
      }
      expect(flushed).toMatchObject({
        publication: { attempt: null, divergence, settled: { candidate }, status: "diverged" },
        status: "diverged",
        target: local,
        upstream: candidate,
      })
      if (flushed.status === "confirmed") fail()
      expect(flushed.publication.error).toBeInstanceOf(NativeGitRefConflictError)
      expect(await git.pushes()).toEqual([])
      const status = await target.readSyncStatus()
      expect(status).toMatchObject({
        inFlight: null,
        local,
        pending: true,
        pendingCommits: 1,
        upstream: candidate,
      })
      expect(status.lastError?.conflict).toEqual(divergence)

      // Then: sync reports the same divergence explicitly, and still pushes nothing.
      await expect(target.sync()).resolves.toMatchObject({
        ...divergence,
        publication: { divergence, status: "rejected" },
        status: "conflict",
      })
      expect(await git.pushes()).toEqual([])

      // Then: both histories are intact, locally and on the remote.
      expect(await teamIds(db)).toEqual(["t1", "t2"])
      await expect(remote.head()).resolves.toBe(advanced)
      await expect(remoteContains(remote, local)).resolves.toBe(false)
      expect(await publishedTeamIds(remote)).toEqual(["r1", "t1"])

      // Then: after another restart, background publication verifies, reports and pauses.
      const automaticGit = await gitControl()
      const events: NativeGitSyncCycleEvent[] = []
      const resumed = store(remote, cache, {
        gitBinary: automaticGit.binary,
        synchronization: { delayMs: 0, mode: "automatic", onCycle: (event) => events.push(event) },
      })
      await GitDb.open({ store: resumed })
      await waitUntil(async () => events.length > 0)
      expect(events[0]).toMatchObject({
        blocked: true,
        nextDelayMs: null,
        publication: { divergence: { reason: "remoteAdvanced" }, status: "rejected" },
      })
      expect(await automaticGit.pushes()).toEqual([])
      await expect(remote.head()).resolves.toBe(advanced)
      await expect(resumed.readRevisions()).resolves.toEqual({ local, upstream: candidate })
    })

    it("adopts a remote advance past the candidate when no newer local commit is pending", async () => {
      // Given: a lost acknowledgement, then another writer appended to the pushed candidate.
      const remote = await bareRemote()
      const cache = await cacheDir()
      await published(remote, cache)
      const candidate = await publishAndLoseAcknowledgement(remote, cache, "t1")
      const advanced = await advanceRemote(remote, "r1")

      // When: a restarted process syncs.
      const git = await gitControl()
      const target = store(remote, cache, { gitBinary: git.binary })
      await GitDb.open({ store: target })
      const synced = await target.sync()

      // Then: the candidate is settled by ancestry and the clean database adopts the
      // validated advance through the guarded adoption; nothing was pushed.
      expect(synced).toEqual({
        from: candidate,
        reopenRequired: true,
        status: "adopted",
        to: advanced,
        upstream: advanced,
      })
      expect(await git.pushes()).toEqual([])
      expect(await target.readSyncStatus()).toMatchObject({
        inFlight: null,
        lastError: null,
        local: advanced,
        pending: false,
        upstream: advanced,
      })
      const reopened = await GitDb.open({ store: store(remote, cache) })
      expect(await teamIds(reopened)).toEqual(["r1", "t1"])
    })

    it("retains the attempt and reports an indeterminate outcome while the remote cannot be verified", async () => {
      // Given: a lost acknowledgement and a remote that is unreachable after restart.
      const remote = await bareRemote()
      const cache = await cacheDir()
      await published(remote, cache)
      const candidate = await publishAndLoseAcknowledgement(remote, cache, "t1")
      const attempt = (await store(remote, cache).readSyncStatus()).inFlight ?? fail()
      const reconnect = await disconnect(remote)

      // When: the restarted process works offline and flushes.
      const git = await gitControl()
      const target = store(remote, cache, { gitBinary: git.binary })
      const db = await GitDb.open({ store: target })
      await insertTeams(db, "t2")
      const local = (await target.readRevisions()).local ?? fail()
      const flushed = await target.flush()

      // Then: the outcome is indeterminate; the original attempt is kept unchanged, nothing pushed.
      expect(flushed).toMatchObject({ publication: { attempt }, status: "indeterminate" })
      expect(await git.pushes()).toEqual([])
      expect(await target.readSyncStatus()).toMatchObject({
        inFlight: attempt,
        local,
        queuedCommits: 1,
      })
      expect(await teamIds(db)).toEqual(["t1", "t2"])

      // When: the remote is reachable again.
      await reconnect()
      const retried = await target.flush()

      // Then: the candidate is confirmed without a push and only the later commit is pushed.
      expect(retried).toEqual({ status: "confirmed", target: local, upstream: local })
      expect(await git.pushes()).toHaveLength(1)
      await expect(remoteContains(remote, candidate)).resolves.toBe(true)
      expect(await publishedTeamIds(remote)).toEqual(["t1", "t2"])
    })

    it("retries a new-ref attempt that did not land only as create-if-absent", async () => {
      // Given: a new local database for a branch that does not exist remotely, whose
      // first push did not reach the remote.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const target = store(remote, cache, { bootstrap: "initialize", branch: "fresh" })
      const db = await openDb(target)
      await insertTeams(db, "t1")
      const local = (await target.readRevisions()).local ?? fail()
      const reconnect = await disconnect(remote)
      await expect(target.flush()).resolves.toMatchObject({
        publication: { attempt: { candidate: local, expectedUpstream: null } },
        status: "indeterminate",
      })
      await reconnect()

      // When: a restarted process flushes while the branch is still absent.
      const git = await gitControl()
      const restarted = store(remote, cache, { branch: "fresh", gitBinary: git.binary })
      await GitDb.open({ store: restarted })
      const flushed = await restarted.flush()

      // Then: the absence is verified first and the branch is created by a create-only push.
      expect(flushed).toEqual({ status: "confirmed", target: local, upstream: local })
      expect(await git.fetches()).toHaveLength(1)
      const pushes = await git.pushes()
      expect(pushes).toHaveLength(1)
      expect(pushes[0]).toContain("--force-with-lease=refs/heads/fresh: ")
      await expect(remoteRef(remote, "fresh")).resolves.toBe(local)
    })
  })

  describe("remote divergence", () => {
    it("reports an independent remote advance and preserves both histories without forcing", async () => {
      // Given: pending local commits and a remote advanced by another writer.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const git = await gitControl()
      const target = store(remote, cache, { gitBinary: git.binary })
      const db = await openDb(target)
      const upstream = (await target.readRevisions()).upstream ?? fail()
      await insertTeams(db, "t1", "t2")
      const local = (await target.readRevisions()).local ?? fail()
      const advanced = await advanceRemote(remote, "r1")
      const pushesBefore = (await git.pushes()).length

      // When: the application syncs, twice.
      const first = await target.sync()
      const second = await target.sync()

      // Then: both report the divergence with both tips; only the first sent a leased
      // push (rejected, nothing overwritten), the second verified without pushing.
      for (const synced of [first, second]) {
        expect(synced).toMatchObject({
          local,
          publication: { reason: "remoteMoved", status: "rejected" },
          reason: "remoteAdvanced",
          remote: advanced,
          status: "conflict",
          upstream,
        })
      }
      expect((await git.pushes()).slice(pushesBefore)).toHaveLength(1)
      expect((await git.pushes()).at(-1)).toContain(
        `--force-with-lease=refs/heads/main:${upstream}`,
      )
      await expect(remote.head()).resolves.toBe(advanced)
      await expect(remoteContains(remote, local)).resolves.toBe(false)
      expect(await publishedTeamIds(remote)).toEqual(["r1"])
      expect(await teamIds(db)).toEqual(["t1", "t2"])
      const status = await target.readSyncStatus()
      expect(status).toMatchObject({ inFlight: { candidate: local }, local, upstream })
      expect(status.lastError?.conflict).toMatchObject({ reason: "remoteAdvanced" })

      // Then: writes and queries keep working offline on the local history.
      await disconnect(remote)
      await insertTeams(db, "t3")
      expect(await teamIds(db)).toEqual(["t1", "t2", "t3"])
    })

    it("surfaces deletion and rewrite of the remote ref while local work is pending", async () => {
      // Given: a published database with a pending local commit.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const git = await gitControl()
      const target = store(remote, cache, { gitBinary: git.binary })
      const db = await openDb(target)
      await expect(target.flush()).resolves.toMatchObject({ status: "confirmed" })
      const upstream = (await target.readRevisions()).upstream ?? fail()
      await insertTeams(db, "t1")
      const local = (await target.readRevisions()).local ?? fail()

      // When: the remote branch is deleted, and the application syncs.
      await remoteGit(remote, ["update-ref", "-d", "refs/heads/main"])
      const deleted = await target.sync()

      // Then: the deletion is reported, the ref is not recreated and local work is kept.
      expect(deleted).toMatchObject({
        local,
        reason: "remoteBranchMissing",
        remote: null,
        status: "conflict",
        upstream,
      })
      await expect(remoteRef(remote, "main")).resolves.toBeNull()

      // When: the branch reappears with rewritten history, and the application syncs again.
      const tree = await remoteGit(remote, ["mktree"])
      const rewritten = await remoteGit(remote, ["commit-tree", tree, "-m", "rewritten"])
      await remoteGit(remote, ["update-ref", "refs/heads/main", rewritten])
      const pushes = (await git.pushes()).length
      const synced = await target.sync()

      // Then: the rewrite is reported without a push, reset or overwrite.
      expect(synced).toMatchObject({
        local,
        reason: "remoteRewritten",
        remote: rewritten,
        status: "conflict",
        upstream,
      })
      expect(await git.pushes()).toHaveLength(pushes)
      await expect(remote.head()).resolves.toBe(rewritten)
      expect(await target.readSyncStatus()).toMatchObject({
        inFlight: { candidate: local, expectedUpstream: upstream },
        local,
        upstream,
      })
      expect(await teamIds(db)).toEqual(["t1"])
    })

    it("races creation of the same new remote ref without overwriting the winner", async () => {
      // Given: two independent caches that each start the same new branch locally.
      const remote = await bareRemote()
      const caches = [await cacheDir(), await cacheDir()]
      const targets = caches.map((cache) =>
        store(remote, cache, { bootstrap: "initialize", branch: "fresh" }),
      )
      const dbs = await Promise.all(targets.map(async (target) => await openDb(target)))
      await insertTeams(dbs[0] ?? fail(), "a1")
      await insertTeams(dbs[1] ?? fail(), "b1")

      // When: both publish at once.
      const results = await Promise.all(targets.map(async (target) => await target.flush()))

      // Then: exactly one creates the branch; the other is told the ref was created
      // first and keeps its own history; the winner's state is never overwritten.
      const winner = results.findIndex((result) => result.status === "confirmed")
      expect(winner).not.toBe(-1)
      const loser = 1 - winner
      const winnerTip = (await targets[winner]?.readRevisions())?.local ?? fail()
      const loserTip = (await targets[loser]?.readRevisions())?.local ?? fail()
      expect(results[loser]).toMatchObject({
        publication: {
          divergence: {
            local: loserTip,
            reason: "remoteCreated",
            remote: winnerTip,
            upstream: null,
          },
          reason: "remoteMoved",
          status: "rejected",
        },
        status: "rejected",
      })
      await expect(remoteRef(remote, "fresh")).resolves.toBe(winnerTip)
      const loserTarget = targets[loser] ?? fail()
      await expect(loserTarget.sync()).resolves.toMatchObject({
        reason: "remoteCreated",
        status: "conflict",
      })
      await expect(remoteRef(remote, "fresh")).resolves.toBe(winnerTip)
      expect(await publishedTeamIds(remote, "fresh")).toEqual([winner === 0 ? "a1" : "b1"])
      expect(await teamIds(dbs[loser] ?? fail())).toEqual([loser === 0 ? "a1" : "b1"])
    })
  })

  describe("incomplete evidence and durable conflict status", () => {
    /** A fetch that fails before it reaches the remote, while armed; pushes are unaffected. */
    const FETCH_UNAVAILABLE: Fault = {
      pattern: "*' fetch '*",
      script:
        "echo 'fatal: unable to access https://user:secret@example.invalid/repo.git' >&2; exit 128",
    }

    it("keeps a stale-lease rejection indeterminate until the remote can be verified", async () => {
      // Given: automatic publication of pending local commits, and a remote advanced
      // independently by another writer.
      const remote = await bareRemote()
      const cache = await cacheDir()
      await published(remote, cache)
      const git = await gitControl({ fetchDown: FETCH_UNAVAILABLE })
      const events: NativeGitSyncCycleEvent[] = []
      const target = store(remote, cache, {
        gitBinary: git.binary,
        synchronization: {
          delayMs: 0,
          mode: "automatic",
          onCycle: (event) => events.push(event),
          retry: { initialDelayMs: 600_000 },
        },
      })
      const db = await GitDb.open({ store: target })
      const upstream = (await target.readRevisions()).upstream ?? fail()
      const advanced = await advanceRemote(remote, "r1")
      await git.arm("fetchDown")

      // When: a local commit is published; the real leased push is rejected as stale,
      // and only the verification fetch after the rejection fails.
      await insertTeams(db, "t1")
      const local = (await target.readRevisions()).local ?? fail()
      const cycles = () => events.filter((event) => event.publication.status !== "nothingToPublish")
      await waitUntil(async () => cycles().length > 0)
      await target.stopSynchronization()

      // Then: the outcome is indeterminate (backoff, not paused), the attempt is kept,
      // and the error says why, without credentials; no conflict is claimed.
      expect(await git.pushes()).toHaveLength(1)
      expect(await git.fetches()).toHaveLength(1)
      const [event, ...later] = cycles()
      expect(later).toEqual([])
      expect(event).toMatchObject({
        blocked: false,
        consecutiveFailures: 1,
        nextDelayMs: 600_000,
        publication: {
          attempt: { candidate: local, expectedUpstream: upstream },
          status: "indeterminate",
        },
      })
      if (event?.publication.status !== "indeterminate") fail()
      const { error } = event.publication
      expect(error.message).toMatch(/rejected because the remote ref is no longer at/)
      expect(error.message).toMatch(/could not be read to verify/)
      expect(error.message).not.toContain("secret")
      expect(error.cause).toBeInstanceOf(Error)
      const status = await store(remote, cache).readSyncStatus()
      expect(status).toMatchObject({
        inFlight: { candidate: local, expectedUpstream: upstream },
        local,
        upstream,
      })
      expect(status.lastError).toMatchObject({ conflict: null, conflictObservedAt: null })
      expect(status.lastError?.message).not.toContain("secret")
      await expect(remote.head()).resolves.toBe(advanced)

      // When: the remote can be read again and the application flushes.
      await git.disarm("fetchDown")
      const flushed = await target.flush()

      // Then: the divergence is classified from verified evidence, with no new push.
      expect(flushed).toMatchObject({
        publication: {
          attempt: { candidate: local },
          divergence: { local, reason: "remoteAdvanced", remote: advanced, upstream },
          reason: "remoteMoved",
          status: "rejected",
        },
        status: "rejected",
      })
      expect(await git.pushes()).toHaveLength(1)
      await expect(remote.head()).resolves.toBe(advanced)
      expect(await teamIds(db)).toEqual(["t1"])
    })

    it("keeps the last verified conflict across unverifiable retries and clears it on verified resolution", async () => {
      // Given: pending local commits and an observed, recorded remote advance.
      const remote = await bareRemote()
      const cache = await cacheDir()
      await published(remote, cache)
      const git = await gitControl({ fetchDown: FETCH_UNAVAILABLE })
      const target = store(remote, cache, { gitBinary: git.binary })
      const db = await GitDb.open({ store: target })
      const upstream = (await target.readRevisions()).upstream ?? fail()
      await insertTeams(db, "t1")
      const local = (await target.readRevisions()).local ?? fail()
      const advanced = await advanceRemote(remote, "r1")
      await expect(target.sync()).resolves.toMatchObject({
        reason: "remoteAdvanced",
        status: "conflict",
      })
      const observed = (await target.readSyncStatus()).lastError ?? fail()
      const divergence = { local, reason: "remoteAdvanced", remote: advanced, upstream }
      expect(observed.conflict).toEqual(divergence)
      const pushes = (await git.pushes()).length

      // When: only the next verification fetch fails.
      await git.arm("fetchDown")
      await delay(5)
      const retried = await target.flush()

      // Then: the cycle is indeterminate, and a restarted store still reports the last
      // verified conflict, with the latest transport error kept beside it.
      expect(retried).toMatchObject({ status: "indeterminate" })
      const restarted = await store(remote, cache).readSyncStatus()
      expect(restarted.lastError?.conflict).toEqual(divergence)
      expect(restarted.lastError?.conflictObservedAt).toBe(observed.conflictObservedAt)
      expect(restarted.lastError?.message).toMatch(/fetch of main failed/)
      expect(restarted.lastError?.message).not.toContain("secret")
      expect(restarted.lastError?.recordedAt).not.toBe(observed.recordedAt)
      expect(restarted.inFlight).toMatchObject({ candidate: local, expectedUpstream: upstream })
      expect(await git.pushes()).toHaveLength(pushes)

      // When: the remote is readable again: the conflict is re-verified, nothing pushed.
      await git.disarm("fetchDown")
      await expect(target.flush()).resolves.toMatchObject({
        publication: { divergence },
        status: "rejected",
      })
      expect(await git.pushes()).toHaveLength(pushes)

      // When: the remote ref is restored to exactly the expected revision.
      await remoteGit(remote, ["update-ref", "refs/heads/main", upstream])
      const resolved = await target.flush()

      // Then: verified resolution publishes the candidate once and clears the conflict.
      expect(resolved).toEqual({ status: "confirmed", target: local, upstream: local })
      expect(await git.pushes()).toHaveLength(pushes + 1)
      expect((await store(remote, cache).readSyncStatus()).lastError).toBeNull()
    })

    it("persists a verified remote deletion on a clean cache and clears it when the ref is restored", async () => {
      // Given: a clean, bootstrapped and published cache whose remote branch is deleted.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const upstream = await published(remote, cache)
      const refs = await cacheGit(cache, ["for-each-ref", "refs/gitdb/local/"])
      await remoteGit(remote, ["update-ref", "-d", "refs/heads/main"])
      const conflict = { local: upstream, reason: "remoteBranchMissing", remote: null, upstream }

      // When: the application syncs.
      await expect(store(remote, cache).sync()).resolves.toEqual({
        ...conflict,
        status: "conflict",
      })

      // Then: after an offline restart the verified conflict is still reported, without
      // an attempt or any change to the local or upstream refs.
      const reconnect = await disconnect(remote)
      const git = await gitControl()
      const offline = store(remote, cache, {
        gitBinary: git.binary,
        synchronization: { delayMs: 0, mode: "automatic" },
      })
      const status = await offline.readSyncStatus()
      expect(status).toMatchObject({
        inFlight: null,
        local: upstream,
        pending: false,
        upstream,
      })
      expect(status.lastError).toMatchObject({ attempt: null, conflict })
      expect(status.lastError?.conflictObservedAt).toEqual(expect.any(String))
      const withoutError = (listing: string) =>
        listing
          .split("\n")
          .filter((line) => !line.includes("/error/"))
          .join("\n")
      expect(withoutError(await cacheGit(cache, ["for-each-ref", "refs/gitdb/local/"]))).toBe(
        withoutError(refs),
      )

      // Then: the database still opens and answers offline, the historically confirmed
      // tip still flushes as confirmed, and the clean cache is never polled.
      const db = await GitDb.open({ store: offline })
      expect(await teamIds(db)).toEqual([])
      await expect(offline.flush()).resolves.toEqual({
        status: "confirmed",
        target: upstream,
        upstream,
      })
      await delay(200)
      expect(await git.networkCalls()).toEqual([])
      await offline.stopSynchronization()

      // When: the remote ref is restored to exactly the confirmed revision.
      await reconnect()
      await remoteGit(remote, ["update-ref", "refs/heads/main", upstream])
      const restored = store(remote, cache)

      // Then: sync verifies it and clears the stale conflict.
      await expect(restored.sync()).resolves.toEqual({
        local: upstream,
        status: "upToDate",
        upstream,
      })
      expect((await store(remote, cache).readSyncStatus()).lastError).toBeNull()
    })

    it("persists a verified history rewrite on a clean cache and clears it by a later adoption", async () => {
      // Given: a clean, published cache whose remote branch is rewritten.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const upstream = await published(remote, cache)
      const tree = await remoteGit(remote, ["mktree"])
      const rewritten = await remoteGit(remote, ["commit-tree", tree, "-m", "rewritten"])
      await remoteGit(remote, ["update-ref", "refs/heads/main", rewritten])
      const conflict = { local: upstream, reason: "remoteRewritten", remote: rewritten, upstream }

      // When: the application syncs.
      await expect(store(remote, cache).sync()).resolves.toEqual({
        ...conflict,
        status: "conflict",
      })

      // Then: a restart reports it without an attempt; nothing was reset or adopted.
      const status = await store(remote, cache).readSyncStatus()
      expect(status).toMatchObject({ inFlight: null, local: upstream, pending: false, upstream })
      expect(status.lastError?.conflict).toEqual(conflict)

      // When: the remote is put back on the confirmed history and advanced append-only.
      await remoteGit(remote, ["update-ref", "refs/heads/main", upstream])
      const advanced = await advanceRemote(remote, "r1")
      const synced = await store(remote, cache).sync()

      // Then: the validated advance is adopted and the stale conflict is cleared.
      expect(synced).toMatchObject({ status: "adopted", to: advanced })
      const after = await store(remote, cache).readSyncStatus()
      expect(after).toMatchObject({ lastError: null, local: advanced, upstream: advanced })
      expect(await teamIds(await GitDb.open({ store: store(remote, cache) }))).toEqual(["r1"])
    })
  })

  describe("ownership handover and manual resolution", () => {
    it("hands a database to a new cache only after the old owner stopped and its tip is verified upstream", async () => {
      // Given: the old owner publishes automatically and has written its work.
      const remote = await bareRemote()
      const oldCache = await cacheDir()
      const oldGit = await gitControl()
      const old = store(remote, oldCache, {
        gitBinary: oldGit.binary,
        synchronization: { delayMs: 0, mode: "automatic" },
      })
      const oldDb = await openDb(old)
      await insertTeams(oldDb, "t1", "t2")

      // When: the handover procedure runs: stop the writer and its scheduler, flush,
      // and verify the final tip on the remote independently of the old cache.
      await old.stopSynchronization()
      const flushed = await old.flush()
      expect(flushed.status).toBe("confirmed")
      const finalTip = flushed.target ?? fail()
      expect(await remoteGit(remote, ["rev-parse", "refs/heads/main"])).toBe(finalTip)
      expect(await old.readSyncStatus()).toMatchObject({
        inFlight: null,
        local: finalTip,
        pending: false,
        upstream: finalTip,
      })
      const stoppedCalls = (await oldGit.networkCalls()).length

      // Then: the new owner bootstraps a fresh cache from that verified revision and
      // sees the full published state.
      const newCache = await cacheDir()
      const next = store(remote, newCache)
      const nextDb = await GitDb.open({ store: next })
      await expect(next.readRevisions()).resolves.toEqual({ local: finalTip, upstream: finalTip })
      expect(await teamIds(nextDb)).toEqual(["t1", "t2"])
      await insertTeams(nextDb, "t3")
      await expect(next.flush()).resolves.toMatchObject({ status: "confirmed" })

      // Then: the stopped old owner ran nothing further, and its cache still holds the
      // handed-over state for inspection.
      await delay(200)
      expect(await oldGit.networkCalls()).toHaveLength(stoppedCalls)
      await expect(old.readRevisions()).resolves.toEqual({ local: finalTip, upstream: finalTip })
      expect(await publishedTeamIds(remote)).toEqual(["t1", "t2", "t3"])

      // Then: a fresh cache cannot see another owner's unpublished offline commits.
      await disconnect(remote).then(async (reconnect) => {
        await insertTeams(nextDb, "t4")
        await reconnect()
      })
      const third = await GitDb.open({ store: store(remote, await cacheDir()) })
      expect(await teamIds(third)).toEqual(["t1", "t2", "t3"])
    })

    it("resolves a divergence manually without losing either history, safely across restarts", async () => {
      // Given: an owner whose pending commit diverged from an independent remote advance.
      const remote = await bareRemote()
      const oldCache = await cacheDir()
      const old = store(remote, oldCache)
      const oldDb = await openDb(old)
      await insertTeams(oldDb, "t1")
      const local = (await old.readRevisions()).local ?? fail()
      const advanced = await advanceRemote(remote, "r1")
      await expect(old.sync()).resolves.toMatchObject({
        reason: "remoteAdvanced",
        status: "conflict",
      })
      const oldRefs = await cacheGit(oldCache, ["for-each-ref", "refs/gitdb/local/"])

      // When: the documented procedure runs, twice, as if interrupted and restarted.
      const scratchDir = await scratch("resolution")
      const bundle = join(scratchDir, "unpublished.bundle")
      for (let run = 0; run < 2; run += 1) {
        // 1. Stop the old writer (manual mode: nothing runs in the background).
        await old.stopSynchronization()
        // 2. Preserve the unpublished history: a bundle and a new recovery branch,
        //    created only if absent, never moving the main branch.
        await runGit([
          "--git-dir",
          oldCache,
          "bundle",
          "create",
          bundle,
          `${old.localCommittedRef}`,
        ])
        await runGitAllowFailure([
          "--git-dir",
          oldCache,
          "push",
          "--porcelain",
          `--force-with-lease=refs/heads/gitdb-recovery/t1:`,
          remote.url,
          `${local}:refs/heads/gitdb-recovery/t1`,
        ])
        // 3. Read the work to carry over from the retained old cache, offline.
        const carried = (await oldDb.table(TeamTable).select()).filter((row) => row.id === "t1")
        // 4. Explicitly start a fresh cache from the verified remote revision and
        //    re-apply the work with idempotent application writes.
        const fresh = store(remote, join(scratchDir, "fresh.git"))
        const freshDb = await GitDb.open({ store: fresh })
        for (const row of carried) {
          await freshDb.table(TeamTable).upsert(row)
        }
        await expect(fresh.flush()).resolves.toMatchObject({ status: "confirmed" })
        await fresh.stopSynchronization()
      }

      // Then: the remote holds the other writer's history plus the re-applied work once,
      // the old history is preserved three ways, and the old cache never published.
      await expect(remoteContains(remote, advanced)).resolves.toBe(true)
      expect(await publishedTeamIds(remote)).toEqual(["r1", "t1"])
      expect(await remoteRef(remote, "gitdb-recovery/t1")).toBe(local)
      await runGit(["--git-dir", oldCache, "bundle", "verify", bundle])
      expect(await cacheGit(oldCache, ["for-each-ref", "refs/gitdb/local/"])).toBe(oldRefs)
      const before = (await remoteGit(remote, ["rev-list", "--count", "refs/heads/main"])).trim()
      await expect(old.flush()).resolves.toMatchObject({ status: "rejected" })
      expect(await remoteGit(remote, ["rev-list", "--count", "refs/heads/main"])).toBe(before)
    })
  })
})

function collect(child: ChildProcess): {
  readonly exited: Promise<void>
  stdout(): string
  stderr(): string
} {
  let stdout = ""
  let stderr = ""
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8")
  })
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8")
  })
  const exited = new Promise<void>((resolve) => child.on("close", () => resolve()))
  return { exited, stderr: () => stderr, stdout: () => stdout }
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

function fail(): never {
  throw new Error("expected value to be present")
}
