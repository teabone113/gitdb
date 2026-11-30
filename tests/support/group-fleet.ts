import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import {
  defineTable,
  GitDb,
  NativeGitPlaintextStore,
  type SnapshotPolicy,
} from "../../src/index.js"
import { runGit } from "../../src/native-git/git-cli.js"
import { BareGitHubRemote } from "../native-git-fixtures.js"
import { type GitControl, type GitFault, gitControl } from "./git-control.js"
import { HermeticGroupPublisher } from "./group-publisher.js"
import { UNRELATED_FILES } from "./publication-modes.js"

/**
 * The shared fleet of cross-database participants used by the #30 staging
 * and #31 publication suites: `n` remote-authoritative databases on one
 * real temporary bare remote and one shared cache, through a logging Git
 * wrapper.
 */

export const Item = defineTable({
  columns: { id: "STRING", owner: "STRING", qty: "INT" },
  indexes: [{ columns: ["owner"], name: "items_owner_idx" }],
  name: "items",
  primaryKey: "id",
  row: z.object({ id: z.string(), owner: z.string(), qty: z.number() }),
})

export const PREFIX = "gitdb/v1"
export const CHECKPOINT = `${PREFIX}/snapshot.json`

export type Fleet = {
  readonly remote: BareGitHubRemote
  readonly cacheDir: string
  readonly control: GitControl
  /** The Git binary every fleet store runs (the logging wrapper, or its `wrapGit` shim). */
  readonly gitBinary: string
  readonly refs: readonly string[]
  readonly dbs: readonly GitDb[]
  readonly stores: readonly NativeGitPlaintextStore[]
  readonly publisher: HermeticGroupPublisher
  readonly unrelatedBase: string
  open(ref: string, options?: { readonly snapshotPolicy?: SnapshotPolicy }): Promise<GitDb>
  /** Handles of `refs` (default: every fleet ref) on a new private cache of the same remote. */
  peer(refs?: readonly string[]): Promise<{
    readonly cacheDir: string
    readonly control: GitControl
    readonly dbs: readonly GitDb[]
  }>
  store(ref: string): NativeGitPlaintextStore
}

export const cleanup: (() => Promise<void>)[] = []

export async function scratch(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `gitdb-cross-${label}-`))
  cleanup.push(() => rm(root, { force: true, recursive: true }))
  return root
}

export async function remoteGit(
  remote: BareGitHubRemote,
  args: readonly string[],
): Promise<string> {
  return (await runGit(["--git-dir", remote.gitDir, ...args])).stdout.toString("utf8").trim()
}

export async function refAt(remote: BareGitHubRemote, ref: string): Promise<string | null> {
  return await remote.refAt(ref)
}

export async function fileAt(
  remote: BareGitHubRemote,
  ref: string,
  path: string,
): Promise<string | null> {
  try {
    return await remoteGit(remote, ["cat-file", "blob", `${ref}:${path}`])
  } catch {
    return null
  }
}

/**
 * A remote whose `n` database refs `refs/gitdb-data/runs/r<i>` all start at
 * the default branch's commit (README plus unrelated files, also under the
 * database prefix), each initialized as a GitDB database with the `items`
 * schema and one row, all on one shared cache.
 */
