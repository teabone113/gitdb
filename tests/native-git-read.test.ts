import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { GitDbStorageError } from "../src/errors.js"
import { defineTable, GitDb } from "../src/gitdb/index.js"
import { GitHubPlaintextStore } from "../src/github/github-plaintext-store.js"
import type { GitHubConfig } from "../src/github/types.js"
import { runGit } from "../src/native-git/git-cli.js"
import { NativeGitPlaintextStore } from "../src/native-git/native-git-plaintext-store.js"
import type { SnapshotPolicy } from "../src/sql/engine.js"
import { parsePlaintextMutation } from "../src/storage/plaintext-codec.js"
import type { GitDbStore } from "../src/storage/store.js"
import type { PersistedMutation, SegmentId } from "../src/types.js"
import { BareGitHubRemote, hermeticGitEnvironment, syncTrackingRef } from "./native-git-fixtures.js"

const github = vi.hoisted(() => ({ remote: undefined as { octokit(): unknown } | undefined }))

vi.mock("@octokit/rest", () => ({
  Octokit: vi.fn(function MockOctokit() {
    if (github.remote === undefined) {
      throw new Error("no bare GitHub remote configured for this test")
    }
    return github.remote.octokit()
  }),
}))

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

const JOIN_SQL =
  "SELECT p.id AS person, t.name AS team FROM people p JOIN teams t ON p.team_id = t.id ORDER BY p.id"

const NO_SNAPSHOTS: SnapshotPolicy = { mode: "interval", mutations: 1_000 }
const EVERY_MUTATION: SnapshotPolicy = { mode: "everyMutation" }

