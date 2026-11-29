import { type ChildProcess, spawn } from "node:child_process"
import { access, chmod, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { EXPECTED_FINAL, runBackendSwitch } from "../examples/backend-switching/round-trip.mjs"
import { ConfigError, GitDbStorageError } from "../src/errors.js"
import type { GitHubConfig } from "../src/github/types.js"
import {
  defineTable,
  GitDb,
  GitHubPlaintextStore,
  NativeGitLocalRefConflictError,
  NativeGitLocalStateCorruptError,
  NativeGitLocalStateMissingError,
  NativeGitModeConflictError,
  NativeGitPlaintextStore,
  type NativeGitPlaintextStoreConfig,
  type SnapshotPolicy,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { remoteIdentityKey } from "../src/native-git/native-git-config.js"
import {
  lockRefAt,
  NativeGitRefConflictError,
  pushWithLease,
  writeCandidateCommit,
} from "../src/native-git/native-git-publication.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"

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

const TABLES = [TeamTable, PersonTable]
const JOIN_SQL =
  "SELECT p.id AS person, t.name AS team FROM people p JOIN teams t ON p.team_id = t.id ORDER BY p.id"
const NO_SNAPSHOTS: SnapshotPolicy = { mode: "interval", mutations: 1_000 }
const EVERY_MUTATION: SnapshotPolicy = { mode: "everyMutation" }
const UNRELATED_FILES = {
  "docs/notes.md": "# Shared notes\n",
  "gitdb/NOTICE": "owned by another tool\n",
} as const
const LOCAL_NAMESPACE = "refs/gitdb/local/"
/**
 * Matches a git invocation that updates any local committed or seeded ref
 * directly, including a local-first commit's own ref transaction: since the
 * #39 review fix every local commit is one `update-ref --stdin` that also
 * verifies the ref's lifecycle fence, run with the local write configuration
 * (`core.filesRefLockTimeout=0`, which no other ref transaction uses).
 */
const LOCAL_REF_UPDATE = `*' update-ref ${LOCAL_NAMESPACE}'*|*'core.filesRefLockTimeout=0 --git-dir '*' update-ref --stdin '*`
const NETWORK_COMMANDS = ["fetch", "push", "ls-remote", "clone"]
const SUPPORT = fileURLToPath(new URL("./support/", import.meta.url))

describe("NativeGitPlaintextStore local-first transactions", { timeout: 120_000 }, () => {
  const cleanup: (() => Promise<void>)[] = []

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    github.remote = undefined
    // In order: restoring a disconnected remote must finish before its directory is removed.
    for (const dispose of cleanup.splice(0)) {
      await dispose()
    }
  })

  async function scratch(label: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), `gitdb-local-first-${label}-`))
    cleanup.push(() => rm(root, { force: true, recursive: true }))
    return root
  }

  async function bareRemote(files?: Readonly<Record<string, string>>): Promise<BareGitHubRemote> {
    const remote = await BareGitHubRemote.create()
    cleanup.push(() => remote.dispose())
    if (files !== undefined) {
      await remote.commitFiles(files, "unrelated content")
    }
    return remote
  }

  async function emptyRemote(): Promise<BareGitHubRemote> {
    const remote = await BareGitHubRemote.createEmpty()
    cleanup.push(() => remote.dispose())
    return remote
  }

  async function cacheDir(): Promise<string> {
    return join(await scratch("cache"), "cache.git")
  }

  /**
   * A native Git store, local-first unless overridden. Local-first stores
   * bootstrap from the remote branch when the cache has no local state yet,
   * unless `bootstrap` is given.
   */
  function store(
    remote: BareGitHubRemote,
    cache: string,
    options: Partial<NativeGitPlaintextStoreConfig> = {},
  ): NativeGitPlaintextStore {
    const publication = options.publication ?? "localFirst"
    return new NativeGitPlaintextStore({
      cacheDir: cache,
      publication,
      remote: remote.url,
      ...(publication === "localFirst" ? { bootstrap: "remote" as const } : {}),
      ...options,
    })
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
    cleanup.unshift(restore)
    return restore
  }

  /**
   * A git wrapper that logs every invocation and, while `<root>/<fault>` exists,
   * runs the scripted fault for commands matching its pattern.
   */
  async function gitWrapper(
    faults: Readonly<Record<string, { readonly pattern: string; readonly script: string }>> = {},
  ): Promise<{
    readonly binary: string
    readonly root: string
    arm(fault: string): Promise<void>
    disarm(fault: string): Promise<void>
    networkCalls(): Promise<readonly string[]>
  }> {
    const root = await scratch("git-wrap")
    const log = join(root, "calls.log")
    await writeFile(log, "")
    const realGit = `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
    const binary = join(root, "git")
    const cases = Object.entries(faults).map(
      ([name, fault]) =>
        `if [ -e '${join(root, name)}' ]; then case " $* " in ${fault.pattern}) ${fault.script} ;; esac; fi`,
    )
    await writeFile(
      binary,
      ["#!/bin/sh", `printf '%s\\n' "$*" >> '${log}'`, ...cases, `exec '${realGit}' "$@"`, ""].join(
        "\n",
      ),
    )
    await chmod(binary, 0o755)
    return {
      arm: async (fault) => await writeFile(join(root, fault), ""),
      binary,
      disarm: async (fault) => await rm(join(root, fault), { force: true }),
      networkCalls: async () =>
        (await readFile(log, "utf8"))
          .split("\n")
          .filter((line) =>
            NETWORK_COMMANDS.some((command) => ` ${line} `.includes(` ${command} `)),
          ),
      root,
    }
  }

  async function cacheGit(cache: string, args: readonly string[]): Promise<string> {
    return (await runGit(["--git-dir", cache, ...args])).stdout.toString("utf8").trim()
  }

  /** The single local committed ref of branch main in `cache`, whichever remote it is scoped to. */
  async function localRef(cache: string): Promise<string | null> {
    const listed = await cacheGit(cache, ["for-each-ref", "--format=%(refname)", LOCAL_NAMESPACE])
    const heads = listed.split("\n").filter((ref) => ref.endsWith("/heads/main"))
    expect(heads.length).toBeLessThanOrEqual(1)
    return heads[0] ?? null
  }

  async function localTip(cache: string): Promise<string | null> {
    const ref = await localRef(cache)
    return ref === null ? null : await cacheGit(cache, ["rev-parse", "--verify", ref])
  }

  async function changedPaths(cache: string, commit: string): Promise<readonly string[]> {
    const listed = await cacheGit(cache, [
      "diff-tree",
      "--root",
      "--no-commit-id",
      "--name-only",
      "-r",
      commit,
    ])
    return listed === "" ? [] : listed.split("\n").sort()
  }

  async function fileAtLocal(cache: string, path: string): Promise<string | null> {
    const result = await runGitAllowFailure([
      "--git-dir",
      cache,
      "cat-file",
      "blob",
      `${(await localRef(cache)) ?? fail()}:${path}`,
    ])
    return result.exitCode === 0 ? result.stdout.toString("utf8") : null
  }

  /** Copies the local committed history to a new bare remote, outside GitDB, for inspection. */
  async function exportLocal(cache: string): Promise<BareGitHubRemote> {
    const target = await emptyRemote()
    await runGit([
      "--git-dir",
      cache,
      "push",
      "--quiet",
      target.gitDir,
      `${(await localRef(cache)) ?? fail()}:refs/heads/main`,
    ])
    return target
  }

  async function committedState(db: GitDb) {
    return {
      join: await db.query(JOIN_SQL),
      people: [...(await db.table(PersonTable).select())].sort(byId),
      teams: [...(await db.table(TeamTable).select())].sort(byId),
    }
  }

  async function seedSchema(db: GitDb): Promise<void> {
    await db.table(TeamTable).insertMany([
      { id: "t1", name: "Storage" },
      { id: "t2", name: "Runtime" },
    ])
    await db.table(PersonTable).insert({ id: "p1", name: "Lin", team_id: "t1" })
  }

  describe("equivalence with synchronous native Git publication", () => {
    it.each([
      { name: "every mutation", policy: EVERY_MUTATION },
      { name: "interval 3", policy: { mode: "interval", mutations: 3 } },
      { name: "interval 1000", policy: NO_SNAPSHOTS },
    ] satisfies readonly {
      readonly name: string
      readonly policy: SnapshotPolicy
    }[])("runs the backend-switching scenario with the same results and files ($name)", async ({
      policy,
    }) => {
      const runs: Record<string, { result: unknown; remote: BareGitHubRemote }> = {}
      for (const publication of ["sync", "localFirst"] as const) {
        // Given: a shared ref with unrelated files and one persistent cache per mode.
        const remote = await bareRemote(UNRELATED_FILES)
        const cache = await cacheDir()
        const before = await remote.head()

        // When: the full CRUD, upsert, transaction and rollback scenario runs and reopens.
        const result = await runBackendSwitch({
          gitdb: { defineTable, GitDb },
          openStore: () => store(remote, cache, { publication }),
          snapshotPolicy: policy,
        })

        // Then: every phase and the final reopened state match the expected values.
        expect(result.finalState, publication).toEqual(EXPECTED_FINAL)
        if (publication === "localFirst") {
          // Then: local-first never touched the upstream ref, and the local tip is distinct.
          await expect(remote.head()).resolves.toBe(before)
          const revisions = await store(remote, cache).readRevisions()
          expect(revisions.upstream).toBe(before)
          expect(revisions.local).not.toBe(before)
          runs[publication] = { remote: await exportLocal(cache), result }
        } else {
          runs[publication] = { remote, result }
        }
      }
      const sync = runs["sync"] ?? fail()
      const local = runs["localFirst"] ?? fail()
      expect(local.result).toEqual(sync.result)

      // Then: the committed trees hold the same files with the same snapshot content.
      await expect(local.remote.paths()).resolves.toEqual(await sync.remote.paths())
      for (const path of await sync.remote.paths()) {
        if (path !== "gitdb/v1/manifest.json" && !path.startsWith("gitdb/v1/log/")) {
          await expect(local.remote.fileAt(path), path).resolves.toBe(
            await sync.remote.fileAt(path),
          )
        }
      }
      // Then: local-first history equals sync history with each snapshot-only commit
      // folded into the batch commit it followed: one commit per transaction.
      expect(await historyPaths(local.remote)).toEqual(
        foldSnapshotCommits(await historyPaths(sync.remote)),
      )

      // Then: the existing REST adapter reads the same state from both histories.
      const restState = async (target: BareGitHubRemote) => {
        github.remote = target
        return await committedState(await GitDb.open({ store: restStore(target) }))
      }
      expect(await restState(local.remote)).toEqual(await restState(sync.remote))
    })
  })

  describe("atomic local commits", () => {
    it("commits manifest, journal and the due snapshot of a transaction as one local commit", async () => {
      // Given: a local-first database on a ref with unrelated files, snapshotting every commit.
      const remote = await bareRemote(UNRELATED_FILES)
      const upstream = await remote.head()
      const cache = await cacheDir()
      const db = await GitDb.open({
        snapshotPolicy: EVERY_MUTATION,
        store: store(remote, cache, { visibleSnapshotPageSizeBytes: 64 }),
        syncSchema: true,
        tables: TABLES,
      })
      await seedSchema(db)
      const before = (await localTip(cache)) ?? fail()

      // When: one transaction runs three statements.
      await db.transaction(async (tx) => {
        await tx.execute("INSERT INTO teams VALUES ('t3', 'Docs')")
        await tx.execute("INSERT INTO people VALUES ('p2', 'Mara', 't3')")
        await tx.execute("UPDATE teams SET name = 'Storage 2' WHERE id = 't1'")
      })

      // Then: exactly one new local commit, on the previous tip, holds all of it.
      const tip = (await localTip(cache)) ?? fail()
      await expect(cacheGit(cache, ["rev-parse", `${tip}^`])).resolves.toBe(before)
      const manifest = JSON.parse((await fileAtLocal(cache, "gitdb/v1/manifest.json")) ?? fail())
      const snapshot = JSON.parse((await fileAtLocal(cache, "gitdb/v1/snapshot.json")) ?? fail())
      expect(snapshot.sequence).toBe(manifest.sequence)
      const added = manifest.logSegments.slice(-3).map((id: string) => `gitdb/v1/log/${id}.json`)
      const changed = await changedPaths(cache, tip)
      expect(changed).toEqual(
        expect.arrayContaining(["gitdb/v1/manifest.json", "gitdb/v1/snapshot.json", ...added]),
      )
      expect(changed.some((path) => path.startsWith("gitdb/v1/people/"))).toBe(true)
      expect(changed.every((path) => path.startsWith("gitdb/v1/"))).toBe(true)

      // Then: unrelated files are preserved and the upstream ref is untouched.
      for (const [path, content] of Object.entries(UNRELATED_FILES)) {
        await expect(fileAtLocal(cache, path)).resolves.toBe(content)
      }
      await expect(fileAtLocal(cache, "README.md")).resolves.toBe("# GitDB fixture\n")
      await expect(remote.head()).resolves.toBe(upstream)
      await expect(store(remote, cache).readRevisions()).resolves.toEqual({ local: tip, upstream })

      // Then: queries see the new state, and a reopen restores it from the snapshot.
      const expected = await committedState(db)
      expect(expected.join).toEqual([
        { person: "p1", team: "Storage 2" },
        { person: "p2", team: "Docs" },
      ])
      const reopenedStore = store(remote, cache)
      const readMutations = vi.spyOn(reopenedStore, "readMutations")
      expect(await committedState(await GitDb.open({ store: reopenedStore }))).toEqual(expected)
      expect(readMutations).not.toHaveBeenCalled()
    })

    it("commits only manifest and journal when no snapshot is due", async () => {
      // Given: an interval policy whose next commit is not due.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const db = await GitDb.open({
        snapshotPolicy: NO_SNAPSHOTS,
        store: store(remote, cache),
        syncSchema: true,
        tables: TABLES,
      })

      // When: a standalone mutation commits.
      await db.table(TeamTable).insert({ id: "t1", name: "Storage" })

      // Then: the commit holds exactly the manifest and its journal segment.
      const tip = (await localTip(cache)) ?? fail()
      const manifest = JSON.parse((await fileAtLocal(cache, "gitdb/v1/manifest.json")) ?? fail())
      expect(await changedPaths(cache, tip)).toEqual(
        ["gitdb/v1/manifest.json", `gitdb/v1/log/${manifest.logSegments.at(-1)}.json`].sort(),
      )
      await expect(fileAtLocal(cache, "gitdb/v1/snapshot.json")).resolves.toBeNull()
    })

    it("initializes a new local database on an absent upstream ref without publishing it", async () => {
      // Given: a remote with no database branch.
      const remote = await emptyRemote()
      const cache = await cacheDir()

      // When: a schema and rows are committed locally.
      const db = await GitDb.open({
        store: store(remote, cache, { bootstrap: "initialize" }),
        syncSchema: true,
        tables: TABLES,
      })
      await seedSchema(db)

      // Then: the local ref has a root commit history and the remote ref still does not exist.
      await expect(store(remote, cache).readRevisions()).resolves.toEqual({
        local: expect.stringMatching(/^[0-9a-f]{40,64}$/),
        upstream: null,
      })
      const remoteRef = await runGitAllowFailure([
        "--git-dir",
        remote.gitDir,
        "rev-parse",
        "--verify",
        "--quiet",
        "refs/heads/main",
      ])
      expect(remoteRef.exitCode).not.toBe(0)
      expect(
        (await committedState(await GitDb.open({ store: store(remote, cache) }))).join,
      ).toEqual([{ person: "p1", team: "Storage" }])
    })
  })

  describe("zero network on the open database's critical path", () => {
    it("commits and queries with an instrumented transport and the remote disconnected", async () => {
      // Given: a local-first database opened through a logging git wrapper.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const git = await gitWrapper()
      const db = await GitDb.open({
        snapshotPolicy: { mode: "interval", mutations: 2 },
        store: store(remote, cache, { gitBinary: git.binary }),
        syncSchema: true,
        tables: TABLES,
      })
      const opened = (await git.networkCalls()).length
      // The first open of an empty cache fetched once to start from the upstream revision.
      expect(opened).toBe(1)
      await disconnect(remote)

      // When: CREATE, INSERT, UPDATE, DELETE, a transaction and queries run offline.
      await db.execute("CREATE TABLE audit (id STRING, note STRING)")
      await seedSchema(db)
      await db.execute("UPDATE teams SET name = 'Storage 2' WHERE id = 't1'")
      await db.transaction(async (tx) => {
        await tx.execute("INSERT INTO people VALUES ('p2', 'Mara', 't2')")
        await tx.execute("INSERT INTO audit VALUES ('a1', 'moved')")
      })
      await expect(db.table(TeamTable).deleteWhere({ id: "t2" })).resolves.toBe(1)
      await db.table(TeamTable).insert({ id: "t2", name: "Runtime 2" })
      const state = await committedState(db)
      await expect(db.query("SELECT note FROM audit")).resolves.toEqual([{ note: "moved" }])

      // Then: no git command after open reached for the network.
      expect(await git.networkCalls()).toHaveLength(opened)
      expect(state.join).toEqual([
        { person: "p1", team: "Storage 2" },
        { person: "p2", team: "Runtime 2" },
      ])

      // Then: a fresh handle (as after a restart) reopens offline from the local ref.
      const reopened = await GitDb.open({ store: store(remote, cache, { gitBinary: git.binary }) })
      expect(await committedState(reopened)).toEqual(state)
      await reopened.table(TeamTable).insert({ id: "t3", name: "Offline" })
      expect(await git.networkCalls()).toHaveLength(opened)
    })
  })

  describe("failed local writes keep the previous committed state", () => {
    const FAULTS = {
      "commit-tree": {
        pattern: "*' commit-tree '*",
        script: 'echo "fatal: disk full" >&2; exit 128',
      },
      "hash-object": {
        pattern: "*' hash-object '*",
        script: 'echo "fatal: unable to write" >&2; exit 128',
      },
      "update-ref": {
        pattern: LOCAL_REF_UPDATE,
        script: `echo "fatal: cannot lock ref 'refs/gitdb/local/main'" >&2; exit 128`,
      },
    }

    it.each([
      {
        error: "abort transaction",
        name: "an aborted transaction",
        write: (db: GitDb) =>
          db.transaction(async (tx) => {
            await tx.execute("INSERT INTO teams VALUES ('t9', 'Never')")
            throw new Error("abort transaction")
          }),
      },
      {
        error: "missing_table",
        name: "a failing statement inside a transaction",
        write: (db: GitDb) =>
          db.transaction(async (tx) => {
            await tx.execute("INSERT INTO teams VALUES ('t9', 'Never')")
            await tx.execute("INSERT INTO missing_table VALUES (1)")
          }),
      },
      {
        error: "missing_table",
        name: "a failing standalone statement",
        write: (db: GitDb) => db.execute("INSERT INTO missing_table VALUES (1)"),
      },
      { error: "unable to write", fault: "hash-object", name: "a blob write failure" },
      { error: "disk full", fault: "commit-tree", name: "a commit write failure" },
      { error: "cannot lock ref", fault: "update-ref", name: "a local ref update failure" },
      {
        error: "cannot lock ref",
        fault: "update-ref",
        name: "a local ref update failure on a standalone statement",
        write: (db: GitDb) => db.execute("UPDATE teams SET name = 'Never' WHERE id = 't1'"),
      },
    ] satisfies readonly {
      readonly error: string
      readonly fault?: keyof typeof FAULTS
      readonly name: string
      readonly write?: (db: GitDb) => Promise<unknown>
    }[])("rolls back $name", async ({ error, fault, write }) => {
      // Given: a committed local-first database and a fault-injecting git wrapper.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const git = await gitWrapper(FAULTS)
      const db = await GitDb.open({
        snapshotPolicy: EVERY_MUTATION,
        store: store(remote, cache, { gitBinary: git.binary }),
        syncSchema: true,
        tables: TABLES,
      })
      await seedSchema(db)
      const committed = await committedState(db)
      const tip = await localTip(cache)

      // When: the write fails.
      if (fault !== undefined) {
        await git.arm(fault)
      }
      const attempt =
        write?.(db) ??
        db.transaction(async (tx) => {
          await tx.execute("INSERT INTO teams VALUES ('t9', 'Never')")
          await tx.execute("UPDATE people SET team_id = 't9' WHERE id = 'p1'")
        })
      await expect(attempt).rejects.toThrow(error)
      await git.disarm(fault ?? "none")

      // Then: readers, the local ref and a fresh handle all keep the previous state.
      expect(await committedState(db)).toEqual(committed)
      await expect(localTip(cache)).resolves.toBe(tip)
      expect(await committedState(await GitDb.open({ store: store(remote, cache) }))).toEqual(
        committed,
      )

      // Then: the same handle commits its next write on the unchanged tip.
      await db.table(TeamTable).insert({ id: "t3", name: "After" })
      const next = (await localTip(cache)) ?? fail()
      await expect(cacheGit(cache, ["rev-parse", `${next}^`])).resolves.toBe(tip)
      expect(
        (await committedState(await GitDb.open({ store: store(remote, cache) }))).teams,
      ).toEqual([...committed.teams, { id: "t3", name: "After" }])
    })

    it.each([
      {
        name: "a transaction",
        write: (db: GitDb) =>
          db.transaction(async (tx) => {
            await tx.execute("INSERT INTO teams VALUES ('t3', 'Pending')")
            await tx.execute("DELETE FROM people WHERE id = 'p1'")
          }),
      },
      {
        name: "standalone mutations",
        write: async (db: GitDb) => {
          const insert = db.execute("INSERT INTO teams VALUES ('t3', 'Pending')")
          const remove = db.table(PersonTable).deleteWhere({ id: "p1" })
          await Promise.all([insert, remove])
        },
      },
    ] satisfies readonly {
      readonly name: string
      readonly write: (db: GitDb) => Promise<unknown>
    }[])("keeps readers on the previous state until $name is acknowledged", async ({ write }) => {
      // Given: a git wrapper that holds the local ref update until released.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const git = await gitWrapper({
        hold: {
          pattern: LOCAL_REF_UPDATE,
          script: 'touch "$0.entered"; while [ -e "$0.hold" ]; do sleep 0.05; done',
        },
      })
      const db = await GitDb.open({
        store: store(remote, cache, { gitBinary: git.binary }),
        syncSchema: true,
        tables: TABLES,
      })
      await seedSchema(db)
      const committed = await committedState(db)
      const tip = await localTip(cache)

      // When: a transaction is staged and its ref update is in flight.
      await git.arm("hold")
      await writeFile(`${git.binary}.hold`, "")
      const pending = write(db)
      await waitForFile(`${git.binary}.entered`)

      // Then: concurrent readers see only committed state.
      expect(await committedState(db)).toEqual(committed)
      await expect(db.query("SELECT id FROM teams WHERE id = 't3'")).resolves.toEqual([])
      await expect(localTip(cache)).resolves.toBe(tip)

      // When: the ref update completes.
      await git.disarm("hold")
      await rm(`${git.binary}.hold`)
      await pending

      // Then: the new state is visible once acknowledged.
      const after = await committedState(db)
      expect(after.people).toEqual([])
      expect(after.teams).toContainEqual({ id: "t3", name: "Pending" })
      await expect(localTip(cache)).resolves.not.toBe(tip)
    })
  })

  describe("local writer ownership", () => {
    it("serializes concurrent writes from one handle into a linear local history", async () => {
      // Given: one open local-first database.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const db = await GitDb.open({ store: store(remote, cache), syncSchema: true, tables: TABLES })
      const base = (await localTip(cache)) ?? fail()
      const sequence = JSON.parse(
        (await fileAtLocal(cache, "gitdb/v1/manifest.json")) ?? fail(),
      ).sequence

      // When: ten writes are issued concurrently.
      await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          index % 2 === 0
            ? db.table(TeamTable).insert({ id: `t${index}`, name: `Team ${index}` })
            : db.transaction(async (tx) => {
                await tx.execute(`INSERT INTO teams VALUES ('t${index}', 'Team ${index}')`)
              }),
        ),
      )

      // Then: each write is one commit in a single linear chain with contiguous sequences.
      const tip = (await localTip(cache)) ?? fail()
      await expect(cacheGit(cache, ["rev-list", "--count", `${base}..${tip}`])).resolves.toBe("10")
      await expect(cacheGit(cache, ["rev-list", "--merges", "--count", tip])).resolves.toBe("0")
      const manifest = JSON.parse((await fileAtLocal(cache, "gitdb/v1/manifest.json")) ?? fail())
      expect(manifest.sequence).toBe(sequence + 10)
      expect(
        await (await GitDb.open({ store: store(remote, cache) })).table(TeamTable).select(),
      ).toHaveLength(10)
    })

    it("rejects a stale handle on the same cache without overwriting the other handle's commit", async () => {
      // Given: two handles opened on the same local committed tip.
      const remote = await bareRemote()
      const cache = await cacheDir()
      await seedSchema(
        await GitDb.open({ store: store(remote, cache), syncSchema: true, tables: TABLES }),
      )
      const first = await GitDb.open({ store: store(remote, cache) })
      const second = await GitDb.open({ store: store(remote, cache) })
      const committed = await committedState(second)

      // When: the first handle commits, then the second tries to.
      await first.table(TeamTable).insert({ id: "t3", name: "First" })
      const winner = await localTip(cache)
      const stale = second.table(TeamTable).insert({ id: "t4", name: "Second" })

      // Then: the second write is rejected explicitly and nothing is overwritten.
      await expect(stale).rejects.toBeInstanceOf(NativeGitLocalRefConflictError)
      await expect(localTip(cache)).resolves.toBe(winner)
      expect(await committedState(second)).toEqual(committed)
      const teams = (await committedState(await GitDb.open({ store: store(remote, cache) }))).teams
      expect(teams).toContainEqual({ id: "t3", name: "First" })
      expect(teams).not.toContainEqual({ id: "t4", name: "Second" })
    })

    it("refuses synchronous publication from a cache with unpublished local commits", async () => {
      // Given: a local-first cache with commits not in the upstream history.
      const remote = await bareRemote()
      const upstream = await remote.head()
      const cache = await cacheDir()
      await seedSchema(
        await GitDb.open({ store: store(remote, cache), syncSchema: true, tables: TABLES }),
      )
      const tip = await localTip(cache)

      // When/Then: opening the cache in sync mode is rejected, keeping both revisions.
      await expect(
        GitDb.open({ store: store(remote, cache, { publication: "sync" }) }),
      ).rejects.toThrow('reopen it with publication "localFirst"')
      await expect(remote.head()).resolves.toBe(upstream)
      await expect(localTip(cache)).resolves.toBe(tip)
    })

    it("lets a cache whose local ref holds no unpublished commits return to sync publication", async () => {
      // Given: a remote database opened once in local-first mode without local writes.
      const remote = await bareRemote()
      const cache = await cacheDir()
      await seedSchema(
        await GitDb.open({
          store: store(remote, await cacheDir(), { publication: "sync" }),
          syncSchema: true,
          tables: TABLES,
        }),
      )
      await GitDb.open({ store: store(remote, cache) })
      await expect(localTip(cache)).resolves.toBe(await remote.head())

      // When: the cache is reopened with sync publication and writes.
      const db = await GitDb.open({ store: store(remote, cache, { publication: "sync" }) })
      await db.table(TeamTable).insert({ id: "t3", name: "Synced" })

      // Then: the write is published and the retired local ref no longer exists.
      await expect(localTip(cache)).resolves.toBeNull()
      expect(
        (
          await committedState(
            await GitDb.open({ store: store(remote, await cacheDir(), { publication: "sync" }) }),
          )
        ).teams,
      ).toContainEqual({ id: "t3", name: "Synced" })
    })
  })

  describe("a cache shared by several remotes", () => {
    it("keeps each remote's unpublished local state apart on the same branch", async () => {
      // Given: remote A with an unpublished local-first commit in a shared cache.
      const remoteA = await bareRemote()
      const remoteB = await emptyRemote()
      const upstreamA = await remoteA.head()
      const cache = await cacheDir()
      const a = await GitDb.open({ store: store(remoteA, cache), syncSchema: true, tables: TABLES })
      await seedSchema(a)
      const stateA = await committedState(a)

      // When: a different, empty remote B is opened local-first on the same cache and branch.
      const b = await GitDb.open({
        store: store(remoteB, cache, { bootstrap: "initialize" }),
        syncSchema: true,
        tables: TABLES,
      })

      // Then: B sees none of A's unpublished rows.
      expect(await committedState(b)).toEqual({ join: [], people: [], teams: [] })

      // When: B commits its own row.
      await b.table(TeamTable).insert({ id: "b1", name: "Only B" })

      // Then: each remote's local state, local ref and upstream revision stay its own.
      const reopenA = await GitDb.open({ store: store(remoteA, cache) })
      expect(await committedState(reopenA)).toEqual(stateA)
      const reopenB = await GitDb.open({ store: store(remoteB, cache) })
      expect((await committedState(reopenB)).teams).toEqual([{ id: "b1", name: "Only B" }])
      const revisionsA = await store(remoteA, cache).readRevisions()
      const revisionsB = await store(remoteB, cache).readRevisions()
      expect(revisionsA.upstream).toBe(upstreamA)
      expect(revisionsB.upstream).toBeNull()
      expect(revisionsA.local).not.toBe(revisionsB.local)
      expect(store(remoteA, cache).localCommittedRef).not.toBe(
        store(remoteB, cache).localCommittedRef,
      )
      // Then: neither remote was published to.
      await expect(remoteA.head()).resolves.toBe(upstreamA)
      const headB = await runGitAllowFailure([
        "--git-dir",
        remoteB.gitDir,
        "rev-parse",
        "--verify",
        "--quiet",
        "refs/heads/main",
      ])
      expect(headB.exitCode).not.toBe(0)
    })

    it("lets another remote publish synchronously through the cache without touching local state", async () => {
      // Given: remote A with unpublished local-first commits in a shared cache.
      const remoteA = await bareRemote()
      const remoteB = await bareRemote()
      const cache = await cacheDir()
      const a = await GitDb.open({ store: store(remoteA, cache), syncSchema: true, tables: TABLES })
      await seedSchema(a)
      const stateA = await committedState(a)
      const revisionsA = await store(remoteA, cache).readRevisions()

      // When: remote B is opened and written in sync mode through the same cache.
      const b = await GitDb.open({
        store: store(remoteB, cache, { publication: "sync" }),
        syncSchema: true,
        tables: TABLES,
      })
      await b.table(TeamTable).insert({ id: "b1", name: "Published" })

      // Then: B's write is published, and A's local and upstream revisions are unchanged.
      const freshB = await GitDb.open({
        store: store(remoteB, await cacheDir(), { publication: "sync" }),
      })
      expect((await committedState(freshB)).teams).toEqual([{ id: "b1", name: "Published" }])
      await expect(store(remoteA, cache).readRevisions()).resolves.toEqual(revisionsA)
      expect(await committedState(await GitDb.open({ store: store(remoteA, cache) }))).toEqual(
        stateA,
      )
    })

    it("scopes local state by a credential-free remote identity", async () => {
      // Given: two spellings of one remote with different credentials, and another repository.
      const withToken = "https://reader:secret-token@example.invalid/owner/repo.git"
      const withOther = "https://writer:other-token@example.invalid/owner/repo.git"
      const otherRepo = "https://example.invalid/owner/other.git"
      const cache = await cacheDir()

      // Then: credentials neither change the identity nor appear in the cache ref.
      expect(remoteIdentityKey(withToken)).toBe(remoteIdentityKey(withOther))
      expect(remoteIdentityKey(withToken)).toBe(
        remoteIdentityKey("https://example.invalid/owner/repo.git"),
      )
      expect(remoteIdentityKey(otherRepo)).not.toBe(remoteIdentityKey(withToken))
      const ref = new NativeGitPlaintextStore({
        cacheDir: cache,
        publication: "localFirst",
        remote: withToken,
      }).localCommittedRef
      expect(ref).toMatch(/^refs\/gitdb\/local\/[0-9a-f]{32}\/heads\/main$/)
      expect(ref).not.toContain("secret")
      // Then: a relative local path names the same remote as its absolute path.
      expect(remoteIdentityKey("relative/remote.git")).toBe(
        remoteIdentityKey(join(process.cwd(), "relative/remote.git")),
      )
    })
  })

  describe("one cache used by both publication modes", () => {
    it("rejects a sync handle opened earlier once a local-first handle has unpublished commits", async () => {
      // Given: a sync handle opened and written before any local-first use of its cache.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const sync = await GitDb.open({
        store: store(remote, cache, { publication: "sync" }),
        syncSchema: true,
        tables: TABLES,
      })
      await seedSchema(sync)
      const published = await remote.head()

      // When: a local-first handle on the same cache commits, then the sync handle writes again.
      const local = await GitDb.open({ store: store(remote, cache) })
      await local.table(TeamTable).insert({ id: "t3", name: "Local only" })
      const tip = await localTip(cache)
      const attempt = sync.table(TeamTable).insert({ id: "t4", name: "Sync" })

      // Then: the sync write is rejected and neither revision moves.
      await expect(attempt).rejects.toBeInstanceOf(NativeGitModeConflictError)
      await expect(attempt).rejects.toThrow('reopen it with publication "localFirst"')
      await expect(remote.head()).resolves.toBe(published)
      await expect(localTip(cache)).resolves.toBe(tip)
      const teams = (await committedState(await GitDb.open({ store: store(remote, cache) }))).teams
      expect(teams).toContainEqual({ id: "t3", name: "Local only" })
      expect(teams).not.toContainEqual({ id: "t4", name: "Sync" })
    })

    it("rejects a local-first commit while a sync push on the same cache is in flight", async () => {
      // Given: a sync handle whose pushes can be held, and a local-first handle on its cache.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const git = await gitWrapper({
        hold: {
          pattern: "*' push '*",
          script: 'touch "$0.entered"; while [ -e "$0.hold" ]; do sleep 0.05; done',
        },
      })
      const sync = await GitDb.open({
        store: store(remote, cache, { gitBinary: git.binary, publication: "sync" }),
        syncSchema: true,
        tables: TABLES,
      })
      await seedSchema(sync)
      const local = await GitDb.open({ store: store(remote, cache) })
      const committed = await committedState(local)
      const seeded = await localTip(cache)

      // When: a sync push is in flight and the local-first handle commits.
      await git.arm("hold")
      await writeFile(`${git.binary}.hold`, "")
      const pushing = sync.table(TeamTable).insert({ id: "t3", name: "Pushed" })
      await waitForFile(`${git.binary}.entered`)
      const attempt = local.table(TeamTable).insert({ id: "t4", name: "Local" })

      // Then: the local-first commit is rejected without changing its committed state.
      await expect(attempt).rejects.toBeInstanceOf(NativeGitLocalRefConflictError)
      await expect(attempt).rejects.toThrow("holds the lock")
      expect(await committedState(local)).toEqual(committed)
      await expect(localTip(cache)).resolves.toBe(seeded)

      // When: the push completes and the local-first handle retries.
      await git.disarm("hold")
      await rm(`${git.binary}.hold`)
      await pushing
      const published = await remote.head()
      await local.table(TeamTable).insert({ id: "t4", name: "Local" })

      // Then: the retry commits locally, and the next sync write is refused.
      await expect(localTip(cache)).resolves.not.toBe(seeded)
      const next = sync.table(TeamTable).insert({ id: "t5", name: "Sync" })
      await expect(next).rejects.toBeInstanceOf(NativeGitModeConflictError)
      await expect(remote.head()).resolves.toBe(published)
    })

    it("rejects a sync push while a local-first commit holds the local ref", async () => {
      // Given: a sync handle and a local-first handle on one cache.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const sync = await GitDb.open({
        store: store(remote, cache, { publication: "sync" }),
        syncSchema: true,
        tables: TABLES,
      })
      await seedSchema(sync)
      const local = store(remote, cache)
      await GitDb.open({ store: local })
      const published = await remote.head()

      // When: the local committed ref is locked by an in-flight local commit and sync writes.
      const lock = await lockRefAt(
        { args: ["--git-dir", cache], gitBinary: "git" },
        { expected: await localTip(cache), ref: local.localCommittedRef, timeoutMs: 0 },
      )
      const attempt = sync.table(TeamTable).insert({ id: "t3", name: "Sync" })

      // Then: the sync write is rejected and nothing is published.
      try {
        await expect(attempt).rejects.toBeInstanceOf(NativeGitModeConflictError)
        await expect(attempt).rejects.toThrow("is committing")
        await expect(remote.head()).resolves.toBe(published)
      } finally {
        await lock.release()
      }

      // Then: once the local ref is free and holds no unpublished commits, sync publishes again.
      await sync.table(TeamTable).insert({ id: "t3", name: "Sync" })
      await expect(remote.head()).resolves.not.toBe(published)
    })
  })

  describe("local durability boundary across process restart", () => {
    it("recovers a commit acknowledged by a process killed immediately afterwards", async () => {
      // Given: a local-first database with a committed schema.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const git = await gitWrapper()
      await seedSchema(
        await GitDb.open({ store: store(remote, cache), syncSchema: true, tables: TABLES }),
      )

      // When: a child process acknowledges a local commit and is killed with SIGKILL.
      const child = writerProcess(cache, remote, git.binary, "t7", "Acknowledged")
      const acknowledged = await child.waitFor(/^ACK ([0-9a-f]+)$/m)
      child.process.kill("SIGKILL")
      await child.exited

      // Then: a new process-level handle reopens the acknowledged commit offline.
      await disconnect(remote)
      await expect(localTip(cache)).resolves.toBe(acknowledged[1])
      const reopened = await GitDb.open({ store: store(remote, cache) })
      expect((await committedState(reopened)).teams).toContainEqual({
        id: "t7",
        name: "Acknowledged",
      })
    })

    it("discards a commit whose process is killed before the local ref update", async () => {
      // Given: a child process whose local ref update hangs until it is killed.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const git = await gitWrapper({
        hang: {
          pattern: LOCAL_REF_UPDATE,
          // Hangs until the parent node process dies, then fails without running Git.
          script:
            'touch "$0.entered"; while kill -0 "$PPID" 2>/dev/null; do sleep 0.05; done; exit 1',
        },
      })
      await seedSchema(
        await GitDb.open({ store: store(remote, cache), syncSchema: true, tables: TABLES }),
      )
      const committed = await committedState(await GitDb.open({ store: store(remote, cache) }))
      const tip = await localTip(cache)
      await git.arm("hang")

      // When: the candidate is fully written but the process dies before acknowledgement.
      const child = writerProcess(cache, remote, git.binary, "t8", "Unacknowledged")
      await child.waitFor(/^OPEN$/m)
      await waitForFile(`${git.binary}.entered`)
      child.process.kill("SIGKILL")
      await child.exited

      // Then: the local ref and a reopened database keep the previous committed state.
      await expect(localTip(cache)).resolves.toBe(tip)
      expect(await committedState(await GitDb.open({ store: store(remote, cache) }))).toEqual(
        committed,
      )
    })
  })

  describe("open policy, remote bootstrap and local initialization", () => {
    /** The raw value of the local committed ref, read without validating it. */
    async function rawLocalRef(cache: string, target: NativeGitPlaintextStore): Promise<string> {
      return await readFile(join(cache, target.localCommittedRef), "utf8")
    }

    it("bootstraps from a legacy-format remote, then writes and reopens offline with every local commit", async () => {
      // Given: a database written by the existing REST adapter on a ref with unrelated files.
      const remote = await bareRemote(UNRELATED_FILES)
      github.remote = remote
      const legacy = await GitDb.open({
        store: restStore(remote),
        syncSchema: true,
        tables: TABLES,
      })
      await seedSchema(legacy)
      const legacyState = await committedState(legacy)
      const upstream = await remote.head()
      const cache = await cacheDir()
      const git = await gitWrapper()

      // When: a local-first store bootstraps explicitly from the remote and queries it.
      const db = await GitDb.open({
        store: store(remote, cache, { bootstrap: "remote", gitBinary: git.binary }),
        tables: TABLES,
      })
      expect(await committedState(db)).toEqual(legacyState)
      expect(await git.networkCalls()).toHaveLength(1)

      // When: networking is disconnected and several local commits are written.
      await disconnect(remote)
      await db.table(TeamTable).insert({ id: "t3", name: "Offline" })
      await db.transaction(async (tx) => {
        await tx.execute("INSERT INTO people VALUES ('p2', 'Mara', 't3')")
        await tx.execute("UPDATE teams SET name = 'Storage 2' WHERE id = 't1'")
      })
      const written = await committedState(db)
      const revisions = await store(remote, cache).readRevisions()

      // Then: each open policy reopens the local commits offline, with no network command.
      for (const bootstrap of ["none", "remote", "initialize"] as const) {
        const reopened = await GitDb.open({
          store: store(remote, cache, { bootstrap, gitBinary: git.binary }),
        })
        expect(await committedState(reopened), bootstrap).toEqual(written)
      }
      expect(await git.networkCalls()).toHaveLength(1)
      await expect(store(remote, cache).readRevisions()).resolves.toEqual(revisions)
      expect(revisions.upstream).toBe(upstream)
      await expect(
        cacheGit(cache, ["merge-base", "--is-ancestor", upstream, revisions.local ?? fail()]),
      ).resolves.toBe("")

      // Then: the unrelated files of the bootstrapped branch survive in the local tip.
      for (const [path, content] of Object.entries(UNRELATED_FILES)) {
        await expect(fileAtLocal(cache, path)).resolves.toBe(content)
      }
      await expect(fileAtLocal(cache, "README.md")).resolves.toBe("# GitDB fixture\n")
      expect(written.join).toEqual([
        { person: "p1", team: "Storage 2" },
        { person: "p2", team: "Offline" },
      ])
    })

    it("reopens unpublished local commits without the network even when the remote is available and has moved", async () => {
      // Given: a bootstrapped database with unpublished local commits.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const db = await GitDb.open({ store: store(remote, cache), syncSchema: true, tables: TABLES })
      await seedSchema(db)
      const local = await committedState(db)
      const before = await store(remote, cache).readRevisions()

      // Given: another writer advances the remote branch with a different database state.
      github.remote = remote
      await seedSchema(
        await GitDb.open({ store: restStore(remote), syncSchema: true, tables: TABLES }),
      )
      const remoteHead = await remote.head()
      expect(remoteHead).not.toBe(before.upstream)

      // When: the cache is reopened with remote bootstrap through an instrumented transport.
      const git = await gitWrapper()
      const reopened = await GitDb.open({
        store: store(remote, cache, { bootstrap: "remote", gitBinary: git.binary }),
      })
      await reopened.query(JOIN_SQL)

      // Then: the local committed ref wins over the remote, with zero network commands.
      expect(await committedState(reopened)).toEqual(local)
      expect(await git.networkCalls()).toEqual([])
      await expect(store(remote, cache).readRevisions()).resolves.toEqual(before)
    })

    it("fails clearly on an empty cache offline unless local initialization is requested", async () => {
      // Given: a remote with a database, unreachable, and an empty cache.
      const remote = await bareRemote()
      await seedSchema(
        await GitDb.open({
          store: store(remote, await cacheDir(), { publication: "sync" }),
          syncSchema: true,
          tables: TABLES,
        }),
      )
      const cache = await cacheDir()
      const git = await gitWrapper()
      await disconnect(remote)
      const open = (bootstrap: "none" | "remote" | "initialize") =>
        GitDb.open({ store: store(remote, cache, { bootstrap, gitBinary: git.binary }) })

      // Then: opening without a bootstrap policy reports missing local state without the network.
      const missing = await open("none").catch((error: unknown) => error)
      expect(missing).toBeInstanceOf(NativeGitLocalStateMissingError)
      expect(missing).toMatchObject({ reason: "noLocalState" })
      expect(missing).not.toBeInstanceOf(NativeGitLocalStateCorruptError)
      expect(await git.networkCalls()).toEqual([])

      // Then: remote bootstrap fails because the remote is unreachable, and writes nothing.
      const offline = await open("remote").catch((error: unknown) => error)
      expect(offline).toBeInstanceOf(NativeGitLocalStateMissingError)
      expect(offline).toMatchObject({ reason: "remoteUnavailable" })
      expect(await git.networkCalls()).toHaveLength(1)
      await expect(store(remote, cache).readRevisions()).resolves.toEqual({
        local: null,
        upstream: null,
      })

      // When: local initialization is requested explicitly.
      const db = await GitDb.open({
        store: store(remote, cache, { bootstrap: "initialize", gitBinary: git.binary }),
        syncSchema: true,
        tables: TABLES,
      })
      await db.table(TeamTable).insert({ id: "n1", name: "New local" })

      // Then: a new local database is committed and reopened offline with no further network.
      const reopened = await open("none")
      expect((await committedState(reopened)).teams).toEqual([{ id: "n1", name: "New local" }])
      expect(await git.networkCalls()).toHaveLength(1)
      await expect(store(remote, cache).readRevisions()).resolves.toEqual({
        local: expect.stringMatching(/^[0-9a-f]{40,64}$/),
        upstream: null,
      })
    })

    it("refuses remote bootstrap from an absent branch and directs to local initialization", async () => {
      const remote = await emptyRemote()
      const cache = await cacheDir()
      const error = await GitDb.open({
        store: store(remote, cache, { bootstrap: "remote" }),
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(NativeGitLocalStateMissingError)
      expect(error).toMatchObject({ reason: "remoteBranchAbsent" })
      expect(String(error)).toContain('bootstrap: "initialize"')
      await expect(localTip(cache)).resolves.toBeNull()
    })

    it("refuses local initialization when the cache already records an upstream revision", async () => {
      // Given: a cache that bootstrapped from the remote, whose local ref was later removed.
      const remote = await bareRemote()
      const cache = await cacheDir()
      await GitDb.open({ store: store(remote, cache) })
      const upstream = (await store(remote, cache).readRevisions()).upstream
      await cacheGit(cache, ["update-ref", "-d", store(remote, cache).localCommittedRef])

      // When/Then: initializing a new, unrelated database is refused and nothing is written.
      const error = await GitDb.open({
        store: store(remote, cache, { bootstrap: "initialize" }),
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(NativeGitLocalStateMissingError)
      expect(error).toMatchObject({ reason: "upstreamRecorded" })
      await expect(store(remote, cache).readRevisions()).resolves.toEqual({ local: null, upstream })

      // Then: remote bootstrap completes on the recorded upstream revision.
      await GitDb.open({ store: store(remote, cache, { bootstrap: "remote" }) })
      const recovered = await store(remote, cache).readRevisions()
      expect(recovered.upstream).toBe(upstream)
      await expect(
        cacheGit(cache, [
          "merge-base",
          "--is-ancestor",
          upstream ?? fail(),
          recovered.local ?? fail(),
        ]),
      ).resolves.toBe("")
    })

    /** Holds every `git fetch` of a wrapper until released, so a bootstrap can be raced deterministically. */
    async function heldFetch() {
      const git = await gitWrapper({
        hold: {
          pattern: "*' fetch '*",
          script: 'touch "$0.entered"; while [ -e "$0.hold" ]; do sleep 0.05; done',
        },
      })
      await git.arm("hold")
      await writeFile(`${git.binary}.hold`, "")
      return {
        binary: git.binary,
        entered: async () => await waitForFile(`${git.binary}.entered`),
        release: async () => {
          await git.disarm("hold")
          await rm(`${git.binary}.hold`)
        },
      }
    }

    async function stagingRefs(cache: string): Promise<string> {
      return await cacheGit(cache, ["for-each-ref", "--format=%(refname)", LOCAL_NAMESPACE])
    }

    it("keeps an initialized local database and its absent upstream when a held remote bootstrap finishes later", async () => {
      // Given: an existing remote database, and a remote bootstrap held after it found no local state.
      const remote = await bareRemote(UNRELATED_FILES)
      await seedSchema(
        await GitDb.open({
          store: store(remote, await cacheDir(), { publication: "sync" }),
          syncSchema: true,
          tables: TABLES,
        }),
      )
      const remoteHead = await remote.head()
      const cache = await cacheDir()
      const fetch = await heldFetch()
      const bootstrapping = GitDb.open({
        store: store(remote, cache, { bootstrap: "remote", gitBinary: fetch.binary }),
        tables: TABLES,
      })
      await fetch.entered()

      // When: another store on the same cache initializes offline and acknowledges an insert.
      const initialized = await GitDb.open({
        store: store(remote, cache, { bootstrap: "initialize" }),
        syncSchema: true,
        tables: TABLES,
      })
      await initialized.table(TeamTable).insert({ id: "n1", name: "New local" })
      const revisions = await store(remote, cache).readRevisions()
      expect(revisions).toEqual({
        local: expect.stringMatching(/^[0-9a-f]{40,64}$/),
        upstream: null,
      })
      const acknowledged = await committedState(initialized)

      // When: the held fetch is released and the bootstrap finishes.
      await fetch.release()
      const late = await bootstrapping

      // Then: the late bootstrap opens the initialized database with the acknowledged row,
      // and the cache still records no upstream revision for it.
      expect(await committedState(late)).toEqual(acknowledged)
      expect(acknowledged.teams).toEqual([{ id: "n1", name: "New local" }])
      await expect(store(remote, cache).readRevisions()).resolves.toEqual(revisions)
      await expect(stagingRefs(cache)).resolves.toBe(store(remote, cache).localCommittedRef)

      // Then: the absent, create-only upstream expectation still cannot replace the remote branch.
      const push = pushWithLease(
        async (args, options = {}) =>
          await runGitAllowFailure(["--git-dir", cache, ...args], options),
        {
          label: "main",
          ref: "refs/heads/main",
          commit: revisions.local ?? fail(),
          expected: revisions.upstream,
          remote: remote.url,
        },
      )
      await expect(push).rejects.toBeInstanceOf(NativeGitRefConflictError)
      await expect(remote.head()).resolves.toBe(remoteHead)
    })

    it.each([
      {
        change: async (remote: BareGitHubRemote) => {
          await remote.commitFiles({ "docs/later.md": "later\n" }, "remote moved")
        },
        name: "moved",
      },
      {
        change: async (remote: BareGitHubRemote) => {
          await runGit(["--git-dir", remote.gitDir, "update-ref", "-d", "refs/heads/main"])
        },
        name: "deleted",
      },
    ])("keeps the winning bootstrap's upstream when a late competing fetch sees the branch $name", async ({
      change,
    }) => {
      // Given: a remote bootstrap held in its fetch while another bootstrap on the cache wins.
      const remote = await bareRemote()
      await seedSchema(
        await GitDb.open({
          store: store(remote, await cacheDir(), { publication: "sync" }),
          syncSchema: true,
          tables: TABLES,
        }),
      )
      const cache = await cacheDir()
      const fetch = await heldFetch()
      const late = GitDb.open({
        store: store(remote, cache, { bootstrap: "remote", gitBinary: fetch.binary }),
        tables: TABLES,
      })
      await fetch.entered()
      const winner = await GitDb.open({
        store: store(remote, cache, { bootstrap: "remote" }),
        tables: TABLES,
      })
      const won = await store(remote, cache).readRevisions()
      expect(won).toEqual({ local: await remote.head(), upstream: await remote.head() })

      // When: the remote branch changes and the held fetch completes.
      await change(remote)
      await fetch.release()
      const opened = await late

      // Then: the late handle opens the winner's state and the upstream revision is unchanged.
      expect(await committedState(opened)).toEqual(await committedState(winner))
      await expect(store(remote, cache).readRevisions()).resolves.toEqual(won)
      await expect(stagingRefs(cache)).resolves.toBe(
        [store(remote, cache).localCommittedRef, upstreamRefOf(store(remote, cache))]
          .sort()
          .join("\n"),
      )
    })

    it("refuses to create an initialized database once a bootstrap recorded an upstream revision", async () => {
      // Given: a local initialization that passed its open check, held before its first commit.
      const remote = await bareRemote()
      await seedSchema(
        await GitDb.open({
          store: store(remote, await cacheDir(), { publication: "sync" }),
          syncSchema: true,
          tables: TABLES,
        }),
      )
      const head = await remote.head()
      const cache = await cacheDir()
      const git = await gitWrapper({
        hold: {
          pattern: "*' hash-object '*",
          script: 'touch "$0.entered"; while [ -e "$0.hold" ]; do sleep 0.05; done',
        },
      })
      await git.arm("hold")
      await writeFile(`${git.binary}.hold`, "")
      const initializing = GitDb.open({
        store: store(remote, cache, { bootstrap: "initialize", gitBinary: git.binary }),
        syncSchema: true,
        tables: TABLES,
      })
      await waitForFile(`${git.binary}.entered`)

      // When: a remote bootstrap records its upstream revision (its first install step) meanwhile.
      await cacheGit(cache, [
        "fetch",
        "--quiet",
        remote.url,
        `+refs/heads/main:${upstreamRefOf(store(remote, cache))}`,
      ])
      await git.disarm("hold")
      await rm(`${git.binary}.hold`)

      // Then: the initialization is rejected without creating an unrelated local database.
      await expect(initializing).rejects.toBeInstanceOf(NativeGitLocalRefConflictError)
      await expect(store(remote, cache).readRevisions()).resolves.toEqual({
        local: null,
        upstream: head,
      })

      // Then: reopening with remote bootstrap completes the interrupted bootstrap consistently.
      await GitDb.open({ store: store(remote, cache, { bootstrap: "remote" }) })
      await expect(store(remote, cache).readRevisions()).resolves.toEqual({
        local: head,
        upstream: head,
      })
    })

    it.each([
      { name: "manifest", path: "gitdb/v1/manifest.json" },
      { name: "visible snapshot", path: "gitdb/v1/teams/schema.json" },
    ])("reports an unreadable local $name object as corrupt local state", async ({ path }) => {
      // Given: a locally initialized database whose committed $name blob is removed from the cache.
      const remote = await emptyRemote()
      const cache = await cacheDir()
      const target = store(remote, cache, { bootstrap: "initialize" })
      const db = await GitDb.open({
        snapshotPolicy: EVERY_MUTATION,
        store: target,
        syncSchema: true,
        tables: TABLES,
      })
      await seedSchema(db)
      const blob = await cacheGit(cache, ["rev-parse", `${target.localCommittedRef}:${path}`])
      await rm(join(cache, "objects", blob.slice(0, 2), blob.slice(2)))
      const revisions = await store(remote, cache).readRevisions()
      const git = await gitWrapper()

      // When: the database is reopened.
      const error = await GitDb.open({
        store: store(remote, cache, { bootstrap: "none", gitBinary: git.binary }),
        tables: TABLES,
      }).catch((caught: unknown) => caught)

      // Then: it is reported as corrupt, with the Git failure as cause, offline and unchanged.
      expect(error).toBeInstanceOf(NativeGitLocalStateCorruptError)
      expect(String(error)).toContain(blob)
      expect((error as Error).cause).toBeInstanceOf(GitDbStorageError)
      expect(await git.networkCalls()).toEqual([])
      await expect(store(remote, cache).readRevisions()).resolves.toEqual(revisions)
    })

    it("keeps an absent upstream expectation so a new local database cannot overwrite an existing remote", async () => {
      // Given: an existing remote database, unreachable while a new local database is initialized.
      const remote = await bareRemote(UNRELATED_FILES)
      await seedSchema(
        await GitDb.open({
          store: store(remote, await cacheDir(), { publication: "sync" }),
          syncSchema: true,
          tables: TABLES,
        }),
      )
      const remoteHead = await remote.head()
      const cache = await cacheDir()
      const restore = await disconnect(remote)
      const db = await GitDb.open({
        store: store(remote, cache, { bootstrap: "initialize" }),
        syncSchema: true,
        tables: TABLES,
      })
      await db.table(TeamTable).insert({ id: "n1", name: "New local" })
      await restore()

      // Then: the local database has its own root history and records no upstream revision.
      const revisions = await store(remote, cache).readRevisions()
      expect(revisions.upstream).toBeNull()
      const local = revisions.local ?? fail()
      await expect(cacheGit(cache, ["rev-list", "--max-parents=0", local])).resolves.not.toBe("")
      expect(
        (await runGitAllowFailure(["--git-dir", cache, "cat-file", "-e", remoteHead])).exitCode,
      ).not.toBe(0)

      // When: a publication is attempted with the recorded (absent) upstream expectation.
      const push = pushWithLease(
        async (args, options = {}) =>
          await runGitAllowFailure(["--git-dir", cache, ...args], options),
        {
          commit: local,
          label: "main",
          ref: "refs/heads/main",
          expected: revisions.upstream,
          remote: remote.url,
        },
      )

      // Then: the existing remote branch is not overwritten, and the cache keeps its state.
      await expect(push).rejects.toBeInstanceOf(NativeGitRefConflictError)
      await expect(remote.head()).resolves.toBe(remoteHead)
      await expect(store(remote, cache).readRevisions()).resolves.toEqual(revisions)
    })

    it("reopens an unchanged empty database without moving the local committed ref", async () => {
      const remote = await emptyRemote()
      const cache = await cacheDir()
      await GitDb.open({ store: store(remote, cache, { bootstrap: "initialize" }) })
      const tip = (await localTip(cache)) ?? fail()
      await GitDb.open({ store: store(remote, cache, { bootstrap: "none" }) })
      await GitDb.open({ store: store(remote, cache, { bootstrap: "initialize" }) })
      await expect(localTip(cache)).resolves.toBe(tip)
    })

    const segment = "00000000000000000001"
    const manifest = (overrides: Record<string, unknown> = {}) =>
      JSON.stringify({
        createdAt: "2026-01-01T00:00:00.000Z",
        logSegments: [segment],
        sequence: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        version: 2,
        ...overrides,
      })
    const CORRUPTIONS: readonly {
      readonly name: string
      /** Either the raw ref content to write, or tree entries for a crafted root commit. */
      readonly ref?: (cache: string) => Promise<string>
      readonly entries?: Readonly<Record<string, string>>
    }[] = [
      { name: "an unparsable ref", ref: async () => "not-a-commit\n" },
      { name: "a ref to a missing object", ref: async () => `${"1".repeat(40)}\n` },
      {
        name: "a ref to a non-commit object",
        ref: async (cache) =>
          `${(await runGit(["--git-dir", cache, "hash-object", "-w", "--stdin"], { input: "blob\n" })).stdout.toString("utf8").trim()}\n`,
      },
      { name: "a malformed manifest", entries: { "gitdb/v1/manifest.json": "{ not json" } },
      {
        name: "an unsupported manifest format",
        entries: { "gitdb/v1/manifest.json": manifest({ version: 9 }) },
      },
      {
        name: "database files without a manifest",
        entries: {
          [`gitdb/v1/log/${segment}.json`]: JSON.stringify({ at: "x", sequence: 1, sql: "x" }),
        },
      },
      {
        name: "a manifest listing a missing journal segment",
        entries: { "gitdb/v1/manifest.json": manifest() },
      },
      {
        name: "a malformed journal segment",
        entries: {
          "gitdb/v1/manifest.json": manifest(),
          [`gitdb/v1/log/${segment}.json`]: "[]",
        },
      },
    ]

    it.each(CORRUPTIONS)("reports $name as corrupt local state without resetting it", async ({
      entries,
      ref,
    }) => {
      // Given: a bootstrapped local database whose local committed ref is then corrupted.
      const remote = await bareRemote()
      const cache = await cacheDir()
      const target = store(remote, cache)
      await seedSchema(await GitDb.open({ store: target, syncSchema: true, tables: TABLES }))
      if (ref !== undefined) {
        await writeFile(join(cache, target.localCommittedRef), await ref(cache))
      } else {
        const commit = await writeCandidateCommit(
          async (args, options = {}) =>
            await runGitAllowFailure(["--git-dir", cache, ...args], options),
          {
            base: null,
            entries: Object.entries(entries ?? {}).map(([path, content]) => ({ content, path })),
            env: {},
            message: "corrupt",
          },
        )
        await cacheGit(cache, ["update-ref", target.localCommittedRef, commit])
      }
      const corrupted = await rawLocalRef(cache, target)
      const git = await gitWrapper()

      // Then: every local-first open policy reports corruption, not missing state, offline.
      for (const bootstrap of ["none", "remote", "initialize"] as const) {
        const error = await GitDb.open({
          store: store(remote, cache, { bootstrap, gitBinary: git.binary }),
        }).catch((caught: unknown) => caught)
        expect(error, bootstrap).toBeInstanceOf(NativeGitLocalStateCorruptError)
        expect(error).not.toBeInstanceOf(NativeGitLocalStateMissingError)
      }
      expect(await git.networkCalls()).toEqual([])

      // Then: sync publication refuses the cache too: a broken ref is reported as corrupt
      // before any fetch, and a valid but unreadable local commit as unpublished local work.
      const sync = await GitDb.open({
        store: store(remote, cache, { gitBinary: git.binary, publication: "sync" }),
      }).catch((caught: unknown) => caught)
      if (ref !== undefined) {
        expect(sync).toBeInstanceOf(NativeGitLocalStateCorruptError)
        expect(await git.networkCalls()).toEqual([])
      } else {
        expect(sync).toBeInstanceOf(NativeGitModeConflictError)
      }

      // Then: the corrupt ref was left exactly as found.
      await expect(rawLocalRef(cache, target)).resolves.toBe(corrupted)
    })

    it("rejects an unknown bootstrap policy and bootstrap with sync publication", () => {
      const base = {
        cacheDir: "/tmp/gitdb-unused-cache",
        remote: "file:///tmp/gitdb-unused-remote",
      }
      expect(
        () =>
          new NativeGitPlaintextStore({
            ...base,
            bootstrap: "clone" as never,
            publication: "localFirst",
          }),
      ).toThrow(ConfigError)
      for (const bootstrap of ["remote", "initialize"] as const) {
        expect(() => new NativeGitPlaintextStore({ ...base, bootstrap })).toThrow(ConfigError)
      }
      expect(new NativeGitPlaintextStore({ ...base, bootstrap: "none" }).publication).toBe("sync")
    })
  })

  describe("configuration and the synchronous path", () => {
    it("rejects an unknown publication mode", () => {
      expect(
        () =>
          new NativeGitPlaintextStore({
            cacheDir: "/tmp/gitdb-unused-cache",
            publication: "eventually" as never,
            remote: "file:///tmp/gitdb-unused-remote",
          }),
      ).toThrow(ConfigError)
    })

    it("advertises atomic snapshot batches only in local-first mode", async () => {
      const remote = await bareRemote()
      const sync = store(remote, await cacheDir(), { publication: "sync" })
      expect(sync.publication).toBe("sync")
      expect(sync.capabilities.atomicVisibleSnapshots).toBeUndefined()
      expect(store(remote, await cacheDir()).capabilities.atomicVisibleSnapshots).toBe(true)
      expect(
        new NativeGitPlaintextStore({ cacheDir: await cacheDir(), remote: remote.url }).publication,
      ).toBe("sync")
      await expect(
        sync.commitBatch({
          manifest: { createdAt: "x", logSegments: [], sequence: 1, updatedAt: "x", version: 1 },
          mutations: [],
          visibleSnapshot: { sequence: 1, tables: [] },
        }),
      ).rejects.toBeInstanceOf(GitDbStorageError)
    })
  })

  function restStore(remote: BareGitHubRemote): GitHubPlaintextStore {
    return new GitHubPlaintextStore({
      branch: remote.branch,
      owner: remote.owner,
      prefix: "gitdb/v1",
      repo: remote.repo,
      token: "redacted-token",
    } satisfies GitHubConfig)
  }

  function writerProcess(
    cache: string,
    remote: BareGitHubRemote,
    gitBinary: string,
    id: string,
    name: string,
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
        join(SUPPORT, "local-first-writer.ts"),
        cache,
        remote.url,
        gitBinary,
        id,
        name,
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
            throw new Error(`writer exited before ${pattern}: ${stderr}`)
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

/** The local-first upstream ref of a store, beside its local committed ref. */
function upstreamRefOf(target: NativeGitPlaintextStore): string {
  return target.localCommittedRef.replace(/\/heads\/main$/, "/upstream/main")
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

/** Changed paths per commit, oldest first. */
async function historyPaths(remote: BareGitHubRemote): Promise<readonly (readonly string[])[]> {
  return (await remote.history()).map((entry) => [...entry.paths].sort()).reverse()
}

/**
 * Merges each commit that changes only visible snapshot files (no manifest or
 * journal) into the commit before it, which is how sync publication splits
 * what local-first commits at once.
 */
function foldSnapshotCommits(
  history: readonly (readonly string[])[],
): readonly (readonly string[])[] {
  const folded: string[][] = []
  for (const paths of history) {
    const snapshotOnly =
      paths.length > 0 &&
      paths.every(
        (path) =>
          path.startsWith("gitdb/v1/") &&
          path !== "gitdb/v1/manifest.json" &&
          !path.startsWith("gitdb/v1/log/"),
      )
    const previous = folded.at(-1)
    if (snapshotOnly && previous !== undefined) {
      folded[folded.length - 1] = [...new Set([...previous, ...paths])].sort()
    } else {
      folded.push([...paths])
    }
  }
  return folded
}

function byId(a: { readonly id: string }, b: { readonly id: string }): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function fail(): never {
  throw new Error("expected value to be present")
}
