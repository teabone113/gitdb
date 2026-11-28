import { type ChildProcess, spawn } from "node:child_process"
import { access, chmod, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import { ConfigError, GitDbStorageError } from "../src/errors.js"
import {
  defineTable,
  GitDb,
  NativeGitModeConflictError,
  NativeGitPlaintextStore,
  type NativeGitPlaintextStoreConfig,
  NativeGitSyncStateConflictError,
  NativeGitUnpublishedWorkError,
  resetNativeGitCache,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"

const TeamTable = defineTable({
  columns: { id: "STRING", name: "STRING" },
  name: "teams",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string() }),
})

const NETWORK_COMMANDS = ["fetch", "push", "ls-remote", "clone"]
const SUPPORT = fileURLToPath(new URL("./support/", import.meta.url))
/** Hangs the wrapped Git command until the parent node process dies, then fails without running Git. */
const HANG_UNTIL_PARENT_DIES =
  'touch "$0.entered"; while kill -0 "$PPID" 2>/dev/null; do sleep 0.05; done; exit 1'

describe("NativeGitPlaintextStore durable synchronization state", { timeout: 120_000 }, () => {
  const cleanup: (() => Promise<void>)[] = []

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((dispose) => dispose()))
  })

  async function scratch(label: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), `gitdb-sync-state-${label}-`))
    cleanup.push(() => rm(root, { force: true, recursive: true }))
    return root
  }

  async function bareRemote(branch = "main"): Promise<BareGitHubRemote> {
    const remote = await BareGitHubRemote.create(branch)
    cleanup.push(() => remote.dispose())
    return remote
  }

  async function cacheDir(): Promise<string> {
    return join(await scratch("cache"), "cache.git")
  }

  function store(
    remote: BareGitHubRemote | string,
    cache: string,
    options: Partial<NativeGitPlaintextStoreConfig> = {},
  ): NativeGitPlaintextStore {
    return new NativeGitPlaintextStore({
      cacheDir: cache,
      publication: "localFirst",
      remote: typeof remote === "string" ? remote : remote.url,
      ...options,
    })
  }

  async function openDb(target: NativeGitPlaintextStore): Promise<GitDb> {
    return await GitDb.open({ store: target, syncSchema: true, tables: [TeamTable] })
  }

  async function insertTeams(db: GitDb, ...ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      await db.table(TeamTable).insert({ id, name: `Team ${id}` })
    }
  }

  async function teamIds(target: NativeGitPlaintextStore): Promise<readonly string[]> {
    const db = await GitDb.open({ store: target })
    return (await db.table(TeamTable).select()).map((row) => row.id).sort()
  }

  async function manifestSequence(target: NativeGitPlaintextStore): Promise<number | null> {
    return (await target.readManifest())?.sequence ?? null
  }

  async function cacheGit(cache: string, args: readonly string[]): Promise<string> {
    return (await runGit(["--git-dir", cache, ...args])).stdout.toString("utf8").trim()
  }

  async function objectExists(cache: string, oid: string): Promise<boolean> {
    const result = await runGitAllowFailure(["--git-dir", cache, "cat-file", "-e", oid])
    return result.exitCode === 0
  }

  /** Makes the remote unreachable until the returned function restores it. */
  async function disconnect(remote: BareGitHubRemote): Promise<void> {
    const parked = `${remote.gitDir}.offline`
    await rename(remote.gitDir, parked)
    cleanup.unshift(() => rename(parked, remote.gitDir))
  }

  /**
   * A git wrapper that logs every invocation and, while `<binary>.armed`
   * exists, hangs commands matching `pattern` until the calling process dies.
   */
  async function hangingGit(pattern: string): Promise<{
    readonly binary: string
    arm(): Promise<void>
    networkCalls(): Promise<readonly string[]>
  }> {
    const root = await scratch("git-wrap")
    const log = join(root, "calls.log")
    await writeFile(log, "")
    const realGit = `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
    const binary = join(root, "git")
    await writeFile(
      binary,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> '${log}'`,
        `if [ -e '${binary}.armed' ]; then case " $* " in ${pattern}) ${HANG_UNTIL_PARENT_DIES} ;; esac; fi`,
        `exec '${realGit}' "$@"`,
        "",
      ].join("\n"),
    )
    await chmod(binary, 0o755)
    return {
      arm: async () => await writeFile(`${binary}.armed`, ""),
      binary,
      networkCalls: async () =>
        (await readFile(log, "utf8"))
          .split("\n")
          .filter((line) =>
            NETWORK_COMMANDS.some((command) => ` ${line} `.includes(` ${command} `)),
          ),
    }
  }

  describe("ref-derived pending work", () => {
    it("recovers a local commit acknowledged by a process killed before any queue bookkeeping", async () => {
      // Given: a local-first database whose schema commit is the only pending work.
      const remote = await bareRemote()
      const cache = await cacheDir()
      await openDb(store(remote, cache))
      const before = await store(remote, cache).readSyncStatus()
      expect(before.upstream).toBe(await remote.head())
      expect(before.pending).toBe(true)
      expect(before.inFlight).toBeNull()

      // When: a child process acknowledges one more commit and is killed with SIGKILL.
      const child = nodeProcess("local-first-writer.ts", [cache, remote.url, "git", "t1", "Acked"])
      const acknowledged = (await child.waitFor(/^ACK ([0-9a-f]+)$/m))[1]
      child.process.kill("SIGKILL")
      await child.exited

      // Then: a restarted handle derives the new pending commit from the refs alone, offline.
      await disconnect(remote)
      const restarted = store(remote, cache)
      const status = await restarted.readSyncStatus()
      expect(status).toMatchObject({
        inFlight: null,
        lastError: null,
        local: acknowledged,
        pending: true,
        pendingCommits: before.pendingCommits + 1,
        queuedCommits: before.pendingCommits + 1,
        upstream: before.upstream,
      })
      expect(status.target).toEqual({
        branch: "main",
        remoteKey: expect.stringMatching(/^[0-9a-f]{32}$/),
        remoteRef: "refs/heads/main",
      })

      // Then: the next captured candidate is exactly the acknowledged commit.
      const captured = await restarted.syncState.capture()
      expect(captured?.created).toBe(true)
      expect(captured?.attempt).toMatchObject({
        candidate: acknowledged,
        expectedUpstream: before.upstream,
      })
      await expect(teamIds(restarted)).resolves.toEqual(["t1"])
    })

    it("reports a clean database with nothing to capture", async () => {
      // Given: a local tip seeded from the confirmed upstream, with no local commit.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const target = store(remote, cache)
      await target.readManifest()

      // Then: nothing is pending and capture records no attempt.
      await expect(target.readSyncStatus()).resolves.toMatchObject({
        inFlight: null,
        inFlightCommits: 0,
        local: await remote.head(),
        pending: false,
        pendingCommits: 0,
        queuedCommits: 0,
        upstream: await remote.head(),
      })
      await expect(target.syncState.capture()).resolves.toBeNull()
      await expect(target.syncState.readAttempt()).resolves.toBeNull()
    })
  })

  describe("captured publication attempts", () => {
    it("keeps the candidate and expected upstream apart from later local commits across restart", async () => {
      // Given: two pending local commits captured as one publication attempt.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const db = await openDb(store(remote, cache))
      await insertTeams(db, "t1")
      const upstream = await remote.head()
      const captured = (await store(remote, cache).syncState.capture()) ?? fail()
      const inFlightCommits = (await store(remote, cache).readSyncStatus()).pendingCommits

      // When: the local tip moves ahead and the process restarts.
      await insertTeams(db, "t2", "t3")
      const restarted = store(remote, cache)
      const status = await restarted.readSyncStatus()

      // Then: the recorded attempt is unchanged and later commits are counted separately.
      expect(status.inFlight).toEqual(captured.attempt)
      expect(status.inFlight?.expectedUpstream).toBe(upstream)
      expect(status.local).not.toBe(captured.attempt.candidate)
      expect(status).toMatchObject({
        inFlightCommits,
        pendingCommits: inFlightCommits + 2,
        queuedCommits: 2,
        upstream,
      })
      // Then: capturing again returns the unresolved attempt rather than a new candidate.
      await expect(restarted.syncState.capture()).resolves.toEqual({
        attempt: captured.attempt,
        created: false,
      })

      // When: the attempt is confirmed.
      await restarted.syncState.confirm(captured.attempt)

      // Then: the confirmed upstream is the candidate and only later commits stay pending.
      const confirmed = await restarted.readSyncStatus()
      expect(confirmed).toMatchObject({
        inFlight: null,
        pending: true,
        pendingCommits: 2,
        queuedCommits: 2,
        upstream: captured.attempt.candidate,
      })
      // Then: the next attempt builds on the confirmed candidate.
      const next = (await restarted.syncState.capture()) ?? fail()
      expect(next.attempt).toMatchObject({
        candidate: confirmed.local,
        expectedUpstream: captured.attempt.candidate,
      })
      // The remote was never contacted by any synchronization-state primitive.
      await expect(remote.head()).resolves.toBe(upstream)
    })

    it("abandons an attempt without losing its commits", async () => {
      const remote = await bareRemote()
      const cache = await cacheDir()
      await insertTeams(await openDb(store(remote, cache)), "t1")
      const target = store(remote, cache)
      const before = await target.readSyncStatus()
      const captured = (await target.syncState.capture()) ?? fail()

      await target.syncState.abandon(captured.attempt)
      await target.syncState.abandon(captured.attempt)

      await expect(target.readSyncStatus()).resolves.toEqual(before)
      // A settled attempt cannot be confirmed later.
      await expect(target.syncState.confirm(captured.attempt)).rejects.toBeInstanceOf(
        NativeGitSyncStateConflictError,
      )
      await expect(target.readSyncStatus()).resolves.toEqual(before)
    })

    it("records an attempt for a new remote ref with a create-if-absent expectation", async () => {
      // Given: a remote without the database branch and a local initialization.
      const remote = await BareGitHubRemote.createEmpty()
      cleanup.push(() => remote.dispose())
      const cache = await cacheDir()
      await insertTeams(await openDb(store(remote, cache)), "t1")
      const target = store(remote, cache)

      // When / Then: the candidate holds the whole local history and must create the ref.
      const captured = (await target.syncState.capture()) ?? fail()
      expect(captured.attempt.expectedUpstream).toBeNull()
      const status = await target.readSyncStatus()
      expect(status.upstream).toBeNull()
      expect(status.inFlightCommits).toBe(status.pendingCommits)
      await target.syncState.confirm(captured.attempt)
      await expect(target.readSyncStatus()).resolves.toMatchObject({
        pending: false,
        upstream: captured.attempt.candidate,
      })
    })
  })

  describe("termination during synchronization-state updates", () => {
    it("leaves no attempt when killed while recording one, and captures it again after restart", async () => {
      // Given: pending local commits and a git that hangs while recording the attempt.
      const remote = await bareRemote()
      const cache = await cacheDir()
      await insertTeams(await openDb(store(remote, cache)), "t1", "t2")
      const before = await store(remote, cache).readSyncStatus()
      const sequence = await manifestSequence(store(remote, cache))
      const git = await hangingGit(`*' update-ref refs/gitdb/local/'*'/inflight/'*`)
      await git.arm()

      // When: the process dies after writing the record but before the ref update.
      const child = nodeProcess("sync-state-worker.ts", [cache, remote.url, git.binary, "capture"])
      await child.waitFor(/^OPEN$/m)
      await waitForFile(`${git.binary}.entered`)
      child.process.kill("SIGKILL")
      await child.exited

      // Then: durable state is exactly as before; the orphaned record is not an attempt.
      const restarted = store(remote, cache)
      await expect(restarted.readSyncStatus()).resolves.toEqual(before)
      await expect(manifestSequence(restarted)).resolves.toBe(sequence)
      await expect(teamIds(restarted)).resolves.toEqual(["t1", "t2"])

      // Then: capture records the same candidate once.
      const captured = (await restarted.syncState.capture()) ?? fail()
      expect(captured.created).toBe(true)
      expect(captured.attempt.candidate).toBe(before.local)
      await expect(git.networkCalls()).resolves.toEqual([])
    })

    it("keeps the attempt when killed while confirming it, then settles it exactly once", async () => {
      // Given: a recorded attempt and a git that hangs on the settling ref transaction.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const db = await openDb(store(remote, cache))
      await insertTeams(db, "t1")
      const captured = (await store(remote, cache).syncState.capture()) ?? fail()
      await insertTeams(db, "t2")
      const before = await store(remote, cache).readSyncStatus()
      const git = await hangingGit(`*' update-ref --stdin '*`)
      await git.arm()

      // When: the process dies before the transaction runs.
      const killed = nodeProcess("sync-state-worker.ts", [cache, remote.url, git.binary, "confirm"])
      await killed.waitFor(/^OPEN$/m)
      await waitForFile(`${git.binary}.entered`)
      killed.process.kill("SIGKILL")
      await killed.exited

      // Then: the attempt is still unresolved with its original candidate and expected base.
      await expect(store(remote, cache).readSyncStatus()).resolves.toEqual(before)

      // When: a restarted process confirms it and is killed right after.
      const settled = nodeProcess("sync-state-worker.ts", [cache, remote.url, "git", "confirm"])
      await settled.waitFor(/^DONE /m)
      settled.process.kill("SIGKILL")
      await settled.exited

      // Then: the candidate is confirmed once; repeating the settle with the old attempt is a no-op.
      const restarted = store(remote, cache)
      await restarted.syncState.confirm(captured.attempt)
      const after = await restarted.readSyncStatus()
      expect(after).toMatchObject({
        inFlight: null,
        local: before.local,
        pendingCommits: 1,
        queuedCommits: 1,
        upstream: captured.attempt.candidate,
      })
      await expect(teamIds(restarted)).resolves.toEqual(["t1", "t2"])
    })
  })

  describe("retention through Git maintenance and cache cleanup", () => {
    it("keeps unpublished commits and the captured attempt through gc, prune and repack", async () => {
      // Given: pending commits, a captured attempt and a later local commit.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const db = await openDb(store(remote, cache))
      await insertTeams(db, "t1", "t2")
      const captured = (await store(remote, cache).syncState.capture()) ?? fail()
      await insertTeams(db, "t3")
      const status = await store(remote, cache).readSyncStatus()

      // When: aggressive maintenance runs with immediate pruning.
      await maintain(cache)

      // Then: the database reopens offline with every acknowledged row and the attempt intact.
      await disconnect(remote)
      const restarted = store(remote, cache)
      await expect(restarted.readSyncStatus()).resolves.toEqual(status)
      await expect(teamIds(restarted)).resolves.toEqual(["t1", "t2", "t3"])
      await cacheGit(cache, ["fsck", "--no-progress", "--connectivity-only"])
      expect(captured.attempt.candidate).not.toBe(status.local)
    })

    it("pins the candidate and its expected base by the attempt alone", async () => {
      // Given: a captured attempt whose commits no other ref reaches any more,
      // as after an explicitly requested local reset by later resolution tooling.
      const remote = await bareRemote()
      const cache = await cacheDir()
      await insertTeams(await openDb(store(remote, cache)), "t1")
      const target = store(remote, cache)
      const captured = (await target.syncState.capture()) ?? fail()
      const attempt = captured.attempt
      const expected = attempt.expectedUpstream ?? fail()
      const { inFlightCommits } = await target.readSyncStatus()
      await cacheGit(cache, ["update-ref", "-d", target.localCommittedRef])
      await cacheGit(cache, ["update-ref", "-d", target.syncState.refs.upstream])

      // When: maintenance prunes everything unreachable.
      await maintain(cache)

      // Then: the candidate, its whole history and the expected base remain readable.
      await expect(objectExists(cache, attempt.candidate)).resolves.toBe(true)
      await expect(objectExists(cache, expected)).resolves.toBe(true)
      await cacheGit(cache, ["rev-list", "--objects", attempt.candidate])
      await expect(
        cacheGit(cache, ["rev-list", "--count", attempt.candidate, `^${expected}`]),
      ).resolves.toBe(String(inFlightCommits))
      await expect(
        cacheGit(cache, ["merge-base", "--is-ancestor", expected, attempt.candidate]),
      ).resolves.toBe("")
      await expect(target.syncState.readAttempt()).resolves.toEqual(attempt)
    })

    it("refuses a cache reset while unpublished work or an attempt exists", async () => {
      // Given: a local-first cache with pending commits.
      const remote = await bareRemote()
      const cache = await cacheDir()
      await insertTeams(await openDb(store(remote, cache)), "t1")
      const target = store(remote, cache)

      // Then: reset is refused and nothing is deleted.
      await expect(resetNativeGitCache({ cacheDir: cache })).rejects.toBeInstanceOf(
        NativeGitUnpublishedWorkError,
      )
      // Then: an unresolved attempt alone also blocks the reset.
      const captured = (await target.syncState.capture()) ?? fail()
      await cacheGit(cache, [
        "update-ref",
        target.syncState.refs.upstream,
        captured.attempt.candidate,
      ])
      await expect(resetNativeGitCache({ cacheDir: cache })).rejects.toThrow(/inflight\/main/)
      await expect(teamIds(store(remote, cache))).resolves.toEqual(["t1"])

      // When: the attempt is settled and nothing is pending any more.
      await cacheGit(cache, [
        "update-ref",
        target.syncState.refs.upstream,
        captured.attempt.expectedUpstream ?? fail(),
      ])
      await target.syncState.confirm(captured.attempt)

      // Then: the authoritative state is fully published and the cache may be reset.
      await resetNativeGitCache({ cacheDir: cache })
      await expect(stat(cache)).rejects.toMatchObject({ code: "ENOENT" })
    })

    it("resets a disposable sync cache and never deletes a non-repository path", async () => {
      const remote = await bareRemote()
      const cache = await cacheDir()
      await insertTeams(await openDb(store(remote, cache, { publication: "sync" })), "t1")
      await resetNativeGitCache({ cacheDir: cache })
      await expect(stat(cache)).rejects.toMatchObject({ code: "ENOENT" })

      const plain = await scratch("plain")
      await writeFile(join(plain, "keep.txt"), "keep\n")
      await expect(resetNativeGitCache({ cacheDir: plain })).rejects.toBeInstanceOf(
        GitDbStorageError,
      )
      await expect(readFile(join(plain, "keep.txt"), "utf8")).resolves.toBe("keep\n")
    })
  })

  describe("isolation between database refs", () => {
    it("keeps attempts, errors and confirmations of each remote and branch apart", async () => {
      // Given: one cache serving two remotes on main and a second branch of the first remote.
      const first = await bareRemote()
      const second = await bareRemote()
      const cache = await cacheDir()
      const other = { branch: "other" }
      await runGit(["--git-dir", first.gitDir, "branch", "other", "main"])
      await insertTeams(await openDb(store(first, cache)), "a1")
      await insertTeams(await openDb(store(second, cache)), "b1")
      await insertTeams(await openDb(store(first, cache, other)), "o1")
      const secondBefore = await store(second, cache).readSyncStatus()
      const otherBefore = await store(first, cache, other).readSyncStatus()

      // When: the first database captures, fails, and then confirms an attempt.
      const target = store(first, cache)
      const captured = (await target.syncState.capture()) ?? fail()
      await target.syncState.recordError({ attempt: captured.attempt, message: "offline" })

      // Then: the other databases see none of it.
      await expect(store(second, cache).readSyncStatus()).resolves.toEqual(secondBefore)
      await expect(store(first, cache, other).readSyncStatus()).resolves.toEqual(otherBefore)
      await target.syncState.confirm(captured.attempt)
      await expect(store(second, cache).readSyncStatus()).resolves.toEqual(secondBefore)
      await expect(store(first, cache, other).readSyncStatus()).resolves.toEqual(otherBefore)
      expect(secondBefore.target.remoteKey).not.toBe(captured.attempt.target.remoteKey)
      await expect(teamIds(store(second, cache))).resolves.toEqual(["b1"])

      // Then: a record copied into another database's state is rejected, not adopted.
      const elsewhere = store(second, cache)
      const recaptured = (await store(first, cache, other).syncState.capture()) ?? fail()
      await cacheGit(cache, [
        "update-ref",
        elsewhere.syncState.refs.inFlight,
        recaptured.attempt.id,
      ])
      await expect(elsewhere.readSyncStatus()).rejects.toThrow(/not valid for this database/)
    })
  })

  describe("status and the publication mode boundary", () => {
    it("persists the last synchronization error across restart without credentials", async () => {
      const remote = await bareRemote()
      const cache = await cacheDir()
      await insertTeams(await openDb(store(remote, cache)), "t1")
      await store(remote, cache).syncState.recordError({
        message: "push to https://agent:s3cr3t@example.invalid/db.git failed",
      })

      const restarted = store(remote, cache)
      const { lastError } = await restarted.readSyncStatus()
      expect(lastError).toMatchObject({
        attempt: null,
        message: "push to https://***@example.invalid/db.git failed",
      })
      expect(JSON.stringify(await cacheGit(cache, ["log", "--all", "-p"]))).not.toContain("s3cr3t")
      await restarted.syncState.clearError()
      await expect(restarted.readSyncStatus()).resolves.toMatchObject({ lastError: null })
    })

    it("refuses sync publication while an attempt is unresolved, even when its candidate landed", async () => {
      // Given: an attempt whose push landed upstream but was never acknowledged locally.
      const remote = await bareRemote()
      const cache = await cacheDir()
      await insertTeams(await openDb(store(remote, cache)), "t1")
      const target = store(remote, cache)
      const captured = (await target.syncState.capture()) ?? fail()
      await runGit([
        "--git-dir",
        cache,
        "push",
        "--quiet",
        remote.gitDir,
        `${captured.attempt.candidate}:refs/heads/main`,
      ])

      // When / Then: switching the cache to sync publication is refused and nothing is retired.
      await expect(
        store(remote, cache, { publication: "sync" }).readManifest(),
      ).rejects.toBeInstanceOf(NativeGitModeConflictError)
      await expect(target.readSyncStatus()).resolves.toMatchObject({
        inFlight: captured.attempt,
        local: captured.attempt.candidate,
      })
    })

    it("exposes synchronization state only in local-first mode", async () => {
      const remote = await bareRemote()
      const sync = store(remote, await cacheDir(), { publication: "sync" })
      expect(() => sync.syncState).toThrow(ConfigError)
      await expect(sync.readSyncStatus()).rejects.toBeInstanceOf(ConfigError)
    })
  })

  function nodeProcess(
    script: string,
    args: readonly string[],
  ): {
    readonly exited: Promise<void>
    readonly process: ChildProcess
    waitFor(pattern: RegExp): Promise<RegExpExecArray>
  } {
    const child = spawn(
      process.execPath,
      [
        "--no-warnings",
        "--experimental-transform-types",
        "--import",
        join(SUPPORT, "ts-register.mjs"),
        join(SUPPORT, script),
        ...args,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    )
    let stdout = ""
    let stderr = ""
    const waiters: (() => void)[] = []
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
      for (const notify of waiters.splice(0)) notify()
    })
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    const exited = new Promise<void>((resolve) => child.on("close", () => resolve()))
    cleanup.push(async () => {
      child.kill("SIGKILL")
      await exited
    })
    return {
      exited,
      process: child,
      waitFor: async (pattern) => {
        for (;;) {
          const match = pattern.exec(stdout)
          if (match !== null) return match
          if (child.exitCode !== null || child.signalCode !== null) {
            throw new Error(`${script} exited before ${pattern}: ${stderr}`)
          }
          await new Promise<void>((resolve) => {
            waiters.push(resolve)
            setTimeout(resolve, 100)
          })
        }
      },
    }
  }
})

/** Normal and aggressive Git maintenance with immediate pruning of unreachable objects. */
async function maintain(cache: string): Promise<void> {
  const git = async (...args: string[]) => await runGit(["--git-dir", cache, ...args])
  await git("reflog", "expire", "--expire=now", "--all")
  await git("gc", "--quiet", "--prune=now")
  await git("repack", "-a", "-d", "-q")
  await git("prune", "--expire=now")
  await git("maintenance", "run", "--task=gc", "--quiet")
}

async function waitForFile(path: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      await access(path)
      return
    } catch {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
}

function fail(): never {
  throw new Error("expected value to be present")
}
