import { existsSync } from "node:fs"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import { ConfigError } from "../src/errors.js"
import {
  cleanNativeGitCache,
  defineTable,
  discoverNativeGitRefs,
  GitDb,
  GitDbBatchOpenRetryError,
  GitDbRevisionCacheMissError,
  GitDbRevisionHistoryError,
  type NativeGitBatchOpenEntry,
  type NativeGitBatchOpenInput,
  NativeGitModeConflictError,
  NativeGitPlaintextStore,
  openNativeGitDatabases,
  validateRefPrefix,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { groupBlockRef } from "../src/native-git/native-git-group-journal.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { disconnect, gitControl, supportProcess } from "./support/git-control.js"

/**
 * Prefix discovery and batched selective open of many ref-backed databases
 * through one shared bare cache (#28).
 */

const Task = defineTable({
  columns: { id: "STRING", owner: "STRING", status: "STRING" },
  name: "tasks",
  primaryKey: "id",
  row: z.object({ id: z.string(), owner: z.string(), status: z.string() }),
})
const ROWS = "SELECT * FROM tasks ORDER BY id"
const PREFIX = "refs/gitdb-data/runs/"

const cleanup: (() => Promise<void>)[] = []

beforeAll(() => {
  hermeticGitEnvironment()
})

afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose()
})

async function scratch(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `gitdb-multi-ref-${label}-`))
  cleanup.push(() => rm(root, { force: true, recursive: true }))
  return root
}

async function cacheDir(): Promise<string> {
  return join(await scratch("cache"), "cache.git")
}

async function remoteFixture(): Promise<BareGitHubRemote> {
  const remote = await BareGitHubRemote.create("main")
  cleanup.push(() => remote.dispose())
  return remote
}

async function remoteGit(remote: BareGitHubRemote, args: readonly string[], input?: string) {
  return (
    await runGit(["--git-dir", remote.gitDir, ...args], input === undefined ? {} : { input })
  ).stdout
    .toString("utf8")
    .trim()
}

async function cacheRefs(cache: string, namespace = "refs/"): Promise<readonly string[]> {
  const listed = await runGit([
    "--git-dir",
    cache,
    "for-each-ref",
    "--format=%(refname)",
    namespace,
  ])
  return listed.stdout
    .toString("utf8")
    .split("\n")
    .filter((line) => line !== "")
}

async function hasObject(cache: string, oid: string): Promise<boolean> {
  return (await runGitAllowFailure(["--git-dir", cache, "cat-file", "-e", oid])).exitCode === 0
}

/**
 * Seeds one GitDB database per ref, each with the `tasks` table and one row
 * naming its own ref, written by GitDB itself in `sync` mode. A template
 * database (the table only) is written once and every ref starts from it.
 */
async function seedDatabases(remote: BareGitHubRemote, refs: readonly string[]): Promise<void> {
  const templateRef = "refs/gitdb-seed/template"
  const seedCache = await cacheDir()
  if ((await remote.refAt(templateRef)) === null) {
    await remoteGit(remote, ["update-ref", templateRef, await remote.head()])
    await GitDb.open({
      store: new NativeGitPlaintextStore({
        cacheDir: seedCache,
        ref: templateRef,
        remote: remote.url,
      }),
      syncSchema: true,
      tables: [Task],
    })
  }
  const template = (await remote.refAt(templateRef)) as string
  await remoteGit(
    remote,
    ["update-ref", "--stdin"],
    refs.map((ref) => `create ${ref} ${template}\n`).join(""),
  )
  const queue = [...refs]
  const worker = async () => {
    for (let ref = queue.shift(); ref !== undefined; ref = queue.shift()) {
      const db = await GitDb.open({
        store: new NativeGitPlaintextStore({ cacheDir: seedCache, ref, remote: remote.url }),
      })
      await db.table(Task).insert({ id: ref, owner: "seed", status: "open" })
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()])
}

function opened(entry: NativeGitBatchOpenEntry | undefined) {
  if (entry?.status !== "opened") {
    throw new Error(
      `expected an opened entry, got ${entry?.status}: ${entry?.status === "failed" ? entry.error.message : ""}`,
    )
  }
  return entry
}

async function singleOpenRows(remote: BareGitHubRemote, ref: string) {
  const db = await GitDb.open({
    store: new NativeGitPlaintextStore({
      cacheDir: await cacheDir(),
      publication: "remoteAuthoritative",
      ref,
      remote: remote.url,
    }),
  })
  return { revision: db.getRevision()?.revision, rows: await db.query(ROWS) }
}

