import { mkdir, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { logicalState } from "../examples/backend-switching/round-trip.mjs"
import { ConfigError } from "../src/errors.js"
import {
  defineTable,
  GitDb,
  GitDbDatabaseLayoutError,
  GitDbPublicationPendingError,
  GitDbPublicationRejectedError,
  GitDbPublicationUncertainError,
  GitDbRevisionConflictError,
  GitDbRevisionWriteUnavailableError,
  type GitDbStagedRevision,
  type GitDbStore,
  LocalPlaintextStore,
  NativeGitModeConflictError,
  type NativeGitPlaintextStore,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import {
  NativeGitRefConflictError,
  pushWithLease,
} from "../src/native-git/native-git-publication.js"
import { type BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { DATABASE_REFS } from "./support/database-refs.js"
import { gitControl } from "./support/git-control.js"
import {
  PUBLICATION_MODES,
  PublicationModeLab,
  UNRELATED_FILES,
} from "./support/publication-modes.js"

/**
 * Conditional initialization (#9): `GitDb.open({ initialize: "ifMissing" })`
 * on a remote-authoritative store publishes a validated empty database on
 * exactly the verified branch tip (a root commit, create-if-absent, when the
 * branch is absent) through one leased push. Every scenario runs on real
 * temporary bare remotes with the shared publication-mode fixtures.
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

const Team = defineTable({
  columns: { id: "STRING", name: "STRING" },
  name: "teams",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string() }),
})

const Person = defineTable({
  columns: { id: "STRING", name: "STRING", team_id: "STRING" },
  name: "people",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string(), team_id: z.string() }),
})

const TABLES = [Team, Person]
const PREFIX = "gitdb/v1"
const MANIFEST = `${PREFIX}/manifest.json`

const state = async (db: GitDb) => await logicalState(db, Team, Person)

describe.each(DATABASE_REFS)("conditional initialization (remoteAuthoritative) ($name)", {
  timeout: 300_000,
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

  function authoritative(
    remote: BareGitHubRemote,
    cacheDir: string,
    options: { readonly gitBinary?: string } = {},
  ): NativeGitPlaintextStore {
    return lab.native({
      cacheDir,
      publication: "remoteAuthoritative",
      remote: remote.url,
      ...options,
    })
  }

  /** An authoritative store on its own cache whose Git invocations are logged. */
  async function controlled(remote: BareGitHubRemote, cacheDir?: string) {
    const control = await gitControl(await lab.scratch("git"), {
      // The push runs, then its outcome is lost.
      lostAck: { after: true, pattern: '*" push "*', script: "exit 128" },
      // The push never reaches the remote and reports nothing.
      noPush: { pattern: '*" push "*', script: "exit 128" },
    })
    const cache = cacheDir ?? (await lab.cacheDir())
    return {
      cache,
      control,
      store: () => authoritative(remote, cache, { gitBinary: control.binary }),
    }
  }

  async function remoteGit(remote: BareGitHubRemote, args: readonly string[]): Promise<string> {
    return (await runGit(["--git-dir", remote.gitDir, ...args])).stdout.toString("utf8").trim()
  }

  async function deleteBranch(remote: BareGitHubRemote): Promise<void> {
    await remoteGit(remote, ["update-ref", "-d", remote.ref])
  }

  async function headOrNull(remote: BareGitHubRemote): Promise<string | null> {
    const result = await runGitAllowFailure([
      "--git-dir",
      remote.gitDir,
      "rev-parse",
      "--verify",
      "--quiet",
      remote.ref,
    ])
    return result.exitCode === 0 ? result.stdout.toString("utf8").trim() : null
  }

  async function parents(remote: BareGitHubRemote, commit: string): Promise<readonly string[]> {
    return (await remoteGit(remote, ["rev-list", "--parents", "-n", "1", commit]))
      .split(" ")
      .slice(1)
  }

  /** `<mode> <type> <object>\t<path>` for every path outside the database prefix. */
  async function unrelatedEntries(remote: BareGitHubRemote, commit: string) {
    return (await remoteGit(remote, ["ls-tree", "-r", "--full-tree", commit]))
      .split("\n")
      .filter((line) => line !== "" && !line.split("\t")[1]?.startsWith(`${PREFIX}/`))
  }

  /** Another tool's commit on the branch, creating it (as a root commit) when absent. */
  async function competitorCommit(
    remote: BareGitHubRemote,
    files: Readonly<Record<string, string>>,
  ): Promise<string> {
    if ((await headOrNull(remote)) !== null) {
      return await remote.commitFiles(files, "competitor")
    }
    const worktree = await lab.scratch("competitor")
    const git = async (args: readonly string[]) => await runGit(["-C", worktree, ...args])
    await git(["init", "--quiet", `--initial-branch=${remote.branch}`])
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(worktree, path)), { recursive: true })
      await writeFile(join(worktree, path), content)
    }
    await git(["add", "--all"])
    await git(["commit", "--quiet", "-m", "competitor"])
    await git(["push", "--quiet", remote.url, `HEAD:${remote.ref}`])
    return await remote.head()
  }

  async function changedPaths(remote: BareGitHubRemote, commit: string) {
    return (
      await remoteGit(remote, [
        "diff-tree",
        "--root",
        "--no-commit-id",
        "--name-only",
        "-r",
        commit,
      ])
    ).split("\n")
  }

  async function confirmed(store: NativeGitPlaintextStore, cacheDir: string) {
    const result = await runGitAllowFailure([
      "--git-dir",
      cacheDir,
      "rev-parse",
      "--verify",
      "--quiet",
      store.confirmedRevisionRef,
    ])
    return result.exitCode === 0 ? result.stdout.toString("utf8").trim() : null
  }

  async function expectUnrelatedFilesIntact(remote: BareGitHubRemote): Promise<void> {
    for (const [path, content] of Object.entries(UNRELATED_FILES)) {
      await expect(remote.fileAt(path), path).resolves.toBe(content)
    }
    await expect(remote.fileAt("README.md")).resolves.toBe("# GitDB fixture\n")
  }

  type Gate = {
    /** Candidates this store staged, in order. */
    readonly candidates: string[]
    /** Resolves once a publication is waiting at the gate. */
    readonly reached: Promise<void>
    open(): void
  }

  /**
   * Delegates to `store`, holding every conditional publication after its
   * candidate was staged and validated until `open()`, so a competitor can
   * publish first deterministically.
   */
  function gated(store: NativeGitPlaintextStore): {
    readonly gate: Gate
    readonly store: GitDbStore
  } {
    let reach: () => void = () => undefined
    let open: () => void = () => undefined
    const reached = new Promise<void>((resolve) => {
      reach = resolve
    })
    const released = new Promise<void>((resolve) => {
      open = resolve
    })
    const candidates: string[] = []
    return {
      gate: { candidates, open, reached },
      store: {
        appendMutation: async (mutation) => await store.appendMutation(mutation),
        capabilities: store.capabilities,
        pinRevision: async (input) => {
          const pinned = await store.pinRevision(input)
          const stage = pinned.stage
          if (stage === undefined) throw new Error("store cannot stage")
          return {
            ...pinned,
            stage: async (candidate): Promise<GitDbStagedRevision> => {
              const staged = await stage(candidate)
              candidates.push(staged.revision)
              return {
                ...staged,
                publish: async () => {
                  reach()
                  await released
                  return await staged.publish()
                },
              }
            },
          }
        },
        readManifest: async () => await store.readManifest(),
        readMutations: async (segments) => await store.readMutations(segments),
        writeManifest: async (manifest) => await store.writeManifest(manifest),
      },
    }
  }

  it("initializes a non-empty branch on exactly its verified tip with one leased push", async () => {
    const remote = await lab.remote()
    const base = await remote.head()
    const unrelatedBefore = await unrelatedEntries(remote, base)
    const { cache, control, store } = await controlled(remote)
    const initializer = store()

    const db = await GitDb.open({ initialize: "ifMissing", store: initializer })
    const head = await remote.head()
    expect(head).not.toBe(base)
    expect(db.getRevision()).toEqual({
      initialization: { base },
      materialization: { kind: "full", replayedMutations: 0, source: "journal" },
      revision: head,
      sequence: 0,
    })
    const pushes = await control.pushes()
    expect(pushes).toHaveLength(1)
    expect(pushes[0]).toContain(`--force-with-lease=${remote.ref}:${base}`)
    // Exactly the verified tip as parent; only the manifest added; every other entry byte-identical.
    expect(await parents(remote, head)).toEqual([base])
    expect(await changedPaths(remote, head)).toEqual([MANIFEST])
    expect(await unrelatedEntries(remote, head)).toEqual(unrelatedBefore)
    await expectUnrelatedFilesIntact(remote)
    expect(JSON.parse((await remote.fileAt(MANIFEST)) as string)).toMatchObject({
      logSegments: [],
      sequence: 0,
      version: 1,
    })
    // Acknowledgement and promotion agree: the handle and the cache both hold the published revision.
    expect(await confirmed(initializer, cache)).toBe(head)
    expect(await db.query("SELECT 1 AS one")).toEqual([{ one: 1 }])

    // Reopening an initialized database never writes, whatever the policy.
    for (const initialize of ["ifMissing", "never", undefined] as const) {
      const reopened = await GitDb.open({
        store: store(),
        ...(initialize === undefined ? {} : { initialize }),
      })
      expect(reopened.getRevision()).toMatchObject({ revision: head, sequence: 0 })
      expect(reopened.getRevision()?.initialization).toBeUndefined()
    }
    const networkBefore = (await control.networkCalls()).length
    const cached = await GitDb.open({ freshness: "cached", store: store() })
    expect(cached.getRevision()?.revision).toBe(head)
    expect(await control.networkCalls()).toHaveLength(networkBefore)
    expect(await control.pushes()).toHaveLength(1)
    expect(await remote.head()).toBe(head)
  })

  it("initializes an absent branch with a root commit published only if still absent", async () => {
    const remote = await lab.remote()
    await deleteBranch(remote)
    const { cache, control, store } = await controlled(remote)
    const initializer = store()

    const db = await GitDb.open({ initialize: "ifMissing", store: initializer })
    const head = await remote.head()
    expect(db.getRevision()).toMatchObject({
      initialization: { base: null },
      revision: head,
      sequence: 0,
    })
    expect(await parents(remote, head)).toEqual([])
    expect(await remote.paths()).toEqual([MANIFEST])
    const pushes = await control.pushes()
    expect(pushes).toHaveLength(1)
    expect(pushes[0]).toContain(`--force-with-lease=${remote.ref}: `)
    expect(await confirmed(initializer, cache)).toBe(head)

    const reopened = await GitDb.open({ initialize: "ifMissing", store: store() })
    expect(reopened.getRevision()?.revision).toBe(head)
    expect(await control.pushes()).toHaveLength(1)
  })

  it("distinguishes identical initialization attempts and requires an actual leased update", async () => {
    const remote = await lab.remote()
    await deleteBranch(remote)
    const cache = await lab.cacheDir()
    const first = await authoritative(remote, cache).pinRevision({ freshness: "validate" })
    const second = await authoritative(remote, await lab.cacheDir()).pinRevision({
      freshness: "validate",
    })
    const now = "2026-01-01T00:00:00.000Z"
    vi.stubEnv("GIT_AUTHOR_DATE", now)
    vi.stubEnv("GIT_COMMITTER_DATE", now)
    try {
      const candidate = {
        manifest: { createdAt: now, logSegments: [], sequence: 0, updatedAt: now, version: 1 },
        mutations: [],
      } as const
      const winner = await first.stage?.(candidate)
      const loser = await second.stage?.(candidate)
      if (winner === undefined || loser === undefined) throw new Error("missing stage capability")

      expect(winner.revision).not.toBe(loser.revision)
      const confirmed = await winner.publish()
      await confirmed.confirm()
      await expect(loser.publish()).rejects.toBeInstanceOf(GitDbRevisionConflictError)
      await loser.discard()
      await expect(
        pushWithLease(async (args) => await runGitAllowFailure(["--git-dir", cache, ...args]), {
          label: remote.branch,
          ref: remote.ref,
          commit: winner.revision,
          expected: null,
          remote: remote.url,
          requireUpdate: true,
        }),
      ).rejects.toBeInstanceOf(NativeGitRefConflictError)
      expect(await remote.head()).toBe(winner.revision)
    } finally {
      vi.unstubAllEnvs()
      await first.release()
      await second.release()
    }
  })

  describe("initialized databases interchange with every existing writer", () => {
    it.each(PUBLICATION_MODES)("$label", async (mode) => {
      const run = await lab.run(mode)
      const base = await run.remote.head()
      const db = await GitDb.open({
        initialize: "ifMissing",
        store: authoritative(run.remote, await lab.cacheDir()),
      })
      expect(db.getRevision()?.initialization).toEqual({ base })

      const write = await GitDb.open({ store: run.openStore(), syncSchema: true, tables: TABLES })
      await write.table(Team).insert({ id: "t1", name: "Storage" })
      await write.table(Person).insert({ id: "p1", name: "Lin", team_id: "t1" })
      const { remoteHead } = await run.publish()

      const refreshed = await db.refresh()
      expect(refreshed.revision).toBe(remoteHead)
      expect(await state(db)).toEqual(await state(write))
      const cold = await GitDb.open({ store: authoritative(run.remote, await lab.cacheDir()) })
      expect(await state(cold)).toEqual(await state(write))
      // The initialization stays the first database commit, on the original tip.
      const history = (await run.remote.history()).map((entry) => entry.sha).reverse()
      expect(history[history.indexOf(base) + 1]).toBe(refreshed.previousRevision)
      await expectUnrelatedFilesIntact(run.remote)
    })
  })

  it("never writes on a validating open of an initialized database or on a cache-only open", async () => {
    const remote = await lab.remote()
    const writer = await GitDb.open({
      store: lab.native({ cacheDir: await lab.cacheDir(), remote: remote.url }),
      syncSchema: true,
      tables: TABLES,
    })
    await writer.table(Team).insert({ id: "t1", name: "Storage" })
    const head = await remote.head()
    const { control, store } = await controlled(remote)

    const opened = await GitDb.open({ initialize: "ifMissing", store: store() })
    expect(opened.getRevision()?.revision).toBe(head)
    expect(opened.getRevision()?.initialization).toBeUndefined()
    expect(await state(opened)).toEqual(await state(writer))

    // A cache-only open refuses to initialize before any Git or network operation.
    const fresh = await controlled(remote)
    const refused = await GitDb.open({
      freshness: "cached",
      initialize: "ifMissing",
      store: fresh.store(),
    }).catch((e) => e)
    expect(refused).toBeInstanceOf(ConfigError)
    expect(refused.message).toMatch(/cache-only open never initializes/)
    expect(await fresh.control.calls()).toEqual([])
    await expect(
      GitDb.open({ freshness: "cached", initialize: "ifMissing", store: store() }),
    ).rejects.toBeInstanceOf(ConfigError)

    // An uninitialized branch opened without the policy stays uninitialized (#8 behavior).
    const empty = await lab.remote()
    const plain = await controlled(empty)
    const uninitialized = await GitDb.open({ store: plain.store() })
    expect(uninitialized.getRevision()).toMatchObject({ revision: await empty.head(), sequence: 0 })
    const cachedEmpty = await GitDb.open({ freshness: "cached", store: plain.store() })
    expect(cachedEmpty.getRevision()?.revision).toBe(await empty.head())
    expect(await empty.fileAt(MANIFEST)).toBeNull()

    // Requested schema a store cannot publish refuses the open before anything is published.
    const cannotPublish = plain.store()
    await expect(
      GitDb.open({
        initialize: "ifMissing",
        store: {
          appendMutation: async (mutation) => await cannotPublish.appendMutation(mutation),
          capabilities: { ...cannotPublish.capabilities, conditionalPublication: false },
          pinRevision: async (input) => await cannotPublish.pinRevision(input),
          readManifest: async () => await cannotPublish.readManifest(),
          readMutations: async (segments) => await cannotPublish.readMutations(segments),
          writeManifest: async (manifest) => await cannotPublish.writeManifest(manifest),
        },
        syncSchema: true,
        tables: TABLES,
      }),
    ).rejects.toBeInstanceOf(GitDbRevisionWriteUnavailableError)
    expect(await empty.fileAt(MANIFEST)).toBeNull()

    // The legacy store path has no initialization policy.
    const local = new LocalPlaintextStore({ root: await lab.scratch("local") })
    await expect(GitDb.open({ initialize: "ifMissing", store: local })).rejects.toBeInstanceOf(
      ConfigError,
    )
    await expect(
      GitDb.open({ initialize: "sometimes" as never, store: store() }),
    ).rejects.toBeInstanceOf(ConfigError)

    expect(await control.pushes()).toEqual([])
    expect(await fresh.control.pushes()).toEqual([])
    expect(await plain.control.pushes()).toEqual([])
    expect(await remote.head()).toBe(head)
  })

  const LAYOUTS: readonly {
    readonly name: string
    readonly problem: string
    readonly files: Readonly<Record<string, string>>
  }[] = [
    {
      files: { [`${PREFIX}/log/00000000000000000001.json`]: '{"sequence":1,"sql":"x","at":"t"}' },
      name: "journal files without a manifest",
      problem: "manifestMissing",
    },
    {
      files: { [`${PREFIX}/teams/schema.json`]: "{}" },
      name: "snapshot files without a manifest",
      problem: "manifestMissing",
    },
    {
      files: { [MANIFEST]: "{not json" },
      name: "an unparsable manifest",
      problem: "manifestMalformed",
    },
    {
      files: { [MANIFEST]: JSON.stringify({ sequence: 1, version: 2 }) },
      name: "a manifest missing required fields",
      problem: "manifestMalformed",
    },
    {
      files: {
        [MANIFEST]: JSON.stringify({
          createdAt: "t",
          logSegments: ["00000000000000000001"],
          sequence: 1,
          updatedAt: "t",
          version: 2,
        }),
      },
      name: "a manifest listing a journal segment that is absent",
      problem: "journalIncomplete",
    },
    {
      files: {
        [MANIFEST]: JSON.stringify({
          createdAt: "t",
          logSegments: ["00000000000000000001"],
          sequence: 1,
          updatedAt: "t",
          version: 2,
        }),
        [`${PREFIX}/log/00000000000000000001.json`]: "{}",
      },
      name: "a malformed journal segment",
      problem: "journalMalformed",
    },
  ]

  it.each(LAYOUTS)("rejects $name distinctly and never initializes over it", async (layout) => {
    const remote = await lab.remote()
    const broken = await remote.commitFiles(layout.files, "partial database")
    const { cache, control, store } = await controlled(remote)
    for (const initialize of ["ifMissing", "never"] as const) {
      const error = await GitDb.open({ initialize, store: store() }).catch((e) => e)
      expect(error, initialize).toBeInstanceOf(GitDbDatabaseLayoutError)
      expect(error).toMatchObject({ problem: layout.problem, revision: broken })
    }
    expect(await control.pushes()).toEqual([])
    expect(await remote.head()).toBe(broken)
    expect(await confirmed(store(), cache)).toBeNull()
    await expectUnrelatedFilesIntact(remote)
  })

  describe.each([
    { absent: false, name: "existing ref" },
    { absent: true, name: "absent ref" },
  ])("two independent initializers on an $name", ({ absent }) => {
    async function contested() {
      const remote = await lab.remote()
      if (absent) await deleteBranch(remote)
      return { base: await headOrNull(remote), remote }
    }

    it("publish one winner; the loser gets a typed conflict and validates the winner", async () => {
      const { base, remote } = await contested()
      const a = await controlled(remote)
      const b = await controlled(remote)
      const { gate, store: gatedA } = gated(a.store())

      const losing = GitDb.open({ initialize: "ifMissing", store: gatedA }).catch((e) => e)
      await gate.reached
      const winner = await GitDb.open({ initialize: "ifMissing", store: b.store() })
      const won = await remote.head()
      expect(winner.getRevision()).toMatchObject({ initialization: { base }, revision: won })
      gate.open()

      const conflict = await losing
      expect(conflict).toBeInstanceOf(GitDbRevisionConflictError)
      expect(conflict).toBeInstanceOf(GitDbPublicationRejectedError)
      expect(conflict).toMatchObject({
        expectedRevision: base,
        observed: { revision: won, status: "observed" },
        ref: remote.ref,
      })
      expect(conflict.message).toMatch(/nothing was published or retried/)
      // One push each; the loser's candidate never reached the remote and nothing was overwritten.
      expect(await a.control.pushes()).toHaveLength(1)
      expect(await b.control.pushes()).toHaveLength(1)
      const [candidate] = gate.candidates
      expect(candidate).toBeDefined()
      expect(candidate).not.toBe(won)
      const onRemote = await runGitAllowFailure([
        "--git-dir",
        remote.gitDir,
        "cat-file",
        "-e",
        `${candidate}^{commit}`,
      ])
      expect(onRemote.exitCode).not.toBe(0)
      expect(await remote.head()).toBe(won)
      expect(await parents(remote, won)).toEqual(base === null ? [] : [base])
      expect(await confirmed(a.store(), a.cache)).toBeNull()

      // The caller validates and opens the observed winner explicitly, on the same cache.
      const reopened = await GitDb.open({ initialize: "ifMissing", store: a.store() })
      expect(reopened.getRevision()).toMatchObject({ revision: conflict.observed.revision })
      expect(reopened.getRevision()?.initialization).toBeUndefined()
      expect(await a.control.pushes()).toHaveLength(1)
      expect(await confirmed(a.store(), a.cache)).toBe(won)
      if (!absent) await expectUnrelatedFilesIntact(remote)
    })

    it("never opens a conflicting winner that fails validation", async () => {
      const { remote } = await contested()
      const a = await controlled(remote)
      const { gate, store: gatedA } = gated(a.store())
      const losing = GitDb.open({ initialize: "ifMissing", store: gatedA }).catch((e) => e)
      await gate.reached
      // A competitor publishes a partial database instead of a valid one.
      await competitorCommit(remote, { [`${PREFIX}/log/00000000000000000001.json`]: "{}" })
      const partial = await remote.head()
      gate.open()

      const conflict = await losing
      expect(conflict).toBeInstanceOf(GitDbRevisionConflictError)
      expect(conflict.observed).toEqual({ revision: partial, status: "observed" })
      const validated = await GitDb.open({ initialize: "ifMissing", store: a.store() }).catch(
        (e) => e,
      )
      expect(validated).toBeInstanceOf(GitDbDatabaseLayoutError)
      expect(validated).toMatchObject({ problem: "manifestMissing", revision: partial })
      expect(await remote.head()).toBe(partial)
      expect(await a.control.pushes()).toHaveLength(1)
      expect(await confirmed(a.store(), a.cache)).toBeNull()
    })

    it("race concurrently to one coherent winner", async () => {
      const { base, remote } = await contested()
      const racers = await Promise.all([controlled(remote), controlled(remote), controlled(remote)])
      const outcomes = await Promise.allSettled(
        racers.map(
          async (racer) => await GitDb.open({ initialize: "ifMissing", store: racer.store() }),
        ),
      )
      const head = await remote.head()
      const initializations = outcomes.filter(
        (outcome) =>
          outcome.status === "fulfilled" &&
          outcome.value.getRevision()?.initialization !== undefined,
      )
      expect(initializations).toHaveLength(1)
      for (const outcome of outcomes) {
        if (outcome.status === "fulfilled") {
          expect(outcome.value.getRevision()?.revision).toBe(head)
        } else {
          expect(outcome.reason).toBeInstanceOf(GitDbRevisionConflictError)
          expect(outcome.reason).toMatchObject({ expectedRevision: base })
        }
      }
      // Exactly one initialization commit on top of the base.
      expect(await parents(remote, head)).toEqual(base === null ? [] : [base])
      expect(await changedPaths(remote, head)).toEqual([MANIFEST])
      for (const racer of racers)
        expect((await racer.control.pushes()).length).toBeLessThanOrEqual(1)
    })
  })

  it("keeps an unknown push outcome distinct from a definite rejection", async () => {
    const remote = await lab.remote()
    const base = await remote.head()
    const { cache, control, store } = await controlled(remote)

    // The push lands but its acknowledgement is lost.
    await control.arm("lostAck")
    const lost = await GitDb.open({ initialize: "ifMissing", store: store() }).catch((e) => e)
    await control.disarm("lostAck")
    expect(lost).toBeInstanceOf(GitDbPublicationUncertainError)
    expect(lost).not.toBeInstanceOf(GitDbPublicationRejectedError)
    expect(lost).toMatchObject({ expectedRevision: base, ref: remote.ref })
    expect(await remote.head()).toBe(lost.candidateRevision)
    expect(await confirmed(store(), cache)).toBeNull()
    // Restart-safe recovery (#12): the attempt stays pending, so a reopen
    // that would initialize again is refused, nothing is pushed, and a plain
    // reopen serves the last verified (uninitialized) state.
    const again = await GitDb.open({ initialize: "ifMissing", store: store() }).catch((e) => e)
    expect(again).toBeInstanceOf(GitDbPublicationPendingError)
    expect(again).toMatchObject({
      candidateRevision: lost.candidateRevision,
      expectedRevision: base,
    })
    const unsettled = await GitDb.open({ store: store() })
    expect(unsettled.getRevision()).toMatchObject({ revision: base, sequence: 0 })
    expect(await confirmed(store(), cache)).toBeNull()
    // Explicit resolution finds the candidate at the tip; then a validating
    // open opens it without writing again.
    await expect(store().resolvePendingPublication()).resolves.toMatchObject({
      candidateRevision: lost.candidateRevision,
      evidence: "remoteTip",
      status: "committed",
    })
    const reopened = await GitDb.open({ initialize: "ifMissing", store: store() })
    expect(reopened.getRevision()).toMatchObject({ revision: lost.candidateRevision })
    expect(reopened.getRevision()?.initialization).toBeUndefined()
    expect(await control.pushes()).toHaveLength(1)

    // The push never reaches the remote and reports nothing: still unknown, nothing published.
    const other = await lab.remote()
    const otherBase = await other.head()
    const quiet = await controlled(other)
    await quiet.control.arm("noPush")
    const unknown = await GitDb.open({ initialize: "ifMissing", store: quiet.store() }).catch(
      (e) => e,
    )
    await quiet.control.disarm("noPush")
    expect(unknown).toBeInstanceOf(GitDbPublicationUncertainError)
    expect(await other.head()).toBe(otherBase)
    expect(await confirmed(quiet.store(), quiet.cache)).toBeNull()
    await expect(quiet.store().readPendingPublication()).resolves.toMatchObject({
      candidateRevision: unknown.candidateRevision,
      expectedRevision: otherBase,
      operation: "initialize",
    })

    // A remote hook refuses the push: a definite rejection, not a conflict.
    const hooked = await lab.remote()
    const hookedBase = await hooked.head()
    const hook = join(hooked.gitDir, "hooks", "pre-receive")
    await writeFile(hook, "#!/bin/sh\necho 'refused by policy' >&2\nexit 1\n", { mode: 0o755 })
    const refusing = await controlled(hooked)
    const rejected = await GitDb.open({ initialize: "ifMissing", store: refusing.store() }).catch(
      (e) => e,
    )
    expect(rejected).toBeInstanceOf(GitDbPublicationRejectedError)
    expect(rejected).not.toBeInstanceOf(GitDbRevisionConflictError)
    expect(rejected).toMatchObject({ expectedRevision: hookedBase })
    expect(await hooked.head()).toBe(hookedBase)
    expect(await confirmed(refusing.store(), refusing.cache)).toBeNull()
    // A definite rejection of the first push settles the attempt as not committed.
    await expect(refusing.store().readPendingPublication()).resolves.toBeNull()
    await rm(hook)
    await expect(
      GitDb.open({ initialize: "ifMissing", store: refusing.store() }),
    ).resolves.toBeInstanceOf(GitDb)
    expect(await refusing.control.pushes()).toHaveLength(2)
  })

  it("keeps the Phase 2 boundary with pending local-first work on the same cache", async () => {
    const remote = await lab.remote()
    const base = await remote.head()
    const { cache, control, store } = await controlled(remote)
    const localFirst = lab.native({
      bootstrap: "remote",
      cacheDir: cache,
      publication: "localFirst",
      remote: remote.url,
    })
    const local = await GitDb.open({ store: localFirst, syncSchema: true, tables: TABLES })
    await local.table(Team).insert({ id: "t1", name: "Storage" })
    expect((await localFirst.readSyncStatus()).pending).toBe(true)

    const refused = await GitDb.open({ initialize: "ifMissing", store: store() }).catch((e) => e)
    expect(refused).toBeInstanceOf(NativeGitModeConflictError)
    expect(await control.pushes()).toEqual([])
    expect(await remote.head()).toBe(base)
    expect(await confirmed(store(), cache)).toBeNull()
    expect((await localFirst.readSyncStatus()).pending).toBe(true)

    // Once the local-first work is published, the database is initialized: open, no write.
    const flushed = await localFirst.flush()
    expect(flushed.status).toBe("confirmed")
    const opened = await GitDb.open({ initialize: "ifMissing", store: store() })
    expect(opened.getRevision()?.revision).toBe(await remote.head())
    expect(await state(opened)).toEqual(await state(local))
    expect(await control.pushes()).toEqual([])
  })

  it("stages only the exact next batch of the pinned database", async () => {
    const remote = await lab.remote()
    const { control, store } = await controlled(remote)
    const initializer = store()
    const db = await GitDb.open({ initialize: "ifMissing", store: initializer })
    const head = await remote.head()

    await expect(db.compact()).rejects.toBeInstanceOf(GitDbRevisionWriteUnavailableError)
    await expect(
      initializer.writeManifest({
        createdAt: "t",
        logSegments: [],
        sequence: 0,
        updatedAt: "t",
        version: 1,
      }),
    ).rejects.toBeInstanceOf(GitDbRevisionWriteUnavailableError)

    const manifest = (sequence: number, logSegments: readonly string[]) => ({
      createdAt: "t",
      logSegments: logSegments as never,
      sequence,
      updatedAt: "t",
      version: 2 as const,
    })
    const mutation = (sequence: number) => ({
      at: "t",
      sequence,
      sql: "CREATE TABLE teams (id STRING)",
    })
    const segment = (sequence: number) => sequence.toString().padStart(20, "0")
    // On an initialized database: no empty candidate, no gaps, no rewritten journal.
    const pinned = await initializer.pinRevision({ freshness: "validate" })
    try {
      for (const candidate of [
        { manifest: manifest(0, []), mutations: [] },
        { manifest: manifest(2, [segment(2)]), mutations: [mutation(2)] },
        { manifest: manifest(1, []), mutations: [mutation(1)] },
        { manifest: manifest(2, [segment(1)]), mutations: [mutation(1)] },
      ]) {
        const error = await pinned.stage?.(candidate).catch((e) => e)
        expect(error, JSON.stringify(candidate)).toBeInstanceOf(Error)
        expect(error.message).toMatch(/nothing was staged or published/)
      }
      // A due visible snapshot (#11) belongs to the candidate's own sequence,
      // and an initialization carries none.
      for (const candidate of [
        {
          manifest: manifest(1, [segment(1)]),
          mutations: [mutation(1)],
          visibleSnapshot: { sequence: 2, tables: [] },
        },
        {
          manifest: manifest(1, [segment(1)]),
          mutations: [mutation(1)],
          visibleSnapshot: { tables: [] },
        },
        { manifest: manifest(0, []), mutations: [], visibleSnapshot: { sequence: 0, tables: [] } },
      ]) {
        const error = await pinned.stage?.(candidate).catch((e) => e)
        expect(error, JSON.stringify(candidate)).toBeInstanceOf(Error)
        expect(error.message).toMatch(/nothing was staged or published/)
      }
    } finally {
      await pinned.release()
    }
    expect(await control.pushes()).toHaveLength(1)
    expect(await remote.head()).toBe(head)
  })
})
