import { mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import { ConfigError } from "../src/errors.js"
import {
  defineTable,
  GitDb,
  GitDbPublicationRejectedError,
  GitDbRevisionConflictError,
  NativeGitModeConflictError,
  NativeGitPlaintextStore,
  type NativeGitPlaintextStoreConfig,
  NativeGitProviderRefusedError,
  NativeGitPublicationRejectedError,
  validateDatabaseRef,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { DATABASE_REFS } from "./support/database-refs.js"

/**
 * Databases addressed by arbitrary supported Git refs (#27): ref validation,
 * branch-compatible configuration, isolation of cache bookkeeping between
 * branches, custom refs, nested names and remotes, reopening caches written
 * before custom refs existed, provider refusals, and local-first offline
 * operation on a custom ref. The shared application suites (parity,
 * exact-base transactions, recovery, initialization, snapshots) run unchanged
 * on both a branch and a custom ref through `DATABASE_REFS`.
 */

const Task = defineTable({
  columns: { id: "STRING", owner: "STRING", status: "STRING" },
  name: "tasks",
  primaryKey: "id",
  row: z.object({ id: z.string(), owner: z.string(), status: z.string() }),
})

const ROWS = "SELECT * FROM tasks ORDER BY id"

describe("database ref validation", () => {
  const VALID = [
    "refs/heads/main",
    "refs/heads/feature/a.b",
    "refs/gitdb-data/runs/42",
    "refs/gitdb-data/projects/p-27/tasks/t_1",
    "refs/x/a",
    "refs/x/a/b",
    "refs/factory/workstreams/ws-ünicode",
    "refs/gitdb-store/v1",
  ]
  const GIT_INVALID = [
    "refs/x/a..b",
    "refs/x/a.lock",
    "refs/x/.hidden",
    "refs/x/a b",
    "refs/x/a~1",
    "refs/x/a^",
    "refs/x/a:b",
    "refs/x/a?",
    "refs/x/a*",
    "refs/x/a[b",
    "refs/x/a\\b",
    "refs/x/a/",
    "refs//x",
    "refs/x/a.",
    "refs/x/a@{1}",
    "refs/x/\u0001",
  ]
  const REFUSED = [
    { reason: "empty", ref: "" },
    { reason: "short name (ambiguous)", ref: "main" },
    { reason: "short name (ambiguous)", ref: "heads/main" },
    { reason: "pseudo-ref", ref: "HEAD" },
    { reason: "one-level", ref: "refs/stash" },
    { reason: "no name", ref: "refs/heads" },
    { reason: "no name", ref: "refs/gitdb-data" },
    { reason: "tags", ref: "refs/tags/v1" },
    { reason: "remote-tracking", ref: "refs/remotes/origin/main" },
    { reason: "notes", ref: "refs/notes/commits" },
    { reason: "replace", ref: "refs/replace/abc" },
    { reason: "bisect", ref: "refs/bisect/bad" },
    { reason: "GitDB bookkeeping", ref: "refs/gitdb/local/x/heads/main" },
    { reason: "GitDB bookkeeping (case-folded)", ref: "refs/GitDB/revisions/x" },
    { reason: "GitHub pull refs", ref: "refs/pull/1/head" },
    { reason: "GitLab merge requests", ref: "refs/merge-requests/1/head" },
    { reason: "Gerrit magic", ref: "refs/for/main" },
    { reason: "Gerrit changes", ref: "refs/changes/01/1/1" },
    { reason: "provider-reserved", ref: "refs/__gh__/x" },
    { reason: "case-folded tags", ref: "refs/Tags/v1" },
    { reason: "case-folded heads", ref: "refs/HEADS/main" },
    { reason: "option-like component", ref: "refs/x/-rf" },
    { reason: "option-like branch", ref: "refs/heads/-main" },
    { reason: "pseudo-ref component", ref: "refs/x/HEAD" },
    { reason: "pseudo-ref component", ref: "refs/x/FETCH_HEAD/y" },
  ]

  it("accepts valid writable commit refs, which Git also accepts", async () => {
    for (const ref of VALID) {
      expect(validateDatabaseRef(ref), ref).toBe(ref)
      const checked = await runGitAllowFailure(["check-ref-format", ref])
      expect(checked.exitCode, `git check-ref-format ${ref}`).toBe(0)
    }
  })

  it("refuses every ref Git refuses", async () => {
    for (const ref of GIT_INVALID) {
      const checked = await runGitAllowFailure(["check-ref-format", ref])
      expect(checked.exitCode, `git check-ref-format ${JSON.stringify(ref)}`).not.toBe(0)
      expect(() => validateDatabaseRef(ref), JSON.stringify(ref)).toThrow(ConfigError)
    }
  })

  it.each(REFUSED)("refuses $reason: $ref", ({ ref }) => {
    expect(() => validateDatabaseRef(ref)).toThrow(ConfigError)
    expect(
      () => new NativeGitPlaintextStore({ cacheDir: "/tmp/unused", ref, remote: "/tmp/unused" }),
    ).toThrow(ConfigError)
  })

  it("keeps the branch configuration and accepts only a compatible branch and ref", () => {
    const base = { cacheDir: "/tmp/unused-cache.git", remote: "/tmp/unused-remote.git" }
    const branch = new NativeGitPlaintextStore({ ...base, branch: "data/main" })
    const ref = new NativeGitPlaintextStore({ ...base, ref: "refs/heads/data/main" })
    const both = new NativeGitPlaintextStore({
      ...base,
      branch: "data/main",
      ref: "refs/heads/data/main",
    })
    for (const mode of ["sync", "localFirst", "remoteAuthoritative"] as const) {
      const of = (config: Partial<NativeGitPlaintextStoreConfig>) =>
        new NativeGitPlaintextStore({ ...base, ...config, publication: mode })
      const a = of({ branch: "data/main" })
      const b = of({ ref: "refs/heads/data/main" })
      expect(b.localCommittedRef, mode).toBe(a.localCommittedRef)
      expect(b.confirmedRevisionRef, mode).toBe(a.confirmedRevisionRef)
    }
    expect([branch.ref, ref.ref, both.ref]).toEqual(Array(3).fill("refs/heads/data/main"))
    // Unchanged Phase 2/3 bookkeeping names for a branch.
    expect(branch.localCommittedRef).toMatch(
      /^refs\/gitdb\/local\/[0-9a-f]{32}\/heads\/data\/main$/,
    )
    expect(new NativeGitPlaintextStore(base).ref).toBe("refs/heads/main")
    expect(
      () => new NativeGitPlaintextStore({ ...base, branch: "main", ref: "refs/heads/other" }),
    ).toThrow(ConfigError)
    expect(
      () => new NativeGitPlaintextStore({ ...base, branch: "main", ref: "refs/gitdb-data/main" }),
    ).toThrow(ConfigError)
  })

  it("gives custom refs bookkeeping disjoint from every branch, nested name and case variant", () => {
    const base = { cacheDir: "/tmp/unused-cache.git", remote: "/tmp/unused-remote.git" }
    const refs = ["refs/x/a", "refs/x/a/b", "refs/x/A", "refs/gitdb-data/heads/main", "refs/ref/x"]
    const branches = ["main", "ref/x", "x/a", "heads/main"]
    const names = new Set<string>()
    const all = [
      ...refs.map((ref) => ({ ref })),
      ...branches.map((branch) => ({ branch })),
    ].flatMap((config) => {
      const local = new NativeGitPlaintextStore({ ...base, ...config, publication: "localFirst" })
      const authoritative = new NativeGitPlaintextStore({
        ...base,
        ...config,
        publication: "remoteAuthoritative",
      })
      return [local.localCommittedRef, authoritative.confirmedRevisionRef]
    })
    for (const name of all) names.add(name)
    expect(names.size).toBe(all.length)
    // No bookkeeping ref is a path prefix of another (no ref file/directory conflict).
    for (const a of all) {
      for (const b of all) {
        if (a !== b) expect(b.startsWith(`${a}/`), `${a} / ${b}`).toBe(false)
      }
    }
    // Case variants never share a file on a case-insensitive file system.
    const lower = all.map((name) => name.toLowerCase())
    expect(new Set(lower).size).toBe(all.length)
  })
})

describe("custom database refs on a real bare remote", { timeout: 300_000 }, () => {
  const cleanup: (() => Promise<void>)[] = []

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    for (const dispose of cleanup.splice(0)) await dispose()
  })

  async function scratch(label: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), `gitdb-full-ref-${label}-`))
    cleanup.push(() => rm(root, { force: true, recursive: true }))
    return root
  }

  async function cacheDir(): Promise<string> {
    return join(await scratch("cache"), "cache.git")
  }

  async function remoteFor(ref?: string): Promise<BareGitHubRemote> {
    const remote = await BareGitHubRemote.create("main", ref === undefined ? {} : { ref })
    cleanup.push(() => remote.dispose())
    return remote
  }

  async function emptyRemote(): Promise<BareGitHubRemote> {
    const remote = await BareGitHubRemote.createEmpty()
    // Give the empty remote its default branch so "the branch is untouched" is checkable.
    const scratchRepo = await scratch("seed")
    await runGit(["init", "--quiet", "--initial-branch=main", scratchRepo])
    await writeFile(join(scratchRepo, "README.md"), "# repository\n")
    await runGit(["-C", scratchRepo, "add", "README.md"])
    await runGit(["-C", scratchRepo, "commit", "--quiet", "-m", "seed"])
    await runGit(["-C", scratchRepo, "push", "--quiet", remote.url, "HEAD:refs/heads/main"])
    cleanup.push(() => remote.dispose())
    return remote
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
    cleanup.unshift(restore)
    return restore
  }

  async function rows(store: NativeGitPlaintextStore) {
    return await (await GitDb.open({ store })).query(ROWS)
  }

  async function insert(db: GitDb, id: string, owner = "a") {
    await db.table(Task).insert({ id, owner, status: "open" })
  }

  describe.each(DATABASE_REFS)("local-first offline operation ($name)", ({ ref }) => {
    it("initializes, writes and reopens offline, then publishes only the database ref", async () => {
      const remote = await remoteFor(ref)
      const before = await remote.allRefs()
      const cache = await cacheDir()
      const store = (config: Partial<NativeGitPlaintextStoreConfig> = {}) =>
        new NativeGitPlaintextStore({
          cacheDir: cache,
          publication: "localFirst",
          remote: remote.url,
          ...(ref === undefined ? {} : { ref }),
          ...config,
        })

      // Bootstrap once from the remote ref (one fetch), then go offline.
      await (await GitDb.open({ store: store({ bootstrap: "remote" }) })).query("SELECT 1")
      const restore = await disconnect(remote)
      // Offline: schema, writes and a reopen run no network operation.
      const db = await GitDb.open({ store: store(), syncSchema: true, tables: [Task] })
      await insert(db, "t1")
      await insert(db, "t2", "b")
      expect(await rows(store())).toHaveLength(2)
      await restore()

      // The remote is unchanged until flush; flush publishes exactly the database ref.
      expect(await remote.allRefs()).toEqual(before)
      const flushed = await store().flush()
      expect(flushed.status).toBe("confirmed")
      const after = await remote.allRefs()
      expect(after[remote.ref]).toBe(flushed.upstream)
      expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort())
      if (ref !== undefined) {
        expect(after["refs/heads/main"]).toBe(before["refs/heads/main"])
      }
      // A fresh Phase 1 reader of the same ref sees the published rows.
      const reader = new NativeGitPlaintextStore({
        cacheDir: await cacheDir(),
        remote: remote.url,
        ...(ref === undefined ? {} : { ref }),
      })
      expect(await rows(reader)).toEqual(await rows(store()))
    })
  })

  it("keeps branch, custom, nested and per-remote databases apart in one cache", async () => {
    const remoteA = await emptyRemote()
    const remoteB = await emptyRemote()
    // A separate remote for the case variant: a bare remote on a case-insensitive
    // file system cannot hold refs/x/a and refs/x/A itself; the cache can.
    const remoteC = await emptyRemote()
    const cache = await cacheDir()
    const targets = [
      { remote: remoteA, ref: "refs/heads/main" },
      { remote: remoteA, ref: "refs/x/a" },
      { remote: remoteC, ref: "refs/x/A" },
      { remote: remoteA, ref: "refs/y/a/b" },
      { remote: remoteA, ref: "refs/y/a/c" },
      { remote: remoteB, ref: "refs/x/a" },
    ]
    const of = (target: (typeof targets)[number], mode: "localFirst" | "sync") =>
      new NativeGitPlaintextStore({
        bootstrap: mode === "localFirst" ? "initialize" : "none",
        cacheDir: cache,
        publication: mode,
        ref: target.ref,
        remote: target.remote.url,
      })
    for (const [index, target] of targets.entries()) {
      const db = await GitDb.open({
        store: of(target, "localFirst"),
        syncSchema: true,
        tables: [Task],
      })
      await insert(db, `t${index}`, target.ref)
    }
    // Each database sees only its own row, and nothing was published yet.
    for (const [index, target] of targets.entries()) {
      expect(await rows(of(target, "localFirst"))).toEqual([
        { id: `t${index}`, owner: target.ref, status: "open" },
      ])
    }
    // Branch main on remote A has unpublished local-first work; the custom refs do not block it.
    expect(await remoteA.refAt("refs/x/a")).toBeNull()
    for (const target of targets.slice(1)) {
      expect((await of(target, "localFirst").flush()).status, target.ref).toBe("confirmed")
    }
    // The branch's unpublished local work is still unpublished and intact.
    const mainStatus = await of(
      targets[0] as (typeof targets)[number],
      "localFirst",
    ).readSyncStatus()
    expect(mainStatus.pendingCommits).toBeGreaterThan(0)
    expect(await remoteA.refAt("refs/heads/main")).not.toBe(mainStatus.local)
    // A sync-mode open of a custom ref on the same cache reads the remote; the
    // sync-mode open of the branch is refused while its local-first work is pending.
    for (const [index, target] of targets.slice(1).entries()) {
      expect(await rows(of(target, "sync"))).toEqual([
        { id: `t${index + 1}`, owner: target.ref, status: "open" },
      ])
    }
    await expect(rows(of(targets[0] as (typeof targets)[number], "sync"))).rejects.toBeInstanceOf(
      NativeGitModeConflictError,
    )
    // Disjoint remote histories: every published custom ref has its own root.
    const tips = await Promise.all(
      ["refs/x/a", "refs/y/a/b", "refs/y/a/c"].map((ref) => remoteA.refAt(ref)),
    )
    tips.push(await remoteC.refAt("refs/x/A"))
    expect(new Set(tips).size).toBe(4)
    expect(await remoteB.refAt("refs/x/a")).not.toBe(await remoteA.refAt("refs/x/a"))
    expect(Object.keys(await remoteB.allRefs()).sort()).toEqual(["refs/heads/main", "refs/x/a"])
  })

  it("reopens a cache written by the branch configuration, with its unpublished work", async () => {
    const remote = await remoteFor()
    const cache = await cacheDir()
    const legacy = (config: Partial<NativeGitPlaintextStoreConfig> = {}) =>
      new NativeGitPlaintextStore({
        bootstrap: "remote",
        cacheDir: cache,
        publication: "localFirst",
        remote: remote.url,
        ...config,
      })
    // Written with `branch` (the Phase 2 configuration): two unpublished commits.
    const db = await GitDb.open({
      store: legacy({ branch: "main" }),
      syncSchema: true,
      tables: [Task],
    })
    await insert(db, "t1")
    await insert(db, "t2")
    const head = await remote.head()
    const written = await legacy({ branch: "main" }).readSyncStatus()
    expect(written.pendingCommits).toBeGreaterThan(0)
    // Reopened with the equivalent full ref: same local state, same pending work.
    const reopened = legacy({ ref: "refs/heads/main" })
    const status = await reopened.readSyncStatus()
    expect(status).toEqual(written)
    expect(await rows(reopened)).toHaveLength(2)
    // A custom ref on the same cache neither sees nor disturbs it.
    const custom = legacy({ bootstrap: "initialize", ref: "refs/gitdb-data/other" })
    const fresh = await GitDb.open({ store: custom, syncSchema: true, tables: [Task] })
    expect(await fresh.query(ROWS)).toEqual([])
    expect(await legacy({ ref: "refs/heads/main" }).readSyncStatus()).toEqual(written)
    expect(await remote.head()).toBe(head)
    // And the full-ref handle publishes the branch's work.
    expect((await legacy({ ref: "refs/heads/main" }).flush()).status).toBe("confirmed")
    expect(await rows(legacy({ branch: "main" }))).toHaveLength(2)
    expect(await remote.refAt("refs/gitdb-data/other")).toBeNull()
  })

  describe("provider refusals are explicit and never redirected", () => {
    async function hiddenRemote(): Promise<BareGitHubRemote> {
      const remote = await emptyRemote()
      // Like GitHub's refs/pull/*: hidden from ref discovery, refused on push.
      await runGit(["--git-dir", remote.gitDir, "config", "transfer.hideRefs", "refs/hidden-data"])
      return remote
    }

    it("sync: a hidden custom ref fails with a provider refusal, nothing else changes", async () => {
      const remote = await hiddenRemote()
      const before = await remote.allRefs()
      const store = new NativeGitPlaintextStore({
        cacheDir: await cacheDir(),
        ref: "refs/hidden-data/db",
        remote: remote.url,
      })
      const failure = GitDb.open({ store, syncSchema: true, tables: [Task] })
      await expect(failure).rejects.toBeInstanceOf(NativeGitProviderRefusedError)
      await expect(failure).rejects.toMatchObject({
        reason: "hiddenRef",
        ref: "refs/hidden-data/db",
      })
      expect(await remote.allRefs()).toEqual(before)
    })

    it("remoteAuthoritative: a refusal is a rejection, not a conflict, and is not retried", async () => {
      const remote = await hiddenRemote()
      const before = await remote.allRefs()
      const store = new NativeGitPlaintextStore({
        cacheDir: await cacheDir(),
        publication: "remoteAuthoritative",
        ref: "refs/hidden-data/db",
        remote: remote.url,
      })
      const error = await GitDb.open({ initialize: "ifMissing", store }).then(
        () => null,
        (caught: unknown) => caught,
      )
      expect(error).toBeInstanceOf(GitDbPublicationRejectedError)
      expect(error).not.toBeInstanceOf(GitDbRevisionConflictError)
      expect((error as Error).cause).toBeInstanceOf(NativeGitProviderRefusedError)
      expect(await remote.allRefs()).toEqual(before)
      // Settled as a definite refusal: nothing is left pending to retry.
      await expect(store.readPendingPublication()).resolves.toBeNull()
    })

    it("localFirst: a hook refusal is recorded and the local work is kept", async () => {
      const remote = await emptyRemote()
      const hook = join(remote.gitDir, "hooks", "pre-receive")
      await writeFile(hook, "#!/bin/sh\necho 'custom refs are not allowed' >&2\nexit 1\n", {
        mode: 0o755,
      })
      const cache = await cacheDir()
      const store = () =>
        new NativeGitPlaintextStore({
          bootstrap: "initialize",
          cacheDir: cache,
          publication: "localFirst",
          ref: "refs/gitdb-data/db",
          remote: remote.url,
        })
      const db = await GitDb.open({ store: store(), syncSchema: true, tables: [Task] })
      await insert(db, "t1")
      const flushed = await store().flush()
      expect(flushed.status).not.toBe("confirmed")
      expect(await remote.refAt("refs/gitdb-data/db")).toBeNull()
      expect(await rows(store())).toHaveLength(1)
      const status = await store().readSyncStatus()
      expect(status.pending).toBe(true)
      expect(status.lastError?.message).toMatch(/hook/)
    })

    it("classifies a hook refusal and keeps the Phase 1 rejection class", async () => {
      const remote = await emptyRemote()
      const hook = join(remote.gitDir, "hooks", "pre-receive")
      await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 })
      const store = new NativeGitPlaintextStore({
        cacheDir: await cacheDir(),
        ref: "refs/gitdb-data/db",
        remote: remote.url,
      })
      const failure = GitDb.open({ store, syncSchema: true, tables: [Task] })
      await expect(failure).rejects.toBeInstanceOf(NativeGitPublicationRejectedError)
      await expect(failure).rejects.toMatchObject({ reason: "hook" })
    })
  })
})
