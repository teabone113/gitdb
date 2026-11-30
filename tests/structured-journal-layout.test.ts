import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import {
  GitDb,
  GitDbDatabaseLayoutError,
  GitDbJournalFormatError,
  NativeGitPlaintextStore,
  type NativeGitPublicationMode,
  type SnapshotPolicy,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { replayStoredDatabase } from "./structured-journal-reference.js"
import {
  cleanup,
  PREFIX,
  remoteFiles,
  scratch,
  storedDatabase,
} from "./support/structured-journal.js"

/**
 * Structured layout validation (SPEC.md §10 M1–M5, §17, §18): a structured
 * store refuses, at the shared native structured boundary and in every
 * publication mode, a version 3 manifest beside SQL-journal segments or
 * journal files it does not account for, and a SQL-journal manifest beside
 * structured artifacts, without writing or installing anything. Envelopes
 * retained at or before a checkpoint stay valid.
 */

const NEVER: SnapshotPolicy = { mode: "interval", mutations: 1_000_000_000 }
const MODES = ["sync", "localFirst", "remoteAuthoritative"] as const
const seg = (sequence: number) => sequence.toString().padStart(20, "0")
const SQL_SEGMENT = `log/${seg(1)}.json`
const SQL_ENTRY = JSON.stringify({
  at: "2026-11-30T00:00:00.000Z",
  sequence: 1,
  sql: "CREATE TABLE ghost (id INT)",
})

async function newRemote() {
  const remote = await BareGitHubRemote.create("main")
  cleanup.push(() => remote.dispose())
  return remote
}

function store(
  remote: BareGitHubRemote,
  publication: NativeGitPublicationMode,
  cacheDir: string,
  journal: "sql" | "structured" = "structured",
) {
  return new NativeGitPlaintextStore({
    branch: "main",
    cacheDir,
    journal,
    publication,
    remote: remote.url,
    ...(publication === "localFirst" ? { bootstrap: "remote" as const } : {}),
  })
}

async function open(s: NativeGitPlaintextStore, mode: NativeGitPublicationMode) {
  return await GitDb.open({
    snapshotPolicy: NEVER,
    store: s,
    ...(mode === "remoteAuthoritative" ? { initialize: "ifMissing" as const } : {}),
  })
}

/** Clones the remote, writes `files` (paths relative to the prefix) in one raw Git commit and pushes it. */
async function rawPush(remote: BareGitHubRemote, files: Readonly<Record<string, string>>) {
  const work = join(await scratch("work"), "clone")
  await runGit(["clone", "--quiet", "--branch", "main", remote.url, work])
  for (const [path, content] of Object.entries(files)) {
    const target = join(work, PREFIX, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content)
  }
  await runGit(["-C", work, "add", "-A"])
  await runGit(["-C", work, "commit", "--quiet", "-m", "raw edit"])
  await runGit(["-C", work, "push", "--quiet", "origin", "main"])
  return await remote.head()
}

/**
 * The cache's refs other than `sync`'s fetch mirror of the remote
 * (`…/tracking/…`), which records what was observed, not what was installed.
 */
async function installedRefs(gitDir: string): Promise<readonly string[]> {
  const result = await runGitAllowFailure([
    "--git-dir",
    gitDir,
    "for-each-ref",
    "--format=%(refname) %(objectname)",
  ])
  if (result.exitCode !== 0) return []
  return result.stdout
    .toString("utf8")
    .split("\n")
    .filter((line) => line !== "" && !/\/tracking\//.test(line))
}

/**
 * Opens a structured store on the remote (on a fresh cache unless one is
 * given) and expects a layout refusal, with no remote ref changed and no
 * cache ref installed or moved.
 */
async function expectRefused(
  remote: BareGitHubRemote,
  mode: NativeGitPublicationMode,
  existingCache?: string,
) {
  const refs = await remote.allRefs()
  const cacheDir = existingCache ?? join(await scratch("cache"), "cache.git")
  const installed = await installedRefs(cacheDir)
  const fresh = store(remote, mode, cacheDir)
  const error = await open(fresh, mode).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(GitDbDatabaseLayoutError)
  expect((error as GitDbDatabaseLayoutError).problem).toBe("journalMalformed")
  expect(await remote.allRefs()).toEqual(refs)
  expect(await installedRefs(cacheDir)).toEqual(installed)
  return error as Error
}

describe("structured journal layout validation (#35)", { timeout: 600_000 }, () => {
  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  })

  it.each(
    MODES,
  )("%s: refuses a SQL-journal segment beside an empty version 3 manifest and writes nothing", async (mode) => {
    const remote = await newRemote()
    const cacheDir = join(await scratch("cache"), "cache.git")
    const creator = store(remote, mode, cacheDir)
    await open(creator, mode)
    if (mode === "localFirst") await creator.flush()
    const manifest = (await remoteFiles(remote)).get("manifest.json")
    expect(JSON.parse(manifest as string)).toMatchObject({ sequence: 0, version: 3 })
    await rawPush(remote, { [SQL_SEGMENT]: SQL_ENTRY })
    const error = await expectRefused(remote, mode)
    expect(error.message).toMatch(/SQL-journal segments .*mixed history/)
    const files = await remoteFiles(remote)
    expect(files.has(`log/${seg(1)}.structured.json`)).toBe(false)
    expect(files.get("manifest.json")).toBe(manifest)
  })

  it.each([
    "sync",
    "remoteAuthoritative",
  ] as const)("%s: a refusal on an established cache installs nothing, and the open handle cannot extend the tampered base", async (mode) => {
    const remote = await newRemote()
    const cacheDir = join(await scratch("cache"), "cache.git")
    const db = await open(store(remote, mode, cacheDir), mode)
    const tampered = await rawPush(remote, { [SQL_SEGMENT]: SQL_ENTRY })
    const before = await installedRefs(cacheDir)
    // remote-authoritative confirmed its revision; sync keeps only the fetch mirror.
    if (mode === "remoteAuthoritative") expect(before).not.toEqual([])
    await expectRefused(remote, mode, cacheDir)
    expect(await installedRefs(cacheDir)).toEqual(before)
    await expect(db.execute("CREATE TABLE fresh (id INT)")).rejects.toThrow()
    expect(await remote.head()).toBe(tampered)
    expect((await remoteFiles(remote)).has(`log/${seg(1)}.structured.json`)).toBe(false)
  })

  const ORPHANS: readonly {
    readonly name: string
    readonly files: Readonly<Record<string, string>>
  }[] = [
    { files: { [`log/${seg(1)}.structured.json`]: "{}" }, name: "an unlisted envelope" },
    { files: { "log/checkpoint.structured.json": "{}" }, name: "a checkpoint head" },
    { files: { [`log/checkpoint/${"a".repeat(64)}.json`]: "{}" }, name: "a checkpoint page" },
    { files: { "log/notes.txt": "x" }, name: "an unknown journal file" },
  ]

  it.each(
    MODES.flatMap((mode) => ORPHANS.map((orphan) => [mode, orphan] as const)),
  )("%s: an empty version 3 database holds no journal file (M3): %s", async (mode, orphan) => {
    const remote = await newRemote()
    await open(store(remote, "sync", join(await scratch("cache"), "cache.git")), "sync")
    await rawPush(remote, orphan.files)
    const error = await expectRefused(remote, mode)
    expect(error.message).toMatch(/does not account for/)
  })

  it.each(
    MODES,
  )("%s: refuses a SQL-journal manifest beside structured artifacts (M5) but reports a clean SQL database as sqlJournal", async (mode) => {
    const remote = await newRemote()
    const sql = await GitDb.open({
      store: store(remote, "sync", join(await scratch("cache"), "cache.git"), "sql"),
    })
    await sql.execute("CREATE TABLE t (id INT)")
    const clean = await open(
      store(remote, mode, join(await scratch("cache"), "cache.git")),
      mode,
    ).catch((caught: unknown) => caught)
    expect(clean).toBeInstanceOf(GitDbJournalFormatError)
    expect((clean as GitDbJournalFormatError).reason).toBe("sqlJournal")
    await rawPush(remote, { "log/malformed.structured.json": "{}" })
    const malformed = await expectRefused(remote, mode)
    expect(malformed.message).toContain("log/malformed.structured.json")
    for (const artifact of [
      { [`log/${seg(2)}.structured.json`]: "{}" },
      { [`log/checkpoint/${"b".repeat(64)}.json`]: "{}" },
    ]) {
      await rawPush(remote, artifact)
      const error = await expectRefused(remote, mode)
      expect(error.message).toMatch(/SQL-journal manifest beside structured journal artifacts/)
    }
  })

  it.each(
    MODES,
  )("%s: keeps envelopes retained at or before the checkpoint valid and refuses an orphan after it", async (mode) => {
    const remote = await newRemote()
    const cacheDir = join(await scratch("cache"), "cache.git")
    const s = store(remote, mode, cacheDir)
    const db = await GitDb.open({
      snapshotPolicy: { mode: "interval", mutations: 3 },
      store: s,
      ...(mode === "remoteAuthoritative" ? { initialize: "ifMissing" as const } : {}),
    })
    await db.execute("CREATE TABLE t (id INT PRIMARY KEY)")
    await db.execute("INSERT INTO t VALUES (1)")
    await db.execute("INSERT INTO t VALUES (2)")
    // Sequence 3 wrote a checkpoint; envelopes 1–3 are retained, unlisted.
    await db.execute("INSERT INTO t VALUES (3)")
    await db.execute("INSERT INTO t VALUES (4)")
    if (mode === "localFirst") await s.flush()
    const files = await remoteFiles(remote)
    const manifest = JSON.parse(files.get("manifest.json") as string)
    expect(manifest.journal.checkpoint.sequence).toBe(3)
    expect(manifest.logSegments).toEqual([seg(4), seg(5)])
    for (const sequence of [1, 2, 3]) {
      expect(files.has(`log/${seg(sequence)}.structured.json`)).toBe(true)
    }
    expect(replayStoredDatabase(storedDatabase(files)).digest).toBe(
      await db.getEngine().logicalStateDigest(),
    )
    // A fresh open passes layout validation and stops only at replay (#36).
    const reopened = await open(
      store(remote, mode, join(await scratch("cache"), "cache.git")),
      mode,
    ).catch((caught: unknown) => caught)
    expect(reopened).not.toBeInstanceOf(GitDbDatabaseLayoutError)
    expect(String(reopened)).toMatch(/#36|replay/)
    // An unlisted envelope after the checkpoint is an orphan.
    await rawPush(remote, { [`log/${seg(9)}.structured.json`]: "{}" })
    const error = await expectRefused(remote, mode)
    expect(error.message).toMatch(/does not account for/)
  })
})
