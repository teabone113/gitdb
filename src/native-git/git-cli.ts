import { spawn } from "node:child_process"
import { GitDbStorageError } from "../errors.js"

export type GitRunOptions = {
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly gitBinary?: string
  readonly input?: string | Buffer
}

export type GitRunResult = {
  readonly stderr: string
  readonly stdout: Buffer
}

export async function runGit(
  args: readonly string[],
  options: GitRunOptions = {},
): Promise<GitRunResult> {
  const result = await runGitAllowFailure(args, options)
  if (result.exitCode !== 0) {
    throw new GitDbStorageError(
      `git ${args[0] ?? ""} failed with exit code ${result.exitCode}: ${result.stderr.trim()}`,
    )
  }
  return { stderr: result.stderr, stdout: result.stdout }
}

export async function runGitAllowFailure(
  args: readonly string[],
  options: GitRunOptions = {},
): Promise<GitRunResult & { readonly exitCode: number }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(options.gitBinary ?? "git", [...args], {
      cwd: options.cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk))
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk))
    child.on("error", (error) => {
      reject(new GitDbStorageError(`could not run git: ${error.message}`))
    })
    child.on("close", (code) => {
      resolve({
        exitCode: code ?? 1,
        stderr: Buffer.concat(stderr).toString("utf8"),
        stdout: Buffer.concat(stdout),
      })
    })
    child.stdin.end(options.input ?? "")
  })
}
