// Benchmark-only instrumentation for NativeGitPlaintextStore. Production code is
// unchanged: the store spawns Git through `child_process.spawn`, and the
// recorder swaps that export (and re-syncs the ESM named binding with
// `syncBuiltinESMExports`) for a wrapper that times each Git process.
//
// Record operation metadata and counts only. When enabled, HTTP counting
// includes GET and POST attempts such as authentication challenges. Arguments,
// environment, URLs, headers and payloads stay out of the event data.

import { basename } from "node:path"
import { performance } from "node:perf_hooks"
import { createInterface } from "node:readline"

export const NETWORK_COMMANDS = new Set(["fetch", "push", "ls-remote", "clone"])

// Global options that take a separate value before the subcommand.
const OPTIONS_WITH_VALUE = new Set(["--git-dir", "-C", "-c", "--work-tree", "--namespace"])

// Returns the Git subcommand of an argv (without the binary), or null.
export function gitSubcommand(args) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (typeof arg !== "string") return null
    if (OPTIONS_WITH_VALUE.has(arg)) {
      index += 1
      continue
    }
    if (arg.startsWith("-")) continue
    return arg
  }
  return null
}

export function aggregateGit(events) {
  const byCommand = {}
  let commands = 0
  let networkCommands = 0
  let networkMs = 0
  let localMs = 0
  let pushes = 0
  let pushesSucceeded = 0
  let fetches = 0
  let failedNetworkCommands = 0
  let stdoutBytes = 0
  for (const event of events) {
    const bucket = byCommand[event.command] ?? { count: 0, failures: 0, ms: 0, stdoutBytes: 0 }
    bucket.count += 1
    bucket.ms += event.ms
    bucket.stdoutBytes += event.stdoutBytes
    if (event.exitCode !== 0) bucket.failures += 1
    byCommand[event.command] = bucket
    commands += 1
    stdoutBytes += event.stdoutBytes
    if (NETWORK_COMMANDS.has(event.command)) {
      networkCommands += 1
      networkMs += event.ms
      if (event.exitCode !== 0) failedNetworkCommands += 1
    } else {
      localMs += event.ms
    }
    if (event.command === "fetch") fetches += 1
    if (event.command === "push") {
      pushes += 1
      if (event.exitCode === 0) pushesSucceeded += 1
    }
  }
  return {
    byCommand,
    commands,
    failedNetworkCommands,
    fetches,
    localMs,
    networkCommands,
    networkMs,
    // Remote publications attempted (git push) and confirmed (exit 0; the store
    // additionally requires an accepted porcelain ref status or it throws).
    publicationCalls: pushes,
    refAdvances: pushesSucceeded,
    stdoutBytes,
  }
}

export class GitSpawnRecorder {
  kind = "git"
  #childProcess
  #syncBuiltinESMExports
  #events = []
  #original = null
  #currentMethod = null
  #paused = false
  #origin
  #countHttp

  // `childProcess` is the CommonJS `node:child_process` module object and
  // `syncBuiltinESMExports` comes from `node:module`; both are injectable for tests.
  // `origin` (opt-in, #20) is called at spawn time and its result is stored on
  // the event, with the spawn time, so callers can attribute background work.
  constructor({ childProcess, syncBuiltinESMExports, origin = null, countHttp = false }) {
    this.#childProcess = childProcess
    this.#syncBuiltinESMExports = syncBuiltinESMExports
    this.#origin = origin
    this.#countHttp = countHttp
  }

  static async create({ origin = null, countHttp = false } = {}) {
    const { createRequire, syncBuiltinESMExports } = await import("node:module")
    const require = createRequire(import.meta.url)
    return new GitSpawnRecorder({
      countHttp,
      childProcess: require("node:child_process"),
      origin,
      syncBuiltinESMExports,
    })
  }

  install() {
    if (this.#original !== null) return
    const original = this.#childProcess.spawn
    this.#original = original
    const recorder = this
    this.#childProcess.spawn = function recordedSpawn(command, args, options) {
      if (recorder.#paused || basename(String(command)) !== "git" || !Array.isArray(args)) {
        return original.call(this, command, args, options)
      }
      const subcommand = gitSubcommand(args) ?? "(none)"
      const trace = recorder.#countHttp && NETWORK_COMMANDS.has(subcommand)
      let spawnOptions = options
      if (trace) {
        // Only the live comparison opts in. Use a dedicated anonymous pipe.
        // Git redacts credentials and omits bodies. Never store or echo lines.
        if (!Array.isArray(options?.stdio) || options.stdio.length !== 3) {
          throw new Error("Git request counting requires an unused fd 3")
        }
        spawnOptions = {
          ...options,
          stdio: [...options.stdio, "pipe"],
          env: {
            ...(options.env ?? process.env),
            GIT_TRACE_CURL: "3",
            GIT_TRACE_CURL_NO_DATA: "1",
            GIT_TRACE_REDACT: "1",
          },
        }
      }
      const child = original.call(this, command, args, spawnOptions)
      const event = recorder.#track(child, subcommand)
      if (trace && child.stdio?.[3]) {
        event.httpRequests = 0
        createInterface({ input: child.stdio[3] }).on("line", (line) => {
          if (/=> Send header: (GET|POST) \S+ HTTP\//.test(line)) event.httpRequests++
        })
      }
      return child
    }
    this.#syncBuiltinESMExports()
  }

  uninstall() {
    if (this.#original === null) return
    this.#childProcess.spawn = this.#original
    this.#original = null
    this.#syncBuiltinESMExports()
  }

  // Harness-side Git calls (audits, fixture pushes) run with recording paused.
  async paused(work) {
    const previous = this.#paused
    this.#paused = true
    try {
      return await work()
    } finally {
      this.#paused = previous
    }
  }

  set storeMethod(value) {
    this.#currentMethod = value
  }

  get storeMethod() {
    return this.#currentMethod
  }

  mark() {
    return this.#events.length
  }

  since(mark) {
    return this.#events.slice(mark)
  }

  aggregate(events) {
    return aggregateGit(events)
  }

  #track(child, command) {
    const startedAt = performance.now()
    const event = {
      command,
      exitCode: null,
      ms: 0,
      stdoutBytes: 0,
      storeMethod: this.#currentMethod,
    }
    if (this.#origin !== null) {
      event.origin = this.#origin()
      event.startedAt = startedAt
    }
    // Events are appended in spawn order and completed on close.
    this.#events.push(event)
    child.stdout?.on("data", (chunk) => {
      event.stdoutBytes += chunk.length
    })
    child.on("close", (code) => {
      event.exitCode = code ?? 1
      event.ms = performance.now() - startedAt
    })
    child.on("error", () => {
      event.exitCode = -1
      event.ms = performance.now() - startedAt
    })
    return event
  }
}
