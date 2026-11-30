import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { canonicalJson } from "../scripts/structured-journal/logical-state.mjs"
import { GitHubFetchPlaintextStore } from "../src/browser.js"
import { generateKey } from "../src/cli/keygen.js"
import { createAesGcmCipher } from "../src/crypto/aes-gcm.js"
import { GitDb } from "../src/gitdb/index.js"
import { GitHubPlaintextStore } from "../src/github/github-plaintext-store.js"
import type { GitHubConfig } from "../src/github/types.js"
import { NativeGitPlaintextStore } from "../src/native-git/native-git-plaintext-store.js"
import { LocalEncryptedStore } from "../src/storage/local-encrypted-store.js"
import { LocalPlaintextStore } from "../src/storage/local-plaintext-store.js"
import type { GitDbStore } from "../src/storage/store.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { SPEC_DIR } from "./structured-journal-reference.js"

/**
 * #34: what readers that predate structured journals (this revision's SQL
 * journal readers) do with representative structured layouts. The results are
 * the evidence for docs/structured-journal/SPEC.md, "Isolation from SQL
 * journal readers", and stay as guards: a reader that is not configured for
 * structured journals must keep failing closed on the chosen layout (`v3`)
 * with nothing written. Rejected layouts are kept to show why they are unsafe.
 *
 * Every probe uses temporary directories and local bare remotes only.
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

const PREFIX = "gitdb/v1"

type Example = {
  readonly database: {
    readonly manifest: Record<string, unknown>
    readonly segments: Readonly<Record<string, unknown>>
  }
}

const example = JSON.parse(
  await readFile(join(SPEC_DIR, "examples", "03-delete.json"), "utf8"),
) as Example
// Example 03's final state. Example 03 holds no NULL: a NULL restored from a
// legacy visible snapshot is a separate pre-existing defect (SPEC.md, PG-12)
// that would otherwise mask what these probes observe.
const ITEMS = { columns: ["id", "label"], name: "items", rows: [{ id: 2, label: "again" }] }

/** Files of a layout, relative to the repository root. */
type Layout = Readonly<Record<string, string>>

/** The legacy visible snapshot of example 03's final state, as LocalPlaintextStore writes it. */
async function visibleSnapshotFiles(): Promise<Layout> {
  const root = await mkdtemp(join(tmpdir(), "gitdb-structured-snapshot-"))
  try {
    await new LocalPlaintextStore({ root }).writeVisibleSnapshot({ sequence: 5, tables: [ITEMS] })
    return await readTree(root)
  } finally {
    await rm(root, { force: true, recursive: true })
  }
}

async function layouts(): Promise<Readonly<Record<LayoutName, Layout>>> {
  const snapshot = await visibleSnapshotFiles()
  const segments = Object.entries(example.database.segments)
  const structuredSegments = Object.fromEntries(
    segments.map(([id, envelope]) => [
      `${PREFIX}/log/${id}.structured.json`,
      canonicalJson(envelope),
    ]),
  )
  const v3: Layout = {
    [`${PREFIX}/manifest.json`]: canonicalJson(example.database.manifest),
    ...structuredSegments,
    ...snapshot,
  }
  const { journal, ...legacyShape } = example.database.manifest
  const v2Marker: Layout = {
    [`${PREFIX}/manifest.json`]: JSON.stringify({ ...legacyShape, journal, version: 2 }, null, 2),
    ...Object.fromEntries(
      segments.map(([id, envelope]) => [`${PREFIX}/log/${id}.json`, canonicalJson(envelope)]),
    ),
  }
  const { [`${PREFIX}/manifest.json`]: _manifest, ...v3WithoutManifest } = v3
  return {
    manifestMissing: v3WithoutManifest,
    manifestUnreadable: {
      ...v3,
      [`${PREFIX}/manifest.json`]: canonicalJson(example.database.manifest).slice(0, 40),
    },
    separatePrefix: Object.fromEntries(
      Object.entries(v3).map(([path, content]) => [
        path.replace(`${PREFIX}/`, "gitdb/structured-v1/"),
        content,
      ]),
    ),
    v2Marker: { ...v2Marker, ...snapshot },
    v2MarkerNoSnapshot: v2Marker,
    v3,
  }
}

