import { readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { GitDbStorageError } from "../src/errors.js"
import { GitDb, NativeGitLocalStateCorruptError } from "../src/index.js"
import { GitBlobBatchLimitError } from "../src/native-git/git-blob-batch.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { readCommitRef } from "../src/native-git/native-git-publication.js"
import { type BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { gitControl } from "./support/git-control.js"
import { PublicationModeLab } from "./support/publication-modes.js"

/**
 * Native Git process overhead (#41). Ordinary operations through the public
 * entry points (`GitDb.open`, `transaction`, `query`) on real temporary bare
 * remotes, with every Git process logged by a `gitBinary` wrapper (which also
 * checks that the override reaches every Git process, including batched
 * reads). The bounds are the process counts this issue reached; they guard
 * against regressions, not exact counts. Failure paths are checked to report
 * exactly what an unbatched read reports.
 */

const OPTIONS_WITH_VALUE = new Set(["--git-dir", "-C", "-c", "--work-tree"])

function subcommand(line: string): string {
  const args = line.split(" ")
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string
    if (OPTIONS_WITH_VALUE.has(arg)) {
      index += 1
      continue
    }
    if (!arg.startsWith("-")) return arg
  }
  return "(none)"
}

function tally(calls: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const call of calls) {
    const command = subcommand(call)
    counts[command] = (counts[command] ?? 0) + 1
  }
  return counts
}

const appendTransaction =
  (id: string) =>
  async (tx: {
    execute(sql: string): Promise<{ readonly rows: readonly Record<string, unknown>[] }>
  }) => {
    const head = (await tx.execute("SELECT id, seq FROM logs ORDER BY seq DESC LIMIT 1")).rows
    const seq = Number(head[0]?.["seq"] ?? 0) + 1
    await tx.execute(`INSERT INTO logs VALUES ('${id}', ${seq}, 'entry ${id}')`)
  }

