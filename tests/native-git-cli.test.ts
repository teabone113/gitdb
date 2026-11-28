import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { GitDbStorageError } from "../src/errors.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"

// Large enough to overflow any OS pipe buffer, so a write is still pending when
// Git exits without reading stdin and the next write fails with EPIPE.
const OVERSIZED_INPUT = Buffer.alloc(16 * 1024 * 1024, "x")

describe("git subprocess I/O", { timeout: 30_000 }, () => {
  const cleanup: string[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((path) => rm(path, { force: true, recursive: true })))
  })

  it("runs commands without input against no stdin pipe", async () => {
    // hash-object --stdin reads to EOF; without a pipe it sees an empty stdin.
    const result = await runGit(["hash-object", "--stdin"])
    expect(result.stdout.toString("utf8").trim()).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391")
  })

  it("keeps Git's real exit code and stderr when Git closes stdin early", async () => {
    const missing = await mkdtemp(join(tmpdir(), "gitdb-cli-"))
    cleanup.push(missing)
    const result = await runGitAllowFailure(
      ["--git-dir", join(missing, "absent.git"), "hash-object", "-w", "--stdin"],
      { input: OVERSIZED_INPUT },
    )
    expect(result.exitCode).toBe(128)
    expect(result.stderr).toMatch(/not a git repository/i)
    await expect(
      runGit(["--git-dir", join(missing, "absent.git"), "hash-object", "-w", "--stdin"], {
        input: OVERSIZED_INPUT,
      }),
    ).rejects.toThrow(/failed with exit code 128: .*not a git repository/i)
  })

  it("rejects a successful exit that left input unread instead of hiding the incomplete write", async () => {
    const error = await runGitAllowFailure(["version"], { input: OVERSIZED_INPUT }).catch(
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(GitDbStorageError)
    expect((error as Error).message).toMatch(/git version exited before reading all input: EPIPE/)
  })

  it("still delivers complete input to Git", async () => {
    const result = await runGit(["hash-object", "--stdin"], { input: "hello\n" })
    expect(result.stdout.toString("utf8").trim()).toBe("ce013625030ba8dba906f756967f9e9ca394464a")
  })

  it("reports a missing Git binary", async () => {
    await expect(runGit(["version"], { gitBinary: "gitdb-no-such-git-binary" })).rejects.toThrow(
      /could not run git: .*ENOENT/,
    )
    await expect(
      runGit(["version"], { gitBinary: "gitdb-no-such-git-binary", input: "x" }),
    ).rejects.toThrow(/could not run git: .*ENOENT/)
  })
})