type LayoutName =
  | "v3"
  | "v2Marker"
  | "v2MarkerNoSnapshot"
  | "separatePrefix"
  | "manifestMissing"
  | "manifestUnreadable"

type ReaderName =
  | "localPlaintext"
  | "localEncrypted"
  | "githubRest"
  | "browserFetch"
  | "nativeSync"
  | "nativeLocalFirst"
  | "nativeRemoteAuthoritative"
  | "nativeRemoteAuthoritativeInitialize"
  | "nativeOpenExisting"

/**
 * What one reader did with one layout:
 * - `refused`: open failed; `wrote` tells whether anything changed anyway.
 * - `empty`: open succeeded with no tables (the structured data is invisible).
 * - `opened`: open succeeded with example 03's rows.
 * `write` is the outcome of one INSERT through an open handle, and
 * `markerKept` whether the manifest still declares the structured journal.
 */
type Outcome = {
  readonly open: "refused" | "empty" | "opened"
  readonly wrote: boolean
  readonly error?: string
  readonly write?: "accepted" | "refused"
  readonly markerKept?: boolean
}

/** One reader's view of one layout: how to seed it, open it and observe writes. */
type Harness = {
  open(): Promise<GitDb>
  /** A fingerprint of everything the layout can be overwritten through. */
  fingerprint(): Promise<string>
  manifest(): Promise<string | null>
}

const cleanup: (() => Promise<void>)[] = []

async function scratch(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `gitdb-structured-${label}-`))
  cleanup.push(() => rm(root, { force: true, recursive: true }))
  return root
}

async function localHarness(layout: Layout, encrypted: boolean): Promise<Harness> {
  const root = await scratch("local")
  for (const [path, content] of Object.entries(layout)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
  const cipher = createAesGcmCipher(generateKey())
  const store = (): GitDbStore =>
    encrypted ? new LocalEncryptedStore({ cipher, root }) : new LocalPlaintextStore({ root })
  return {
    fingerprint: async () => canonicalJson(await readTree(root)),
    manifest: async () => (await readTree(root))[`${PREFIX}/manifest.json`] ?? null,
    open: async () => await GitDb.open({ store: store() }),
  }
}

async function remoteHarness(layout: Layout, reader: ReaderName): Promise<Harness> {
  const remote = await BareGitHubRemote.create()
  cleanup.push(() => remote.dispose())
  await remote.commitFiles(layout, "structured layout probe")
  const cache = join(await scratch("cache"), "cache.git")
  const config = {
    branch: remote.branch,
    owner: remote.owner,
    prefix: PREFIX,
    repo: remote.repo,
    token: "redacted-token",
  } satisfies GitHubConfig
  const attemptedWrites: string[] = []
  const remoteAuthoritative = () =>
    new NativeGitPlaintextStore({
      cacheDir: cache,
      publication: "remoteAuthoritative",
      remote: remote.url,
    })
  const open = async (): Promise<GitDb> => {
    switch (reader) {
      case "githubRest":
        github.remote = remote
        return await GitDb.open({ store: new GitHubPlaintextStore(config) })
      case "browserFetch":
        return await GitDb.open({
          store: new GitHubFetchPlaintextStore(config, {
            fetch: readOnlyFetch(remote, attemptedWrites),
          }),
        })
      case "nativeSync":
        return await GitDb.open({
          store: new NativeGitPlaintextStore({ cacheDir: cache, remote: remote.url }),
        })
      case "nativeRemoteAuthoritative":
        return await GitDb.open({ store: remoteAuthoritative() })
      case "nativeRemoteAuthoritativeInitialize":
        return await GitDb.open({ initialize: "ifMissing", store: remoteAuthoritative() })
      case "nativeLocalFirst":
        return await GitDb.open({
          store: new NativeGitPlaintextStore({
            bootstrap: "remote",
            cacheDir: cache,
            publication: "localFirst",
            remote: remote.url,
          }),
        })
      case "nativeOpenExisting":
        return await GitDb.openExisting({ store: remoteAuthoritative() })
      default:
        throw new Error(`not a remote reader: ${reader}`)
    }
  }
  return {
    // Local-first commits stay in the cache until synchronized, so a local
    // database head whose tree differs from the remote's counts as a write.
    // Other cache bookkeeping refs are not database writes.
    fingerprint: async () =>
      canonicalJson({
        attemptedWrites,
        localDivergence: await localHeadDivergence(cache, await remote.head()),
        remote: await remote.allRefs(),
      }),
    manifest: async () =>
      reader === "nativeLocalFirst"
        ? await localFirstManifest(cache)
        : await remote.fileAt(`${PREFIX}/manifest.json`),
    open,
  }
}

async function probe(reader: ReaderName, layout: Layout): Promise<Outcome> {
  const harness =
    reader === "localPlaintext" || reader === "localEncrypted"
      ? await localHarness(layout, reader === "localEncrypted")
      : await remoteHarness(layout, reader)
  const before = await harness.fingerprint()
  let db: GitDb
  try {
    db = await harness.open()
  } catch (error: unknown) {
    return {
      error: describeError(error),
      open: "refused",
      wrote: (await harness.fingerprint()) !== before,
    }
  }
  const tables = await db.query("SELECT COUNT(*) AS n FROM items").then(
    () => "opened" as const,
    () => "empty" as const,
  )
  const wrote = (await harness.fingerprint()) !== before
  let write: Outcome["write"]
  try {
    await db.execute(
      tables === "opened"
        ? "INSERT INTO items VALUES (7, 'probe')"
        : "CREATE TABLE probe_written (id STRING)",
    )
    write = "accepted"
  } catch {
    write = "refused"
  }
  const manifest = await harness.manifest()
  return {
    markerKept: manifest?.includes("gitdb.structured-journal") === true,
    open: tables,
    write,
    wrote,
  }
}

/** Error class and the start of its message, without temporary paths. */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const name = error.constructor.name === "Error" ? error.name : error.constructor.name
  return name
}