describe("prefix discovery", { timeout: 300_000 }, () => {
  it("validates discovery prefixes", () => {
    expect(validateRefPrefix("refs/gitdb-data/runs/")).toBe("refs/gitdb-data/runs/")
    expect(validateRefPrefix("refs/heads/db/")).toBe("refs/heads/db/")
    for (const prefix of [
      "refs/gitdb-data/runs",
      "gitdb-data/",
      "refs/",
      "refs/tags/",
      "refs/gitdb/",
      "refs/pull/",
      "refs/x*/",
      "refs/x//",
      "refs/-x/",
    ]) {
      expect(() => validateRefPrefix(prefix), prefix).toThrow(ConfigError)
    }
  })

  it.each([
    100, 1000, 10_000,
  ])("lists %i refs by exact prefix with one listing and no fetch", async (population) => {
    const remote = await remoteFixture()
    const head = await remote.head()
    const names = Array.from(
      { length: population },
      (_, i) => `${PREFIX}${String(i).padStart(5, "0")}`,
    )
    const nested = [`${PREFIX}nested/a`, `${PREFIX}nested/a-b/c`]
    const unrelated = [
      "refs/gitdb-data/runs-other/x",
      "refs/gitdb-data/run",
      "refs/gitdb-data/other/1",
      // A tail match of the ls-remote pattern outside the prefix.
      `refs/decoy/${PREFIX}decoy`,
      "refs/heads/runs/x",
    ]
    // Under the prefix, but not addressable database refs.
    const invalid = [`${PREFIX}HEAD`, `${PREFIX}x/FETCH_HEAD`]
    await remoteGit(
      remote,
      ["update-ref", "--stdin"],
      [...names, ...nested, ...unrelated, ...invalid]
        .map((ref) => `create ${ref} ${head}\n`)
        .join(""),
    )
    await remoteGit(remote, ["pack-refs", "--all"])
    const control = await gitControl(await scratch("git"))
    const discovery = await discoverNativeGitRefs({
      gitBinary: control.binary,
      prefix: PREFIX,
      remote: remote.url,
    })
    expect(discovery.refs.map((entry) => entry.ref)).toEqual([...names, ...nested].sort())
    expect(discovery.refs.every((entry) => entry.advertised === head)).toBe(true)
    expect(discovery.ignored.map((entry) => entry.ref)).toEqual(invalid.sort())
    expect(discovery.outsidePrefix).toBe(1)
    expect(discovery.listings).toBe(1)
    expect(await control.networkCalls()).toHaveLength(1)
    expect((await control.networkCalls())[0]).toContain("ls-remote")
  })

  it("reflects deleted and moved refs and never writes", async () => {
    const remote = await remoteFixture()
    const head = await remote.head()
    const moved = await remote.commitFiles({ "other.txt": "moved\n" }, "moved")
    await remoteGit(
      remote,
      ["update-ref", "--stdin"],
      ["a", "b", "c"].map((name) => `create ${PREFIX}${name} ${head}\n`).join(""),
    )
    const before = await discoverNativeGitRefs({ prefix: PREFIX, remote: remote.url })
    expect(before.refs.map((entry) => entry.ref)).toEqual([
      `${PREFIX}a`,
      `${PREFIX}b`,
      `${PREFIX}c`,
    ])
    await remoteGit(remote, ["update-ref", "-d", `${PREFIX}b`])
    await remoteGit(remote, ["update-ref", `${PREFIX}c`, moved])
    const refsBefore = await remote.allRefs()
    const cache = await cacheDir()
    await runGit(["init", "--bare", "--quiet", cache])
    const after = await discoverNativeGitRefs({
      cacheDir: cache,
      prefix: PREFIX,
      remote: remote.url,
    })
    expect(after.refs).toEqual([
      { advertised: head, ref: `${PREFIX}a` },
      { advertised: moved, ref: `${PREFIX}c` },
    ])
    expect(await remote.allRefs()).toEqual(refsBefore)
    expect(await cacheRefs(cache)).toEqual([])
    await expect(
      discoverNativeGitRefs({ prefix: PREFIX, remote: join(remote.root, "absent.git") }),
    ).rejects.toThrow(/listing failed/)
  })
})

