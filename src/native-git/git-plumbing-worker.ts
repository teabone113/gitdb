import { constants as bufferConstants } from "node:buffer"
import { type ChildProcess, spawn } from "node:child_process"
import { GitDbStorageError } from "../errors.js"
import { GitBlobBatchLimitError } from "./git-blob-batch.js"

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const MAX_HEADER_BYTES = 256
const MAX_BLOB_BYTES = bufferConstants.MAX_LENGTH
const DEFAULT_IDLE_MS = 5_000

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
 * The child process and idle timer are `unref()`'d so they never keep Node
 * alive on exit. On any protocol error, budget refusal, or unexpected exit,
 * the worker tears down cleanly and respawns lazily on the next request.
 */
export class GitPlumbingWorker {
  readonly #gitBinary: string
  readonly #gitDir: string
  readonly #idleMs: number

  #child: ChildProcess | null = null
  #idleTimer: ReturnType<typeof setTimeout> | null = null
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
  }) {
    this.#gitBinary = options.gitBinary ?? "git"
    this.#gitDir = options.gitDir
    this.#idleMs = options.idleMs ?? DEFAULT_IDLE_MS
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
    this.#clearIdleTimer()
    this.#reset(new GitDbStorageError("git cat-file --batch worker closed"))
  }

  #ensureSpawned(): ChildProcess {
    if (this.#child !== null) return this.#child
    const child = spawn(this.#gitBinary, ["--git-dir", this.#gitDir, "cat-file", "--batch"], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["pipe", "pipe", "ignore"],
    })
    child.unref()
    this.#child = child
    this.#header = Buffer.alloc(0)
    this.#body = null
    this.#filled = 0
    this.#awaitingLf = false

    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.#child !== child) return
      this.#onStdout(chunk)
    })
    child.stdin?.on("error", () => {
      if (this.#child !== child) return
      this.#reset(new GitDbStorageError("git cat-file --batch stdin failed"))
    })
    child.on("error", (error: Error) => {
      if (this.#child !== child) return
      this.#reset(new GitDbStorageError(`could not run git cat-file --batch: ${error.message}`))
    })
    child.on("close", (code, signal) => {
      if (this.#child !== child) return
      this.#child = null
      this.#clearIdleTimer()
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
      this.#armIdleTimer()
      return
    }
    this.#clearIdleTimer()
    this.#active = next
    try {
      const child = this.#ensureSpawned()
      child.stdin?.write(`${next.id}\n`)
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
        this.#reset(err)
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

  #reset(error: Error): void {
    this.#clearIdleTimer()
    const child = this.#child
    this.#child = null
    this.#header = Buffer.alloc(0)
    this.#body = null
    this.#filled = 0
    this.#awaitingLf = false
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
