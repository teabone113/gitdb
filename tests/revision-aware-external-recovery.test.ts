import { access, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { ConfigError, GitDbStorageError } from "../src/errors.js"
import {
  defineTable,
  GitDb,
  GitDbPublicationPendingError,
  GitDbPublicationUncertainError,
  GitDbRevisionConflictError,
  type NativeGitExternalPendingPublication,
  type NativeGitPlaintextStore,
  NativeGitRecoveryRecordError,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { type BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { DATABASE_REFS } from "./support/database-refs.js"
import { disconnect, gitControl, supportProcess, waitUntil } from "./support/git-control.js"
import { PublicationModeLab, publishedJournal } from "./support/publication-modes.js"

/**
 * Opt-in external persistence and fresh-cache observation-based resolution of
 * single-ref remote-authoritative publication attempts (#62).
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

const Task = defineTable({
  columns: { claimed_by: "STRING", id: "STRING", status: "STRING" },
  name: "tasks",
  primaryKey: "id",
  row: z.object({ claimed_by: z.string(), id: z.string(), status: z.string() }),
})

const TASKS = "SELECT id, status FROM tasks ORDER BY id"
const insertOf = (id: string) =>
  `INSERT INTO tasks (id, status, claimed_by) VALUES ('${id}', 'pending', '')`

const FAULTS = {
  /** Push lands on the remote, then exits non-zero without reporting status (uncertain). */
  uncertainAfterPush: { after: true, pattern: '*" push "*', script: "exit 1" },
  /** Push fails before contacting the remote (uncertain, never landed). */
  uncertainBeforePush: { pattern: '*" push "*', script: "exit 1" },
} as const

describe.each(DATABASE_REFS)("external pending-publication recovery ($name)", {
  timeout: 120_000,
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

  async function seeded() {
    const remote = await lab.remote()
    const legacy = await GitDb.open({
      store: lab.native({ cacheDir: await lab.cacheDir(), remote: remote.url }),
      syncSchema: true,
      tables: [Task],
    })
    await legacy.table(Task).insertMany([
      { claimed_by: "", id: "task-1", status: "pending" },
      { claimed_by: "", id: "task-2", status: "pending" },
    ])
    return { legacy, remote }
  }

  async function remoteHead(remote: BareGitHubRemote): Promise<string | null> {
    const result = await runGitAllowFailure([
      "--git-dir",
      remote.gitDir,
      "rev-parse",
      "--verify",
      "-q",
      remote.ref,
    ])
    return result.exitCode === 0 ? result.stdout.toString("utf8").trim() : null
  }

  async function hasObject(cacheDir: string, oid: string): Promise<boolean> {
    return (await runGitAllowFailure(["--git-dir", cacheDir, "cat-file", "-e", oid])).exitCode === 0
  }

  async function journal(remote: BareGitHubRemote): Promise<readonly string[]> {
    return (await publishedJournal(await lab.phase1Reader(remote))).sql
  }

  const inserts = (sql: readonly string[], id: string) =>
    sql.filter((statement) => statement === insertOf(id)).length

  function freshStore(
    cacheDir: string,
    remoteUrl: string,
    extra: Partial<Parameters<typeof lab.native>[0]> = {},
  ): NativeGitPlaintextStore {
    return lab.native({
      cacheDir,
      publication: "remoteAuthoritative",
      remote: remoteUrl,
      ...extra,
    })
  }

  it("resolves a landed write from a fresh cache after cache loss (remoteTip) without duplicate application", async () => {
    const { remote } = await seeded()
    const base = await remote.head()
    const originalCache = await lab.cacheDir()
    const control = await gitControl(await lab.scratch("git"), FAULTS)
    const persisted: string[] = []

    const store = freshStore(originalCache, remote.url, {
      gitBinary: control.binary,
      persistPendingPublication: async (record) => {
        persisted.push(JSON.stringify(record))
      },
    })
    const db = await GitDb.open({ store })

    await control.arm("uncertainAfterPush")
    await expect(db.execute(insertOf("task-landed"))).rejects.toThrow(
      GitDbPublicationUncertainError,
    )
    await control.disarm("uncertainAfterPush")

    expect(persisted).toHaveLength(1)
    const record = JSON.parse(persisted[0] as string) as NativeGitExternalPendingPublication
    expect(record.kind).toBe("gitdb.externalRemotePublicationAttempt")
    expect(record.version).toBe(1)
    expect(record.operation).toBe("write")
    expect(record.expectedRevision).toBe(base)
    expect(record.candidateRevision).toBe(await remote.head())

    // Simulate total loss of the original cache.
    await rm(originalCache, { force: true, recursive: true })

    // Open a completely fresh cache and resolve the externally persisted record.
    const replacementCache = await lab.cacheDir()
    const resolver = freshStore(replacementCache, remote.url)
    const resolution = await resolver.resolvePendingPublication({ record })

    expect(resolution).toMatchObject({
      attemptId: record.attemptId,
      candidateRevision: record.candidateRevision,
      evidence: "remoteTip",
      expectedRevision: base,
      historyViolation: null,
      observation: { revision: record.candidateRevision, status: "observed" },
      observedRevision: record.candidateRevision,
      status: "committed",
    })

    // Fresh cache observation does not create local pending/settled refs.
    expect(await resolver.readPendingPublication()).toBeNull()

    // Reopening from the fresh cache sees the landed write once (caller does not re-apply).
    const reopened = await GitDb.open({ store: resolver })
    expect(await reopened.query(TASKS)).toEqual([
      { id: "task-1", status: "pending" },
      { id: "task-2", status: "pending" },
      { id: "task-landed", status: "pending" },
    ])
    expect(inserts(await journal(remote), "task-landed")).toBe(1)
  })

  it("resolves a landed write from a fresh cache when a later descendant has advanced the remote (remoteAncestry)", async () => {
    const { legacy, remote } = await seeded()
    const base = await remote.head()
    const originalCache = await lab.cacheDir()
    const control = await gitControl(await lab.scratch("git"), FAULTS)
    const persisted: string[] = []

    const store = freshStore(originalCache, remote.url, {
      gitBinary: control.binary,
      persistPendingPublication: (record) => {
        persisted.push(JSON.stringify(record))
      },
    })
    const db = await GitDb.open({ store })

    await control.arm("uncertainAfterPush")
    await expect(db.execute(insertOf("task-ancestry"))).rejects.toThrow(
      GitDbPublicationUncertainError,
    )
    await control.disarm("uncertainAfterPush")

    const record = JSON.parse(persisted[0] as string) as NativeGitExternalPendingPublication
    await rm(originalCache, { force: true, recursive: true })

    // Another writer advances the remote on top of the landed candidate.
    const otherCache = await lab.cacheDir()
    const otherDb = await GitDb.open({ store: freshStore(otherCache, remote.url) })
    await otherDb.execute(insertOf("task-after"))
    const descendant = await remote.head()
    expect(descendant).not.toBe(record.candidateRevision)
    void legacy

    const resolver = freshStore(await lab.cacheDir(), remote.url)
    const resolution = await resolver.resolvePendingPublication({ record })
    expect(resolution).toMatchObject({
      attemptId: record.attemptId,
      candidateRevision: record.candidateRevision,
      evidence: "remoteAncestry",
      expectedRevision: base,
      historyViolation: null,
      observation: { revision: descendant, status: "observed" },
      observedRevision: descendant,
      status: "committed",
    })
    expect(inserts(await journal(remote), "task-ancestry")).toBe(1)
    expect(inserts(await journal(remote), "task-after")).toBe(1)
  })

  it("reports unknown while original base is current after cache loss, then cleanly excludes after a disjoint append-only advance", async () => {
    const { remote } = await seeded()
    const base = await remote.head()
    const originalCache = await lab.cacheDir()
    const control = await gitControl(await lab.scratch("git"), FAULTS)
    const persisted: string[] = []

    const store = freshStore(originalCache, remote.url, {
      gitBinary: control.binary,
      persistPendingPublication: (record) => {
        persisted.push(JSON.stringify(record))
      },
    })
    const db = await GitDb.open({ store })

    await control.arm("uncertainBeforePush")
    await expect(db.execute(insertOf("task-lost"))).rejects.toThrow(GitDbPublicationUncertainError)
    await control.disarm("uncertainBeforePush")

    const record = JSON.parse(persisted[0] as string) as NativeGitExternalPendingPublication
    expect(await remote.head()).toBe(base)

    // Delete the original cache: the candidate commit object is now completely gone.
    await rm(originalCache, { force: true, recursive: true })

    const replacementCache = await lab.cacheDir()
    const resolver = freshStore(replacementCache, remote.url)

    // 1. Original base is still current -> unknown (remoteAtExpected), no blind retry.
    const first = await resolver.resolvePendingPublication({ record })
    expect(first).toMatchObject({
      observed: { revision: base, status: "observed" },
      reason: "remoteAtExpected",
      record,
      retried: false,
      status: "unknown",
    })
    expect(await hasObject(replacementCache, record.candidateRevision)).toBe(false)
    expect(await remote.head()).toBe(base)

    // 2. Another writer advances the remote append-only past `base` without `candidate`.
    const otherDb = await GitDb.open({ store: freshStore(await lab.cacheDir(), remote.url) })
    await otherDb.execute(insertOf("task-other"))
    const advanced = await remote.head()
    expect(advanced).not.toBe(base)

    // 3. Fresh cache now cleanly proves exclusion (`notCommitted` / `excluded`).
    const second = await resolver.resolvePendingPublication({ record })
    expect(second).toMatchObject({
      attemptId: record.attemptId,
      candidateRevision: record.candidateRevision,
      evidence: "excluded",
      expectedRevision: base,
      historyViolation: null,
      observation: { revision: advanced, status: "observed" },
      observedRevision: advanced,
      status: "notCommitted",
    })

    // 4. Only after definite exclusion does the caller re-open and apply the logical write once.
    const reopened = await GitDb.open({ store: resolver })
    await reopened.execute(insertOf("task-lost"))
    expect(inserts(await journal(remote), "task-lost")).toBe(1)
    expect(inserts(await journal(remote), "task-other")).toBe(1)
  })

  it("handles create-only initialization records across absent (unknown), excluded, and landed states", async () => {
    const remote = await lab.remote()
    // Delete the initial ref so the database ref is truly absent (create-only).
    await runGit(["--git-dir", remote.gitDir, "update-ref", "-d", remote.ref])
    const originalCache = await lab.cacheDir()
    const control = await gitControl(await lab.scratch("git"), FAULTS)
    const persisted: string[] = []

    const store = freshStore(originalCache, remote.url, {
      gitBinary: control.binary,
      persistPendingPublication: (record) => {
        persisted.push(JSON.stringify(record))
      },
    })

    await control.arm("uncertainBeforePush")
    await expect(GitDb.open({ initialize: "ifMissing", store })).rejects.toThrow(
      GitDbPublicationUncertainError,
    )
    await control.disarm("uncertainBeforePush")

    const record = JSON.parse(persisted[0] as string) as NativeGitExternalPendingPublication
    expect(record.operation).toBe("initialize")
    expect(record.expectedRevision).toBeNull()
    await rm(originalCache, { force: true, recursive: true })

    const resolver = freshStore(await lab.cacheDir(), remote.url)
    expect(await resolver.resolvePendingPublication({ record })).toMatchObject({
      observed: { revision: null, status: "observed" },
      reason: "remoteAtExpected",
      record,
      retried: false,
      status: "unknown",
    })

    // Another writer initializes the remote ref instead.
    await GitDb.open({
      initialize: "ifMissing",
      store: freshStore(await lab.cacheDir(), remote.url),
    })
    const created = await remote.head()
    expect(await resolver.resolvePendingPublication({ record })).toMatchObject({
      attemptId: record.attemptId,
      candidateRevision: record.candidateRevision,
      evidence: "excluded",
      expectedRevision: null,
      observedRevision: created,
      status: "notCommitted",
    })
  })

  it("does not accept a forged GitDB-Attempt trailer on a different commit SHA as proof of commit", async () => {
    const { remote } = await seeded()
    const base = await remote.head()
    const originalCache = await lab.cacheDir()
    const control = await gitControl(await lab.scratch("git"), FAULTS)
    const persisted: string[] = []

    const store = freshStore(originalCache, remote.url, {
      gitBinary: control.binary,
      persistPendingPublication: (record) => {
        persisted.push(JSON.stringify(record))
      },
    })
    const db = await GitDb.open({ store })

    await control.arm("uncertainBeforePush")
    await expect(db.execute(insertOf("task-real"))).rejects.toThrow(GitDbPublicationUncertainError)
    await control.disarm("uncertainBeforePush")

    const record = JSON.parse(persisted[0] as string) as NativeGitExternalPendingPublication
    await rm(originalCache, { force: true, recursive: true })

    // Create a different commit descending from `base` whose message carries the exact same
    // `GitDB-Attempt:` trailer, and advance the bare remote ref to it.
    const tree = (await runGit(["--git-dir", remote.gitDir, "rev-parse", `${base}^{tree}`])).stdout
      .toString("utf8")
      .trim()
    const forged = (
      await runGit([
        "--git-dir",
        remote.gitDir,
        "commit-tree",
        tree,
        "-p",
        base,
        "-m",
        `forged commit\n\nGitDB-Attempt: ${record.attemptId}`,
      ])
    ).stdout
      .toString("utf8")
      .trim()
    expect(forged).not.toBe(record.candidateRevision)
    await runGit(["--git-dir", remote.gitDir, "update-ref", remote.ref, forged, base])

    const resolver = freshStore(await lab.cacheDir(), remote.url)
    const resolution = await resolver.resolvePendingPublication({ record })
    expect(resolution).toMatchObject({
      attemptId: record.attemptId,
      candidateRevision: record.candidateRevision,
      evidence: "excluded",
      expectedRevision: base,
      observedRevision: forged,
      status: "notCommitted",
    })
  })

  it("distinguishes deleted, rewritten, unavailable, and shallow/incomplete remotes", async () => {
    const { remote } = await seeded()
    const base = await remote.head()
    const originalCache = await lab.cacheDir()
    const control = await gitControl(await lab.scratch("git"), FAULTS)
    const persisted: string[] = []

    const store = freshStore(originalCache, remote.url, {
      gitBinary: control.binary,
      persistPendingPublication: (record) => {
        persisted.push(JSON.stringify(record))
      },
    })
    const db = await GitDb.open({ store })

    await control.arm("uncertainBeforePush")
    await expect(db.execute(insertOf("task-v"))).rejects.toThrow(GitDbPublicationUncertainError)
    await control.disarm("uncertainBeforePush")

    const record = JSON.parse(persisted[0] as string) as NativeGitExternalPendingPublication
    await rm(originalCache, { force: true, recursive: true })

    // 1. Unavailable remote -> unknown (remoteUnavailable).
    const restore = await disconnect(remote)
    try {
      const offlineResolver = freshStore(await lab.cacheDir(), remote.url)
      expect(await offlineResolver.resolvePendingPublication({ record })).toMatchObject({
        observed: { status: "unknown" },
        reason: "remoteUnavailable",
        record,
        retried: false,
        status: "unknown",
      })
    } finally {
      await restore()
    }

    // 2. Shallow cache -> unknown (historyIncomplete).
    const shallowCache = await lab.cacheDir()
    const shallowResolver = freshStore(shallowCache, remote.url)
    await shallowResolver.resolveDatabaseIdentity()
    await writeFile(join(shallowCache, "shallow"), `${base}\n`, "utf8")
    expect(await shallowResolver.resolvePendingPublication({ record })).toMatchObject({
      observed: { revision: base, status: "observed" },
      reason: "historyIncomplete",
      record,
      retried: false,
      status: "unknown",
    })

    // 3. Rewritten remote (unrelated root commit) -> historyViolation (rewritten).
    const tree = (await runGit(["--git-dir", remote.gitDir, "rev-parse", `${base}^{tree}`])).stdout
      .toString("utf8")
      .trim()
    const orphan = (
      await runGit(["--git-dir", remote.gitDir, "commit-tree", tree, "-m", "rewritten root"])
    ).stdout
      .toString("utf8")
      .trim()
    await runGit(["--git-dir", remote.gitDir, "update-ref", remote.ref, orphan, base])

    const rewriteResolver = freshStore(await lab.cacheDir(), remote.url)
    const rewriteResult = await rewriteResolver.resolvePendingPublication({ record })
    expect(rewriteResult).toMatchObject({
      historyViolation: {
        kind: "rewritten",
        observedRevision: orphan,
      },
      kind: "rewritten",
      observedRevision: orphan,
      record: {
        ...record,
        historyViolation: {
          kind: "rewritten",
          observedRevision: orphan,
        },
      },
      status: "historyViolation",
    })

    // 4. Deleted remote ref -> historyViolation (deleted).
    await runGit(["--git-dir", remote.gitDir, "update-ref", "-d", remote.ref, orphan])
    const deleteResolver = freshStore(await lab.cacheDir(), remote.url)
    const deleteResult = await deleteResolver.resolvePendingPublication({ record })
    expect(deleteResult).toMatchObject({
      historyViolation: {
        kind: "deleted",
        observedRevision: null,
      },
      kind: "deleted",
      observedRevision: null,
      record: {
        ...record,
        historyViolation: {
          kind: "deleted",
          observedRevision: null,
        },
      },
      status: "historyViolation",
    })
  })

  it("rejects malformed, mismatched, tampered, and unsupported external-resolution inputs", async () => {
    const { remote } = await seeded()
    const otherRemote = await lab.remote()
    const base = await remote.head()
    const persisted: NativeGitExternalPendingPublication[] = []

    const store = freshStore(await lab.cacheDir(), remote.url, {
      persistPendingPublication: (record) => {
        persisted.push(record)
      },
    })
    const db = await GitDb.open({ store })
    await db.execute(insertOf("task-valid"))
    const valid = persisted[0] as NativeGitExternalPendingPublication

    const fresh = freshStore(await lab.cacheDir(), remote.url)

    // Observation-only: retry: true and attemptId combination are refused with ConfigError.
    await expect(
      fresh.resolvePendingPublication({
        record: valid,
        retry: true,
      } as unknown as Parameters<NativeGitPlaintextStore["resolvePendingPublication"]>[0]),
    ).rejects.toThrow(ConfigError)
    await expect(
      fresh.resolvePendingPublication({
        attemptId: valid.attemptId,
        record: valid,
      } as unknown as Parameters<NativeGitPlaintextStore["resolvePendingPublication"]>[0]),
    ).rejects.toThrow(ConfigError)

    // Malformed / unsupported version / extra field / equal expected & candidate.
    for (const bad of [
      null,
      {},
      { ...valid, version: 2 },
      { ...valid, kind: "gitdb.other" },
      { ...valid, attemptId: "not-hex" },
      { ...valid, candidateRevision: "short" },
      { ...valid, extra: true },
      { ...valid, candidateRevision: base, expectedRevision: base },
    ]) {
      await expect(
        fresh.resolvePendingPublication({
          record: bad as NativeGitExternalPendingPublication,
        }),
      ).rejects.toThrow(NativeGitRecoveryRecordError)
    }

    // Mismatched repository, ref, or prefix.
    const otherStore = freshStore(await lab.cacheDir(), otherRemote.url)
    await expect(otherStore.resolvePendingPublication({ record: valid })).rejects.toThrow(
      NativeGitRecoveryRecordError,
    )
    const otherPrefixStore = freshStore(await lab.cacheDir(), remote.url, {
      prefix: "gitdb/other",
    })
    await expect(otherPrefixStore.resolvePendingPublication({ record: valid })).rejects.toThrow(
      NativeGitRecoveryRecordError,
    )
    const otherRefStore = lab.native({
      branch: "other-branch",
      cacheDir: await lab.cacheDir(),
      publication: "remoteAuthoritative",
      remote: remote.url,
    })
    await expect(otherRefStore.resolvePendingPublication({ record: valid })).rejects.toThrow(
      NativeGitRecoveryRecordError,
    )

    // Tampered record: valid candidate SHA on remote, but wrong attemptId or wrong expectedRevision.
    await expect(
      fresh.resolvePendingPublication({
        record: { ...valid, attemptId: "a".repeat(32) },
      }),
    ).rejects.toThrow(NativeGitRecoveryRecordError)
    await expect(
      fresh.resolvePendingPublication({
        record: { ...valid, expectedRevision: null },
      }),
    ).rejects.toThrow(NativeGitRecoveryRecordError)
  })

  it("refuses the push with clean same-cache state when persistPendingPublication fails", async () => {
    const { remote } = await seeded()
    const base = await remote.head()
    const cache = await lab.cacheDir()
    let shouldFail = true
    const hookCause = new Error("external durable store unavailable")
    const seen: NativeGitExternalPendingPublication[] = []

    const store = freshStore(cache, remote.url, {
      persistPendingPublication: async (record) => {
        seen.push(record)
        if (shouldFail) {
          throw hookCause
        }
      },
    })
    const db = await GitDb.open({ store })

    const err = await db.execute(insertOf("task-blocked-by-hook")).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(GitDbStorageError)
    expect((err as Error).cause).toBe(hookCause)

    expect(seen).toHaveLength(1)
    const refusedAttemptId = seen[0]?.attemptId as string

    // Push never ran; remote HEAD is untouched.
    expect(await remoteHead(remote)).toBe(base)

    // Same-cache state is completely clean: no pending attempt, no settled outcome, not blocked.
    expect(await store.readPendingPublication()).toBeNull()
    expect(await store.resolvePendingPublication()).toEqual({ status: "none" })
    expect(await store.resolvePendingPublication({ attemptId: refusedAttemptId })).toEqual({
      attemptId: refusedAttemptId,
      status: "notFound",
    })
    expect(db.getRevision()?.revision).toBe(base)

    // Once external persistence recovers, subsequent writes on the same handle/cache succeed.
    shouldFail = false
    await db.execute(insertOf("task-after-hook-recovery"))
    expect(await remoteHead(remote)).not.toBe(base)
    expect(await store.readPendingPublication()).toBeNull()
    expect(inserts(await journal(remote), "task-blocked-by-hook")).toBe(0)
    expect(inserts(await journal(remote), "task-after-hook-recovery")).toBe(1)
  })

  it("preserves same-cache persistence, lease conflict, pending block, and recovery guarantees in opt-in mode", async () => {
    const { remote } = await seeded()
    const cache = await lab.cacheDir()
    const control = await gitControl(await lab.scratch("git"), FAULTS)
    const persisted: NativeGitExternalPendingPublication[] = []

    const store = freshStore(cache, remote.url, {
      gitBinary: control.binary,
      persistPendingPublication: (record) => {
        persisted.push(record)
      },
    })
    const db = await GitDb.open({ store })

    // 1. Ordinary write succeeds and settles locally.
    await db.execute(insertOf("task-ok"))
    expect(persisted).toHaveLength(1)
    expect(await store.readPendingPublication()).toBeNull()
    expect(
      await store.resolvePendingPublication({
        attemptId: (persisted[0] as NativeGitExternalPendingPublication).attemptId,
      }),
    ).toMatchObject({
      evidence: "acknowledgement",
      status: "committed",
    })

    // 2. Lease conflict settles locally as notCommitted/conflict.
    const competing = await GitDb.open({ store: freshStore(await lab.cacheDir(), remote.url) })
    await competing.execute(insertOf("task-competing"))
    await expect(db.execute(insertOf("task-conflict"))).rejects.toThrow(GitDbRevisionConflictError)
    expect(persisted).toHaveLength(2)
    expect(await store.readPendingPublication()).toBeNull()
    expect(
      await store.resolvePendingPublication({
        attemptId: (persisted[1] as NativeGitExternalPendingPublication).attemptId,
      }),
    ).toMatchObject({
      evidence: "conflict",
      status: "notCommitted",
    })

    // Refresh to continue.
    await db.refresh()

    // 3. Uncertain push stays pending locally, blocks a new write BEFORE invoking the hook,
    //    and can be resolved on the same cache via `{ record }` or `{ retry: true }`.
    await control.arm("uncertainBeforePush")
    await expect(db.execute(insertOf("task-uncertain"))).rejects.toThrow(
      GitDbPublicationUncertainError,
    )
    await control.disarm("uncertainBeforePush")
    expect(persisted).toHaveLength(3)
    const uncertainRecord = persisted[2] as NativeGitExternalPendingPublication

    expect(await store.readPendingPublication()).toMatchObject({
      attemptId: uncertainRecord.attemptId,
      candidateRevision: uncertainRecord.candidateRevision,
    })

    // Second write is refused by the local pending attempt WITHOUT calling persistPendingPublication.
    await expect(db.execute(insertOf("task-blocked"))).rejects.toThrow(GitDbPublicationPendingError)
    expect(persisted).toHaveLength(3)

    // Observing via `{ record }` on the same cache returns unknown without clearing pending.
    expect(await store.resolvePendingPublication({ record: uncertainRecord })).toMatchObject({
      reason: "remoteAtExpected",
      record: uncertainRecord,
      retried: false,
      status: "unknown",
    })
    expect(await store.readPendingPublication()).not.toBeNull()

    // Same-cache explicit retry still works identically and settles the attempt.
    const retried = await store.resolvePendingPublication({ retry: true })
    expect(retried).toMatchObject({
      attemptId: uncertainRecord.attemptId,
      evidence: "acknowledgement",
      status: "committed",
    })
    expect(await store.readPendingPublication()).toBeNull()

    // Calling `{ record }` after same-cache settlement returns the recorded outcome.
    expect(await store.resolvePendingPublication({ record: uncertainRecord })).toEqual(retried)
    expect(inserts(await journal(remote), "task-uncertain")).toBe(1)
  })

  it("rejects persistPendingPublication for non-remoteAuthoritative publication modes", async () => {
    const remote = await lab.remote()
    const hook = () => undefined
    expect(() =>
      lab.native({
        cacheDir: "/tmp/gitdb-unused-sync",
        persistPendingPublication: hook,
        publication: "sync",
        remote: remote.url,
      }),
    ).toThrow(ConfigError)
    expect(() =>
      lab.native({
        cacheDir: "/tmp/gitdb-unused-local",
        persistPendingPublication: hook,
        publication: "localFirst",
        remote: remote.url,
      }),
    ).toThrow(ConfigError)
  })

  async function showAllRefs(cacheDir: string): Promise<string> {
    const listed = await runGitAllowFailure(["--git-dir", cacheDir, "show-ref"])
    return listed.exitCode === 0 ? listed.stdout.toString("utf8") : ""
  }

  async function configAt(cacheDir: string, key: string, value: string): Promise<void> {
    await runGit(["--git-dir", cacheDir, "config", key, value])
  }

  async function oidOf(gitDir: string, rev: string): Promise<string> {
    return (await runGit(["--git-dir", gitDir, "rev-parse", rev])).stdout.toString("utf8").trim()
  }

  it("pins opt-in push to the verified endpoint when origin or symlink changes inside persistPendingPublication, and fails closed on insteadOf injection", async () => {
    const { remote: a } = await seeded()
    const b = await lab.remote()
    const base = await a.head()
    await runGit(["--git-dir", b.gitDir, "fetch", "--no-tags", a.url, `+${a.ref}:${b.ref}`])
    expect(await b.head()).toBe(base)

    // 1. Named remote `origin` switched A -> B inside persistPendingPublication:
    //    push still goes to pinned A, B is untouched, and record resolves as committed on A.
    const cache1 = await lab.cacheDir()
    await freshStore(cache1, a.url).resolveDatabaseIdentity()
    await configAt(cache1, "remote.origin.url", a.url)
    const records1: NativeGitExternalPendingPublication[] = []
    const store1 = freshStore(cache1, "origin", {
      async persistPendingPublication(record) {
        records1.push(record)
        await configAt(cache1, "remote.origin.url", b.url)
      },
    })
    const db1 = await GitDb.open({ store: store1 })
    await db1.execute(insertOf("task-pin-origin"))
    const rec1 = records1[0] as NativeGitExternalPendingPublication
    expect(await a.head()).toBe(rec1.candidateRevision)
    expect(await b.head()).toBe(base)
    expect(
      await freshStore(await lab.cacheDir(), a.url).resolvePendingPublication({ record: rec1 }),
    ).toMatchObject({
      evidence: "remoteTip",
      status: "committed",
    })
    // Resolving rec1 through `origin` (now pointing to B) fails closed.
    await expect(store1.resolvePendingPublication({ record: rec1 })).rejects.toThrow(
      NativeGitRecoveryRecordError,
    )

    // 2. Symlink repointed A -> B inside persistPendingPublication:
    //    push still goes to pinned A, B is untouched; after restart, resolving through the
    //    repointed symlink fails closed with NativeGitRecoveryRecordError.
    const linkDir = await lab.scratch("symlink-remote")
    const linkPath = join(linkDir, "repo-link")
    await symlink(a.gitDir, linkPath)
    const cache2 = await lab.cacheDir()
    const records2: NativeGitExternalPendingPublication[] = []
    const store2 = freshStore(cache2, linkPath, {
      async persistPendingPublication(record) {
        records2.push(record)
        await unlink(linkPath)
        await symlink(b.gitDir, linkPath)
      },
    })
    const db2 = await GitDb.open({ store: store2 })
    await db2.execute(insertOf("task-pin-symlink"))
    const rec2 = records2[0] as NativeGitExternalPendingPublication
    expect(await a.head()).toBe(rec2.candidateRevision)
    expect(await b.head()).toBe(base)
    await expect(
      freshStore(await lab.cacheDir(), linkPath).resolvePendingPublication({ record: rec2 }),
    ).rejects.toThrow(NativeGitRecoveryRecordError)

    // 3. `url.<B>.insteadOf` injected inside persistPendingPublication rewriting the pinned
    //    endpoint: fails closed with GitDbStorageError before recording locally or pushing.
    const headBeforeInsteadOf = await a.head()
    const cache3 = await lab.cacheDir()
    const store3 = freshStore(cache3, a.url, {
      async persistPendingPublication(record) {
        const pinnedPrefix = `file://${record.localRepository?.path}`
        await configAt(cache3, `url.${b.url}.insteadOf`, pinnedPrefix)
      },
    })
    const db3 = await GitDb.open({ store: store3 })
    await expect(db3.execute(insertOf("task-instead-of-injected"))).rejects.toThrow(
      GitDbStorageError,
    )
    expect(await a.head()).toBe(headBeforeInsteadOf)
    expect(await b.head()).toBe(base)
    expect(await store3.readPendingPublication()).toBeNull()
  })

  it("pins external observation and same-cache retry against origin retargeting and symlink swaps", async () => {
    const { remote: a } = await seeded()
    const b = await lab.remote()
    const base = await a.head()
    const cache = await lab.cacheDir()
    const control = await gitControl(await lab.scratch("git"), FAULTS)
    const records: NativeGitExternalPendingPublication[] = []

    const store = freshStore(cache, a.url, {
      gitBinary: control.binary,
      persistPendingPublication: (record) => {
        records.push(record)
      },
    })
    const db = await GitDb.open({ store })
    await control.arm("uncertainAfterPush")
    await expect(db.execute(insertOf("task-pin-obs"))).rejects.toThrow(
      GitDbPublicationUncertainError,
    )
    await control.disarm("uncertainAfterPush")
    const record = records[0] as NativeGitExternalPendingPublication
    expect(await a.head()).toBe(record.candidateRevision)

    // Prepare B with a disjoint commit descending from `base`.
    await runGit(["--git-dir", b.gitDir, "fetch", "--no-tags", a.url, base])
    const tree = await oidOf(b.gitDir, `${base}^{tree}`)
    const disjointB = (
      await runGit([
        "--git-dir",
        b.gitDir,
        "commit-tree",
        tree,
        "-p",
        base,
        "-m",
        "disjoint commit on B",
      ])
    ).stdout
      .toString("utf8")
      .trim()
    await runGit(["--git-dir", b.gitDir, "update-ref", b.ref, disjointB])

    // 1. External observation through `origin` when a concurrent process switches
    //    `remote.origin.url` from A -> B right as `git fetch` runs: because the fetch is
    //    pinned to A's canonical endpoint, it still observes A and returns committed (not false excluded).
    const obsCache = await lab.cacheDir()
    await freshStore(obsCache, a.url).resolveDatabaseIdentity()
    await configAt(obsCache, "remote.origin.url", a.url)
    const retargetControl = await gitControl(await lab.scratch("git"), {
      retarget: {
        pattern: '*" fetch "*',
        script: `git --git-dir '${obsCache}' config remote.origin.url '${b.url}'`,
      },
    })
    const obsResolver = freshStore(obsCache, "origin", { gitBinary: retargetControl.binary })
    await retargetControl.arm("retarget")
    expect(await obsResolver.resolvePendingPublication({ record })).toMatchObject({
      evidence: "remoteTip",
      observedRevision: record.candidateRevision,
      status: "committed",
    })
    await retargetControl.disarm("retarget")

    // 2. Same-cache retry on an opt-in pending attempt when `origin` is retargeted A -> B:
    //    fails closed as unknown/remoteUnavailable without pushing to B.
    const retryCache = await lab.cacheDir()
    await freshStore(retryCache, a.url).resolveDatabaseIdentity()
    await configAt(retryCache, "remote.origin.url", a.url)
    const retryControl = await gitControl(await lab.scratch("git"), FAULTS)
    const retryStore = freshStore(retryCache, "origin", {
      gitBinary: retryControl.binary,
      persistPendingPublication: () => undefined,
    })
    const retryDb = await GitDb.open({ store: retryStore })
    await retryControl.arm("uncertainBeforePush")
    await expect(retryDb.execute(insertOf("task-pin-retry"))).rejects.toThrow(
      GitDbPublicationUncertainError,
    )
    await retryControl.disarm("uncertainBeforePush")
    // Retarget origin A -> B before retry.
    await configAt(retryCache, "remote.origin.url", b.url)
    const retried = await retryStore.resolvePendingPublication({ retry: true })
    expect(retried).toMatchObject({
      reason: "remoteUnavailable",
      retried: false,
      status: "unknown",
    })
    expect(await b.head()).toBe(disjointB)
  })

  it("ignores Git replacements and grafts during fresh-cache and same-cache opt-in recovery", async () => {
    const { remote } = await seeded()
    const cache = await lab.cacheDir()
    const control = await gitControl(await lab.scratch("git"), FAULTS)
    const records: NativeGitExternalPendingPublication[] = []
    const store = freshStore(cache, remote.url, {
      gitBinary: control.binary,
      persistPendingPublication: (record) => {
        records.push(record)
      },
    })
    const db = await GitDb.open({ store })
    await control.arm("uncertainAfterPush")
    await expect(db.execute(insertOf("task-guard-landed"))).rejects.toThrow(
      GitDbPublicationUncertainError,
    )
    await control.disarm("uncertainAfterPush")
    const record = records[0] as NativeGitExternalPendingPublication

    // Advance remote with a descendant commit on top of the landed candidate.
    const otherDb = await GitDb.open({ store: freshStore(await lab.cacheDir(), remote.url) })
    await otherDb.execute(insertOf("task-guard-descendant"))
    const tip = await remote.head()

    // 1. Fresh cache with a `git replace` ref hiding the candidate's ancestry.
    const replaceCache = await lab.cacheDir()
    const replaceResolver = freshStore(replaceCache, remote.url)
    expect(await replaceResolver.resolvePendingPublication({ record })).toMatchObject({
      evidence: "remoteAncestry",
      status: "committed",
    })
    const tipTree = await oidOf(replaceCache, `${tip}^{tree}`)
    const replacement = (
      await runGit([
        "--git-dir",
        replaceCache,
        "commit-tree",
        tipTree,
        "-p",
        record.expectedRevision as string,
        "-m",
        "fake replacement hiding candidate",
      ])
    ).stdout
      .toString("utf8")
      .trim()
    await runGit(["--git-dir", replaceCache, "replace", tip, replacement])
    expect(await replaceResolver.resolvePendingPublication({ record })).toMatchObject({
      evidence: "remoteAncestry",
      status: "committed",
    })

    // 2. Fresh cache with `info/grafts` hiding the candidate's ancestry.
    const graftCache = await lab.cacheDir()
    const graftResolver = freshStore(graftCache, remote.url)
    expect(await graftResolver.resolvePendingPublication({ record })).toMatchObject({
      evidence: "remoteAncestry",
      status: "committed",
    })
    await writeFile(
      join(graftCache, "info", "grafts"),
      `${tip} ${record.expectedRevision as string}\n`,
      "utf8",
    )
    expect(await graftResolver.resolvePendingPublication({ record })).toMatchObject({
      evidence: "remoteAncestry",
      status: "committed",
    })

    // 3. Same-cache resolution on the original cache with both a graft and a replace ref.
    await runGit([
      "--git-dir",
      cache,
      "fetch",
      "--no-tags",
      remote.url,
      `+${remote.ref}:refs/gitdb/tmp/tip`,
    ])
    await runGit(["--git-dir", cache, "update-ref", "-d", "refs/gitdb/tmp/tip"])
    await writeFile(
      join(cache, "info", "grafts"),
      `${tip} ${record.expectedRevision as string}\n`,
      "utf8",
    )
    expect(await store.resolvePendingPublication()).toMatchObject({
      evidence: "remoteAncestry",
      status: "committed",
    })
  })

  it("isolates external observation fetch so all local refs remain identical before and after", async () => {
    const { remote } = await seeded()
    const records: NativeGitExternalPendingPublication[] = []
    const pubStore = freshStore(await lab.cacheDir(), remote.url, {
      persistPendingPublication: (record) => {
        records.push(record)
      },
    })
    const db = await GitDb.open({ store: pubStore })
    await db.execute(insertOf("task-isolated-fetch"))
    const record = records[0] as NativeGitExternalPendingPublication

    const cache = await lab.cacheDir()
    await freshStore(cache, remote.url).resolveDatabaseIdentity()
    const resolver = freshStore(cache, "origin")
    // Configure remote.origin.fetch to target both confirmedRevisionRef and another local ref,
    // and enable pruning, to verify observation fetch ignores refmaps and pruning completely.
    await configAt(cache, "remote.origin.url", remote.url)
    await configAt(cache, "remote.origin.fetch", `+${remote.ref}:${resolver.confirmedRevisionRef}`)
    await runGit([
      "--git-dir",
      cache,
      "config",
      "--add",
      "remote.origin.fetch",
      `+${remote.ref}:refs/gitdb/probe/other`,
    ])
    await configAt(cache, "fetch.prune", "true")
    await configAt(cache, "remote.origin.prune", "true")

    const refsBefore = await showAllRefs(cache)
    expect(await resolver.resolvePendingPublication({ record })).toMatchObject({
      evidence: "remoteTip",
      status: "committed",
    })
    const refsAfter = await showAllRefs(cache)
    expect(refsAfter).toBe(refsBefore)
    expect(
      (
        await runGitAllowFailure([
          "--git-dir",
          cache,
          "show-ref",
          "--verify",
          resolver.confirmedRevisionRef,
        ])
      ).exitCode,
    ).not.toBe(0)
    expect(
      (
        await runGitAllowFailure([
          "--git-dir",
          cache,
          "show-ref",
          "--verify",
          "refs/gitdb/probe/other",
        ])
      ).exitCode,
    ).not.toBe(0)
  })

  it("fails closed when candidateRevision or candidateCommit is mutated on a landed attempt", async () => {
    const { remote } = await seeded()
    const records: NativeGitExternalPendingPublication[] = []
    const db = await GitDb.open({
      store: freshStore(await lab.cacheDir(), remote.url, {
        persistPendingPublication: (record) => {
          records.push(record)
        },
      }),
    })
    await db.execute(insertOf("task-receipt-integrity"))
    const record = records[0] as NativeGitExternalPendingPublication
    const fresh = freshStore(await lab.cacheDir(), remote.url)

    // Mutated candidateRevision to a valid-looking absent 40-hex SHA must fail closed,
    // NEVER return notCommitted/excluded.
    await expect(
      fresh.resolvePendingPublication({
        record: { ...record, candidateRevision: "a".repeat(40) },
      }),
    ).rejects.toThrow(NativeGitRecoveryRecordError)

    // Corrupted or missing candidateCommit bytes must fail closed.
    await expect(
      fresh.resolvePendingPublication({
        record: { ...record, candidateCommit: Buffer.from("not a commit").toString("base64") },
      }),
    ).rejects.toThrow(NativeGitRecoveryRecordError)
    const withoutCommit = { ...record } as Record<string, unknown>
    delete withoutCommit["candidateCommit"]
    await expect(
      fresh.resolvePendingPublication({
        record: withoutCommit as NativeGitExternalPendingPublication,
      }),
    ).rejects.toThrow(NativeGitRecoveryRecordError)
  })

  it("keeps externally observed history violations durable so a later sibling tip cannot authorize exclusion", async () => {
    const { remote } = await seeded()
    const cache = await lab.cacheDir()
    const records: NativeGitExternalPendingPublication[] = []
    const db = await GitDb.open({
      store: freshStore(cache, remote.url, {
        persistPendingPublication: (record) => {
          records.push(record)
        },
      }),
    })
    await db.execute(insertOf("task-violation-durable"))
    const record = records[0] as NativeGitExternalPendingPublication
    await rm(cache, { force: true, recursive: true })

    // Remote ref is deleted after the candidate landed.
    await runGit([
      "--git-dir",
      remote.gitDir,
      "update-ref",
      "-d",
      remote.ref,
      record.candidateRevision,
    ])
    const resolverCache = await lab.cacheDir()
    const resolver = freshStore(resolverCache, remote.url)
    await resolver.resolveDatabaseIdentity()
    const refsBefore = await showAllRefs(resolverCache)

    const first = await resolver.resolvePendingPublication({ record })
    expect(first.status).toBe("historyViolation")
    if (first.status !== "historyViolation") throw new Error("expected historyViolation")
    expect(first.kind).toBe("deleted")
    expect(first.historyViolation).toMatchObject({
      kind: "deleted",
      observedRevision: null,
    })
    expect(first.record.historyViolation).toEqual(first.historyViolation)
    // Fresh cache resolution stays strictly observation-only (no local refs written).
    expect(await showAllRefs(resolverCache)).toBe(refsBefore)

    // Caller durably persists the updated record carrying `historyViolation`.
    const persistedAfterViolation = JSON.parse(
      JSON.stringify(first.record),
    ) as NativeGitExternalPendingPublication

    // Remote ref is recreated with a sibling commit descending from `expectedRevision`
    // (carrying the applied tree, but a different commit SHA).
    const tree = await oidOf(remote.gitDir, `${record.candidateRevision}^{tree}`)
    const recreated = (
      await runGit([
        "--git-dir",
        remote.gitDir,
        "commit-tree",
        tree,
        "-p",
        record.expectedRevision as string,
        "-m",
        "recreated sibling commit with applied changes",
      ])
    ).stdout
      .toString("utf8")
      .trim()
    await runGit(["--git-dir", remote.gitDir, "update-ref", remote.ref, recreated])

    // Subsequent resolution with the caller-persisted violation record MUST NOT exclude.
    const second = await resolver.resolvePendingPublication({ record: persistedAfterViolation })
    expect(second).toMatchObject({
      historyViolation: first.historyViolation,
      kind: "deleted",
      observedRevision: recreated,
      record: persistedAfterViolation,
      status: "historyViolation",
    })
    expect(await showAllRefs(resolverCache)).toBe(refsBefore)
    expect(inserts(await journal(remote), "task-violation-durable")).toBe(1)
  })

  for (const landing of [true, false]) {
    it(`recovers after SIGKILL mid-push and cache loss when remote ${landing ? "lands" : "rejects"} the held push`, async () => {
      const { remote } = await seeded()
      const base = await remote.head()
      const cache = await lab.cacheDir()
      const control = await gitControl(await lab.scratch("git"))
      const externalDir = await lab.scratch("external-crash")
      const recordFile = join(externalDir, "record.json")
      const seenFile = join(externalDir, "seen")
      const releaseFile = join(externalDir, "release")
      const finishedFile = join(externalDir, "finished")
      const hook = join(remote.gitDir, "hooks", "pre-receive")

      await writeFile(
        hook,
        [
          "#!/bin/sh",
          "read old next ref",
          `test -s '${recordFile}' || exit 1`,
          `touch '${seenFile}'`,
          "for i in $(seq 1 200); do",
          `  if [ -f '${releaseFile}' ]; then`,
          `    touch '${finishedFile}'`,
          `    exit ${landing ? "0" : "1"}`,
          "  fi",
          "  sleep 0.1",
          "done",
          "exit 1",
          "",
        ].join("\n"),
        { mode: 0o755 },
      )

      const exists = async (path: string) =>
        await access(path).then(
          () => true,
          () => false,
        )
      const worker = supportProcess(
        "external-recovery-crash-worker.ts",
        [cache, remote.url, control.binary, recordFile, "task-crashed"],
        ref === undefined ? {} : { GITDB_TEST_DATABASE_REF: ref },
      )
      try {
        await waitUntil(() => exists(seenFile), 15_000)
        expect(await remote.head()).toBe(base)
        worker.child.kill("SIGKILL")
        await waitUntil(async () => worker.child.signalCode === "SIGKILL", 5_000)

        // Delete the original cache completely while the remote still holds the push.
        await rm(cache, { force: true, recursive: true })
        const record = JSON.parse(
          await readFile(recordFile, "utf8"),
        ) as NativeGitExternalPendingPublication

        const resolver = freshStore(await lab.cacheDir(), remote.url)
        expect(await resolver.resolvePendingPublication({ record })).toMatchObject({
          reason: "remoteAtExpected",
          retried: false,
          status: "unknown",
        })

        // Release the bare remote's pre-receive hook.
        await writeFile(releaseFile, "")
        await waitUntil(() => exists(finishedFile), 5_000)

        if (landing) {
          await waitUntil(async () => (await remote.head()) === record.candidateRevision, 5_000)
          expect(await resolver.resolvePendingPublication({ record })).toMatchObject({
            evidence: "remoteTip",
            status: "committed",
          })
        } else {
          expect(await resolver.resolvePendingPublication({ record })).toMatchObject({
            reason: "remoteAtExpected",
            retried: false,
            status: "unknown",
          })
          await rm(hook, { force: true })
          const otherDb = await GitDb.open({
            store: freshStore(await lab.cacheDir(), remote.url),
          })
          await otherDb.execute(insertOf("task-crashed-disjoint"))
          expect(await resolver.resolvePendingPublication({ record })).toMatchObject({
            evidence: "excluded",
            status: "notCommitted",
          })
          const reopened = await GitDb.open({ store: resolver })
          await reopened.execute(insertOf("task-crashed"))
        }
        expect(inserts(await journal(remote), "task-crashed")).toBe(1)
      } finally {
        if (!worker.child.killed) worker.child.kill("SIGKILL")
        await writeFile(releaseFile, "").catch(() => undefined)
      }
      await worker.exited
    })
  }
})
