import { access, chmod, mkdtemp, rename, rm, writeFile } from "node:fs/promises"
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
  type NativeGitPublicationTarget,
  type NativeGitSyncTarget,
  validateDatabaseRef,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { DATABASE_REFS } from "./support/database-refs.js"
import { gitControl } from "./support/git-control.js"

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

  it("accepts ref: refs/heads/<branch> exactly when branch: <branch> is accepted", () => {
    const base = { cacheDir: "/tmp/unused-cache.git", remote: "/tmp/unused-remote.git" }
    const BRANCHES = [
      // Accepted by the Phase 1-3 branch rules, including option-like inner components.
      "main",
      "team/-task",
      "x/-y/z",
      "feature/a.b",
      "HEAD",
      "x/HEAD",
      "release@2",
      // Refused by the Phase 1-3 branch rules.
      "",
      "-main",
      "a..b",
      "a.lock",
      ".x",
      "x/.y",
      "x/",
      "/x",
      "x//y",
      "a.",
      "a@{1}",
      "@",
      "a b",
      "a~1",
      "a:b",
    ]
    const accepts = (config: Partial<NativeGitPlaintextStoreConfig>) => {
      try {
        return new NativeGitPlaintextStore({ ...base, ...config, publication: "localFirst" })
      } catch (error: unknown) {
        expect(error, JSON.stringify(config)).toBeInstanceOf(ConfigError)
        return null
      }
    }
    for (const branch of BRANCHES) {
      const byBranch = accepts({ branch })
      const byRef = accepts({ ref: `refs/heads/${branch}` })
      expect(byRef === null, `refs/heads/${branch}`).toBe(byBranch === null)
      if (byBranch !== null && byRef !== null) {
        expect(byRef.localCommittedRef, branch).toBe(byBranch.localCommittedRef)
        expect(byRef.ref).toBe(`refs/heads/${branch}`)
        expect(() => validateDatabaseRef(`refs/heads/${branch}`)).not.toThrow()
      }
    }
    expect(accepts({ branch: "team/-task", ref: "refs/heads/team/-task" })).not.toBeNull()
    // Option-like components stay refused outside refs/heads/.
    expect(accepts({ ref: "refs/team/-task" })).toBeNull()
    expect(accepts({ ref: "refs/gitdb-data/-x/y" })).toBeNull()
  })

  it("keeps the public branch fields of sync and publication targets a string", () => {
    // Type-level: Phase 3 client code written against the branch surfaces still compiles.
    const phase3SyncClient = (target: NativeGitSyncTarget): string =>
      `${target.branch.toUpperCase()} ${target.remoteRef}`
    const phase3PublicationClient = (target: NativeGitPublicationTarget): string =>
      `${target.branch.length} ${target.ref}`
    const branch: NativeGitSyncTarget["branch"] = "main"
    const published: NativeGitPublicationTarget["branch"] = "main"
    expect(phase3SyncClient({ branch, remoteKey: "k", remoteRef: "refs/heads/main" })).toBe(
      "MAIN refs/heads/main",
    )
    expect(
      phase3PublicationClient({
        branch: published,
        prefix: "gitdb/v1",
        ref: "refs/heads/main",
        remoteKey: "k",
      }),
    ).toBe("4 refs/heads/main")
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

  describe("sync and recovery records keep a string branch label", () => {
    /** A Git wrapper whose pushes fail with an unknown outcome before reaching the remote. */
    async function unreachablePushGit(): Promise<string> {
      const root = await scratch("push-down")
      const real = `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
      const binary = join(root, "git")
      await writeFile(
        binary,
        [
          "#!/bin/sh",
          'case " $* " in',
          `  *" push "*) echo "fatal: the remote end hung up unexpectedly" >&2; exit 128 ;;`,
          "esac",
          `exec '${real}' "$@"`,
          "",
        ].join("\n"),
      )
      await chmod(binary, 0o755)
      return binary
    }

    it.each([
      { config: { branch: "main" }, label: "main", ref: "refs/heads/main" },
      {
        config: { ref: "refs/gitdb-data/projects/p-27" },
        label: "refs/gitdb-data/projects/p-27",
        ref: "refs/gitdb-data/projects/p-27",
      },
    ])("local-first attempt and error records name $label", async ({ config, label, ref }) => {
      const remote = await BareGitHubRemote.createEmpty()
      cleanup.push(() => remote.dispose())
      const cache = await cacheDir()
      const store = (extra: Partial<NativeGitPlaintextStoreConfig> = {}) =>
        new NativeGitPlaintextStore({
          bootstrap: "initialize",
          cacheDir: cache,
          publication: "localFirst",
          remote: remote.url,
          ...config,
          ...extra,
        })
      const db = await GitDb.open({ store: store(), syncSchema: true, tables: [Task] })
      await insert(db, "t1")
      const flushed = await store({ gitBinary: await unreachablePushGit() }).flush()
      expect(flushed.status).not.toBe("confirmed")
      const status = await store().readSyncStatus()
      const target: NativeGitSyncTarget = status.target
      expect(target).toEqual({ branch: label, remoteKey: expect.any(String), remoteRef: ref })
      expect(status.inFlight?.target).toEqual(target)
      expect(status.lastError?.message).toEqual(expect.any(String))
      // The equivalent full-ref handle of a branch reads the very same records.
      if (ref.startsWith("refs/heads/")) {
        const { branch: _branch, ...byRef } = { ...config, ref }
        expect(await store(byRef).readSyncStatus()).toEqual(status)
      }
      // And a later flush publishes them to the database ref only.
      expect((await store().flush()).status).toBe("confirmed")
      expect(await remote.refAt(ref)).toBe((await store().readSyncStatus()).upstream)
    })

    it.each([
      { config: { branch: "main" }, label: "main", ref: "refs/heads/main" },
      {
        config: { ref: "refs/gitdb-data/projects/p-27" },
        label: "refs/gitdb-data/projects/p-27",
        ref: "refs/gitdb-data/projects/p-27",
      },
    ])("remote-authoritative pending records name $label", async ({ config, label, ref }) => {
      const remote = await emptyRemote()
      const before = await remote.allRefs()
      const cache = await cacheDir()
      const store = (extra: Partial<NativeGitPlaintextStoreConfig> = {}) =>
        new NativeGitPlaintextStore({
          cacheDir: cache,
          publication: "remoteAuthoritative",
          remote: remote.url,
          ...config,
          ...extra,
        })
      await expect(
        GitDb.open({
          initialize: "ifMissing",
          store: store({ gitBinary: await unreachablePushGit() }),
        }),
      ).rejects.toThrow()
      const pending = await store().readPendingPublication()
      const target: NativeGitPublicationTarget | undefined = pending?.target
      expect(target).toEqual({
        branch: label,
        prefix: "gitdb/v1",
        ref,
        remoteKey: expect.any(String),
      })
      if (ref.startsWith("refs/heads/")) {
        const { branch: _branch, ...byRef } = { ...config, ref }
        expect(await store(byRef).readPendingPublication()).toEqual(pending)
      }
      // Restart-safe resolution reads the same record back; an absent ref proves nothing yet.
      const resolved = await store().resolvePendingPublication({
        attemptId: pending?.attemptId as string,
      })
      expect(resolved).toMatchObject({ attempt: { target }, status: "unknown" })
      expect(await remote.allRefs()).toEqual(before)
    })
  })

  /**
   * Sync opens sharing one cache across remotes: each open must verify the
   * tip of its own remote, whatever another remote's fetch through the same
   * cache does meanwhile. Gated deterministically: A's Git wrapper completes
   * A's fetch, then holds it before returning until B has opened.
   */
  describe("sync opens of different remotes on one cache", () => {
    const HANDLES: readonly {
      readonly config: Partial<NativeGitPlaintextStoreConfig>
      readonly name: string
      readonly ref: string | undefined
    }[] = [
      { config: {}, name: "branch", ref: undefined },
      { config: { ref: "refs/heads/main" }, name: "equivalent full branch ref", ref: undefined },
      {
        config: { ref: "refs/gitdb-data/projects/p-27" },
        name: "custom ref",
        ref: "refs/gitdb-data/projects/p-27",
      },
    ]

    async function seeded(ref: string | undefined, ids: readonly string[]) {
      const remote = await remoteFor(ref)
      const db = await GitDb.open({
        store: new NativeGitPlaintextStore({
          cacheDir: await cacheDir(),
          remote: remote.url,
          ...(ref === undefined ? {} : { ref }),
        }),
        syncSchema: true,
        tables: [Task],
      })
      for (const id of ids) await insert(db, id, remote.url)
      return { head: await remote.head(), remote, rows: await db.query(ROWS) }
    }

    /** A Git wrapper that, once armed, holds the next fetch after it completed. */
    async function gatedGit() {
      const root = await scratch("gate")
      const real = `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
      const armed = join(root, "armed")
      const fetched = join(root, "fetched")
      const release = join(root, "release")
      const binary = join(root, "git")
      await writeFile(
        binary,
        [
          "#!/bin/sh",
          'case " $* " in',
          `  *" fetch "*) if [ -f '${armed}' ]; then rm '${armed}'; '${real}' "$@"; status=$?; : > '${fetched}'; while [ ! -f '${release}' ]; do sleep 0.02; done; exit $status; fi ;;`,
          "esac",
          `exec '${real}' "$@"`,
          "",
        ].join("\n"),
      )
      await chmod(binary, 0o755)
      await writeFile(armed, "")
      return {
        binary,
        fetched: async () => {
          for (let tries = 0; ; tries += 1) {
            if (
              await access(fetched).then(
                () => true,
                () => false,
              )
            )
              return
            if (tries > 1500) throw new Error("the gated fetch never ran")
            await new Promise((resolve) => setTimeout(resolve, 20))
          }
        },
        release: async () => await writeFile(release, ""),
      }
    }

    describe.each(HANDLES)("$name", ({ config, ref }) => {
      const sync = (
        remote: BareGitHubRemote,
        cache: string,
        extra: Partial<NativeGitPlaintextStoreConfig> = {},
      ) =>
        new NativeGitPlaintextStore({
          cacheDir: cache,
          remote: remote.url,
          transferDiagnostics: true,
          ...config,
          ...extra,
        })

      it("verifies each open against its own remote while another remote's open lands mid-fetch", async () => {
        const a = await seeded(ref, ["a1"])
        const b = await seeded(ref, ["b1", "b2"])
        expect(a.rows).not.toEqual(b.rows)
        const cache = await cacheDir()
        const gate = await gatedGit()

        // A's open fetches, then is held; B opens to completion; then A finishes.
        const storeA = sync(a.remote, cache, { gitBinary: gate.binary })
        const openingA = GitDb.open({ store: storeA })
        await gate.fetched()
        const storeB = sync(b.remote, cache)
        const dbB = await GitDb.open({ store: storeB })
        expect(await dbB.query(ROWS)).toEqual(b.rows)
        await gate.release()
        const dbA = await openingA

        // Each open read its own remote's rows, revision and diagnostics.
        expect(await dbA.query(ROWS)).toEqual(a.rows)
        expect(storeA.fetchEvidence()).toMatchObject([{ commit: a.head, previousCommit: null }])
        expect(storeB.fetchEvidence()).toMatchObject([{ commit: b.head, previousCommit: null }])
        expect((await storeA.readRevisions()).upstream).toBe(a.head)
        expect((await storeB.readRevisions()).upstream).toBe(b.head)

        // Publication from A builds on A's verified tip and touches only A.
        await insert(dbA, "a2", a.remote.url)
        const advanced = await a.remote.head()
        expect(advanced).not.toBe(a.head)
        const builtOnA = await runGitAllowFailure([
          "--git-dir",
          a.remote.gitDir,
          "merge-base",
          "--is-ancestor",
          a.head,
          advanced,
        ])
        expect(builtOnA.exitCode).toBe(0)
        expect(await b.remote.head()).toBe(b.head)
        expect(await a.remote.refAt(a.remote.ref)).toBe(advanced)

        // Warm reopens: one fetch each, nothing transferred, previous revision of its own remote.
        const warmA = sync(a.remote, cache)
        const warmB = sync(b.remote, cache)
        expect(await rows(warmA)).toEqual(await dbA.query(ROWS))
        expect(await rows(warmB)).toEqual(b.rows)
        expect(warmA.fetchEvidence()).toEqual([
          expect.objectContaining({
            commit: advanced,
            previousCommit: advanced,
            receivedObjects: 0,
          }),
        ])
        expect(warmB.fetchEvidence()).toEqual([
          expect.objectContaining({ commit: b.head, previousCommit: b.head, receivedObjects: 0 }),
        ])
        // No per-fetch pin outlives its open.
        const pins = await runGit([
          "--git-dir",
          cache,
          "for-each-ref",
          "--format=%(refname)",
          "refs/gitdb/local/",
        ])
        expect(pins.stdout.toString("utf8")).not.toMatch(/\/fetch\//)
      })
    })

    it.each(
      HANDLES.filter((handle) => handle.ref === undefined),
    )("reopens a Phase 3 sync cache whose unscoped tracking ref another remote moved last ($name)", async ({
      config,
    }) => {
      const a = await seeded(undefined, ["a1"])
      const b = await seeded(undefined, ["b1", "b2"])
      // Exactly what Phase 1-3 sync opens did: both remotes fetched into one unscoped ref, B last.
      const cache = await cacheDir()
      await runGit(["init", "--bare", "--quiet", cache])
      for (const remote of [a.remote, b.remote]) {
        await runGit([
          "--git-dir",
          cache,
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          "--quiet",
          "--",
          remote.url,
          "+refs/heads/main:refs/gitdb/remotes/main",
        ])
      }
      const legacy = "refs/gitdb/remotes/main"
      const store = (remote: BareGitHubRemote) =>
        new NativeGitPlaintextStore({
          cacheDir: cache,
          remote: remote.url,
          transferDiagnostics: true,
          ...config,
        })

      // The legacy ref is not adopted: each open verifies by its normal fetch, reusing the objects.
      const storeA = store(a.remote)
      expect(await rows(storeA)).toEqual(a.rows)
      expect(storeA.fetchEvidence()).toEqual([
        expect.objectContaining({ commit: a.head, previousCommit: null, receivedObjects: 0 }),
      ])
      const storeB = store(b.remote)
      expect(await rows(storeB)).toEqual(b.rows)
      expect(storeB.fetchEvidence()).toEqual([
        expect.objectContaining({ commit: b.head, previousCommit: null, receivedObjects: 0 }),
      ])
      // The legacy ref is left as it was, and both caches stay usable as before.
      const kept = await runGit(["--git-dir", cache, "rev-parse", legacy])
      expect(kept.stdout.toString("utf8").trim()).toBe(b.head)
      expect(await rows(store(a.remote))).toEqual(a.rows)
    })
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

  it.each([
    "sync",
    "localFirst",
    "remoteAuthoritative",
  ] as const)("%s refuses a custom ref pointing at an annotated tag without initializing", async (publication) => {
    const ref = "refs/gitdb-data/db"
    const remote = await remoteFor(ref)
    const git = async (...args: string[]) => await runGit(["--git-dir", remote.gitDir, ...args])
    const commit = await remote.head()
    await git("tag", "-a", "tag-target", "-m", "fixture", commit)
    const tag = (await git("rev-parse", "refs/tags/tag-target")).stdout.toString("utf8").trim()
    await git("update-ref", ref, tag, commit)
    const before = await remote.allRefs()
    const control = await gitControl(await scratch("tag-ref"))
    const store = new NativeGitPlaintextStore({
      ...(publication === "localFirst" ? { bootstrap: "remote" } : {}),
      cacheDir: await cacheDir(),
      gitBinary: control.binary,
      publication,
      ref,
      remote: remote.url,
    })
    await expect(GitDb.open({ store })).rejects.toThrow(/does not point directly to a commit/)
    expect(await control.pushes()).toEqual([])
    expect(await remote.allRefs()).toEqual(before)
  })

  it("fails a sync open if the fetched pin cannot be read, without initializing", async () => {
    const remote = await remoteFor()
    const before = await remote.allRefs()
    const cache = await cacheDir()
    const control = await gitControl(await scratch("unreadable-pin"), {
      list: {
        pattern: '*" for-each-ref "*"/fetch/"*',
        script: 'echo "cannot read fetched refs" >&2; exit 1',
      },
    })
    await control.arm("list")
    const store = new NativeGitPlaintextStore({
      cacheDir: cache,
      gitBinary: control.binary,
      remote: remote.url,
    })
    await expect(GitDb.open({ store })).rejects.toThrow(/cannot read fetched refs/)
    expect(await control.pushes()).toEqual([])
    expect(await remote.allRefs()).toEqual(before)
    const refs = await runGit(["--git-dir", cache, "for-each-ref", "--format=%(refname)"])
    expect(refs.stdout.toString("utf8")).not.toContain("/fetch/")
  })
})
