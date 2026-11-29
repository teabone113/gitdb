import { type ChildProcess, spawn } from "node:child_process"
import { chmod, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { runGit } from "../../src/native-git/git-cli.js"
import type { BareGitHubRemote } from "../native-git-fixtures.js"

export const NETWORK_COMMANDS = ["fetch", "push", "ls-remote", "clone"] as const

/** Kills the Node process that started this Git command (the wrapper's parent). */
export const KILL_PARENT = 'kill -9 "$PPID"; exit 128'

export type GitFault = {
  /** Run after the real Git command finished (default: before it starts). */
  readonly after?: boolean
  /** A `case` pattern matched against ` <args> `. */
  readonly pattern: string
  readonly script: string
}

export type GitControl = {
  readonly binary: string
  arm(fault: string): Promise<void>
  disarm(fault: string): Promise<void>
  /** Every logged Git invocation, oldest first. */
  calls(): Promise<readonly string[]>
  networkCalls(): Promise<readonly string[]>
  pushes(): Promise<readonly string[]>
}

/**
 * A `gitBinary` wrapper that logs every invocation (including invocations from
 * child processes given the same binary) and runs an armed fault for matching
 * commands. Faults are armed by a marker file, so a child process sees them too.
 */
export async function gitControl(
  root: string,
  faults: Readonly<Record<string, GitFault>> = {},
): Promise<GitControl> {
  const log = join(root, "calls.log")
  await writeFile(log, "")
  const realGit = `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
  const binary = join(root, "git")
  const run = (after: boolean) =>
    Object.entries(faults)
      .filter(([, fault]) => (fault.after ?? false) === after)
      .map(
        ([name, fault]) =>
          `if [ -e '${join(root, name)}' ]; then case " $* " in ${fault.pattern}) ${fault.script} ;; esac; fi`,
      )
  await writeFile(
    binary,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> '${log}'`,
      ...run(false),
      `'${realGit}' "$@"`,
      "status=$?",
      ...run(true),
      'exit "$status"',
      "",
    ].join("\n"),
  )
  await chmod(binary, 0o755)
  const calls = async () => (await readFile(log, "utf8")).split("\n").filter((line) => line !== "")
  const matching = async (commands: readonly string[]) =>
    (await calls()).filter((line) =>
      commands.some((command) => ` ${line} `.includes(` ${command} `)),
    )
  return {
    arm: async (fault) => await writeFile(join(root, fault), ""),
    binary,
    calls,
    disarm: async (fault) => await rm(join(root, fault), { force: true }),
    networkCalls: async () => await matching(NETWORK_COMMANDS),
    pushes: async () => await matching(["push"]),
  }
}

/** Makes a bare remote unreachable until the returned function restores it. */
export async function disconnect(remote: BareGitHubRemote): Promise<() => Promise<void>> {
  const parked = `${remote.gitDir}.offline`
  await rename(remote.gitDir, parked)
  let restored = false
  return async () => {
    if (!restored) {
      restored = true
      await rename(parked, remote.gitDir)
    }
  }
}

const SUPPORT = fileURLToPath(new URL("./", import.meta.url))

export type ChildRun = {
  readonly child: ChildProcess
  readonly exited: Promise<void>
  stdout(): string
  stderr(): string
  waitFor(pattern: RegExp, timeoutMs?: number): Promise<RegExpExecArray>
}

/** Runs one of the TypeScript support scripts in a separate Node process. */
export function supportProcess(
  script: string,
  args: readonly string[],
  /** Extra environment, such as `GITDB_TEST_DATABASE_REF` for a custom database ref (#27). */
  env: Readonly<Record<string, string>> = {},
): ChildRun {
  const child = spawn(
    process.execPath,
    [
      "--no-warnings",
      "--experimental-transform-types",
      "--import",
      join(SUPPORT, "ts-register.mjs"),
      join(SUPPORT, script),
      ...args,
    ],
    { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] },
  )
  let stdout = ""
  let stderr = ""
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8")
  })
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8")
  })
  const exited = new Promise<void>((resolve) => child.on("close", () => resolve()))
  return {
    child,
    exited,
    stderr: () => stderr,
    stdout: () => stdout,
    waitFor: async (pattern, timeoutMs = 60_000) => {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        const match = pattern.exec(stdout)
        if (match !== null) return match
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(`${script} exited before ${pattern}: ${stderr}`)
        }
        if (Date.now() > deadline) throw new Error(`${script} timed out before ${pattern}`)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    },
  }
}

export async function waitUntil(
  condition: () => Promise<boolean>,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
