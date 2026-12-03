import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { GitDbStorageError } from "../src/errors.js"
import { GitBlobBatchLimitError, readGitBlobs } from "../src/native-git/git-blob-batch.js"
import { runGit } from "../src/native-git/git-cli.js"
import { hermeticGitEnvironment } from "./native-git-fixtures.js"

const text = (content: Buffer) => content.toString("utf8")

describe("batched Git blob reads", { timeout: 60_000 }, () => {
  const cleanup: string[] = []

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((path) => rm(path, { force: true, recursive: true })))
  })

  async function scratch(label: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), `gitdb-batch-${label}-`))
    cleanup.push(root)
    return root
  }

  async function repository(): Promise<{
    readonly gitDir: string
    write(content: string | Buffer): Promise<string>
  }> {
    const gitDir = join(await scratch("repo"), "objects.git")
    await runGit(["init", "--bare", "--quiet", gitDir])
    return {
      gitDir,
      write: async (content) =>
        (
          await runGit(["--git-dir", gitDir, "hash-object", "-w", "--stdin"], { input: content })
        ).stdout
          .toString("utf8")
          .trim(),
    }
  }

  /** A `git` that logs each invocation, then runs real Git. */
  async function countingGit(): Promise<{ readonly binary: string; calls(): Promise<string[]> }> {
    const root = await scratch("count")
    const log = join(root, "calls.log")
    const execPath = (await runGit(["--exec-path"])).stdout.toString("utf8").trim()
    const binary = join(root, "git")
    await writeFile(binary, `#!/bin/sh\necho "$*" >> '${log}'\nexec '${execPath}/git' "$@"\n`)
    await chmod(binary, 0o755)
    return {
      binary,
      calls: async () =>
        (await readFile(log, "utf8").catch(() => "")).split("\n").filter((line) => line !== ""),
    }
  }

  /**
   * A fake `git` that ignores its input, writes `stdout` (printf format) and
   * then runs `then`. It records its PID so tests can check it was reaped.
   */
  async function fakeGit(
    stdout: string,
    then = "exit 0",
  ): Promise<{
    readonly binary: string
    pid(): Promise<number>
  }> {
    const root = await scratch("fake")
    const binary = join(root, "git")
    const pidFile = join(root, "pid")
    await writeFile(binary, `#!/bin/sh\necho $$ > '${pidFile}'\nprintf '${stdout}'\n${then}\n`)
    await chmod(binary, 0o755)
    return {
      binary,
      pid: async () => Number.parseInt(await readFile(pidFile, "utf8"), 10),
    }
  }

  function isRunning(pid: number): boolean {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  it("returns blobs in request order, including repeated IDs, in one Git process", async () => {
    // Given: blobs whose content is not line-oriented, including an empty blob,
    // binary bytes, embedded newlines and a blob larger than any pipe buffer.
    const repo = await repository()
    const large = Buffer.alloc(3 * 1024 * 1024 + 7, "y")
    large.write("\nmissing 123\nfake header\n", 1000)
    const binary = Buffer.from([0, 10, 10, 255, 0, 13, 10])
    const ids = {
      binary: await repo.write(binary),
      empty: await repo.write(""),
      large: await repo.write(large),
      lines: await repo.write("one\ntwo\n\n"),
    }
    const git = await countingGit()

    // When: they are read with repeats and in a mixed order.
    const order = [ids.lines, ids.large, ids.empty, ids.lines, ids.binary, ids.large, ids.lines]
    const blobs = await readGitBlobs(order, (content) => content, {
      gitBinary: git.binary,
      gitDir: repo.gitDir,
    })

    // Then: every response matches its request byte for byte.
    expect(blobs.map((blob) => blob.length)).toEqual([
      9,
      large.length,
      0,
      9,
      binary.length,
      large.length,
      9,
    ])
    expect(text(blobs[0] as Buffer)).toBe("one\ntwo\n\n")
    expect((blobs[1] as Buffer).equals(large)).toBe(true)
    expect((blobs[4] as Buffer).equals(binary)).toBe(true)
    expect((blobs[5] as Buffer).equals(large)).toBe(true)
    // Then: one cat-file process served the whole request.
    expect(await git.calls()).toEqual([expect.stringMatching(/ cat-file --batch --buffer$/)])
  })

  it("uses one process regardless of request length and passes decode its position", async () => {
    // Given: 20 distinct blobs requested 3,000 times.
    const repo = await repository()
    const distinct = await Promise.all(
      Array.from({ length: 20 }, (_, index) => repo.write(`{"n":${index}}\n`)),
    )
    const order = Array.from({ length: 3_000 }, (_, index) => distinct[(index * 7) % 20] as string)
    const git = await countingGit()

    // When: they are read and decoded.
    const seen: number[] = []
    const values = await readGitBlobs(
      order,
      (content, id, index) => {
        seen.push(index)
        expect(id).toBe(order[index])
        return JSON.parse(text(content)).n as number
      },
      { gitBinary: git.binary, gitDir: repo.gitDir },
    )

    // Then: values follow request order, decode ran once per request in order,
    // and the subprocess count did not grow with the request.
    expect(values).toEqual(order.map((id) => distinct.indexOf(id)))
    expect(seen).toEqual(order.map((_, index) => index))
    expect(await git.calls()).toHaveLength(1)
  })

  it("starts no process for an empty request", async () => {
    const git = await countingGit()
    await expect(
      readGitBlobs([], text, { gitBinary: git.binary, gitDir: "/nonexistent" }),
    ).resolves.toEqual([])
    expect(await git.calls()).toEqual([])
  })

  it("rejects an invalid object ID before starting Git", async () => {
    const git = await countingGit()
    for (const id of ["HEAD", "main:gitdb/v1/manifest.json", "abc123", `${"a".repeat(40)}\n`]) {
      await expect(
        readGitBlobs([id], text, { gitBinary: git.binary, gitDir: "/nonexistent" }),
      ).rejects.toThrow(/invalid Git object ID/)
    }
    expect(await git.calls()).toEqual([])
  })

  it("rejects a missing object and stops decoding at it", async () => {
    // Given: a present blob followed by an absent one and another present one.
    const repo = await repository()
    const present = await repo.write("present\n")
    const absent = "0123456789abcdef0123456789abcdef01234567"
    const decoded: number[] = []

    // When/Then: the read fails at the missing object.
    const error = await readGitBlobs(
      [present, absent, present],
      (content, _id, index) => {
        decoded.push(index)
        return text(content)
      },
      { gitDir: repo.gitDir },
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(GitDbStorageError)
    expect((error as Error).message).toBe(`Git object ${absent} is missing`)
    expect(decoded).toEqual([0])
  })

  it("rejects an object that is not a blob", async () => {
    const repo = await repository()
    const blob = await repo.write("x")
    const tree = (
      await runGit(["--git-dir", repo.gitDir, "mktree"], { input: `100644 blob ${blob}\tx\n` })
    ).stdout
      .toString("utf8")
      .trim()
    await expect(readGitBlobs([blob, tree], text, { gitDir: repo.gitDir })).rejects.toThrow(
      `Git object ${tree} is a tree, not a blob`,
    )
  })

  it("surfaces a decode error and still reaps Git", async () => {
    const repo = await repository()
    const ids = await Promise.all(["{}", "not json", "{}"].map((content) => repo.write(content)))
    const decoded: number[] = []
    await expect(
      readGitBlobs(
        ids,
        (content, _id, index) => {
          decoded.push(index)
          return JSON.parse(text(content)) as unknown
        },
        { gitDir: repo.gitDir },
      ),
    ).rejects.toThrow(SyntaxError)
    expect(decoded).toEqual([0, 1])
  })

  it("reports a missing Git binary", async () => {
    await expect(
      readGitBlobs(["a".repeat(40)], text, {
        gitBinary: "gitdb-no-such-git-binary",
        gitDir: "/nonexistent",
      }),
    ).rejects.toThrow(/could not run git: .*ENOENT/)
  })

  const A = "a".repeat(40)
  const B = "b".repeat(40)

  it.each([
    {
      expected: /truncated after 0 of 2 objects/,
      name: "a body shorter than its declared size",
      stdout: `${A} blob 10\\nabc`,
    },
    {
      expected: /truncated after 1 of 2 objects/,
      name: "fewer responses than requests",
      stdout: `${A} blob 3\\nabc\\n`,
    },
    {
      expected: /truncated after 0 of 2 objects/,
      name: "a header cut off before its newline",
      stdout: `${A} blob`,
    },
    {
      expected: /not LF-terminated/,
      name: "a body longer than its declared size",
      stdout: `${A} blob 2\\nabc\\n`,
    },
    {
      expected: /malformed header for a+: "garbage"/,
      name: "an unparseable header",
      stdout: "garbage\\n",
    },
    {
      expected: new RegExp(`malformed header for ${A}: "${B} blob 1"`),
      name: "a response for a different object",
      stdout: `${B} blob 1\\nx\\n`,
    },
    {
      expected: /oversized header/,
      name: "an endless header line",
      stdout: "x".repeat(300),
    },
    {
      expected: /more objects than requested/,
      name: "more responses than requests",
      stdout: `${A} blob 1\\nx\\n${B} blob 1\\ny\\n${A} blob 1\\nz\\n`,
    },
  ])("rejects $name", async ({ expected, stdout }) => {
    const git = await fakeGit(stdout)
    await expect(
      readGitBlobs([A, B], text, { gitBinary: git.binary, gitDir: "/unused" }),
    ).rejects.toThrow(expected)
  })

  it("reports Git's exit code and stderr when it exits early", async () => {
    // Given: Git answers one of two requests, then fails without reading the rest.
    const git = await fakeGit(`${A} blob 1\\nx\\n`, "echo 'fatal: cache corrupted' >&2\nexit 128")

    // When/Then: the failure carries Git's verdict rather than a pipe error.
    await expect(
      readGitBlobs([A, B], text, { gitBinary: git.binary, gitDir: "/unused" }),
    ).rejects.toThrow("git cat-file --batch failed with exit code 128: fatal: cache corrupted")
  })

  it("reports a Git process killed by a signal", async () => {
    const git = await fakeGit("", "kill -9 $$")
    await expect(
      readGitBlobs([A], text, { gitBinary: git.binary, gitDir: "/unused" }),
    ).rejects.toThrow("git cat-file --batch failed with signal SIGKILL")
  })

  it("kills a Git process that keeps running after malformed output", async () => {
    // Given: Git emits a bad header and then hangs with its pipes open.
    const git = await fakeGit("garbage\\n", "exec sleep 30")

    // When: the read fails on the malformed header.
    const started = Date.now()
    await expect(
      readGitBlobs([A], text, { gitBinary: git.binary, gitDir: "/unused" }),
    ).rejects.toThrow(/malformed header/)

    // Then: the rejection waited for the process to be killed, not for it to finish.
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(isRunning(await git.pid())).toBe(false)
  })

  it.each([
    { name: "beyond the safe integer range", size: "99999999999999999999" },
    { name: "safe but unallocatable", size: String(Number.MAX_SAFE_INTEGER) },
  ])("rejects a declared size $name and reaps Git", async ({ size }) => {
    // Given: Git declares an impossible blob size, sends a few body bytes and
    // then hangs with its pipes open.
    const git = await fakeGit(`${A} blob ${size}\\nabc`, "exec sleep 30")
    const uncaught: unknown[] = []
    const onUncaught = (error: unknown): void => {
      uncaught.push(error)
    }
    process.on("uncaughtException", onUncaught)

    // When: the read parses the header.
    const started = Date.now()
    let error: unknown
    try {
      error = await readGitBlobs([A], text, { gitBinary: git.binary, gitDir: "/unused" }).catch(
        (caught: unknown) => caught,
      )
    } finally {
      process.off("uncaughtException", onUncaught)
    }

    // Then: it rejects through the ordinary storage-error path, nothing escapes
    // the stdout callback, and the hung process was killed before settling.
    expect(error).toBeInstanceOf(GitDbStorageError)
    expect((error as Error).message).toMatch(
      new RegExp(`(declared size ${size} for ${A}|could not buffer)`),
    )
    expect(uncaught).toEqual([])
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(isRunning(await git.pid())).toBe(false)
  })

  it("kills Git after a decode error while it is still streaming", async () => {
    // Given: Git answers the first request and then hangs instead of answering the rest.
    const git = await fakeGit(`${A} blob 1\\nx\\n`, "exec sleep 30")

    // When: decoding the first answer fails.
    await expect(
      readGitBlobs(
        [A, B],
        () => {
          throw new GitDbStorageError("bad segment")
        },
        { gitBinary: git.binary, gitDir: "/unused" },
      ),
    ).rejects.toThrow("bad segment")

    // Then: the hung process was reaped before the promise settled.
    expect(isRunning(await git.pid())).toBe(false)
  })

  describe("bounded mode (#41)", () => {
    it("reads a request whose declared sizes sum to exactly the budget, counting repeats", async () => {
      const repo = await repository()
      const five = await repo.write("five\n")
      const three = await repo.write("ab\n")

      await expect(
        readGitBlobs([five, three, five], text, { gitDir: repo.gitDir, maxTotalBytes: 13 }),
      ).resolves.toEqual(["five\n", "ab\n", "five\n"])
      const error = await readGitBlobs([five, three, five], text, {
        gitDir: repo.gitDir,
        maxTotalBytes: 12,
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GitBlobBatchLimitError)
    })

    it("refuses the object that would exceed the budget before decoding it", async () => {
      // Given: a small blob, then one larger than what is left of the budget.
      const repo = await repository()
      const small = await repo.write("small\n")
      const large = await repo.write("x".repeat(4096))
      const decoded: number[] = []

      // When: the batch is read with a 1 KiB budget.
      const error = await readGitBlobs(
        [small, large, small],
        (content, _id, index) => {
          decoded.push(index)
          return text(content)
        },
        { gitDir: repo.gitDir, maxTotalBytes: 1024 },
      ).catch((caught: unknown) => caught)

      // Then: a limit error (a storage error) naming the object; only the first was decoded.
      expect(error).toBeInstanceOf(GitBlobBatchLimitError)
      expect(error).toBeInstanceOf(GitDbStorageError)
      expect((error as Error).message).toBe(
        `git cat-file --batch objects exceed the read budget of 1024 bytes at ${large} (object 2 of 3)`,
      )
      expect(decoded).toEqual([0])
    })

    it("reports a missing object before the budget it would not reach", async () => {
      const repo = await repository()
      const absent = "0123456789abcdef0123456789abcdef01234567"
      await expect(
        readGitBlobs([absent], text, { gitDir: repo.gitDir, maxTotalBytes: 0 }),
      ).rejects.toThrow(`Git object ${absent} is missing`)
    })

    it("refuses a huge declared size without allocating it and reaps Git", async () => {
      // Given: Git declares a 2 GiB blob (allocatable on this platform) and hangs.
      const git = await fakeGit(`${A} blob 2147483648\nabc`, "exec sleep 30")
      const allocated: number[] = []
      const allocUnsafe = Buffer.allocUnsafe
      Buffer.allocUnsafe = ((size: number) => {
        allocated.push(size)
        return allocUnsafe(size)
      }) as typeof Buffer.allocUnsafe

      // When: the bounded read parses the header.
      const started = Date.now()
      let error: unknown
      try {
        error = await readGitBlobs([A], text, {
          gitBinary: git.binary,
          gitDir: "/unused",
          maxTotalBytes: 1024 * 1024,
        }).catch((caught: unknown) => caught)
      } finally {
        Buffer.allocUnsafe = allocUnsafe
      }

      // Then: refused before any body buffer, and the hung process was killed.
      expect(error).toBeInstanceOf(GitBlobBatchLimitError)
      expect(allocated.filter((size) => size >= 1024 * 1024)).toEqual([])
      expect(Date.now() - started).toBeLessThan(10_000)
      expect(isRunning(await git.pid())).toBe(false)
    })
  })
})