describe("NativeGitPlaintextStore read path", { timeout: 60_000 }, () => {
  const cleanup: (() => Promise<void>)[] = []

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    github.remote = undefined
    await Promise.all(cleanup.splice(0).map((dispose) => dispose()))
  })

  async function bareRemote(): Promise<BareGitHubRemote> {
    const remote = await BareGitHubRemote.create()
    github.remote = remote
    cleanup.push(() => remote.dispose())
    return remote
  }

  async function cacheDir(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "gitdb-native-cache-"))
    cleanup.push(() => rm(root, { force: true, recursive: true }))
    return join(root, "cache.git")
  }

  function restStore(remote: BareGitHubRemote): GitHubPlaintextStore {
    return new GitHubPlaintextStore({
      branch: remote.branch,
      owner: remote.owner,
      prefix: "gitdb/v1",
      repo: remote.repo,
      token: "redacted-token",
    } satisfies GitHubConfig)
  }

  function nativeStore(
    remote: BareGitHubRemote,
    cache: string,
    options: { readonly gitBinary?: string; readonly transferDiagnostics?: boolean } = {},
  ): NativeGitPlaintextStore {
    return new NativeGitPlaintextStore({ cacheDir: cache, remote: remote.url, ...options })
  }

  function diagnosticStore(remote: BareGitHubRemote, cache: string): NativeGitPlaintextStore {
    return nativeStore(remote, cache, { transferDiagnostics: true })
  }

  async function scratchDir(label: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), `gitdb-native-${label}-`))
    cleanup.push(() => rm(root, { force: true, recursive: true }))
    return root
  }

  /** A `git` wrapper that logs each invocation's pack-trace env and arguments. */
  async function loggingGit(): Promise<{ readonly binary: string; calls(): Promise<string[]> }> {
    const root = await scratchDir("git-log")
    const log = join(root, "calls.log")
    const realGit = (await runGit(["--exec-path"])).stdout.toString("utf8").trim()
    const binary = join(root, "git")
    await writeFile(
      binary,
      `#!/bin/sh\nprintf '%s|%s\\n' "\${GIT_TRACE_PACKFILE:-}" "$*" >> '${log}'\nexec '${realGit}/git' "$@"\n`,
    )
    await chmod(binary, 0o755)
    return {
      binary,
      calls: async () => (await readFile(log, "utf8")).trim().split("\n"),
    }
  }

  it.each([
    { expectReplay: true, name: "journal replay", policy: NO_SNAPSHOTS },
    { expectReplay: false, name: "matching visible snapshot", policy: EVERY_MUTATION },
    // Seven mutations with a snapshot every second one leave a stale snapshot at sequence 4.
    {
      expectReplay: true,
      name: "stale visible snapshot",
      policy: { mode: "interval", mutations: 2 },
    },
  ] satisfies readonly {
    readonly expectReplay: boolean
    readonly name: string
    readonly policy: SnapshotPolicy
  }[])("opens a REST-written database through $name", async ({ expectReplay, policy }) => {
    // Given: GitHubPlaintextStore writes a database to a bare Git remote.
    const remote = await bareRemote()
    await seedDatabase(restStore(remote), policy)
    const native = nativeStore(remote, await cacheDir())
    const readMutations = vi.spyOn(native, "readMutations")

    // When: both adapters open the database through the ordinary API.
    const viaRest = await committedState(restStore(remote))
    const viaNative = await committedState(native)

    // Then: the native adapter returns the same schema, rows and join.
    expect(viaNative).toEqual(viaRest)
    expect(viaNative.join).toEqual([
      { person: "p1", team: "Storage" },
      { person: "p2", team: "Runtime" },
      { person: "p3", team: "Storage" },
    ])
    expect(viaNative.columns).toEqual({
      people: ["id", "name", "team_id"],
      teams: ["id", "name"],
    })
    // Then: replay follows the same snapshot freshness rule as the REST adapter.
    expect(readMutations).toHaveBeenCalledTimes(expectReplay ? 1 : 0)
    if (expectReplay) {
      const manifest = await native.readManifest()
      expect(readMutations).toHaveBeenCalledWith(manifest?.logSegments)
    }
    await expect(native.readVisibleSnapshot()).resolves.toEqual(
      await restStore(remote).readVisibleSnapshot(),
    )
  })

  it("cold opens and warm reopens from a persistent bare cache without a checkout", async () => {
    // Given: a REST-written database and an empty native cache directory.
    const remote = await bareRemote()
    await seedDatabase(restStore(remote), EVERY_MUTATION)
    const cache = await cacheDir()
    await runGit(["init", "--bare", "--quiet", cache])
    // The diagnostic counts all stored copies. A detached auto-maintenance run
    // can temporarily leave the same objects both loose and packed.
    await runGit(["--git-dir", cache, "config", "maintenance.auto", "false"])
    await runGit(["--git-dir", cache, "config", "gc.auto", "0"])
    const head = await remote.head()

    // When: one store instance cold-opens and a fresh instance warm-reopens.
    const cold = diagnosticStore(remote, cache)
    const coldState = await committedState(cold)
    const warm = diagnosticStore(remote, cache)
    const warmState = await committedState(warm)

    // Then: the cold fetch transferred every object reachable from the database ref.
    const [coldFetch] = cold.fetchEvidence()
    expect(coldFetch).toEqual({
      cachedObjectsAfter: await remote.objectsBetween(null, head),
      cachedObjectsBefore: 0,
      commit: head,
      previousCommit: null,
      receivedObjects: await remote.objectsBetween(null, head),
      receivedPackBytes: expect.any(Number),
    })
    expect(coldFetch?.receivedPackBytes).toBeGreaterThan(0)
    // Then: the warm reopen transferred nothing and reused the cached objects.
    expect(warm.fetchEvidence()).toEqual([
      {
        cachedObjectsAfter: coldFetch?.cachedObjectsAfter,
        cachedObjectsBefore: coldFetch?.cachedObjectsAfter,
        commit: head,
        previousCommit: head,
        receivedObjects: 0,
        receivedPackBytes: 0,
      },
    ])
    expect(warmState).toEqual(coldState)
    // Then: the cache is a bare repository with no working-tree checkout.
    const isBare = await runGit(["--git-dir", cache, "rev-parse", "--is-bare-repository"])
    expect(isBare.stdout.toString("utf8").trim()).toBe("true")
    const entries = await readdir(cache)
    expect(entries).toEqual(expect.arrayContaining(["HEAD", "objects", "refs"]))
    expect(entries).not.toContain("gitdb")
    expect(entries).not.toContain("README.md")
  })

  it("fetches only the missing Git objects after the remote ref advances", async () => {
    // Given: a warm native cache for a REST-written database.
    const remote = await bareRemote()
    await seedDatabase(restStore(remote), EVERY_MUTATION)
    const cache = await cacheDir()
    await committedState(nativeStore(remote, cache))
    const before = await remote.head()

    // When: the REST adapter advances the ref and the native store reopens.
    const writer = await GitDb.open({ snapshotPolicy: EVERY_MUTATION, store: restStore(remote) })
    await writer.table(PersonTable).insert({ id: "p4", name: "Quill", team_id: "t2" })
    const after = await remote.head()
    const reopened = diagnosticStore(remote, cache)
    const state = await committedState(reopened)

    // Then: native Git received exactly the objects the cache lacked.
    const missing = await remote.objectsBetween(before, after)
    const [fetch] = reopened.fetchEvidence()
    expect(missing).toBeGreaterThan(0)
    expect(fetch).toMatchObject({
      commit: after,
      previousCommit: before,
      receivedObjects: missing,
    })
    expect(fetch?.receivedPackBytes).toBeGreaterThan(0)
    expect(fetch?.receivedObjects).toBeLessThan(await remote.objectsBetween(null, after))
    expect(fetch?.cachedObjectsAfter).toBeGreaterThanOrEqual(
      (fetch?.cachedObjectsBefore ?? 0) + missing,
    )
    // Then: objects fetched before the advance are still served from the cache.
    await expect(
      runGit(["--git-dir", cache, "cat-file", "-e", `${before}^{tree}`]),
    ).resolves.toBeDefined()
    // Then: the advanced database state is visible through the ordinary API.
    expect(state.join).toContainEqual({ person: "p4", team: "Runtime" })
    expect(state).toEqual(await committedState(restStore(remote)))
  })

  it("collects no transfer diagnostics on the default read path", async () => {
    // Given: a REST-written database and two caches read through a logging git wrapper.
    const remote = await bareRemote()
    await seedDatabase(restStore(remote), EVERY_MUTATION)
    const plainGit = await loggingGit()
    const tracedGit = await loggingGit()

    // When: one store reads with defaults and another with diagnostics enabled.
    const plain = nativeStore(remote, await cacheDir(), { gitBinary: plainGit.binary })
    const plainState = await committedState(plain)
    const traced = nativeStore(remote, await cacheDir(), {
      gitBinary: tracedGit.binary,
      transferDiagnostics: true,
    })
    const tracedState = await committedState(traced)

    // Then: both return the same committed state as the REST adapter.
    expect(plainState).toEqual(await committedState(restStore(remote)))
    expect(tracedState).toEqual(plainState)
    // Then: the default path retains no evidence, never traces packs, never counts objects.
    expect(plain.fetchEvidence()).toEqual([])
    const plainCalls = await plainGit.calls()
    expect(plainCalls.filter((call) => / fetch /.test(call))).toHaveLength(1)
    expect(plainCalls.every((call) => call.startsWith("|"))).toBe(true)
    expect(plainCalls.some((call) => call.includes("count-objects"))).toBe(false)
    // Then: the opt-in path traces the fetch pack and records evidence.
    expect(traced.fetchEvidence()).toHaveLength(1)
    const tracedFetch = (await tracedGit.calls()).filter((call) => / fetch /.test(call))
    expect(tracedFetch).toHaveLength(1)
    expect(tracedFetch[0]).toMatch(/^[^|]+received\.pack\|/)
  })

  it("replays the pinned journal with one batched read, matching the Phase 1 reader", async () => {
    // Given: REST-written databases with 7 and 25 journal segments and no usable snapshot.
    const reads: { segments: number; catFiles: string[] }[] = []
    for (const extra of [0, 18]) {
      const remote = await bareRemote()
      await seedDatabase(restStore(remote), NO_SNAPSHOTS)
      const writer = await GitDb.open({ snapshotPolicy: NO_SNAPSHOTS, store: restStore(remote) })
      for (let index = 0; index < extra; index += 1) {
        await writer.table(TeamTable).insert({ id: `x${index}`, name: `Extra ${index}` })
      }
      const git = await loggingGit()
      const cache = await cacheDir()
      const native = nativeStore(remote, cache, { gitBinary: git.binary })

      // When: the native store opens through the ordinary API and replays the journal.
      const state = await committedState(native)
      const manifest = await native.readManifest()
      const segments = manifest?.logSegments ?? []

      // Then: rows match REST and the replayed mutations match the Phase 1 per-object reader.
      expect(state).toEqual(await committedState(restStore(remote)))
      expect(segments).toHaveLength(7 + extra)
      await expect(native.readMutations(segments)).resolves.toEqual(
        await phase1Mutations(cache, await remote.head(), segments),
      )
      reads.push({
        catFiles: (await git.calls()).filter((call) => call.includes(" cat-file ")),
        segments: segments.length,
      })
    }
    // Then: object retrieval used one batch process per replay, whatever the journal length.
    // Each store opened twice through committedState (once for the API open) plus once
    // directly above; every replay is a single `cat-file --batch`.
    for (const read of reads) {
      const batches = read.catFiles.filter((call) => call.includes("cat-file --batch"))
      expect(batches).toHaveLength(2)
      expect(read.catFiles.filter((call) => / cat-file blob /.test(call))).toHaveLength(
        read.catFiles.length - batches.length,
      )
    }
    expect(reads[0]?.catFiles.length).toBe(reads[1]?.catFiles.length)
  })

  it("returns repeated and reordered segments in the requested order", async () => {
    const remote = await bareRemote()
    await seedDatabase(restStore(remote), NO_SNAPSHOTS)
    const cache = await cacheDir()
    const native = nativeStore(remote, cache)
    const segments = (await native.readManifest())?.logSegments ?? []
    const [first, second, third] = segments
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("fixture must have at least three segments")
    }
    const order = [third, first, third, second, first]
    await expect(native.readMutations(order)).resolves.toEqual(
      await phase1Mutations(cache, await remote.head(), order),
    )
  })

  it("keeps reading the pinned revision when the ref advances during a batched read", async () => {
    // Given: a database, and a prepared advance that rewrites its first journal
    // segment, adds a new one and changes the manifest, not yet on the ref.
    const remote = await bareRemote()
    await seedDatabase(restStore(remote), NO_SNAPSHOTS)
    const pinned = await remote.head()
    const native0 = nativeStore(remote, await cacheDir())
    const segments = (await native0.readManifest())?.logSegments ?? []
    const [first] = segments
    if (first === undefined) throw new Error("fixture must have segments")
    const [original] = await native0.readMutations([first])
    const rewritten = JSON.stringify({
      ...original,
      sql: "INSERT INTO teams (id, name) VALUES ('evil', 'Rewritten')",
    })
    const advanced = await remote.commitFiles(
      { [`gitdb/v1/log/${first}.json`]: rewritten, "gitdb/v1/unrelated.txt": "advance\n" },
      "advance during read",
    )
    await runGit(["--git-dir", remote.gitDir, "update-ref", `refs/heads/${remote.branch}`, pinned])

    // And: a git wrapper that, when the batch process starts, advances the remote
    // ref and fetches the advance into the same cache before serving the batch.
    const cache = await cacheDir()
    const root = await scratchDir("advance")
    const realGit = `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
    const hook = join(root, "hook.sh")
    const binary = join(root, "git")
    await writeFile(
      binary,
      [
        "#!/bin/sh",
        `case "$*" in *"cat-file --batch"*) if [ -f '${hook}' ]; then sh '${hook}' && rm '${hook}' || exit 97; fi;; esac`,
        `exec '${realGit}' "$@"`,
        "",
      ].join("\n"),
    )
    await chmod(binary, 0o755)
    const native = nativeStore(remote, cache, { gitBinary: binary })
    const tracking = syncTrackingRef(native)
    const manifest = await native.readManifest()
    await writeFile(
      hook,
      [
        `'${realGit}' --git-dir '${remote.gitDir}' update-ref refs/heads/${remote.branch} ${advanced}`,
        `'${realGit}' --git-dir '${cache}' fetch --quiet --no-tags '${remote.url}' +refs/heads/${remote.branch}:${tracking}`,
        "",
      ].join("\n"),
    )

    // When: replay reads the journal while the ref advances underneath it.
    const mutations = await native.readMutations(manifest?.logSegments ?? [])

    // Then: the advance really happened in both the remote and the shared cache.
    await expect(readFile(hook)).rejects.toThrow(/ENOENT/)
    expect(await remote.head()).toBe(advanced)
    const tracked = await runGit(["--git-dir", cache, "rev-parse", tracking])
    expect(tracked.stdout.toString("utf8").trim()).toBe(advanced)
    // Then: replay returned exactly the pinned revision, not the advanced one.
    expect(mutations).toEqual(await phase1Mutations(cache, pinned, segments))
    expect(mutations).not.toEqual(await phase1Mutations(cache, advanced, segments))
    expect(mutations[0]?.sql).not.toContain("Rewritten")
  })

  it("keeps Phase 1 errors for missing segments and invalid segment content", async () => {
    // Given: a database whose second journal segment holds invalid content.
    const remote = await bareRemote()
    await seedDatabase(restStore(remote), NO_SNAPSHOTS)
    const segments = (await nativeStore(remote, await cacheDir()).readManifest())?.logSegments ?? []
    const [, second] = segments
    if (second === undefined) throw new Error("fixture must have segments")
    await remote.commitFiles({ [`gitdb/v1/log/${second}.json`]: "{not json" }, "corrupt segment")
    const git = await loggingGit()
    const native = nativeStore(remote, await cacheDir(), { gitBinary: git.binary })
    await native.readManifest()

    // When/Then: a first segment absent from the pinned tree fails before any object is read.
    const absent = "99999999999999999999" as SegmentId
    const before = (await git.calls()).length
    await expect(native.readMutations([absent, segments[0] as SegmentId])).rejects.toThrow(
      `missing native Git plaintext mutation segment ${absent}`,
    )
    expect((await git.calls()).length).toBe(before)
    // When/Then: a later absent segment is reported after the readable prefix decodes.
    await expect(native.readMutations([segments[0] as SegmentId, absent])).rejects.toThrow(
      `missing native Git plaintext mutation segment ${absent}`,
    )
    // When/Then: invalid content fails with the same error the REST adapter reports.
    const restError = await restStore(remote)
      .readMutations(segments)
      .catch((caught: unknown) => caught)
    const nativeError = await native.readMutations(segments).catch((caught: unknown) => caught)
    expect(restError).toBeInstanceOf(Error)
    expect(nativeError).toBeInstanceOf((restError as Error).constructor)
    expect((nativeError as Error).message).toBe((restError as Error).message)
    // Then: the failed batch left the store usable for later reads.
    await expect(native.readMutations([segments[0] as SegmentId])).resolves.toHaveLength(1)
  })

  it("reports an earlier invalid segment before a later missing one, like Phase 1", async () => {
    // Given: a database whose second journal segment holds invalid content, and a
    // request that names a segment absent from the pinned tree after it.
    const remote = await bareRemote()
    await seedDatabase(restStore(remote), NO_SNAPSHOTS)
    const segments = (await nativeStore(remote, await cacheDir()).readManifest())?.logSegments ?? []
    const [first, second] = segments
    if (first === undefined || second === undefined) throw new Error("fixture must have segments")
    await remote.commitFiles({ [`gitdb/v1/log/${second}.json`]: "{not json" }, "corrupt segment")
    const git = await loggingGit()
    const cache = await cacheDir()
    const native = nativeStore(remote, cache, { gitBinary: git.binary })
    await native.readManifest()
    const request = [first, second, "99999999999999999999" as SegmentId]

    // When: both the batched reader and the Phase 1 per-segment reader replay it.
    const nativeError = await native.readMutations(request).catch((caught: unknown) => caught)
    const phase1Error = await phase1Mutations(cache, await remote.head(), request).catch(
      (caught: unknown) => caught,
    )

    // Then: both fail on the invalid segment, in request order, with the same error.
    expect(phase1Error).toBeInstanceOf(Error)
    expect((phase1Error as Error).message).not.toMatch(/missing/)
    expect(nativeError).toBeInstanceOf((phase1Error as Error).constructor)
    expect((nativeError as Error).message).toBe((phase1Error as Error).message)
  })

  it("initializes a new cache inside an existing empty directory", async () => {
    // Given: a REST-written database and an empty, pre-created cache directory.
    const remote = await bareRemote()
    await seedDatabase(restStore(remote), EVERY_MUTATION)
    const cache = await cacheDir()
    await mkdir(cache)

    // When: the native store opens the database.
    const state = await committedState(nativeStore(remote, cache))

    // Then: the directory becomes a bare cache and reads match the REST adapter.
    expect(state).toEqual(await committedState(restStore(remote)))
    const isBare = await runGit(["--git-dir", cache, "rev-parse", "--is-bare-repository"])
    expect(isBare.stdout.toString("utf8").trim()).toBe("true")
  })

  it("rejects an existing non-bare repository as cacheDir without modifying it", async () => {
    // Given: a working repository with a committed file and a nonempty plain directory.
    const remote = await bareRemote()
    await seedDatabase(restStore(remote), EVERY_MUTATION)
    const work = join(await scratchDir("work"), "repo")
    await runGit(["init", "--quiet", "--initial-branch=main", work])
    await writeFile(join(work, "notes.txt"), "keep me\n")
    await runGit(["-C", work, "add", "notes.txt"])
    await runGit(["-C", work, "commit", "--quiet", "-m", "work"])
    const snapshot = async () => ({
      bare: (await runGit(["-C", work, "config", "core.bare"])).stdout.toString("utf8").trim(),
      gitEntries: (await readdir(join(work, ".git"))).sort(),
      head: (await runGit(["-C", work, "rev-parse", "HEAD"])).stdout.toString("utf8").trim(),
      refs: (await runGit(["-C", work, "for-each-ref"])).stdout.toString("utf8"),
      status: (await runGit(["-C", work, "status", "--porcelain"])).stdout.toString("utf8"),
      worktree: (await readdir(work)).sort(),
    })
    const before = await snapshot()
    const plain = await scratchDir("plain")
    await writeFile(join(plain, "data.txt"), "not git\n")

    // When/Then: opening with the .git directory, the work tree, or a plain directory fails.
    for (const cache of [join(work, ".git"), work, plain]) {
      await expect(GitDb.open({ store: nativeStore(remote, cache) })).rejects.toThrow(
        "must be a bare Git repository or an empty directory",
      )
    }

    // Then: the working repository and plain directory are untouched.
    expect(before.bare).toBe("false")
    expect(await snapshot()).toEqual(before)
    await expect(readFile(join(work, "notes.txt"), "utf8")).resolves.toBe("keep me\n")
    await expect(readdir(plain)).resolves.toEqual(["data.txt"])
  })

  it("waits when a concurrent cache initializer made the directory nonempty", async () => {
    const remote = await bareRemote()
    await seedDatabase(restStore(remote), EVERY_MUTATION)
    const cache = await cacheDir()
    await mkdir(join(cache, "refs"), { recursive: true })
    const binary = join(await scratchDir("cache-init"), "git")
    await writeFile(
      binary,
      `#!/bin/sh
if [ "$*" = '--git-dir ${cache} rev-parse --is-bare-repository' ] && [ ! -e '${cache}/HEAD' ]; then
  git "$@"
  result=$?
  git init --bare --quiet -- '${cache}' || exit 1
  exit "$result"
fi
exec git "$@"
`,
    )
    await chmod(binary, 0o755)

    const state = await committedState(nativeStore(remote, cache, { gitBinary: binary }))
    expect(state).toEqual(await committedState(restStore(remote)))
  })
})

async function seedDatabase(store: GitDbStore, snapshotPolicy: SnapshotPolicy): Promise<void> {
  const db = await GitDb.open({ snapshotPolicy, store })
  await db.createTable(TeamTable)
  await db.createTable(PersonTable)
  await db.table(TeamTable).insertMany([
    { id: "t1", name: "Storage" },
    { id: "t2", name: "Runtime" },
  ])
  await db.table(PersonTable).insert({ id: "p1", name: "Lin", team_id: "t1" })
  await db.table(PersonTable).insertMany([
    { id: "p2", name: "Mara", team_id: "t2" },
    { id: "p3", name: "Oskar", team_id: "t1" },
  ])
}

/**
 * The Phase 1 reader: one `git cat-file blob` per segment at the given commit,
 * in request order, failing on the first segment absent from the commit's tree.
 */
async function phase1Mutations(
  cache: string,
  commit: string,
  segments: readonly SegmentId[],
): Promise<readonly PersistedMutation[]> {
  const mutations: PersistedMutation[] = []
  for (const segment of segments) {
    const listed = await runGit([
      "--git-dir",
      cache,
      "ls-tree",
      commit,
      "--",
      `gitdb/v1/log/${segment}.json`,
    ])
    if (listed.stdout.length === 0) {
      throw new GitDbStorageError(`missing native Git plaintext mutation segment ${segment}`)
    }
    const { stdout } = await runGit([
      "--git-dir",
      cache,
      "cat-file",
      "blob",
      `${commit}:gitdb/v1/log/${segment}.json`,
    ])
    mutations.push(parsePlaintextMutation(stdout.toString("utf8")))
  }
  return mutations
}

async function committedState(store: GitDbStore) {
  const db = await GitDb.open({ store })
  return {
    columns: {
      people: Object.keys((await db.query("SELECT * FROM people"))[0] ?? {}),
      teams: Object.keys((await db.query("SELECT * FROM teams"))[0] ?? {}),
    },
    join: await db.query(JOIN_SQL),
    people: await db.table(PersonTable).select(),
    teams: await db.table(TeamTable).select(),
  }
}