/**
 * A GitHub REST fetch that serves file reads (the browser store's only read
 * request) from a bare remote. Every other request belongs to the store's
 * write path: it is recorded as an attempted write and refused.
 */
function readOnlyFetch(remote: BareGitHubRemote, attemptedWrites: string[]) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    const method = init?.method ?? "GET"
    const contents = /^\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/.exec(url.pathname)
    if (method === "GET" && contents?.[1] !== undefined) {
      const content = await remote.fileAt(decodeURIComponent(contents[1]))
      return content === null
        ? new Response(JSON.stringify({ message: "Not Found" }), { status: 404 })
        : new Response(
            JSON.stringify({
              content: Buffer.from(content).toString("base64"),
              sha: "0".repeat(40),
            }),
            { status: 200 },
          )
    }
    attemptedWrites.push(`${method} ${url.pathname}`)
    return new Response(JSON.stringify({ message: "Forbidden by the probe" }), { status: 403 })
  }
}

async function readTree(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {}
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (!entry.name.endsWith(".lock"))
        files[relative(root, path)] = await readFile(path, "utf8")
    }
  }
  await walk(root)
  return Object.fromEntries(
    Object.entries(files).sort(([left], [right]) => (left < right ? -1 : 1)),
  )
}

async function localHeadDivergence(gitDir: string, remoteHead: string): Promise<readonly string[]> {
  const { runGitAllowFailure } = await import("../src/native-git/git-cli.js")
  const tree = async (rev: string) => {
    const result = await runGitAllowFailure(["--git-dir", gitDir, "rev-parse", `${rev}^{tree}`])
    return result.exitCode === 0 ? result.stdout.toString("utf8").trim() : null
  }
  const remoteTree = await tree(remoteHead)
  const heads = (await gitRefs(gitDir))
    .split("\n")
    .map((line) => line.split(" ")[0] ?? "")
    .filter((ref) => ref.startsWith("refs/gitdb/local/") && ref.includes("/heads"))
  const diverged: string[] = []
  for (const ref of heads) {
    if ((await tree(ref)) !== remoteTree) diverged.push(ref)
  }
  return diverged
}

