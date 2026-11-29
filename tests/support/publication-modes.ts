import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GitHubFetchPlaintextStore } from "../../src/browser.js"
import type { GitHubConfig } from "../../src/github/types.js"
import {
  GitDb,
  type GitDbStore,
  GitHubPlaintextStore,
  NativeGitPlaintextStore,
  type NativeGitSynchronizationPolicy,
  type NativeGitSyncStatus,
} from "../../src/index.js"
import { BareGitHubRemote } from "../native-git-fixtures.js"
import { bareRemoteFetch } from "./bare-remote-fetch.js"

/**
 * The publication modes an application-level scenario runs under:
 *
 * - `rest`: the legacy `GitHubPlaintextStore` (Octokit REST), the reference
 *   format and behavior every other mode must match.
 * - `nativeSync`: Phase 1 `NativeGitPlaintextStore`, publication `sync`.
 * - `localFirstManual`: Phase 2 local-first, published by an explicit `flush()`.
 * - `localFirstAutomatic`: Phase 2 local-first with background publication.
 *
 * All four run on their own temporary bare remote with the same unrelated
 * files, and the local-first modes publish before the published state is read.
 */
export type PublicationModeName = "rest" | "nativeSync" | "localFirstManual" | "localFirstAutomatic"

export type PublicationMode = {
  readonly name: PublicationModeName
  readonly label: string
}

export const PUBLICATION_MODES: readonly PublicationMode[] = [
  { label: "legacy REST (GitHubPlaintextStore)", name: "rest" },
  { label: "native Git sync (Phase 1)", name: "nativeSync" },
  { label: "local-first manual flush (Phase 2)", name: "localFirstManual" },
  { label: "local-first automatic (Phase 2)", name: "localFirstAutomatic" },
]

export const UNRELATED_FILES = {
  "docs/notes.md": "# Shared notes\n",
  "gitdb/NOTICE": "owned by another tool\n",
} as const

export type StoreOptions = { readonly visibleSnapshotPageSizeBytes?: number }

/** What a mode published, once its local-first work (if any) is confirmed upstream. */
export type PublishEvidence = {
  /** Local-first only: durable status after publication. */
  readonly status: NativeGitSyncStatus | null
  /** Remote branch head after publication. */
  readonly remoteHead: string
}

export type ModeRun = {
  readonly mode: PublicationMode
  readonly remote: BareGitHubRemote
  /** A new store for this mode; native modes share one persistent cache per run. */
  openStore(): GitDbStore
  /** Makes everything committed so far visible on the remote, and verifies it is. */
  publish(): Promise<PublishEvidence>
}

const POLL_MS = 10
const PUBLISH_TIMEOUT_MS = 60_000

/**
 * Creates and cleans up mode runs. `bindRest` points the test file's Octokit
 * mock at a bare remote before a REST store is constructed.
 */
export class PublicationModeLab {
  readonly #cleanup: (() => Promise<void>)[] = []
  readonly #nativeStores: NativeGitPlaintextStore[] = []
  readonly #bindRest: (remote: BareGitHubRemote) => void
  /**
   * The database ref of the native modes (#27): `undefined` keeps the Phase
   * 1-2 `branch` configuration; a full ref (a custom ref, or
   * `refs/heads/main`) is configured with `ref`. The REST reference reaches a
   * custom ref through the fixture's branch alias (`BareGitHubRemote.restBranch`).
   */
  readonly databaseRef: string | undefined

  constructor(
    bindRest: (remote: BareGitHubRemote) => void,
    options: { readonly ref?: string | undefined } = {},
  ) {
    this.#bindRest = bindRest
    this.databaseRef = options.ref
  }

  /** Whether native modes publish to a ref other than a branch. */
  get customRef(): boolean {
    return this.databaseRef !== undefined && !this.databaseRef.startsWith("refs/heads/")
  }

