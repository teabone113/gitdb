import { spawn } from "node:child_process"
import { GitDbStorageError } from "../errors.js"

export type GitRunOptions = {
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly gitBinary?: string
  readonly input?: string | Buffer
}

export type GitRunAllowFailureResult = GitRunResult & {
  /** Git's exit code; `1` when a signal ended the process (see `signal`). */
  readonly exitCode: number
  /** The signal that ended the process: its exit code is then no answer from Git. */
  readonly signal: NodeJS.Signals | null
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
): Promise<GitRunAllowFailureResult> {
  return await new Promise((resolve, reject) => {
    const hasInput = options.input !== undefined
    // Without input, give Git no stdin pipe at all: an early-exiting command can
    // then never race an empty write into a closed pipe (EPIPE).
    const child = spawn(options.gitBinary ?? "git", [...args], {
      cwd: options.cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...options.env },
      stdio: [hasInput ? "pipe" : "ignore", "pipe", "pipe"],
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let spawnError: Error | undefined
    let stdinError: NodeJS.ErrnoException | undefined
    let exitCode: number | null | undefined
    let exitSignal: NodeJS.Signals | null = null
    let stdinSettled = !hasInput

    const settle = (): void => {
      if (exitCode === undefined || !stdinSettled) return
      if (spawnError !== undefined) {
        reject(new GitDbStorageError(`could not run git: ${spawnError.message}`))
        return
      }
      const code = exitCode ?? 1
      const stderrText = Buffer.concat(stderr).toString("utf8")
      // Git closed its stdin early. A nonzero exit is Git's real verdict and
      // carries its own stderr; a zero exit means Git succeeded without having
      // consumed all of the input, which must not pass as a complete write.
      if (stdinError !== undefined && code === 0) {
        reject(
          new GitDbStorageError(
            `git ${args[0] ?? ""} exited before reading all input: ${stdinError.code ?? stdinError.message}`,
          ),
        )
        return
      }
      resolve({
        exitCode: code,
        signal: exitSignal,
        stderr: stderrText,
        stdout: Buffer.concat(stdout),
      })
    }

    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk))
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk))
    child.on("error", (error) => {
      spawnError ??= error
      // A failed spawn never emits close for its stdio; settle directly.
      if (child.pid === undefined) {
        exitCode = null
        stdinSettled = true
        settle()
      }
    })
    child.on("close", (code, signal) => {
      exitCode = code
      exitSignal = signal
      settle()
    })
    if (child.stdin !== null) {
      const stdin = child.stdin
      stdin.on("error", (error: NodeJS.ErrnoException) => {
        stdinError ??= error
      })
      stdin.on("close", () => {
        stdinSettled = true
        settle()
      })
      stdin.end(options.input)
    }
  })
}