async function gitRefs(gitDir: string): Promise<string> {
  const { runGitAllowFailure } = await import("../src/native-git/git-cli.js")
  const result = await runGitAllowFailure([
    "--git-dir",
    gitDir,
    "for-each-ref",
    "--format=%(refname) %(objectname)",
  ])
  return result.exitCode === 0 ? result.stdout.toString("utf8") : ""
}

async function localFirstManifest(gitDir: string): Promise<string | null> {
  const { runGitAllowFailure } = await import("../src/native-git/git-cli.js")
  const refs = (await gitRefs(gitDir))
    .split("\n")
    .filter((line) => line.startsWith("refs/gitdb/local/") && line.includes("/heads"))
  for (const line of refs) {
    const [ref] = line.split(" ")
    const shown = await runGitAllowFailure([
      "--git-dir",
      gitDir,
      "show",
      `${ref}:${PREFIX}/manifest.json`,
    ])
    if (shown.exitCode === 0) return shown.stdout.toString("utf8")
  }
  return null
}

/**
 * Observed at 6f33cf2 (Phase 4). Keep in sync with SPEC.md, "Isolation from SQL journal readers".
 * `wrote` for `browserFetch` means the store entered its write path (the probe
 * refused every request other than a file read); for `nativeLocalFirst`, a
 * local commit the remote lacks.
 */
