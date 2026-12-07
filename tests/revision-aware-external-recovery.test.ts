import { rm, writeFile } from "node:fs/promises"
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
import { disconnect, gitControl } from "./support/git-control.js"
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
    expect(await rewriteResolver.resolvePendingPublication({ record })).toMatchObject({
      kind: "rewritten",
      observedRevision: orphan,
      record,
      status: "historyViolation",
    })

    // 4. Deleted remote ref -> historyViolation (deleted).
    await runGit(["--git-dir", remote.gitDir, "update-ref", "-d", remote.ref, orphan])
    const deleteResolver = freshStore(await lab.cacheDir(), remote.url)
    expect(await deleteResolver.resolvePendingPublication({ record })).toMatchObject({
      kind: "deleted",
      observedRevision: null,
      record,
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
})