  #refConfig(): { readonly ref?: string } {
    return this.databaseRef === undefined ? {} : { ref: this.databaseRef }
  }

  async dispose(): Promise<void> {
    await Promise.all(
      this.#nativeStores.splice(0).map(async (store) => {
        if (store.publication === "localFirst") await store.stopSynchronization()
      }),
    )
    for (const dispose of this.#cleanup.splice(0)) await dispose()
  }

  async scratch(label: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), `gitdb-modes-${label}-`))
    this.#cleanup.push(() => rm(root, { force: true, recursive: true }))
    return root
  }

  async remote(files: Readonly<Record<string, string>> = UNRELATED_FILES) {
    const remote = await BareGitHubRemote.create(
      "main",
      this.customRef ? { ref: this.databaseRef as string } : {},
    )
    this.#cleanup.push(() => remote.dispose())
    if (Object.keys(files).length > 0) {
      await remote.commitFiles(files, "unrelated content")
    }
    return remote
  }

  async cacheDir(): Promise<string> {
    return join(await this.scratch("cache"), "cache.git")
  }

  /**
   * The legacy REST adapter on the remote's database ref. On a custom-ref
   * remote it reads the fixture's read-only branch alias of the custom ref
   * (`BareGitHubRemote.restBranch`): an interchange format check, since the
   * legacy adapter itself only addresses branches.
   */
  restStore(remote: BareGitHubRemote, options: StoreOptions = {}): GitHubPlaintextStore {
    this.#bindRest(remote)
    return new GitHubPlaintextStore(restConfig(remote), options)
  }

  browserStore(remote: BareGitHubRemote): GitHubFetchPlaintextStore {
    return new GitHubFetchPlaintextStore(restConfig(remote), { fetch: bareRemoteFetch(remote) })
  }

  /** A Phase 1 synchronous reader on a fresh cache: sees only what the remote holds. */
  async phase1Reader(remote: BareGitHubRemote): Promise<NativeGitPlaintextStore> {
    return this.native({
      cacheDir: await this.cacheDir(),
      publication: "sync",
      remote: remote.url,
      ...(remote.ref === `refs/heads/${remote.branch}` ? {} : { ref: remote.ref }),
    })
  }

  /**
   * A native store. Unless `config` names its own `branch` or `ref`, it uses
   * the lab's database ref, so a suite parameterized over branch and custom
   * refs runs every scenario unchanged on both.
   */
  native(config: ConstructorParameters<typeof NativeGitPlaintextStore>[0]) {
    const store = new NativeGitPlaintextStore(
      config.branch === undefined && config.ref === undefined
        ? { ...config, ...this.#refConfig() }
        : config,
    )
    this.#nativeStores.push(store)
    return store
  }

  async run(mode: PublicationMode, options: StoreOptions = {}): Promise<ModeRun> {
    const remote = await this.remote()
    if (mode.name === "rest") {
      return {
        mode,
        openStore: () => this.restStore(remote, options),
        publish: async () => ({ remoteHead: await remote.head(), status: null }),
        remote,
      }
    }
    const cacheDir = await this.cacheDir()
    if (mode.name === "nativeSync") {
      return {
        mode,
        openStore: () =>
          this.native({ cacheDir, remote: remote.url, ...this.#refConfig(), ...options }),
        publish: async () => ({ remoteHead: await remote.head(), status: null }),
        remote,
      }
    }
    const synchronization: NativeGitSynchronizationPolicy =
      mode.name === "localFirstAutomatic" ? { delayMs: 0, mode: "automatic" } : { mode: "manual" }
    const localFirst = (policy: NativeGitSynchronizationPolicy) =>
      this.native({
        bootstrap: "remote",
        cacheDir,
        publication: "localFirst",
        remote: remote.url,
        synchronization: policy,
        ...this.#refConfig(),
        ...options,
      })
    return {
      mode,
      openStore: () => localFirst(synchronization),
      publish: async () => {
        // A manual-policy handle on the same cache reads durable status and, in
        // manual mode only, flushes. Automatic mode must publish on its own.
        const observer = localFirst({ mode: "manual" })
        if (mode.name === "localFirstManual") {
          const flushed = await observer.flush()
          if (flushed.status !== "confirmed") {
            throw new Error(`flush did not confirm: ${JSON.stringify(flushed)}`)
          }
        } else {
          await waitForPublication(observer)
        }
        const status = await observer.readSyncStatus()
        if (status.pending || status.inFlight !== null || status.lastError !== null) {
          throw new Error(`publication left work behind: ${JSON.stringify(status)}`)
        }
        const remoteHead = await remote.head()
        if (status.local !== remoteHead || status.upstream !== remoteHead) {
          throw new Error(`remote ${remoteHead} is not the local tip ${status.local}`)
        }
        return { remoteHead, status }
      },
      remote,
    }
  }
}

async function waitForPublication(observer: NativeGitPlaintextStore): Promise<void> {
  const deadline = Date.now() + PUBLISH_TIMEOUT_MS
  for (;;) {
    const status = await observer.readSyncStatus()
    if (status.lastError !== null) {
      throw new Error(`background publication failed: ${status.lastError.message}`)
    }
    if (!status.pending && status.inFlight === null) return
    if (Date.now() > deadline) {
      throw new Error(`background publication did not finish: ${JSON.stringify(status)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
}

function restConfig(remote: BareGitHubRemote): GitHubConfig {
  return {
    branch: remote.restBranch,
    owner: remote.owner,
    prefix: "gitdb/v1",
    repo: remote.repo,
    token: "redacted-token",
  }
}

/** Changed paths per commit, oldest first; commit IDs differ across modes. */
export async function historyPaths(
  remote: BareGitHubRemote,
): Promise<readonly (readonly string[])[]> {
  return (await remote.history()).map((entry) => [...entry.paths].sort()).reverse()
}

/**
 * Merges each commit that changes only visible snapshot files (no manifest or
 * journal) into the commit before it: synchronous publication pushes a due
 * snapshot as its own commit, local-first commits it with the transaction.
 */
export function foldSnapshotCommits(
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

/**
 * Published file content that must be byte-identical across modes: every file
 * except the manifest and journal, whose `at`/`updatedAt` timestamps differ by run.
 */
export async function publishedFiles(
  remote: BareGitHubRemote,
): Promise<Readonly<Record<string, string | null>>> {
  const paths = (await remote.paths()).filter(
    (path) => path !== "gitdb/v1/manifest.json" && !path.startsWith("gitdb/v1/log/"),
  )
  const contents = await Promise.all(paths.map(async (path) => await remote.fileAt(path)))
  return Object.fromEntries(paths.map((path, index) => [path, contents[index] ?? null]))
}

/** The logical journal (SQL in sequence order) and manifest shape, without timestamps. */
export async function publishedJournal(store: GitDbStore) {
  const manifest = await store.readManifest()
  if (manifest === null) return { manifest: null, sequences: [], sql: [] }
  const mutations = await store.readMutations(manifest.logSegments)
  return {
    manifest: {
      segments: manifest.logSegments.length,
      sequence: manifest.sequence,
      version: manifest.version,
    },
    sequences: mutations.map((mutation) => mutation.sequence),
    sql: mutations.map((mutation) => mutation.sql),
  }
}

export async function openDb(store: GitDbStore): Promise<GitDb> {
  return await GitDb.open({ store })
}

/** One application-level scenario, run unchanged under every publication mode. */
export type ParityScenario = {
  readonly name: string
  readonly storeOptions?: StoreOptions
  /** Runs the workload (including its own reopen) and returns every operation result. */
  run(openStore: () => GitDbStore): Promise<unknown>
  /** The committed logical state, read from any database on the published remote. */
  state(db: GitDb): Promise<unknown>
  /** Mode-independent checks on the published remote. */
  verifyPublished?(remote: BareGitHubRemote): Promise<void>
}

type Observation = {
  readonly files: unknown
  readonly history: readonly (readonly string[])[]
  readonly journal: unknown
  readonly published: {
    readonly browser: unknown
    readonly phase1: unknown
    readonly rest: unknown
  }
  readonly reopened: unknown
  readonly results: unknown
  readonly snapshot: unknown
}

/**
 * Runs `scenario` under every publication mode, each on its own bare remote
 * and concurrently, then checks per mode and across modes:
 *
 * - the scenario's own assertions (inside `run`) pass in every mode;
 * - after publication, a Phase 1 native reader on a fresh cache, the legacy
 *   REST adapter and the browser fetch adapter all read exactly the state the
 *   writer reopened, and unrelated files on the ref are intact;
 * - operation results, reopened and published state, the logical journal,
 *   the visible snapshot and every published file equal the REST reference;
 * - Phase 1 sync history equals REST history; local-first history equals it
 *   with each snapshot-only commit folded into its transaction's commit.
 */
export async function runAcrossModes(
  lab: PublicationModeLab,
  scenario: ParityScenario,
  expect: typeof import("vitest").expect,
): Promise<void> {
  const observe = async (run: ModeRun): Promise<Observation> => {
    const label = run.mode.label
    const results = await scenario.run(() => run.openStore())
    const reopened = await scenario.state(await openDb(run.openStore()))
    await run.publish()
    const remote = run.remote
    const read = async (store: GitDbStore) => await scenario.state(await openDb(store))
    const phase1 = await lab.phase1Reader(remote)
    const published = {
      browser: await read(lab.browserStore(remote)),
      phase1: await read(phase1),
      rest: await read(lab.restStore(remote, scenario.storeOptions)),
    }
    if (remote.ref !== `refs/heads/${remote.branch}`) {
      // A custom database ref is never mapped to a branch: the default branch
      // keeps its initial commit and no ref other than the custom ref was created.
      const refs = await remote.allRefs()
      expect(Object.keys(refs).sort(), `${label}: remote refs`).toEqual(
        [remote.ref, `refs/heads/${remote.branch}`].sort(),
      )
      const initial = (await remote.history()).at(-1)?.sha
      expect(refs[`refs/heads/${remote.branch}`], `${label}: default branch`).toBe(initial)
    }
    expect(published.phase1, `${label}: Phase 1 reader`).toEqual(reopened)
    expect(published.rest, `${label}: legacy REST reader`).toEqual(reopened)
    expect(published.browser, `${label}: browser fetch reader`).toEqual(reopened)
    for (const [path, content] of Object.entries(UNRELATED_FILES)) {
      await expect(remote.fileAt(path), `${label}: ${path}`).resolves.toBe(content)
    }
    await expect(remote.fileAt("README.md"), label).resolves.toBe("# GitDB fixture\n")
    await scenario.verifyPublished?.(remote)
    return {
      files: await publishedFiles(remote),
      history: await historyPaths(remote),
      journal: await publishedJournal(phase1),
      published,
      reopened,
      results,
      snapshot: (await phase1.readVisibleSnapshot()) ?? null,
    }
  }
  const runs = await Promise.all(
    PUBLICATION_MODES.map(async (mode) => await lab.run(mode, scenario.storeOptions)),
  )
  const settled = await Promise.allSettled(runs.map(observe))
  const observations = new Map<PublicationModeName, Observation>()
  for (const [index, outcome] of settled.entries()) {
    const mode = PUBLICATION_MODES[index]
    if (mode === undefined) continue
    if (outcome.status === "rejected") {
      throw new Error(`${scenario.name} failed under ${mode.label}`, { cause: outcome.reason })
    }
    observations.set(mode.name, outcome.value)
  }
  const reference = observations.get("rest")
  const sync = observations.get("nativeSync")
  if (reference === undefined || sync === undefined) throw new Error("missing reference modes")
  const { history: referenceHistory, ...expected } = reference
  for (const [name, observation] of observations) {
    const { history, ...comparable } = observation
    expect(comparable, name).toEqual(expected)
    if (name === "rest" || name === "nativeSync") {
      expect(history, name).toEqual(referenceHistory)
    } else {
      expect(history, name).toEqual(foldSnapshotCommits(sync.history))
    }
  }
}