describe("native Git process overhead (#41)", { timeout: 120_000 }, () => {
  const lab = new PublicationModeLab(() => undefined)

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    await lab.dispose()
  })

  /** A remote-authoritative database of `rows` log entries, seeded through its own cache. */
  async function seeded(journal: "sql" | "structured", rows: number) {
    const remote = await lab.remote()
    const seed = await GitDb.open({
      initialize: "ifMissing",
      store: lab.native({
        cacheDir: await lab.cacheDir(),
        journal,
        publication: "remoteAuthoritative",
        remote: remote.url,
      }),
    })
    await seed.execute("CREATE TABLE logs (id STRING, seq NUMBER, body STRING)")
    await seed.transaction(async (tx) => {
      for (let index = 1; index <= rows; index += 1) {
        await tx.execute(`INSERT INTO logs VALUES ('s${index}', ${index}, 'seed ${index}')`)
      }
    })
    return remote
  }

  async function writer(remote: BareGitHubRemote, journal: "sql" | "structured") {
    const control = await gitControl(await lab.scratch("git"))
    const cache = await lab.cacheDir()
    const store = () =>
      lab.native({
        cacheDir: cache,
        gitBinary: control.binary,
        journal,
        publication: "remoteAuthoritative",
        remote: remote.url,
      })
    return { cache, control, store }
  }

  it.each([
    "sql",
    "structured",
  ] as const)("publishes an uncontended head lookup and append (%s journal) with one push, no fetch and batched reads", async (journal) => {
    // Given: a database of 100 entries and a validated remote-authoritative handle.
    const remote = await seeded(journal, 100)
    const { control, store } = await writer(remote, journal)
    const db = await GitDb.open({ store: store() })
    // The handle's first write prunes stale staging refs once; later writes do not.
    await db.transaction(appendTransaction("w1"))

    // When: the next head lookup and append run in one transaction.
    const before = (await control.calls()).length
    await db.transaction(appendTransaction("w2"))
    const calls = (await control.calls()).slice(before)
    const counts = tally(calls)

    // Then: one push, no fetch, and the local work stays within the reduced budget.
    expect(counts["push"]).toBe(1)
    expect(counts["fetch"] ?? 0).toBe(0)
    expect(calls.length).toBeLessThanOrEqual(31)
    // Every object read is a batched read through the configured binary.
    expect(calls.filter((call) => / cat-file blob /.test(` ${call} `))).toEqual([])
    expect(counts["cat-file"]).toBeLessThanOrEqual(2)
    // An existing ref is read with one process, never two `rev-parse` calls.
    expect(counts["rev-parse"] ?? 0).toBe(0)

    // Then: a cold reopen sees both appends after the seed, in order.
    const reopened = await GitDb.open({
      store: lab.native({
        cacheDir: await lab.cacheDir(),
        journal,
        publication: "remoteAuthoritative",
        remote: remote.url,
      }),
    })
    await expect(
      reopened.query("SELECT id, seq FROM logs WHERE seq > 100 ORDER BY seq"),
    ).resolves.toEqual([
      { id: "w1", seq: 101 },
      { id: "w2", seq: 102 },
    ])
  })

  it("opens from the cache with no network process and batched snapshot reads", async () => {
    // Given: a cache that confirmed a database of 100 entries.
    const remote = await seeded("sql", 100)
    const { control, store } = await writer(remote, "sql")
    await GitDb.open({ store: store() })

    // When: it is reopened from the cache only.
    const before = (await control.calls()).length
    const db = await GitDb.open({ freshness: "cached", store: store() })
    const calls = (await control.calls()).slice(before)

    // Then: no network process; the manifest and snapshot metadata are one batch.
    expect(await db.query("SELECT COUNT(*) AS n FROM logs")).toEqual([{ n: 100 }])
    expect(
      calls.filter((call) => /^(?:.* )?(?:fetch|push|ls-remote|clone)(?: |$)/.test(call)),
    ).toEqual([])
    expect(tally(calls)["cat-file"]).toBeLessThanOrEqual(2)
    expect(calls.length).toBeLessThanOrEqual(8)
  })

  it("reports a snapshot object missing from the cache exactly as an unbatched read does", async () => {
    // Given: a confirmed cache whose snapshot schema blob is then lost.
    const remote = await seeded("sql", 3)
    const { cache, store } = await writer(remote, "sql")
    await GitDb.open({ store: store() })
    const confirmed = (
      await runGit([
        "--git-dir",
        cache,
        "for-each-ref",
        "--format=%(objectname)",
        "refs/gitdb/revisions/",
      ])
    ).stdout
      .toString("utf8")
      .trim()
      .split("\n")
      .find((line) => line !== "") as string
    const blob = (
      await runGit(["--git-dir", cache, "rev-parse", `${confirmed}:gitdb/v1/logs/schema.json`])
    ).stdout
      .toString("utf8")
      .trim()
    await removeObject(cache, blob)

    // When: it is reopened from the cache only.
    const error = await GitDb.open({ freshness: "cached", store: store() }).catch(
      (caught: unknown) => caught,
    )

    // Then: the per-file read's error, naming the lost object (not a batch error).
    expect(error).toBeInstanceOf(GitDbStorageError)
    expect(String(error)).toMatch(
      /^GitDbStorageError: git --git-dir failed with exit code 128: fatal: /,
    )
    expect(String(error)).toContain(blob)
    expect(String(error)).not.toMatch(/cat-file --batch/)
  })

  it.each([
    "sql",
    "structured",
  ] as const)("publishes a write larger than the read-back budget (%s journal) through per-file reads", async (journal) => {
    // Given: a validated handle on a small database.
    const remote = await seeded(journal, 3)
    const { cache, control, store } = await writer(remote, journal)
    const db = await GitDb.open({ store: store() })
    await db.transaction(appendTransaction("w1"))

    // When: one transaction writes about 1.5 MiB (each row 32 KiB), more than
    // the 1 MiB a candidate's read-back may keep or compare in one batch.
    const body = "y".repeat(32 * 1024)
    const before = (await control.calls()).length
    await db.transaction(async (tx) => {
      for (let index = 1; index <= 48; index += 1) {
        await tx.execute(`INSERT INTO logs VALUES ('big${index}', ${100 + index}, '${body}')`)
      }
    })
    const calls = (await control.calls()).slice(before)

    // Then: still one push and no fetch. The read-back batch was refused on
    // actual sizes and its files read one by one; the structured comparison
    // reads in groups of at most 1 MiB expected bytes, its 1.5 MiB journal
    // envelope alone (grouping is covered by structured-candidate-read.test.ts).
    expect(tally(calls)["push"]).toBe(1)
    expect(tally(calls)["fetch"] ?? 0).toBe(0)
    if (journal === "sql") {
      // The candidate's manifest, the first file of its read-back batch, is
      // read on its own: the batch (manifest, SQL segments, metadata) was
      // refused on actual sizes, not kept unbounded.
      const manifest = (
        await runGit([
          "--git-dir",
          cache,
          "rev-parse",
          `${await confirmed(cache)}:gitdb/v1/manifest.json`,
        ])
      ).stdout
        .toString("utf8")
        .trim()
      expect(calls.filter((call) => call.endsWith(` cat-file blob ${manifest}`))).toHaveLength(1)
    }

    // Then: a cold reopen sees every row, byte for byte.
    const reopened = await GitDb.open({
      store: lab.native({
        cacheDir: await lab.cacheDir(),
        journal,
        publication: "remoteAuthoritative",
        remote: remote.url,
      }),
    })
    const rows = await reopened.query("SELECT id, body FROM logs WHERE seq > 100 ORDER BY seq")
    expect(rows).toHaveLength(48)
    expect(rows.every((row) => row["body"] === body)).toBe(true)
  })

  it("refuses a structured batched read above its byte fence and reads it unfenced", async () => {
    // Given: a pinned structured revision of a database with 20 entries.
    const remote = await seeded("structured", 20)
    const { store } = await writer(remote, "structured")
    const pinned = await store().pinRevision({ freshness: "validate" })
    try {
      const view = pinned.structured
      const manifest = JSON.parse(view?.manifest as string) as { logSegments?: string[] }
      const paths = [
        "log/checkpoint.structured.json",
        ...(manifest.logSegments ?? []).map((segment) => `log/${segment}.structured.json`),
        "absent/file.json",
      ]
      const unfenced = (await view?.readFiles?.(paths)) as readonly (string | null)[]
      const stored = unfenced
        .filter((content): content is string => content !== null)
        .reduce((sum, content) => sum + Buffer.byteLength(content, "utf8"), 0)
      expect(unfenced.at(-1)).toBeNull()

      // When/Then: a fence one byte short is refused; the exact total is read.
      await expect(view?.readFiles?.(paths, { maxBytes: stored - 1 })).rejects.toBeInstanceOf(
        GitBlobBatchLimitError,
      )
      await expect(view?.readFiles?.(paths, { maxBytes: stored })).resolves.toEqual(unfenced)
    } finally {
      await pinned.release()
    }
  })

  describe("reading a commit ref", () => {
    async function repository() {
      const gitDir = join(await lab.scratch("refs"), "cache.git")
      await runGit(["init", "--bare", "--quiet", gitDir])
      const git = (args: readonly string[], input?: string) =>
        runGit(["--git-dir", gitDir, ...args], input === undefined ? {} : { input })
      const tree = (await git(["mktree"], "")).stdout.toString("utf8").trim()
      const commit = (await git(["commit-tree", tree, "-m", "x"])).stdout.toString("utf8").trim()
      const calls: string[] = []
      const runner = async (args: readonly string[]) => {
        calls.push(subcommand(args.join(" ")))
        return await runGitAllowFailure(["--git-dir", gitDir, ...args])
      }
      return { calls, commit, git, gitDir, runner }
    }

    it("reads an absent ref and a commit ref with one Git process each", async () => {
      const { calls, commit, git, runner } = await repository()
      await git(["update-ref", "refs/gitdb/ok", commit])

      await expect(readCommitRef(runner, "refs/gitdb/absent")).resolves.toBeNull()
      expect(calls).toEqual(["for-each-ref"])
      await expect(readCommitRef(runner, "refs/gitdb/ok")).resolves.toBe(commit)
      expect(calls).toEqual(["for-each-ref", "for-each-ref"])
      // A ref below an absent ref's name is not that ref.
      await git(["update-ref", "refs/gitdb/parent/child", commit])
      await expect(readCommitRef(runner, "refs/gitdb/parent")).resolves.toBeNull()
    })

    it.each([
      {
        message: /^native Git ref refs\/gitdb\/bad is broken: .*ignoring broken ref/,
        name: "an unparsable ref",
        value: async () => "garbage\n",
      },
      {
        message: new RegExp(
          `^native Git ref refs/gitdb/bad points at ${"1".repeat(40)}, which is not a commit present in the cache`,
        ),
        name: "a ref to a missing object",
        value: async () => `${"1".repeat(40)}\n`,
      },
      {
        message:
          /^native Git ref refs\/gitdb\/bad points at [0-9a-f]{40}, which is not a commit present in the cache/,
        name: "a ref to a blob",
        value: async (
          git: (args: readonly string[], input?: string) => Promise<{ stdout: Buffer }>,
        ) =>
          `${(await git(["hash-object", "-w", "--stdin"], "blob\n")).stdout.toString("utf8").trim()}\n`,
      },
      {
        message:
          /^native Git ref refs\/gitdb\/bad points at [0-9a-f]{40}, which is not a commit present in the cache/,
        name: "a ref to an annotated tag",
        value: async (
          git: (args: readonly string[], input?: string) => Promise<{ stdout: Buffer }>,
          commit: string,
        ) =>
          `${(
            await git(
              ["mktag"],
              `object ${commit}\ntype commit\ntag t\ntagger GitDB <gitdb@localhost> 0 +0000\n\nm\n`,
            )
          ).stdout
            .toString("utf8")
            .trim()}\n`,
      },
    ])("reports $name as corrupt local state, as the strict read does", async ({
      message,
      value,
    }) => {
      const { commit, git, gitDir, runner } = await repository()
      // A loose ref file written as found on disk (its directory exists).
      await runGit(["--git-dir", gitDir, "update-ref", "refs/gitdb/placeholder", commit])
      await writeFile(join(gitDir, "refs", "gitdb", "bad"), await value(git, commit))

      const error = await readCommitRef(runner, "refs/gitdb/bad").catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(NativeGitLocalStateCorruptError)
      expect((error as Error).message).toMatch(message)
    })
  })
})

/** Removes one loose object, or fails if it is packed (the fixture keeps it loose). */
async function removeObject(gitDir: string, oid: string): Promise<void> {
  const directory = join(gitDir, "objects", oid.slice(0, 2))
  const entries = await readdir(directory)
  if (!entries.includes(oid.slice(2))) {
    throw new Error(`object ${oid} is not loose in ${gitDir}`)
  }
  await rm(join(directory, oid.slice(2)))
}

/** The confirmed revision of the only database in native cache `gitDir`. */
async function confirmed(gitDir: string): Promise<string> {
  return (
    await runGit([
      "--git-dir",
      gitDir,
      "for-each-ref",
      "--format=%(objectname)",
      "refs/gitdb/revisions/",
    ])
  ).stdout
    .toString("utf8")
    .trim()
    .split("\n")
    .find((line) => line !== "") as string
}