export async function fleet(
  n: number,
  options: {
    readonly snapshotPolicy?: SnapshotPolicy
    readonly seed?: boolean
    /** Ref storage of the remote (`files`, Git's default, unless given). */
    readonly refFormat?: "files" | "reftable"
    /** Extra faults of the logging Git wrapper. */
    readonly faults?: Readonly<Record<string, GitFault>>
    /** The remote spelling the stores use (default: the remote's `file://` URL). */
    readonly remoteSpelling?: (remote: BareGitHubRemote) => string
    /** `git` commands run on the new bare cache before anything is opened. */
    readonly configure?: (remote: BareGitHubRemote) => readonly (readonly string[])[]
    /** Wraps the logging Git wrapper (for example a GitHub-shaped transport shim). */
    readonly wrapGit?: (binary: string, remote: BareGitHubRemote) => Promise<string>
    /** The fleet's database refs (default `refs/gitdb-data/runs/r<i>`). */
    readonly refs?: readonly string[]
    /** Extra configuration of every fleet store (for example `githubAtomicRefPrefix`). */
    readonly storeConfig?: {
      readonly githubAtomicRefPrefix?: string
      /** The journal format of every fleet and peer store (default: the store default, SQL; #38). */
      readonly journal?: "sql" | "structured"
    }
  } = {},
): Promise<Fleet> {
  const remote = await BareGitHubRemote.create(
    "main",
    options.refFormat === undefined ? {} : { refFormat: options.refFormat },
  )
  cleanup.push(() => remote.dispose())
  await remote.commitFiles(UNRELATED_FILES, "unrelated content")
  const unrelatedBase = await remote.head()
  const refs = options.refs ?? Array.from({ length: n }, (_, i) => `refs/gitdb-data/runs/r${i}`)
  for (const ref of refs) {
    await remoteGit(remote, ["update-ref", ref, unrelatedBase])
  }
  const cacheDir = join(await scratch("cache"), "cache.git")
  if (options.configure !== undefined) {
    await runGit(["init", "--bare", "--quiet", cacheDir])
    for (const args of options.configure(remote)) await runGit(["--git-dir", cacheDir, ...args])
  }
  const spelling = options.remoteSpelling?.(remote) ?? remote.url
  const control = await gitControl(await scratch("git"), {
    lostAck: { after: true, pattern: '*" push "*', script: "exit 128" },
    ...options.faults,
  })
  const gitBinary =
    options.wrapGit === undefined ? control.binary : await options.wrapGit(control.binary, remote)
  const stores: NativeGitPlaintextStore[] = []
  const store = (ref: string) => {
    const created = new NativeGitPlaintextStore({
      cacheDir,
      gitBinary,
      publication: "remoteAuthoritative",
      ref,
      remote: spelling,
      ...options.storeConfig,
    })
    stores.push(created)
    return created
  }
  const open = async (ref: string, opts: { readonly snapshotPolicy?: SnapshotPolicy } = {}) =>
    await GitDb.open({
      initialize: "ifMissing",
      store: store(ref),
      syncSchema: true,
      tables: [Item],
      ...((opts.snapshotPolicy ?? options.snapshotPolicy)
        ? { snapshotPolicy: (opts.snapshotPolicy ?? options.snapshotPolicy) as SnapshotPolicy }
        : {}),
    })
  const dbs: GitDb[] = []
  for (const [index, ref] of refs.entries()) {
    const db = await open(ref)
    if (options.seed !== false) {
      await db.table(Item).insert({ id: `seed-${index}`, owner: "seed", qty: 1 })
    }
    dbs.push(db)
  }
  const peer = async (peerRefs: readonly string[] = refs) => {
    const peerCache = join(await scratch("peer"), "cache.git")
    const peerControl = await gitControl(await scratch("peer-git"))
    const peerDbs: GitDb[] = []
    for (const ref of peerRefs) {
      peerDbs.push(
        await GitDb.open({
          store: new NativeGitPlaintextStore({
            cacheDir: peerCache,
            gitBinary: peerControl.binary,
            publication: "remoteAuthoritative",
            ref,
            remote: remote.url,
            ...(options.storeConfig?.journal === undefined
              ? {}
              : { journal: options.storeConfig.journal }),
          }),
        }),
      )
    }
    return { cacheDir: peerCache, control: peerControl, dbs: peerDbs }
  }
  return {
    cacheDir,
    control,
    dbs,
    gitBinary,
    open,
    peer,
    publisher: new HermeticGroupPublisher(remote.url),
    refs,
    remote,
    store,
    stores,
    unrelatedBase,
  }
}

/** Aliases `p0..p<n-1>` for the fleet's handles. */
export function participants(dbs: readonly GitDb[]): Record<string, GitDb> {
  return Object.fromEntries(dbs.map((db, index) => [`p${index}`, db]))
}

export async function snapshotOf(dbs: readonly GitDb[]) {
  return await Promise.all(
    dbs.map(async (db) => ({
      indexed: await db.query("SELECT * FROM items WHERE owner = 'seed'"),
      revision: db.getRevision(),
      rows: await db.query("SELECT * FROM items ORDER BY id"),
    })),
  )
}

export async function remoteRefs(f: Fleet) {
  return await Promise.all(f.refs.map(async (ref) => await refAt(f.remote, ref)))
}

/** Candidate staging refs left in the shared cache. */
export async function heldCandidates(cacheDir: string): Promise<readonly string[]> {
  const listed = (
    await runGit(["--git-dir", cacheDir, "for-each-ref", "--format=%(refname)", "refs/gitdb/"])
  ).stdout
    .toString("utf8")
    .split("\n")
  return listed.filter((ref) => ref.includes("/candidate/"))
}

/** A cold remote-authoritative reader of `ref` on a fresh cache: what the remote holds. */
export async function coldRows(remote: BareGitHubRemote, ref: string) {
  const db = await GitDb.open({
    store: new NativeGitPlaintextStore({
      cacheDir: join(await scratch("cold"), "cache.git"),
      publication: "remoteAuthoritative",
      ref,
      remote: remote.url,
    }),
  })
  return {
    revision: db.getRevision(),
    rows: await db.query("SELECT * FROM items ORDER BY id"),
  }
}
