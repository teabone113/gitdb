import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import { ConfigError, GitDbStorageError } from "../src/errors.js"
import {
  defineTable,
  deleteDatabase,
  GitDb,
  GitDbGroupPublicationUncertainError,
  moveDatabase,
  type NativeGitLockTimeouts,
  NativeGitModeConflictError,
  NativeGitPlaintextStore,
  type NativeGitPlaintextStoreConfig,
  readPendingGroupPublications,
  resolveGroupPublication,
  transactAcross,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { groupFenceRef, groupGuardRef } from "../src/native-git/native-git-group-journal.js"
import { lifecycleFenceRef } from "../src/native-git/native-git-lifecycle-readiness.js"
import { lockRefAt, type RefLock, readCommitRef } from "../src/native-git/native-git-publication.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { gitControl } from "./support/git-control.js"

const Item = defineTable({
  columns: { id: "STRING", label: "STRING" },
  name: "items",
  primaryKey: "id",
  row: z.object({ id: z.string(), label: z.string() }),
})

const MAX_LOCK_TIMEOUT_MS = 2_147_483_647

describe("configurable lock timeouts (#67)", { timeout: 60_000 }, () => {
  const dirs: string[] = []
  const locks: RefLock[] = []

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    while (locks.length > 0) {
      await locks
        .pop()
        ?.release()
        .catch(() => undefined)
    }
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir !== undefined) await rm(dir, { force: true, recursive: true })
    }
  })

  async function scratch(prefix = "gitdb-lock-timeout-"): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    dirs.push(dir)
    return dir
  }

  async function bareRemote(options?: {
    readonly ref?: string
    readonly refFormat?: "files" | "reftable"
  }): Promise<{ readonly remote: BareGitHubRemote; readonly url: string }> {
    const remote = await BareGitHubRemote.create("main", options)
    dirs.push(remote.root)
    return { remote, url: pathToFileURL(remote.gitDir).href }
  }

  async function holdLock(cacheDir: string, ref: string): Promise<RefLock> {
    const git = (args: readonly string[]) =>
      runGit(["--git-dir", cacheDir, ...args]).then((res) => ({
        exitCode: 0,
        stderr: res.stderr,
        stdout: res.stdout,
      }))
    const expected = await readCommitRef(git, ref).catch(() => null)
    const lock = await lockRefAt(
      { args: ["--git-dir", cacheDir], gitBinary: "git" },
      { expected, ref, timeoutMs: 0 },
    )
    locks.push(lock)
    return lock
  }

  async function assertLockFree(cacheDir: string, ref: string): Promise<void> {
    const lock = await holdLock(cacheDir, ref)
    await lock.release()
    const index = locks.indexOf(lock)
    if (index >= 0) locks.splice(index, 1)
  }

  async function releaseLock(lock: RefLock): Promise<void> {
    const index = locks.indexOf(lock)
    if (index >= 0) locks.splice(index, 1)
    await lock.release()
  }

  async function remoteTip(remote: BareGitHubRemote, ref = remote.ref): Promise<string | null> {
    const res = await runGitAllowFailure([
      "--git-dir",
      remote.gitDir,
      "rev-parse",
      "--verify",
      "--quiet",
      `${ref}^{commit}`,
    ])
    if (res.exitCode !== 0) return null
    const tip = res.stdout.toString("utf8").trim()
    return tip === "" ? null : tip
  }

  async function seedDatabase(
    cacheDir: string,
    remoteUrl: string,
    ref: string,
    seedId: string,
    extraConfig: Partial<NativeGitPlaintextStoreConfig> = {},
  ): Promise<{ readonly db: GitDb; readonly store: NativeGitPlaintextStore }> {
    const store = new NativeGitPlaintextStore({
      cacheDir,
      publication: "remoteAuthoritative",
      ref,
      remote: remoteUrl,
      ...extraConfig,
    })
    const db = await GitDb.open({
      initialize: "ifMissing",
      store,
      syncSchema: true,
      tables: [Item],
    })
    await db.table(Item).insert({ id: seedId, label: "seed" })
    return { db, store }
  }

  describe("validation and config snapshotting", () => {
    const invalidValues: readonly unknown[] = [
      -1,
      -100,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      0.5,
      12.34,
      MAX_LOCK_TIMEOUT_MS + 1,
      Number.MAX_SAFE_INTEGER,
      "1000",
    ]

    it("rejects invalid lockTimeoutMs and lockTimeouts on store and resolveGroupPublication at entry", async () => {
      const dir = await scratch()
      const cacheDir = join(dir, "cache.git")
      const remote = join(dir, "remote.git")

      for (const bad of invalidValues) {
        expect(
          () =>
            new NativeGitPlaintextStore({
              cacheDir,
              lockTimeoutMs: bad as number,
              remote,
            }),
        ).toThrow(ConfigError)

        // Invalid shorthand is rejected even when every individual override is valid.
        expect(
          () =>
            new NativeGitPlaintextStore({
              cacheDir,
              lockTimeoutMs: bad as number,
              lockTimeouts: {
                authoritativeRefLockMs: 100,
                groupFenceMs: 100,
                lifecycleFenceMs: 100,
                recoveryGuardMs: 100,
              },
              remote,
            }),
        ).toThrow(ConfigError)

        await expect(
          resolveGroupPublication({
            cacheDir,
            lockTimeoutMs: bad as number,
            remote,
            transactionId: "0".repeat(32),
          }),
        ).rejects.toThrow(ConfigError)

        for (const field of [
          "authoritativeRefLockMs",
          "groupFenceMs",
          "recoveryGuardMs",
          "lifecycleFenceMs",
        ] as const) {
          const lockTimeouts = { [field]: bad } as NativeGitLockTimeouts
          expect(
            () =>
              new NativeGitPlaintextStore({
                cacheDir,
                lockTimeouts,
                remote,
              }),
          ).toThrow(ConfigError)

          await expect(
            resolveGroupPublication({
              cacheDir,
              lockTimeouts,
              remote,
              transactionId: "0".repeat(32),
            }),
          ).rejects.toThrow(ConfigError)
        }
      }

      for (const nonObject of [null, 42, "fast", []]) {
        expect(
          () =>
            new NativeGitPlaintextStore({
              cacheDir,
              lockTimeouts: nonObject as unknown as NativeGitLockTimeouts,
              remote,
            }),
        ).toThrow(ConfigError)

        await expect(
          resolveGroupPublication({
            cacheDir,
            lockTimeouts: nonObject as unknown as NativeGitLockTimeouts,
            remote,
            transactionId: "0".repeat(32),
          }),
        ).rejects.toThrow(ConfigError)
      }

      // Boundary valid values (0, -0, MAX_LOCK_TIMEOUT_MS) are accepted at entry.
      expect(
        () =>
          new NativeGitPlaintextStore({
            cacheDir,
            lockTimeoutMs: 0,
            lockTimeouts: {
              authoritativeRefLockMs: -0,
              groupFenceMs: MAX_LOCK_TIMEOUT_MS,
              lifecycleFenceMs: 0,
              recoveryGuardMs: MAX_LOCK_TIMEOUT_MS,
            },
            remote,
          }),
      ).not.toThrow()
    })

    it("snapshots lockTimeoutMs and lockTimeouts at construction so later mutation has no effect", async () => {
      const dir = await scratch()
      const cacheDir = join(dir, "cache.git")
      const { remote, url } = await bareRemote()
      const mutableTimeouts: {
        authoritativeRefLockMs: number
        groupFenceMs: number
      } = {
        authoritativeRefLockMs: 0,
        groupFenceMs: 0,
      }
      const config: {
        cacheDir: string
        lockTimeoutMs: number
        lockTimeouts: { authoritativeRefLockMs: number; groupFenceMs: number }
        publication: "remoteAuthoritative"
        remote: string
      } = {
        cacheDir,
        lockTimeoutMs: 0,
        lockTimeouts: mutableTimeouts,
        publication: "remoteAuthoritative",
        remote: url,
      }
      const store = new NativeGitPlaintextStore(config)
      const db = await GitDb.open({
        initialize: "ifMissing",
        store,
        syncSchema: true,
        tables: [Item],
      })

      // Mutate the caller's config objects after construction.
      config.lockTimeoutMs = 60_000
      mutableTimeouts.authoritativeRefLockMs = 60_000
      mutableTimeouts.groupFenceMs = 60_000

      const beforeTip = await remoteTip(remote)
      const held = await holdLock(cacheDir, store.localCommittedRef)
      const started = Date.now()
      await expect(db.table(Item).insert({ id: "m1", label: "blocked" })).rejects.toThrow(
        NativeGitModeConflictError,
      )
      expect(Date.now() - started).toBeLessThan(3_000)
      expect(await remoteTip(remote)).toBe(beforeTip)
      await releaseLock(held)
    })
  })

  describe("defaults and preserved mode semantics (without waiting 60 s)", () => {
    it("uses 60_000 ms defaults when omitted, preserves sync 500 ms guard and non-waiting localFirst commits", async () => {
      const dir = await scratch()
      const cacheDir = join(dir, "cache.git")
      const { url } = await bareRemote()
      const control = await gitControl(dir, {})

      // 1. Default remoteAuthoritative: guard and fence both receive ~60000 ms.
      const authStore = new NativeGitPlaintextStore({
        cacheDir,
        gitBinary: control.binary,
        publication: "remoteAuthoritative",
        remote: url,
      })
      await GitDb.open({
        initialize: "ifMissing",
        store: authStore,
        syncSchema: true,
        tables: [Item],
      })
      const authCalls = await control.calls()
      const authGuardCall = authCalls.find(
        (line) =>
          line.includes("update-ref --stdin") &&
          !line.includes("gitdb.lock=fence") &&
          /core\.filesRefLockTimeout=\d+/.test(line),
      )
      const authFenceCall = authCalls.find(
        (line) => line.includes("gitdb.lock=fence") && line.includes("update-ref --stdin"),
      )
      expect(authGuardCall).toBeDefined()
      expect(authFenceCall).toBeDefined()
      const authGuardTimeout = Number(
        /core\.filesRefLockTimeout=(\d+)/.exec(authGuardCall ?? "")?.[1],
      )
      const authFenceTimeout = Number(
        /core\.filesRefLockTimeout=(\d+)/.exec(authFenceCall ?? "")?.[1],
      )
      expect(authGuardTimeout).toBeGreaterThan(55_000)
      expect(authGuardTimeout).toBeLessThanOrEqual(60_000)
      expect(authFenceTimeout).toBeGreaterThan(55_000)
      expect(authFenceTimeout).toBeLessThanOrEqual(60_000)

      // 2. sync mode with lockTimeoutMs: 0 keeps its 500 ms guard while configuring groupFenceMs to 0.
      const syncStart = (await control.calls()).length
      const syncStore = new NativeGitPlaintextStore({
        cacheDir,
        gitBinary: control.binary,
        lockTimeoutMs: 0,
        publication: "sync",
        remote: url,
      })
      const syncDb = await GitDb.open({ store: syncStore })
      await syncDb.table(Item).insert({ id: "s1", label: "sync" })
      const syncCalls = (await control.calls()).slice(syncStart)
      const syncGuardCall = syncCalls.find(
        (line) =>
          line.includes("update-ref --stdin") &&
          !line.includes("gitdb.lock=fence") &&
          /core\.filesRefLockTimeout=\d+/.test(line),
      )
      const syncFenceCall = syncCalls.find(
        (line) => line.includes("gitdb.lock=fence") && line.includes("update-ref --stdin"),
      )
      const syncGuardTimeout = Number(
        /core\.filesRefLockTimeout=(\d+)/.exec(syncGuardCall ?? "")?.[1],
      )
      const syncFenceTimeout = Number(
        /core\.filesRefLockTimeout=(\d+)/.exec(syncFenceCall ?? "")?.[1],
      )
      expect(syncGuardTimeout).toBeGreaterThan(0)
      expect(syncGuardTimeout).toBeLessThanOrEqual(500)
      expect(syncFenceTimeout).toBe(0)

      // 3. localFirst commits keep core.filesRefLockTimeout=0 even with large lockTimeoutMs.
      const localCache = join(dir, "local-cache.git")
      const localStore = new NativeGitPlaintextStore({
        bootstrap: "remote",
        cacheDir: localCache,
        gitBinary: control.binary,
        lockTimeoutMs: 5_000,
        publication: "localFirst",
        remote: url,
      })
      const localDb = await GitDb.open({ store: localStore })
      const localStart = (await control.calls()).length
      await localDb.table(Item).insert({ id: "l1", label: "local" })
      const localCommitCalls = (await control.calls()).slice(localStart)
      const localUpdateCall = localCommitCalls.find(
        (line) => line.includes("update-ref --stdin") && line.includes("core.filesRefLockTimeout="),
      )
      expect(localUpdateCall).toContain("core.filesRefLockTimeout=0")
    })
  })

  describe("single-ref authoritativeRefLockMs and groupFenceMs across modes", () => {
    it("honors zero, ~1 s override, and release-before-expiry for authoritativeRefLockMs", async () => {
      const dir = await scratch()
      const cacheDir = join(dir, "cache.git")
      const { remote, url } = await bareRemote()
      const { db: zeroDb, store: zeroStore } = await seedDatabase(cacheDir, url, remote.ref, "z0", {
        lockTimeoutMs: 0,
      })

      // Immediate refusal (0 ms) when guard is held; nothing published.
      const beforeTip = await remoteTip(remote)
      const held = await holdLock(cacheDir, zeroStore.localCommittedRef)
      const zeroStart = Date.now()
      await expect(zeroDb.table(Item).insert({ id: "z1", label: "nope" })).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof NativeGitModeConflictError &&
          error.message.includes("for 0 ms") &&
          error.message.includes("nothing was published"),
      )
      expect(Date.now() - zeroStart).toBeLessThan(3_000)
      expect(await remoteTip(remote)).toBe(beforeTip)
      expect(await zeroStore.readPendingPublication()).toBeNull()

      // Individual override (~900 ms) beats 60_000 ms shorthand.
      const overrideStore = new NativeGitPlaintextStore({
        cacheDir,
        lockTimeoutMs: 60_000,
        lockTimeouts: { authoritativeRefLockMs: 900 },
        publication: "remoteAuthoritative",
        remote: url,
      })
      const overrideDb = await GitDb.open({ store: overrideStore })
      const waitStart = Date.now()
      await expect(
        overrideDb.table(Item).insert({ id: "o1", label: "timed-out" }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof NativeGitModeConflictError && error.message.includes("for 900 ms"),
      )
      const elapsed = Date.now() - waitStart
      expect(elapsed).toBeGreaterThanOrEqual(700)
      expect(elapsed).toBeLessThan(5_000)
      expect(await remoteTip(remote)).toBe(beforeTip)

      // When the lock is released before timeout expires, publication succeeds.
      const releaseStore = new NativeGitPlaintextStore({
        cacheDir,
        lockTimeouts: { authoritativeRefLockMs: 2_500 },
        publication: "remoteAuthoritative",
        remote: url,
      })
      const releaseDb = await GitDb.open({ store: releaseStore })
      const timer = setTimeout(() => {
        void releaseLock(held)
      }, 300)
      try {
        await releaseDb.table(Item).insert({ id: "r1", label: "published" })
      } finally {
        clearTimeout(timer)
      }
      expect(await remoteTip(remote)).not.toBe(beforeTip)
      expect(await releaseDb.table(Item).first({ id: "r1" })).toEqual({
        id: "r1",
        label: "published",
      })
    })

    it("honors groupFenceMs in remoteAuthoritative, sync, and localFirst flush and releases earlier locks", async () => {
      const dir = await scratch()
      const cacheDir = join(dir, "cache.git")
      const { remote, url } = await bareRemote()
      const { db: authDb, store: authStore } = await seedDatabase(cacheDir, url, remote.ref, "f0", {
        lockTimeoutMs: 60_000,
        lockTimeouts: { groupFenceMs: 0 },
      })

      const beforeTip = await remoteTip(remote)
      const fenceLock = await holdLock(cacheDir, groupFenceRef(remote.ref))

      // 1. remoteAuthoritative: groupFenceMs: 0 beats 60_000 shorthand, releases guard lock.
      const authStart = Date.now()
      await expect(authDb.table(Item).insert({ id: "f1", label: "blocked" })).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof GitDbStorageError && error.message.includes("within 0 ms"),
      )
      expect(Date.now() - authStart).toBeLessThan(3_000)
      expect(await remoteTip(remote)).toBe(beforeTip)
      await assertLockFree(cacheDir, authStore.localCommittedRef)

      // 2. remoteAuthoritative with ~900 ms fence timeout waits ~900 ms then fails cleanly.
      const slowFenceStore = new NativeGitPlaintextStore({
        cacheDir,
        lockTimeoutMs: 60_000,
        lockTimeouts: { groupFenceMs: 900 },
        publication: "remoteAuthoritative",
        remote: url,
      })
      const slowFenceDb = await GitDb.open({ store: slowFenceStore })
      const slowStart = Date.now()
      await expect(
        slowFenceDb.table(Item).insert({ id: "f2", label: "blocked" }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof GitDbStorageError && error.message.includes("within 900 ms"),
      )
      const slowElapsed = Date.now() - slowStart
      expect(slowElapsed).toBeGreaterThanOrEqual(700)
      expect(slowElapsed).toBeLessThan(5_000)
      expect(await remoteTip(remote)).toBe(beforeTip)
      await assertLockFree(cacheDir, slowFenceStore.localCommittedRef)

      // 3. sync mode: groupFenceMs: 0 fails immediately and releases sync guard lock.
      const syncStore = new NativeGitPlaintextStore({
        cacheDir,
        lockTimeoutMs: 60_000,
        lockTimeouts: { groupFenceMs: 0 },
        publication: "sync",
        remote: url,
      })
      const syncDb = await GitDb.open({ store: syncStore })
      const syncStart = Date.now()
      await expect(syncDb.table(Item).insert({ id: "f3", label: "blocked" })).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof GitDbStorageError && error.message.includes("within 0 ms"),
      )
      expect(Date.now() - syncStart).toBeLessThan(3_000)
      expect(await remoteTip(remote)).toBe(beforeTip)
      await assertLockFree(cacheDir, syncStore.localCommittedRef)

      // 4. localFirst mode: local commit succeeds immediately; flush respects groupFenceMs: 0.
      const localStore = new NativeGitPlaintextStore({
        bootstrap: "remote",
        cacheDir,
        lockTimeoutMs: 60_000,
        lockTimeouts: { groupFenceMs: 0 },
        publication: "localFirst",
        remote: url,
      })
      const localDb = await GitDb.open({ store: localStore })
      await localDb.table(Item).insert({ id: "f4", label: "local-ok" })
      const flushStart = Date.now()
      const flushResult = await localStore.flush()
      expect(Date.now() - flushStart).toBeLessThan(3_000)
      expect(flushResult.status).toBe("rejected")
      if (flushResult.status === "rejected" && flushResult.publication.status === "rejected") {
        expect(flushResult.publication.error.message).toContain("within 0 ms")
      }
      expect(await remoteTip(remote)).toBe(beforeTip)
      expect((await localStore.readSyncStatus()).pendingCommits).toBe(1)

      // Releasing the fence lets flush publish the pending local commit.
      await releaseLock(fenceLock)
      const flushedAfter = await localStore.flush()
      expect(flushedAfter.status).toBe("confirmed")
      expect(await remoteTip(remote)).not.toBe(beforeTip)
    })
  })

  describe("cross-database groups, lifecycle fences, and move destination inheritance", () => {
    it("uses each participant's own timeouts and releases all earlier locks on refusal", async () => {
      const dir = await scratch()
      const cacheDir = join(dir, "cache.git")
      const { remote, url } = await bareRemote({ refFormat: "reftable" })
      const refA = "refs/gitdb-test/a"
      const refB = "refs/gitdb-test/b"
      const { db: dbA, store: storeA } = await seedDatabase(cacheDir, url, refA, "a0", {
        lockTimeoutMs: 60_000,
      })
      const { db: dbB, store: storeB } = await seedDatabase(cacheDir, url, refB, "b0", {
        lockTimeoutMs: 60_000,
        lockTimeouts: { groupFenceMs: 0 },
      })

      const tipA = await remoteTip(remote, refA)
      const tipB = await remoteTip(remote, refB)
      const heldFenceB = await holdLock(cacheDir, groupFenceRef(refB))

      const started = Date.now()
      await expect(
        transactAcross({ a: dbA, b: dbB }, async (tx) => {
          await tx.a.table(Item).insert({ id: "a1", label: "v1" })
          await tx.b.table(Item).insert({ id: "b1", label: "v1" })
        }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof GitDbStorageError && error.message.includes("within 0 ms"),
      )
      expect(Date.now() - started).toBeLessThan(3_000)

      // Nothing published, no pending group recorded, and every earlier lock released.
      expect(await remoteTip(remote, refA)).toBe(tipA)
      expect(await remoteTip(remote, refB)).toBe(tipB)
      expect(await readPendingGroupPublications({ cacheDir })).toEqual([])
      await assertLockFree(cacheDir, storeA.localCommittedRef)
      await assertLockFree(cacheDir, groupFenceRef(refA))
      await assertLockFree(cacheDir, storeB.localCommittedRef)
      await releaseLock(heldFenceB)
    })

    it("honors lifecycleFenceMs on deleteDatabase and inherits source settings on moveDatabase destination", async () => {
      const dir = await scratch()
      const cacheDir = join(dir, "cache.git")
      const { remote, url } = await bareRemote({ refFormat: "reftable" })
      const delRef = "refs/gitdb-test/del"
      const srcRef = "refs/gitdb-test/src"
      const dstRef = "refs/gitdb-test/dst"

      // 1. Delete with lifecycleFenceMs: 0 fails immediately and releases guard + group fence.
      const { db: delDb, store: delStore } = await seedDatabase(cacheDir, url, delRef, "d0", {
        lockTimeoutMs: 60_000,
        lockTimeouts: { lifecycleFenceMs: 0 },
      })
      const delTip = await remoteTip(remote, delRef)
      expect(delTip).not.toBeNull()
      const heldDelLifecycle = await holdLock(cacheDir, lifecycleFenceRef(delRef))
      const delStart = Date.now()
      await expect(deleteDatabase(delDb, { expectedRevision: delTip as string })).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof GitDbStorageError && error.message.includes("within 0 ms"),
      )
      expect(Date.now() - delStart).toBeLessThan(3_000)
      expect(await remoteTip(remote, delRef)).toBe(delTip)
      expect(await readPendingGroupPublications({ cacheDir })).toEqual([])
      await assertLockFree(cacheDir, delStore.localCommittedRef)
      await assertLockFree(cacheDir, groupFenceRef(delRef))
      await releaseLock(heldDelLifecycle)

      // 2. Move destination inherits source's snapshotted lockTimeouts (both groupFenceMs and lifecycleFenceMs).
      const mutableSrcTimeouts = { groupFenceMs: 0, lifecycleFenceMs: 0 }
      // A move must also preserve identities supplied through prototype getters.
      class Identity {
        get name() {
          return "Move fixture"
        }
        get email() {
          return "move@example.invalid"
        }
      }
      const { db: srcDb, store: srcStore } = await seedDatabase(cacheDir, url, srcRef, "m0", {
        identity: new Identity(),
        lockTimeoutMs: 60_000,
        lockTimeouts: mutableSrcTimeouts,
      })
      // Mutate caller's object after source construction to verify sibling snapshot immunity.
      mutableSrcTimeouts.groupFenceMs = 60_000
      mutableSrcTimeouts.lifecycleFenceMs = 60_000
      const srcTip = await remoteTip(remote, srcRef)
      expect(srcTip).not.toBeNull()

      // Hold destination's group fence -> move fails immediately (0 ms) and releases earlier locks.
      const heldDstGroup = await holdLock(cacheDir, groupFenceRef(dstRef))
      const moveGroupStart = Date.now()
      await expect(
        moveDatabase(srcDb, { expectedRevision: srcTip as string, to: dstRef }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof GitDbStorageError && error.message.includes("within 0 ms"),
      )
      expect(Date.now() - moveGroupStart).toBeLessThan(3_000)
      expect(await remoteTip(remote, srcRef)).toBe(srcTip)
      expect(await remoteTip(remote, dstRef)).toBeNull()
      await assertLockFree(cacheDir, srcStore.localCommittedRef)
      await assertLockFree(cacheDir, groupFenceRef(srcRef))
      await releaseLock(heldDstGroup)

      // Hold destination's lifecycle fence -> move fails immediately (0 ms) and releases earlier locks.
      const heldDstLifecycle = await holdLock(cacheDir, lifecycleFenceRef(dstRef))
      const moveLifeStart = Date.now()
      await expect(
        moveDatabase(srcDb, { expectedRevision: srcTip as string, to: dstRef }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof GitDbStorageError && error.message.includes("within 0 ms"),
      )
      expect(Date.now() - moveLifeStart).toBeLessThan(3_000)
      expect(await remoteTip(remote, srcRef)).toBe(srcTip)
      expect(await remoteTip(remote, dstRef)).toBeNull()
      expect(await readPendingGroupPublications({ cacheDir })).toEqual([])
      await assertLockFree(cacheDir, srcStore.localCommittedRef)
      await assertLockFree(cacheDir, groupFenceRef(srcRef))
      await assertLockFree(cacheDir, groupFenceRef(dstRef))
      await assertLockFree(cacheDir, lifecycleFenceRef(srcRef))
      await releaseLock(heldDstLifecycle)

      // Once both fences are free, the same handle and identity can complete the move.
      await moveDatabase(srcDb, { expectedRevision: srcTip as string, to: dstRef })
      expect(await remoteTip(remote, srcRef)).toBeNull()
      expect(await remoteTip(remote, dstRef)).toBe(srcTip)
    })
  })

  describe("standalone resolveGroupPublication timeouts, retries, and release", () => {
    it("honors recoveryGuardMs and groupFenceMs on pending group recovery, and settles after release", async () => {
      const dir = await scratch()
      const cacheDir = join(dir, "cache.git")
      const { remote, url } = await bareRemote({ refFormat: "reftable" })
      const control = await gitControl(dir, {
        noPush: { pattern: '*" push --atomic "*', script: "exit 128" },
      })
      const refA = "refs/gitdb-test/rec-a"
      const refB = "refs/gitdb-test/rec-b"
      const { db: dbA } = await seedDatabase(cacheDir, url, refA, "ra0", {
        gitBinary: control.binary,
      })
      const { db: dbB } = await seedDatabase(cacheDir, url, refB, "rb0", {
        gitBinary: control.binary,
      })

      const tipA = await remoteTip(remote, refA)
      const tipB = await remoteTip(remote, refB)

      // Create an armed pending group whose push had an uncertain outcome.
      await control.arm("noPush")
      let transactionId = ""
      await expect(
        transactAcross({ a: dbA, b: dbB }, async (tx) => {
          await tx.a.table(Item).insert({ id: "ra1", label: "v1" })
          await tx.b.table(Item).insert({ id: "rb1", label: "v1" })
        }),
      ).rejects.toSatisfy((error: unknown) => {
        if (!(error instanceof GitDbGroupPublicationUncertainError)) return false
        transactionId = error.transactionId
        return true
      })
      await control.disarm("noPush")

      const [pending] = await readPendingGroupPublications({ cacheDir })
      expect(pending?.transactionId).toBe(transactionId)
      expect(pending?.armed).toBe(true)
      const guardA = groupGuardRef(pending?.remoteKey ?? "", refA)

      // 1. Held participant guard with recoveryGuardMs: 0 fails immediately; group stays pending.
      const heldGuardA = await holdLock(cacheDir, guardA)
      const zeroGuardStart = Date.now()
      await expect(
        resolveGroupPublication({
          cacheDir,
          lockTimeoutMs: 60_000,
          lockTimeouts: { recoveryGuardMs: 0 },
          remote: url,
          retry: true,
          transactionId,
        }),
      ).rejects.toThrow(GitDbStorageError)
      expect(Date.now() - zeroGuardStart).toBeLessThan(3_000)
      expect(await remoteTip(remote, refA)).toBe(tipA)
      expect(await remoteTip(remote, refB)).toBe(tipB)
      expect((await readPendingGroupPublications({ cacheDir })).length).toBe(1)

      // 2. Held participant guard with recoveryGuardMs: 900 waits ~900 ms then fails.
      const waitGuardStart = Date.now()
      await expect(
        resolveGroupPublication({
          cacheDir,
          lockTimeoutMs: 60_000,
          lockTimeouts: { recoveryGuardMs: 900 },
          remote: url,
          retry: true,
          transactionId,
        }),
      ).rejects.toThrow(GitDbStorageError)
      const waitGuardElapsed = Date.now() - waitGuardStart
      expect(waitGuardElapsed).toBeGreaterThanOrEqual(700)
      expect(waitGuardElapsed).toBeLessThan(5_000)
      expect((await readPendingGroupPublications({ cacheDir })).length).toBe(1)
      await releaseLock(heldGuardA)

      // 3. Held group fence with groupFenceMs: 0 fails immediately and releases earlier guard.
      const heldFenceB = await holdLock(cacheDir, groupFenceRef(refB))
      const fenceStart = Date.now()
      await expect(
        resolveGroupPublication({
          cacheDir,
          lockTimeoutMs: 60_000,
          lockTimeouts: { groupFenceMs: 0 },
          remote: url,
          retry: true,
          transactionId,
        }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof GitDbStorageError && error.message.includes("within 0 ms"),
      )
      expect(Date.now() - fenceStart).toBeLessThan(3_000)
      expect((await readPendingGroupPublications({ cacheDir })).length).toBe(1)
      await assertLockFree(cacheDir, guardA)
      await assertLockFree(cacheDir, groupFenceRef(refA))
      await assertLockFree(cacheDir, groupGuardRef(pending?.remoteKey ?? "", refB))

      // 4. Releasing the fence while recovery waits lets retry settle committed.
      const timer = setTimeout(() => {
        void releaseLock(heldFenceB)
      }, 300)
      let resolved: Awaited<ReturnType<typeof resolveGroupPublication>>
      try {
        resolved = await resolveGroupPublication({
          cacheDir,
          lockTimeoutMs: 2_500,
          remote: url,
          retry: true,
          transactionId,
        })
      } finally {
        clearTimeout(timer)
      }
      expect(resolved.status).toBe("committed")
      expect(await readPendingGroupPublications({ cacheDir })).toEqual([])
      expect(await remoteTip(remote, refA)).not.toBe(tipA)
      expect(await remoteTip(remote, refB)).not.toBe(tipB)
    })

    it("honors lifecycleFenceMs on pending lifecycle group recovery and releases earlier locks", async () => {
      const dir = await scratch()
      const cacheDir = join(dir, "cache.git")
      const { remote, url } = await bareRemote({ refFormat: "reftable" })
      const control = await gitControl(dir, {
        noPush: { pattern: '*" push --atomic "*', script: "exit 128" },
      })
      const refLife = "refs/gitdb-test/rec-life"
      const { db: lifeDb } = await seedDatabase(cacheDir, url, refLife, "rl0", {
        gitBinary: control.binary,
      })
      const tipLife = await remoteTip(remote, refLife)
      expect(tipLife).not.toBeNull()

      await control.arm("noPush")
      let transactionId = ""
      await expect(
        deleteDatabase(lifeDb, { expectedRevision: tipLife as string }),
      ).rejects.toSatisfy((error: unknown) => {
        if (!(error instanceof GitDbGroupPublicationUncertainError)) return false
        transactionId = error.transactionId
        return true
      })
      await control.disarm("noPush")

      const [pending] = await readPendingGroupPublications({ cacheDir })
      expect(pending?.transactionId).toBe(transactionId)
      const guardLife = groupGuardRef(pending?.remoteKey ?? "", refLife)

      // Hold lifecycle fence -> resolveGroupPublication fails immediately (0 ms) and releases guard + group fence.
      const heldLifecycle = await holdLock(cacheDir, lifecycleFenceRef(refLife))
      const start = Date.now()
      await expect(
        resolveGroupPublication({
          cacheDir,
          lockTimeoutMs: 60_000,
          lockTimeouts: { lifecycleFenceMs: 0 },
          remote: url,
          retry: true,
          transactionId,
        }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof GitDbStorageError && error.message.includes("within 0 ms"),
      )
      expect(Date.now() - start).toBeLessThan(3_000)
      expect(await remoteTip(remote, refLife)).toBe(tipLife)
      expect((await readPendingGroupPublications({ cacheDir })).length).toBe(1)
      await assertLockFree(cacheDir, guardLife)
      await assertLockFree(cacheDir, groupFenceRef(refLife))

      // Once released, retry commits the deletion cleanly.
      await releaseLock(heldLifecycle)
      const resolved = await resolveGroupPublication({
        cacheDir,
        lockTimeoutMs: 2_000,
        remote: url,
        retry: true,
        transactionId,
      })
      expect(resolved.status).toBe("committed")
      expect(await readPendingGroupPublications({ cacheDir })).toEqual([])
      expect(await remoteTip(remote, refLife)).toBeNull()
    })
  })
})
