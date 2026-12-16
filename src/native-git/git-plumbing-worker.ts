import { constants as bufferConstants } from "node:buffer"
import { type ChildProcess, spawn } from "node:child_process"
import { GitDbStorageError } from "../errors.js"
import { GitBlobBatchLimitError } from "./git-blob-batch.js"

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const MAX_HEADER_BYTES = 256
const MAX_BLOB_BYTES = bufferConstants.MAX_LENGTH
const DEFAULT_IDLE_MS = 5_000
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

type RefableHandle = {
  ref?: () => void
  unref?: () => void
}

function setStreamReferenced(stream: unknown, referenced: boolean): void {
  const handle = (stream as { _handle?: RefableHandle } | null | undefined)?._handle
  if (handle === undefined) return
  if (referenced) {
    handle.ref?.()
  } else {
    handle.unref?.()
  }
}

export type GitPlumbingObject = {
  readonly content: Buffer
  readonly type: string
}

type PendingRequest = {
  readonly id: string
  readonly maxBytes: number | undefined
  readonly resolve: (value: GitPlumbingObject | null) => void
  readonly reject: (error: Error) => void
}

/**
 * Long-lived, lazy, idle-closing `git cat-file --batch` worker scoped to one
 * bare Git cache directory (#65). Avoids spawning a fresh `git cat-file`
 * process on every blob/commit read while preserving exact content-addressed
 * reads from disk and bounded memory (`maxTotalBytes`).
 *
 * When idle, the child process, its stdio pipe handles, and the idle timer are
 * `unref()`'d so they never keep Node alive on exit. Active requests enforce a
 * hard deadline (`requestTimeoutMs`) and re-`ref()` the handles while in flight.
 * On any protocol error, stream error, timeout, budget refusal, or unexpected
 * exit, the worker tears down cleanly and respawns lazily on the next request.
 */
export class GitPlumbingWorker {
  readonly #gitBinary: string
  readonly #gitDir: string
  readonly #idleMs: number
  readonly #requestTimeoutMs: number

  #child: ChildProcess | null = null
  #idleTimer: ReturnType<typeof setTimeout> | null = null
  #activeTimer: ReturnType<typeof setTimeout> | null = null
  #queue: PendingRequest[] = []
  #active: PendingRequest | null = null
  #header: Buffer = Buffer.alloc(0)
  #body: Buffer | null = null
  #bodyType = ""
  #filled = 0
  #awaitingLf = false

  constructor(options: {
    readonly gitBinary?: string
    readonly gitDir: string
    readonly idleMs?: number
    readonly requestTimeoutMs?: number
  }) {
    this.#gitBinary = options.gitBinary ?? "git"
    this.#gitDir = options.gitDir
    this.#idleMs = options.idleMs ?? DEFAULT_IDLE_MS
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  }

  /** Reads a single object by full hex OID (`null` if Git reports `missing`). */
  async readObject(id: string, maxBytes?: number): Promise<GitPlumbingObject | null> {
    if (!OBJECT_ID.test(id)) {
      throw new GitDbStorageError(`invalid Git object ID ${JSON.stringify(id)}`)
    }
    return await new Promise<GitPlumbingObject | null>((resolve, reject) => {
      this.#queue.push({ id, maxBytes, reject, resolve })
      this.#pump()
    })
  }

  /**
   * Reads multiple blobs in order through the persistent worker, respecting an
   * optional `maxTotalBytes` budget across the whole batch. If any object would
   * exceed `maxTotalBytes`, the worker resets before allocating that object's
   * buffer and throws `GitBlobBatchLimitError`.
   */
  async readBlobs<T>(
    ids: readonly string[],
    decode: (content: Buffer, id: string, index: number) => T,
    options: { readonly maxTotalBytes?: number } = {},
  ): Promise<T[]> {
    for (const id of ids) {
      if (!OBJECT_ID.test(id)) {
        throw new GitDbStorageError(`invalid Git object ID ${JSON.stringify(id)}`)
      }
    }
    if (ids.length === 0) return []
    const results: T[] = []
    let remaining = options.maxTotalBytes
    for (let index = 0; index < ids.length; index++) {
      const id = ids[index] as string
      const obj = await this.readObject(id, remaining)
      if (obj === null) {
        throw new GitDbStorageError(`Git object ${id} is missing`)
      }
      if (obj.type !== "blob") {
        throw new GitDbStorageError(`Git object ${id} is a ${obj.type}, not a blob`)
      }
      if (remaining !== undefined) {
        remaining -= obj.content.length
      }
      results.push(decode(obj.content, id, index))
    }
    return results
  }