const EXPECTED: Readonly<Record<LayoutName, Readonly<Record<ReaderName, Outcome>>>> = {
  manifestMissing: {
    browserFetch: { error: "GitHubFetchError", open: "refused", wrote: true },
    githubRest: { markerKept: false, open: "empty", write: "accepted", wrote: true },
    localEncrypted: { markerKept: false, open: "empty", write: "accepted", wrote: true },
    localPlaintext: { markerKept: false, open: "empty", write: "accepted", wrote: true },
    nativeLocalFirst: { error: "NativeGitLocalStateCorruptError", open: "refused", wrote: false },
    nativeOpenExisting: { error: "GitDbDatabaseLayoutError", open: "refused", wrote: false },
    nativeRemoteAuthoritative: { error: "GitDbDatabaseLayoutError", open: "refused", wrote: false },
    nativeRemoteAuthoritativeInitialize: {
      error: "GitDbDatabaseLayoutError",
      open: "refused",
      wrote: false,
    },
    nativeSync: { markerKept: false, open: "empty", write: "accepted", wrote: true },
  },
  manifestUnreadable: {
    browserFetch: { error: "SyntaxError", open: "refused", wrote: false },
    githubRest: { error: "SyntaxError", open: "refused", wrote: false },
    localEncrypted: { markerKept: false, open: "empty", write: "accepted", wrote: true },
    localPlaintext: { error: "GitDbStorageError", open: "refused", wrote: false },
    nativeLocalFirst: { error: "NativeGitLocalStateCorruptError", open: "refused", wrote: false },
    nativeOpenExisting: { error: "GitDbDatabaseLayoutError", open: "refused", wrote: false },
    nativeRemoteAuthoritative: { error: "GitDbDatabaseLayoutError", open: "refused", wrote: false },
    nativeRemoteAuthoritativeInitialize: {
      error: "GitDbDatabaseLayoutError",
      open: "refused",
      wrote: false,
    },
    nativeSync: { error: "SyntaxError", open: "refused", wrote: false },
  },
  separatePrefix: {
    browserFetch: { error: "GitHubFetchError", open: "refused", wrote: true },
    githubRest: { markerKept: false, open: "empty", write: "accepted", wrote: true },
    localEncrypted: { markerKept: false, open: "empty", write: "accepted", wrote: true },
    localPlaintext: { markerKept: false, open: "empty", write: "accepted", wrote: true },
    nativeLocalFirst: { markerKept: false, open: "empty", write: "accepted", wrote: true },
    nativeOpenExisting: { error: "GitDbDatabaseNotFoundError", open: "refused", wrote: false },
    nativeRemoteAuthoritative: {
      markerKept: false,
      open: "empty",
      write: "accepted",
      wrote: false,
    },
    nativeRemoteAuthoritativeInitialize: {
      markerKept: false,
      open: "empty",
      write: "accepted",
      wrote: true,
    },
    nativeSync: { markerKept: false, open: "empty", write: "accepted", wrote: true },
  },
  v2Marker: {
    browserFetch: { error: "ZodError", open: "refused", wrote: false },
    githubRest: { markerKept: false, open: "opened", write: "accepted", wrote: false },
    localEncrypted: { markerKept: true, open: "empty", write: "accepted", wrote: true },
    localPlaintext: { markerKept: false, open: "opened", write: "accepted", wrote: false },
    nativeLocalFirst: { markerKept: false, open: "opened", write: "accepted", wrote: false },
    nativeOpenExisting: { markerKept: true, open: "opened", write: "refused", wrote: false },
    nativeRemoteAuthoritative: { markerKept: true, open: "opened", write: "refused", wrote: false },
    nativeRemoteAuthoritativeInitialize: {
      markerKept: true,
      open: "opened",
      write: "refused",
      wrote: false,
    },
    nativeSync: { markerKept: false, open: "opened", write: "accepted", wrote: false },
  },
  v2MarkerNoSnapshot: {
    browserFetch: { error: "ZodError", open: "refused", wrote: false },
    githubRest: { error: "ZodError", open: "refused", wrote: false },
    localEncrypted: { markerKept: true, open: "empty", write: "accepted", wrote: true },
    localPlaintext: { error: "ZodError", open: "refused", wrote: false },
    nativeLocalFirst: { error: "NativeGitLocalStateCorruptError", open: "refused", wrote: false },
    nativeOpenExisting: { error: "GitDbDatabaseLayoutError", open: "refused", wrote: false },
    nativeRemoteAuthoritative: { error: "GitDbDatabaseLayoutError", open: "refused", wrote: false },
    nativeRemoteAuthoritativeInitialize: {
      error: "GitDbDatabaseLayoutError",
      open: "refused",
      wrote: false,
    },
    nativeSync: { error: "ZodError", open: "refused", wrote: false },
  },
  v3: {
    browserFetch: { error: "ZodError", open: "refused", wrote: false },
    githubRest: { error: "ZodError", open: "refused", wrote: false },
    localEncrypted: { markerKept: true, open: "empty", write: "accepted", wrote: true },
    localPlaintext: { error: "GitDbStorageError", open: "refused", wrote: false },
    nativeLocalFirst: { error: "NativeGitLocalStateCorruptError", open: "refused", wrote: false },
    nativeOpenExisting: { error: "GitDbDatabaseLayoutError", open: "refused", wrote: false },
    nativeRemoteAuthoritative: { error: "GitDbDatabaseLayoutError", open: "refused", wrote: false },
    nativeRemoteAuthoritativeInitialize: {
      error: "GitDbDatabaseLayoutError",
      open: "refused",
      wrote: false,
    },
    nativeSync: { error: "ZodError", open: "refused", wrote: false },
  },
}

const READERS = Object.keys(EXPECTED.v3) as ReaderName[]

describe("pre-Phase-5 SQL journal readers on structured layouts (#34)", {
  timeout: 120_000,
}, () => {
  let all: Readonly<Record<LayoutName, Layout>>

  beforeAll(async () => {
    hermeticGitEnvironment()
    all = await layouts()
  })

  afterEach(async () => {
    github.remote = undefined
    await Promise.all(cleanup.splice(0).map((dispose) => dispose()))
  })

  it.each(Object.keys(EXPECTED) as LayoutName[])("layout %s", async (name) => {
    const observed: Partial<Record<ReaderName, Outcome>> = {}
    for (const reader of READERS) {
      observed[reader] = await probe(reader, all[name])
    }
    expect(observed).toEqual(EXPECTED[name])
  })

  it("chosen layout v3: every plaintext SQL journal reader refuses before writing anything", () => {
    // Then: the property the isolation contract relies on, stated directly.
    for (const reader of READERS.filter((reader) => reader !== "localEncrypted")) {
      expect(EXPECTED.v3[reader]).toMatchObject({ open: "refused", wrote: false })
    }
  })
})