describe("batched selective open", { timeout: 300_000 }, () => {
  const REFS = [
    `${PREFIX}r00`,
    `${PREFIX}r01`,
    `${PREFIX}r02`,
    `${PREFIX}nested/r03`,
    `${PREFIX}nested/deep/r04`,
    "refs/heads/db/r05",
    `${PREFIX}r06`,
    `${PREFIX}r07`,
  ]

  async function seeded(refs: readonly string[] = REFS): Promise<BareGitHubRemote> {
    const remote = await remoteFixture()
    await seedDatabases(remote, refs)
    return remote
  }

  async function batch(
    remote: BareGitHubRemote,
    cache: string,
    extra: Partial<NativeGitBatchOpenInput> & Pick<NativeGitBatchOpenInput, "refs">,
  ) {
    return await openNativeGitDatabases({ cacheDir: cache, remote: remote.url, ...extra })
  }

  it("refuses ambiguous or out-of-range requests before any work", async () => {
    const remote = await remoteFixture()
    const cache = await cacheDir()
    await expect(batch(remote, cache, { refs: ["refs/x/a", "refs/x/a"] })).rejects.toThrow(
      ConfigError,
    )
    await expect(batch(remote, cache, { batchSize: 0, refs: ["refs/x/a"] })).rejects.toThrow(
      ConfigError,
    )
    await expect(batch(remote, cache, { batchSize: 1001, refs: ["refs/x/a"] })).rejects.toThrow(
      ConfigError,
    )
    await expect(batch(remote, cache, { concurrency: 65, refs: ["refs/x/a"] })).rejects.toThrow(
      ConfigError,
    )
    await expect(
      batch(remote, cache, { freshness: "cached", publication: "sync", refs: ["refs/x/a"] }),
    ).rejects.toThrow(ConfigError)
    await expect(
      batch(remote, cache, {
        freshness: "validate",
        publication: "localFirst",
        refs: ["refs/x/a"],
      }),
    ).rejects.toThrow(ConfigError)
    const control = await gitControl(await scratch("git"))
    const result = await batch(remote, cache, {
      gitBinary: control.binary,
      refs: ["refs/tags/v1", "main", "refs/gitdb/local/x"],
    })
    expect(
      result.entries.map((entry) => [entry.status, entry.status === "failed" && entry.stage]),
    ).toEqual([
      ["failed", "config"],
      ["failed", "config"],
      ["failed", "config"],
    ])
    expect(await control.networkCalls()).toEqual([])
    expect(result.remoteOperations).toEqual([])
  })

  it("fetches only the selected refs, one fetch per bounded batch, with single-open parity", async () => {
    const remote = await seeded()
    const selected = [REFS[0], REFS[3], REFS[4], REFS[5], REFS[7]] as string[]
    const unselected = REFS.filter((ref) => !selected.includes(ref))
    const cache = await cacheDir()
    const control = await gitControl(await scratch("git"))
    const result = await batch(remote, cache, {
      batchSize: 2,
      concurrency: 3,
      gitBinary: control.binary,
      refs: selected,
      transferDiagnostics: true,
    })
    const network = await control.networkCalls()
    expect(network).toHaveLength(3)
    expect(network.every((call) => call.includes(" fetch "))).toBe(true)
    expect(
      result.remoteOperations.map((operation) => [operation.operation, operation.refs]),
    ).toEqual([
      ["fetch", 2],
      ["fetch", 2],
      ["fetch", 1],
    ])
    expect(
      result.remoteOperations.every((operation) => (operation.receivedPackBytes ?? 0) > 0),
    ).toBe(true)
    for (const [index, ref] of selected.entries()) {
      const entry = opened(result.entries[index])
      expect(entry.ref).toBe(ref)
      expect(entry.batch).toBe(Math.floor(index / 2))
      const single = await singleOpenRows(remote, ref)
      expect(entry.revision).toBe(await remote.refAt(ref))
      expect(entry.revision).toBe(single.revision)
      expect(await entry.db.query(ROWS)).toEqual(single.rows)
      expect(await entry.db.query(ROWS)).toEqual([{ id: ref, owner: "seed", status: "open" }])
      expect(await entry.store.readPendingPublication()).toBeNull()
    }
    // Unselected histories are not hydrated: their own commits are absent.
    for (const ref of unselected) {
      expect(await hasObject(cache, (await remote.refAt(ref)) as string), ref).toBe(false)
    }
    // Every private fetch ref is gone; each database keeps its own confirmed revision.
    expect(await cacheRefs(cache, "refs/gitdb/revisions/")).toHaveLength(selected.length)
    expect((await cacheRefs(cache)).filter((ref) => ref.includes("/fetch/"))).toEqual([])

    // Warm: the same batch again transfers nothing new and still runs one fetch per batch.
    const warmControl = await gitControl(await scratch("git-warm"))
    const warm = await batch(remote, cache, {
      batchSize: 100,
      gitBinary: warmControl.binary,
      refs: selected,
      transferDiagnostics: true,
    })
    expect(await warmControl.networkCalls()).toHaveLength(1)
    expect(warm.remoteOperations[0]?.receivedObjects ?? 0).toBe(0)
    expect(warm.entries.every((entry) => entry.status === "opened")).toBe(true)

    // Cached: no network at all, the same revisions and rows.
    const cachedControl = await gitControl(await scratch("git-cached"))
    const cached = await batch(remote, cache, {
      freshness: "cached",
      gitBinary: cachedControl.binary,
      refs: [...selected, unselected[0] as string],
    })
    expect(await cachedControl.networkCalls()).toEqual([])
    expect(cached.remoteOperations).toEqual([])
    for (const [index, ref] of selected.entries()) {
      const entry = opened(cached.entries[index])
      expect(entry.revision).toBe(await remote.refAt(ref))
      expect(await entry.db.query(ROWS)).toEqual([{ id: ref, owner: "seed", status: "open" }])
    }
    const miss = cached.entries[selected.length]
    expect(miss?.status === "failed" && miss.error).toBeInstanceOf(GitDbRevisionCacheMissError)
  })

  it("reports missing, deleted, moved and rewritten refs per ref with a bounded number of remote operations", async () => {
    const remote = await seeded(REFS.slice(0, 5))
    const [kept, deleted, advanced, rewritten, nested] = REFS.slice(0, 5) as string[]
    const absent = `${PREFIX}never`
    const cache = await cacheDir()
    const first = await batch(remote, cache, {
      refs: [kept, deleted, advanced, rewritten, nested] as string[],
    })
    expect(first.entries.every((entry) => entry.status === "opened")).toBe(true)
    const confirmedBefore = Object.fromEntries(
      await Promise.all(
        (await cacheRefs(cache, "refs/gitdb/revisions/")).map(async (ref) => [
          ref,
          (await runGit(["--git-dir", cache, "rev-parse", ref])).stdout.toString("utf8").trim(),
        ]),
      ),
    )
    // Move the remote: delete one, advance one through GitDB, rewrite one to unrelated history.
    await remoteGit(remote, ["update-ref", "-d", deleted as string])
    const writer = await GitDb.open({
      store: new NativeGitPlaintextStore({
        cacheDir: await cacheDir(),
        publication: "remoteAuthoritative",
        ref: advanced as string,
        remote: remote.url,
      }),
    })
    await writer.table(Task).insert({ id: "later", owner: "w", status: "open" })
    await remoteGit(remote, ["update-ref", rewritten as string, await remote.head()])

    const control = await gitControl(await scratch("git"))
    const result = await batch(remote, cache, {
      gitBinary: control.binary,
      refs: [kept, deleted, absent, advanced, rewritten, nested] as string[],
    })
    // One failed fetch, one listing of exactly the requested refs, one fetch of those present.
    expect(
      result.remoteOperations.map((operation) => [
        operation.operation,
        operation.outcome,
        operation.refs,
      ]),
    ).toEqual([
      ["fetch", "missingRefs", 6],
      ["listing", "ok", 6],
      ["fetch", "ok", 4],
    ])
    expect(await control.networkCalls()).toHaveLength(3)
    const [keptEntry, deletedEntry, absentEntry, advancedEntry, rewrittenEntry, nestedEntry] =
      result.entries
    expect(opened(keptEntry).revision).toBe(await remote.refAt(kept as string))
    expect(opened(nestedEntry).revision).toBe(await remote.refAt(nested as string))
    expect(absentEntry).toMatchObject({ reason: "absent", ref: absent, status: "missing" })
    expect(deletedEntry).toMatchObject({ stage: "open", status: "failed" })
    expect(deletedEntry?.status === "failed" && deletedEntry.error).toBeInstanceOf(
      GitDbRevisionHistoryError,
    )
    expect(rewrittenEntry).toMatchObject({ stage: "open", status: "failed" })
    expect(
      rewrittenEntry?.status === "failed" &&
        (rewrittenEntry.error as GitDbRevisionHistoryError).kind,
    ).toBe("rewritten")
    const advancedOpen = opened(advancedEntry)
    expect(advancedOpen.revision).toBe(await remote.refAt(advanced as string))
    expect((await advancedOpen.db.query(ROWS)).map((row) => row["id"])).toEqual(["later", advanced])
    // The deleted and rewritten databases keep their previously confirmed revisions.
    for (const ref of [deleted, rewritten] as string[]) {
      const store = new NativeGitPlaintextStore({
        cacheDir: cache,
        publication: "remoteAuthoritative",
        ref,
        remote: remote.url,
      })
      const confirmed = (
        await runGit(["--git-dir", cache, "rev-parse", store.confirmedRevisionRef])
      ).stdout
        .toString("utf8")
        .trim()
      expect(confirmed).toBe(confirmedBefore[store.confirmedRevisionRef])
      const cachedDb = await GitDb.open({ freshness: "cached", store })
      expect((await cachedDb.query(ROWS)).map((row) => row["id"])).toEqual([ref])
    }
    expect((await cacheRefs(cache)).filter((ref) => ref.includes("/fetch/"))).toEqual([])
  })

  it("fails every ref of a batch whose fetch fails, with one attempt and nothing changed", async () => {
    const remote = await seeded(REFS.slice(0, 3))
    const cache = await cacheDir()
    await batch(remote, cache, { refs: REFS.slice(0, 2) })
    const before = await cacheRefs(cache)
    const control = await gitControl(await scratch("git"), {
      down: {
        pattern: "*' fetch '*",
        script: 'echo "fatal: unable to access remote" >&2; exit 128',
      },
    })
    await control.arm("down")
    const result = await batch(remote, cache, { gitBinary: control.binary, refs: REFS.slice(0, 3) })
    expect(await control.networkCalls()).toHaveLength(1)
    expect(result.entries.map((entry) => entry.status === "failed" && entry.stage)).toEqual([
      "fetch",
      "fetch",
      "fetch",
    ])
    expect(await cacheRefs(cache)).toEqual(before)
  })

  it("keeps pending publications and unpublished local-first work intact", async () => {
    const remote = await seeded(REFS.slice(0, 3))
    const [plain, pendingRef, localRef] = REFS.slice(0, 3) as [string, string, string]
    const cache = await cacheDir()
    // A pending remote-authoritative attempt on one database: the push never answers.
    const pushDown = join(await scratch("push-down"), "git")
    const real = `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
    await writeFile(
      pushDown,
      [
        "#!/bin/sh",
        'case " $* " in',
        `  *" push "*) echo "fatal: the remote end hung up unexpectedly" >&2; exit 128 ;;`,
        "esac",
        `exec '${real}' "$@"`,
        "",
      ].join("\n"),
    )
    await chmod(pushDown, 0o755)
    const pendingDb = await GitDb.open({
      store: new NativeGitPlaintextStore({
        cacheDir: cache,
        gitBinary: pushDown,
        publication: "remoteAuthoritative",
        ref: pendingRef,
        remote: remote.url,
      }),
    })
    await expect(
      pendingDb.table(Task).insert({ id: "p", owner: "p", status: "open" }),
    ).rejects.toThrow()
    const pendingStore = new NativeGitPlaintextStore({
      cacheDir: cache,
      publication: "remoteAuthoritative",
      ref: pendingRef,
      remote: remote.url,
    })
    const pending = await pendingStore.readPendingPublication()
    expect(pending).not.toBeNull()
    // Unpublished local-first work on another database of the same cache.
    const localDb = await GitDb.open({
      store: new NativeGitPlaintextStore({
        bootstrap: "remote",
        cacheDir: cache,
        publication: "localFirst",
        ref: localRef,
        remote: remote.url,
      }),
    })
    await localDb.table(Task).insert({ id: "local", owner: "l", status: "open" })
    const localStore = new NativeGitPlaintextStore({
      cacheDir: cache,
      publication: "localFirst",
      ref: localRef,
      remote: remote.url,
    })
    const localTip = (await localStore.readRevisions()).local

    const control = await gitControl(await scratch("git"))
    const result = await batch(remote, cache, {
      gitBinary: control.binary,
      refs: [plain, pendingRef, localRef],
    })
    // Only the plain database is fetched: the pending one serves its confirmed view offline.
    expect(result.remoteOperations.map((operation) => operation.refs)).toEqual([1])
    expect(opened(result.entries[0]).pendingPublication).toBe(false)
    const pendingEntry = opened(result.entries[1])
    expect(pendingEntry.pendingPublication).toBe(true)
    expect((await pendingEntry.db.query(ROWS)).map((row) => row["id"])).toEqual([pendingRef])
    expect(result.entries[2]).toMatchObject({ stage: "prepare", status: "failed" })
    expect(result.entries[2]?.status === "failed" && result.entries[2].error).toBeInstanceOf(
      NativeGitModeConflictError,
    )
    expect(await pendingStore.readPendingPublication()).toEqual(pending)
    expect((await localStore.readRevisions()).local).toBe(localTip)

    // Local-first batch: opens the unpublished local state with no network operation.
    const localControl = await gitControl(await scratch("git-local"))
    const local = await batch(remote, cache, {
      gitBinary: localControl.binary,
      publication: "localFirst",
      refs: [localRef, plain],
    })
    expect(await localControl.networkCalls()).toEqual([])
    const localEntry = opened(local.entries[0])
    expect(localEntry.revision).toBe(localTip)
    expect((await localEntry.db.query(ROWS)).map((row) => row["id"])).toEqual(["local", localRef])
    expect(local.entries[1]).toMatchObject({ stage: "open", status: "failed" })

    // The pending attempt still resolves through its own store afterwards.
    const resolution = await pendingStore.resolvePendingPublication()
    expect(resolution.status).not.toBe("none")
  })

  it("verifies history against the confirmed revision read before the batch fetch", async () => {
    // Another handle confirms a newer revision between the batch fetch and the pin.
    const remote = await seeded(REFS.slice(0, 2))
    const [ref, other] = REFS.slice(0, 2) as [string, string]
    const cache = await cacheDir()
    await batch(remote, cache, { refs: [ref, other] })
    const older = (await remote.refAt(ref)) as string
    const writer = await GitDb.open({
      store: new NativeGitPlaintextStore({
        cacheDir: await cacheDir(),
        publication: "remoteAuthoritative",
        ref,
        remote: remote.url,
      }),
    })
    await writer.table(Task).insert({ id: "newer", owner: "w", status: "open" })
    const newer = (await remote.refAt(ref)) as string
    await runGit(["--git-dir", cache, "fetch", "--quiet", remote.url, `+${ref}:refs/test/hold`])
    // The remote observed by the batch is still the older revision.
    await remoteGit(remote, ["update-ref", ref, older])
    const confirmedRef = new NativeGitPlaintextStore({
      cacheDir: cache,
      publication: "remoteAuthoritative",
      ref,
      remote: remote.url,
    }).confirmedRevisionRef
    const control = await gitControl(await scratch("git"), {
      confirm: {
        after: true,
        pattern: "*' fetch '*",
        script: `git --git-dir '${cache}' update-ref '${confirmedRef}' '${newer}'`,
      },
    })
    await control.arm("confirm")
    const result = await batch(remote, cache, { gitBinary: control.binary, refs: [ref, other] })
    const entry = opened(result.entries[0])
    // The handle serves what its fetch observed; the newer confirmed revision is kept.
    expect(entry.revision).toBe(older)
    expect(
      (await runGit(["--git-dir", cache, "rev-parse", confirmedRef])).stdout
        .toString("utf8")
        .trim(),
    ).toBe(newer)
    opened(result.entries[1])
  })

  it("refuses a ref that does not point directly to a commit, and only that ref", async () => {
    const remote = await seeded(REFS.slice(0, 1))
    const tagged = `${PREFIX}tagged`
    const tag = await remoteGit(
      remote,
      ["mktag"],
      `object ${await remote.refAt(REFS[0] as string)}\ntype commit\ntag t\ntagger T <t@t.invalid> 0 +0000\n\nt\n`,
    )
    await remoteGit(remote, ["update-ref", tagged, tag])
    for (const publication of ["remoteAuthoritative", "sync"] as const) {
      const cache = await cacheDir()
      const result = await batch(remote, cache, { publication, refs: [REFS[0] as string, tagged] })
      opened(result.entries[0])
      expect(result.entries[1], publication).toMatchObject({ stage: "open", status: "failed" })
      expect(result.entries[1]?.status === "failed" && result.entries[1].error.message).toMatch(
        /does not point directly to a commit/,
      )
      expect((await cacheRefs(cache)).filter((name) => name.includes("/fetch/"))).toEqual([])
    }
  })

  it("reports an absent ref as missing in sync publication too", async () => {
    const remote = await seeded(REFS.slice(0, 1))
    const cache = await cacheDir()
    const result = await batch(remote, cache, {
      publication: "sync",
      refs: [REFS[0] as string, `${PREFIX}never`],
    })
    opened(result.entries[0])
    expect(result.entries[1]).toMatchObject({ reason: "absent", status: "missing" })
    expect(await remote.refAt(`${PREFIX}never`)).toBeNull()
    // A present ref without a database, and an empty database, are never written to.
    const bare = `${PREFIX}bare`
    await remoteGit(remote, ["update-ref", bare, await remote.head()])
    const empty = `${PREFIX}empty`
    await GitDb.open({
      initialize: "ifMissing",
      store: new NativeGitPlaintextStore({
        cacheDir: await cacheDir(),
        publication: "remoteAuthoritative",
        ref: empty,
        remote: remote.url,
      }),
    })
    const before = await remote.allRefs()
    for (const publication of ["sync", "remoteAuthoritative"] as const) {
      const again = await batch(remote, await cacheDir(), { publication, refs: [bare, empty] })
      if (publication === "sync") {
        expect(again.entries[0]).toMatchObject({ reason: "uninitialized", status: "missing" })
        expect(again.entries[1]).toMatchObject({ stage: "open", status: "failed" })
      } else {
        expect(opened(again.entries[0]).revision).toBe(before[bare])
        expect(opened(again.entries[1]).revision).toBe(before[empty])
      }
    }
    expect(await remote.allRefs()).toEqual(before)
  })

  it("supports sync publication and writes to separate refs through one cache", async () => {
    const remote = await seeded(REFS.slice(0, 4))
    const cache = await cacheDir()
    const control = await gitControl(await scratch("git"))
    const before = await remote.allRefs()
    const result = await batch(remote, cache, {
      gitBinary: control.binary,
      publication: "sync",
      refs: REFS.slice(0, 4),
    })
    expect(await control.networkCalls()).toHaveLength(1)
    for (const [index, ref] of REFS.slice(0, 4).entries()) {
      const entry = opened(result.entries[index])
      expect(entry.revision).toBe(before[ref])
      expect((await entry.db.query(ROWS)).map((row) => row["id"])).toEqual([ref])
    }
    expect((await cacheRefs(cache)).filter((ref) => ref.includes("/fetch/"))).toEqual([])
    // Writes through two handles of the batch reach exactly their own refs.
    await opened(result.entries[0]).db.table(Task).insert({ id: "w0", owner: "w", status: "open" })
    await opened(result.entries[2]).db.table(Task).insert({ id: "w2", owner: "w", status: "open" })
    const after = await remote.allRefs()
    for (const [ref, oid] of Object.entries(before)) {
      if (ref === REFS[0] || ref === REFS[2]) {
        expect(after[ref], ref).not.toBe(oid)
      } else {
        expect(after[ref], ref).toBe(oid)
      }
    }
    expect((await singleOpenRows(remote, REFS[2] as string)).rows.map((row) => row["id"])).toEqual([
      REFS[2],
      "w2",
    ])
  })

  it("shares objects across independent processes, concurrent fetches, writes and maintenance", async () => {
    const remote = await seeded(REFS)
    const cache = await cacheDir()
    const control = await gitControl(await scratch("git"))
    const go = join(await scratch("go"), "go")
    // Overlapping selections, each process writing to its own database.
    const selections = [
      { refs: REFS.slice(0, 5), write: REFS[0] as string },
      { refs: REFS.slice(2, 8), write: REFS[7] as string },
      { refs: [REFS[1], REFS[3], REFS[5]] as string[], write: REFS[5] as string },
    ]
    const workers = selections.map((selection, index) =>
      supportProcess("batch-open-worker.ts", [
        cache,
        remote.url,
        control.binary,
        `w${index}`,
        selection.refs.join(","),
        selection.write,
        go,
      ]),
    )
    const opens = await Promise.all(
      workers.map(async (worker) => await worker.waitFor(/^\{.*"event":"opened".*$/m)),
    )
    for (const [index, match] of opens.entries()) {
      const event = JSON.parse(match[0]) as {
        entries: { ref: string; status: string }[]
        fetches: number
      }
      expect(event.entries.map((entry) => entry.status)).toEqual(
        selections[index]?.refs.map(() => "opened"),
      )
      expect(event.fetches).toBe(Math.ceil((selections[index]?.refs.length ?? 0) / 4))
    }
    // Maintenance runs while the processes write.
    const before = await remote.allRefs()
    const maintenance = cleanNativeGitCache({ cacheDir: cache })
    await writeFile(go, "")
    await maintenance
    await Promise.all(workers.map(async (worker) => await worker.exited))
    for (const [index, worker] of workers.entries()) {
      if (/"event":"wrote"/.test(worker.stdout())) continue
      // Known Git race, not specific to batched opens: `git gc` prunes empty
      // loose-object directories while another process creates an object in
      // one ("unable to create temporary file"). The write fails before
      // anything is recorded or published; the database is unchanged and
      // the write succeeds once maintenance is over.
      expect(worker.stdout(), worker.stderr()).toMatch(/unable to create temporary file/)
      const ref = selections[index]?.write as string
      expect(await remote.refAt(ref)).toBe(before[ref])
      const store = new NativeGitPlaintextStore({
        cacheDir: cache,
        publication: "remoteAuthoritative",
        ref,
        remote: remote.url,
      })
      expect(await store.readPendingPublication()).toBeNull()
      const retry = await GitDb.open({ store })
      await retry.execute(
        `INSERT INTO tasks (id, owner, status) VALUES ('w-w${index}', 'w${index}', 'done')`,
      )
    }
    await cleanNativeGitCache({ cacheDir: cache })
    expect((await cacheRefs(cache)).filter((ref) => ref.includes("/fetch/"))).toEqual([])
    // Every database opens from the cache alone afterwards, including the writes.
    const cachedControl = await gitControl(await scratch("git-cached"))
    const cached = await batch(remote, cache, {
      freshness: "cached",
      gitBinary: cachedControl.binary,
      refs: REFS,
    })
    expect(await cachedControl.networkCalls()).toEqual([])
    for (const [index, ref] of REFS.entries()) {
      const entry = opened(cached.entries[index])
      const writtenBy = selections.findIndex((selection) => selection.write === ref)
      const ids = (await entry.db.query(ROWS)).map((row) => row["id"])
      expect(ids, ref).toEqual(writtenBy === -1 ? [ref] : [ref, `w-w${writtenBy}`].sort())
      expect(entry.revision).toBe(await remote.refAt(ref))
    }
  })
})

describe("batched open read-only and race boundaries", { timeout: 300_000 }, () => {
  const [A, B] = [`${PREFIX}race/a`, `${PREFIX}race/b`]
  const settle = async (ms = 250) => await new Promise((resolve) => setTimeout(resolve, ms))

  /** A Git wrapper whose pushes never reach the remote, so a write leaves a pending attempt. */
  async function pushDownBinary(): Promise<string> {
    const binary = join(await scratch("push-down"), "git")
    const real = `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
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

  /** A remote with databases at A and B, confirmed in `cache` by one batched open. */
  async function confirmed() {
    const remote = await remoteFixture()
    await seedDatabases(remote, [A, B])
    const cache = await cacheDir()
    const first = await openNativeGitDatabases({
      cacheDir: cache,
      refs: [A, B],
      remote: remote.url,
    })
    expect(first.entries.map((entry) => entry.status)).toEqual(["opened", "opened"])
    const store = new NativeGitPlaintextStore({
      cacheDir: cache,
      publication: "remoteAuthoritative",
      ref: A,
      remote: remote.url,
    })
    return { cache, remote, store }
  }

  /** Opens A with a push-down binary; its next write leaves a pending attempt. */
  async function pendingWriter(remote: BareGitHubRemote, cache: string) {
    return await GitDb.open({
      store: new NativeGitPlaintextStore({
        cacheDir: cache,
        gitBinary: await pushDownBinary(),
        publication: "remoteAuthoritative",
        ref: A,
        remote: remote.url,
      }),
    })
  }

  /** A wrapper whose `fetch` waits at a gate until released. */
  async function gatedControl() {
    const root = await scratch("gate")
    const entered = join(root, "entered")
    const release = join(root, "release")
    const control = await gitControl(root, {
      gate: {
        pattern: "*' fetch '*",
        script: `touch '${entered}'; while [ ! -e '${release}' ]; do sleep 0.02; done`,
      },
    })
    await control.arm("gate")
    return {
      control,
      entered: async () => {
        for (const deadline = Date.now() + 60_000; Date.now() < deadline; await settle(20)) {
          if (existsSync(entered)) return
        }
        throw new Error("the gated fetch never started")
      },
      release: async () => await writeFile(release, ""),
    }
  }

  it("retries a transient group block directory race in a fresh shared cache", async () => {
    const remote = await remoteFixture()
    await seedDatabases(remote, [A, B])
    const cache = await cacheDir()
    const root = await scratch("group-block-race")
    const injected = join(root, "injected")
    const block = groupBlockRef(A)
    const real = `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
    const control = await gitControl(root, {
      race: {
        pattern: "*' update-ref --stdin '*",
        script: [
          "commands=$(cat)",
          `case "$commands" in *'verify ${block} '*)`,
          `if [ ! -e '${injected}' ]; then`,
          `  touch '${injected}'`,
          `  echo "fatal: cannot lock ref '${block}': unable to create directory for ${cache}/${block}" >&2`,
          "  exit 128",
          "fi ;; esac",
          `printf '%s\\n' "$commands" | '${real}' "$@"`,
          "exit $?",
        ].join("\n"),
      },
    })
    const before = await remote.allRefs()
    await control.arm("race")
    const opened = await openNativeGitDatabases({
      cacheDir: cache,
      gitBinary: control.binary,
      refs: [A, B],
      remote: remote.url,
    })
    expect(existsSync(injected)).toBe(true)
    expect(opened.entries.map((entry) => entry.status)).toEqual(["opened", "opened"])
    expect(opened.entries.map((entry) => entry.status === "opened" && entry.revision)).toEqual([
      before[A],
      before[B],
    ])
    expect(opened.remoteOperations.map((operation) => operation.operation)).toEqual(["fetch"])
    expect(await control.pushes()).toEqual([])
    expect(await remote.allRefs()).toEqual(before)
  })

  it("refuses automatic synchronization before any effect and never pushes pending local-first work", async () => {
    const remote = await remoteFixture()
    const cache = await cacheDir()
    const ref = `${PREFIX}offline`
    // A manual local-first database created offline, with an unpublished CREATE and INSERT.
    const reconnect = await disconnect(remote)
    const local = await GitDb.open({
      store: new NativeGitPlaintextStore({
        bootstrap: "initialize",
        cacheDir: cache,
        publication: "localFirst",
        ref,
        remote: remote.url,
      }),
      syncSchema: true,
      tables: [Task],
    })
    await local.table(Task).insert({ id: "offline", owner: "l", status: "open" })
    await reconnect()
    const probe = new NativeGitPlaintextStore({
      cacheDir: cache,
      publication: "localFirst",
      ref,
      remote: remote.url,
    })
    const revisions = await probe.readRevisions()
    expect(revisions.local).not.toBeNull()
    const remoteRefs = await remote.allRefs()

    const control = await gitControl(await scratch("git"))
    for (const publication of ["localFirst", "remoteAuthoritative", "sync"] as const) {
      await expect(
        openNativeGitDatabases({
          cacheDir: cache,
          gitBinary: control.binary,
          publication,
          ...(publication === "localFirst" ? {} : { freshness: "validate" }),
          refs: [ref],
          remote: remote.url,
          synchronization: { delayMs: 0, mode: "automatic" },
        }),
        publication,
      ).rejects.toThrow(ConfigError)
    }
    await settle()
    expect(await control.calls()).toEqual([])

    // A manual batch opens the pending local view and never arms publication.
    const manual = await openNativeGitDatabases({
      cacheDir: cache,
      gitBinary: control.binary,
      publication: "localFirst",
      refs: [ref],
      remote: remote.url,
      synchronization: { mode: "manual" },
    })
    const entry = opened(manual.entries[0])
    expect(entry.revision).toBe(revisions.local)
    expect((await entry.db.query(ROWS)).map((row) => row["id"])).toEqual(["offline"])
    await settle()
    expect(await control.networkCalls()).toEqual([])
    expect(await control.pushes()).toEqual([])
    expect(manual.remoteOperations).toEqual([])
    expect(await remote.allRefs()).toEqual(remoteRefs)
    expect(await remote.refAt(ref)).toBeNull()
    await expect(probe.readRevisions()).resolves.toEqual(revisions)
  })

  it("reports a pending view on cached opens with no network operation", async () => {
    const { cache, remote, store } = await confirmed()
    const before = await remote.refAt(A)
    const writer = await pendingWriter(remote, cache)
    await expect(
      writer.table(Task).insert({ id: "p", owner: "p", status: "open" }),
    ).rejects.toThrow()
    const pending = await store.readPendingPublication()
    expect(pending).not.toBeNull()
    const control = await gitControl(await scratch("git"))
    const result = await openNativeGitDatabases({
      cacheDir: cache,
      freshness: "cached",
      gitBinary: control.binary,
      refs: [A, B],
      remote: remote.url,
    })
    expect(await control.networkCalls()).toEqual([])
    expect(result.remoteOperations).toEqual([])
    const [a, b] = [opened(result.entries[0]), opened(result.entries[1])]
    expect([a.pendingPublication, b.pendingPublication]).toEqual([true, false])
    expect(a.revision).toBe(before)
    expect((await a.db.query(ROWS)).map((row) => row["id"])).toEqual([A])
    expect(await store.readPendingPublication()).toEqual(pending)
    expect(await remote.refAt(A)).toBe(before)
  })

  it("reports the pending view a pin installed when an attempt starts during the batch fetch", async () => {
    const { cache, remote, store } = await confirmed()
    const before = await remote.refAt(A)
    const writer = await pendingWriter(remote, cache)
    const gate = await gatedControl()
    const running = openNativeGitDatabases({
      cacheDir: cache,
      gitBinary: gate.control.binary,
      refs: [A, B],
      remote: remote.url,
    })
    await gate.entered()
    await expect(
      writer.table(Task).insert({ id: "p", owner: "p", status: "open" }),
    ).rejects.toThrow()
    const pending = await store.readPendingPublication()
    expect(pending).not.toBeNull()
    await gate.release()
    const result = await running
    // One batch fetch of both refs, and no further network operation.
    expect(await gate.control.networkCalls()).toHaveLength(1)
    expect(result.remoteOperations.map((operation) => operation.refs)).toEqual([2])
    const [a, b] = [opened(result.entries[0]), opened(result.entries[1])]
    expect([a.pendingPublication, b.pendingPublication]).toEqual([true, false])
    expect(a.revision).toBe(before)
    expect((await a.db.query(ROWS)).map((row) => row["id"])).toEqual([A])
    expect(await store.readPendingPublication()).toEqual(pending)
    expect(await remote.refAt(A)).toBe(before)
    expect((await cacheRefs(cache)).filter((ref) => ref.includes("/fetch/"))).toEqual([])
  })

  it("fails a ref whose pending attempt settles between phases instead of fetching it alone", async () => {
    const { cache, remote, store } = await confirmed()
    const writer = await pendingWriter(remote, cache)
    await expect(
      writer.table(Task).insert({ id: "p", owner: "p", status: "open" }),
    ).rejects.toThrow()
    expect(await store.readPendingPublication()).not.toBeNull()
    const gate = await gatedControl()
    const running = openNativeGitDatabases({
      cacheDir: cache,
      gitBinary: gate.control.binary,
      refs: [A, B],
      remote: remote.url,
    })
    // A is not fetched (pending at its pre-network check); B's fetch waits at the gate.
    await gate.entered()
    // Settled by pushing the recorded candidate once more.
    expect((await store.resolvePendingPublication({ retry: true })).status).toBe("committed")
    expect(await store.readPendingPublication()).toBeNull()
    const settled = await remote.refAt(A)
    const refsBefore = await cacheRefs(cache)
    await gate.release()
    const result = await running
    expect(await gate.control.networkCalls()).toHaveLength(1)
    expect(result.remoteOperations.map((operation) => operation.refs)).toEqual([1])
    expect(result.entries[0]).toMatchObject({ stage: "open", status: "failed" })
    expect(result.entries[0]?.status === "failed" && result.entries[0].error).toBeInstanceOf(
      GitDbBatchOpenRetryError,
    )
    expect(opened(result.entries[1]).pendingPublication).toBe(false)
    expect(await cacheRefs(cache)).toEqual(refsBefore)
    // An explicit retry opens it normally.
    await gate.control.disarm("gate")
    const retry = await openNativeGitDatabases({
      cacheDir: cache,
      gitBinary: gate.control.binary,
      refs: [A],
      remote: remote.url,
    })
    expect(opened(retry.entries[0])).toMatchObject({ pendingPublication: false, revision: settled })
  })

  it("reports undefined, sparse and non-string refs as config failures without opening the default branch", async () => {
    const { cache, remote } = await confirmed()
    const control = await gitControl(await scratch("git"))
    const sparse = new Array<string>(4)
    sparse[1] = A
    sparse[3] = 7 as unknown as string
    const result = await openNativeGitDatabases({
      cacheDir: cache,
      gitBinary: control.binary,
      refs: sparse,
      remote: remote.url,
    })
    expect(
      result.entries.map((entry) => [entry.status, entry.status === "failed" && entry.stage]),
    ).toEqual([
      ["failed", "config"],
      ["opened", false],
      ["failed", "config"],
      ["failed", "config"],
    ])
    expect(result.remoteOperations.map((operation) => operation.refs)).toEqual([1])
    for (const refs of [
      [undefined],
      [null],
      [""],
      [{}],
      [Object.create(null)],
    ] as unknown as string[][]) {
      const none = await gitControl(await scratch("git-none"))
      const invalid = await openNativeGitDatabases({
        cacheDir: cache,
        gitBinary: none.binary,
        refs,
        remote: remote.url,
      })
      expect(invalid.entries).toMatchObject([{ stage: "config", status: "failed" }])
      expect(await none.networkCalls()).toEqual([])
    }
  })

  it("discovers through a relative local path with and without a cache", async () => {
    const remote = await remoteFixture()
    const head = await remote.head()
    await remoteGit(remote, ["update-ref", `${PREFIX}rel`, head])
    // A copy below the working directory, so the relative path resolves only from there.
    const local = await mkdtemp(join(process.cwd(), ".gitdb-test-relative-"))
    cleanup.push(() => rm(local, { force: true, recursive: true }))
    await runGit(["clone", "--bare", "--quiet", "--mirror", remote.gitDir, join(local, "r.git")])
    const path = join(relative(process.cwd(), local), "r.git")
    expect(isAbsolute(path) || path.startsWith("..")).toBe(false)
    const cache = await cacheDir()
    await runGit(["init", "--bare", "--quiet", cache])
    for (const input of [{}, { cacheDir: cache }]) {
      const discovery = await discoverNativeGitRefs({ ...input, prefix: PREFIX, remote: path })
      expect(discovery.refs).toEqual([{ advertised: head, ref: `${PREFIX}rel` }])
    }
  })
})