  /** Shuts down the live worker process if one is running. */
  close(): void {
    this.#reset(new GitDbStorageError("git cat-file --batch worker closed"))
  }

  #setChildReferenced(child: ChildProcess, referenced: boolean): void {
    if (referenced) {
      child.ref()
    } else {
      child.unref()
    }
    setStreamReferenced(child.stdin, referenced)
    setStreamReferenced(child.stdout, referenced)
  }

  #ensureSpawned(): ChildProcess {
    if (this.#child !== null) return this.#child
    const child = spawn(this.#gitBinary, ["--git-dir", this.#gitDir, "cat-file", "--batch"], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["pipe", "pipe", "ignore"],
    })
    this.#child = child
    this.#header = Buffer.alloc(0)
    this.#body = null
    this.#filled = 0
    this.#awaitingLf = false

    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.#child !== child) return
      this.#onStdout(chunk)
    })
    child.stdout?.on("error", (error: Error) => {
      if (this.#child !== child) return
      this.#reset(new GitDbStorageError(`git cat-file --batch stdout failed: ${error.message}`))
    })
    child.stdout?.on("end", () => {
      if (this.#child !== child) return
      if (this.#active !== null || this.#queue.length > 0) {
        this.#reset(new GitDbStorageError("git cat-file --batch stdout ended unexpectedly"))
      }
    })
    child.stdin?.on("error", (error: Error) => {
      if (this.#child !== child) return
      this.#reset(new GitDbStorageError(`git cat-file --batch stdin failed: ${error.message}`))
    })
    child.on("error", (error: Error) => {
      if (this.#child !== child) return
      this.#reset(new GitDbStorageError(`could not run git cat-file --batch: ${error.message}`))
    })
    child.on("close", (code, signal) => {
      if (this.#child !== child) return
      this.#child = null
      this.#clearIdleTimer()
      this.#clearActiveTimer()
      this.#resetParser()
      if (this.#active !== null || this.#queue.length > 0) {
        this.#failPending(
          new GitDbStorageError(
            `git cat-file --batch exited unexpectedly (${signal ?? `exit code ${code ?? 1}`})`,
          ),
        )
      }
    })
    return child
  }

  #pump(): void {
    if (this.#active !== null) return
    const next = this.#queue.shift()
    if (next === undefined) {
      if (this.#child !== null) {
        this.#setChildReferenced(this.#child, false)
      }
      this.#armIdleTimer()
      return
    }
    this.#clearIdleTimer()
    this.#active = next
    this.#armActiveTimer(next.id)
    try {
      const child = this.#ensureSpawned()
      this.#setChildReferenced(child, true)
      if (child.stdin === null || child.stdin.destroyed || child.stdin.writableEnded) {
        this.#reset(new GitDbStorageError("git cat-file --batch stdin is not writable"))
        return
      }
      child.stdin.write(`${next.id}\n`)
    } catch (error: unknown) {
      this.#reset(error instanceof Error ? error : new GitDbStorageError(String(error)))
    }
  }

  #onStdout(chunk: Buffer): void {
    let offset = 0
    while (offset < chunk.length && this.#active !== null) {
      if (this.#awaitingLf) {
        if (chunk[offset] !== 0x0a) {
          this.#reset(
            new GitDbStorageError("git cat-file --batch object was not terminated by a newline"),
          )
          return
        }
        offset += 1
        this.#awaitingLf = false
        const content = this.#body as Buffer
        const type = this.#bodyType
        this.#body = null
        this.#filled = 0
        const req = this.#active
        this.#active = null
        this.#clearActiveTimer()
        req.resolve({ content, type })
        this.#pump()
        continue
      }
      if (this.#body !== null) {
        const take = Math.min(this.#body.length - this.#filled, chunk.length - offset)
        chunk.copy(this.#body, this.#filled, offset, offset + take)
        this.#filled += take
        offset += take
        if (this.#filled === this.#body.length) {
          this.#awaitingLf = true
        }
        continue
      }
      const lf = chunk.indexOf(0x0a, offset)
      if (lf === -1) {
        const tail = chunk.subarray(offset)
        if (this.#header.length + tail.length > MAX_HEADER_BYTES) {
          this.#reset(new GitDbStorageError("git cat-file --batch emitted an oversized header"))
          return
        }
        this.#header =
          this.#header.length === 0 ? Buffer.from(tail) : Buffer.concat([this.#header, tail])
        return
      }
      const part = chunk.subarray(offset, lf)
      offset = lf + 1
      const lineBuf = this.#header.length === 0 ? part : Buffer.concat([this.#header, part])
      this.#header = Buffer.alloc(0)
      const line = lineBuf.toString("utf8")
      const req = this.#active
      if (line === `${req.id} missing`) {
        this.#active = null
        this.#clearActiveTimer()
        req.resolve(null)
        this.#pump()
        continue
      }
      if (line === `${req.id} ambiguous`) {
        this.#reset(new GitDbStorageError(`Git object ${req.id} is ambiguous`))
        return
      }
      const match = /^([0-9a-f]+) ([a-z]+) (\d+)$/.exec(line)
      if (match === null || match[1] !== req.id) {
        this.#reset(
          new GitDbStorageError(
            `git cat-file --batch returned a malformed header for ${req.id}: ${JSON.stringify(line.slice(0, 120))}`,
          ),
        )
        return
      }
      const type = match[2] as string
      const size = Number(match[3])
      if (!Number.isSafeInteger(size) || size > MAX_BLOB_BYTES) {
        this.#reset(
          new GitDbStorageError(
            `git cat-file --batch declared size ${match[3]} for ${req.id}, which cannot be buffered`,
          ),
        )
        return
      }
      if (req.maxBytes !== undefined && size > req.maxBytes) {
        const err = new GitBlobBatchLimitError(
          `git cat-file --batch objects exceed the read budget of ${req.maxBytes} bytes at ${req.id}`,
        )
        // Kill the child so we do not drain the oversized body, reject only the
        // budget-exceeding active request, and let queued requests respawn cleanly.
        this.#teardownChild()
        this.#active = null
        req.reject(err)
        this.#pump()
        return
      }
      try {
        this.#body = Buffer.allocUnsafe(size)
      } catch (error: unknown) {
        this.#reset(
          new GitDbStorageError(
            `git cat-file --batch could not allocate ${size} bytes for ${req.id}: ${error instanceof Error ? error.message : String(error)}`,
          ),
        )
        return
      }
      this.#bodyType = type
      this.#filled = 0
      if (size === 0) {
        this.#awaitingLf = true
      }
    }
  }

  #armActiveTimer(id: string): void {
    this.#clearActiveTimer()
    if (this.#requestTimeoutMs <= 0) return
    this.#activeTimer = setTimeout(() => {
      this.#activeTimer = null
      this.#reset(
        new GitDbStorageError(
          `git cat-file --batch timed out after ${this.#requestTimeoutMs}ms reading ${id}`,
        ),
      )
    }, this.#requestTimeoutMs)
  }

  #clearActiveTimer(): void {
    if (this.#activeTimer !== null) {
      clearTimeout(this.#activeTimer)
      this.#activeTimer = null
    }
  }

  #armIdleTimer(): void {
    this.#clearIdleTimer()
    if (this.#child === null) return
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null
      if (this.#active === null && this.#queue.length === 0 && this.#child !== null) {
        const child = this.#child
        this.#child = null
        child.stdin?.end()
      }
    }, this.#idleMs)
    this.#idleTimer.unref?.()
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer !== null) {
      clearTimeout(this.#idleTimer)
      this.#idleTimer = null
    }
  }

  #resetParser(): void {
    this.#header = Buffer.alloc(0)
    this.#body = null
    this.#bodyType = ""
    this.#filled = 0
    this.#awaitingLf = false
  }

  #teardownChild(): void {
    this.#clearIdleTimer()
    this.#clearActiveTimer()
    const child = this.#child
    this.#child = null
    this.#resetParser()
    if (child !== null) {
      child.stdin?.destroy()
      child.stdout?.destroy()
      if (!child.killed) {
        try {
          child.kill("SIGKILL")
        } catch {
          // Process already exited.
        }
      }
    }
  }

  #reset(error: Error): void {
    this.#teardownChild()
    this.#failPending(error)
  }

  #failPending(error: Error): void {
    if (this.#active !== null) {
      const active = this.#active
      this.#active = null
      active.reject(error)
    }
    while (this.#queue.length > 0) {
      const next = this.#queue.shift()
      next?.reject(error)
    }
  }
}
