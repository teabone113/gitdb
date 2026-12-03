import { constants as bufferConstants } from "node:buffer"
import { spawn } from "node:child_process"
import { GitDbStorageError } from "../errors.js"

export type GitBlobBatchOptions = {
  readonly gitBinary?: string
  readonly gitDir: string
  /**
   * Optional bounded mode (#41): the most content bytes the whole request may
   * return, summed over the sizes Git declares (repeats count each time).
   * When the next object's declared size would take the total above it, the
   * read fails with `GitBlobBatchLimitError` before that object's buffer is
   * allocated. Without it (the default) only the platform's buffer limit
   * applies.
   */
  readonly maxTotalBytes?: number
}

/**
 * A bounded batched read (`maxTotalBytes`) was refused because the objects
 * requested hold more bytes than its budget. Nothing about the objects is
 * implied beyond their declared sizes; callers fall back to unbatched reads.
 */
export class GitBlobBatchLimitError extends GitDbStorageError {
  readonly name = "GitBlobBatchLimitError"
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
// The longest well-formed header is "<64 hex> blob <size>\n"; anything longer
// without a newline is malformed output, not a header still in transit.
const MAX_HEADER_BYTES = 256
// Object IDs written to Git's stdin per write call. Bounds the input staged in
// memory; the next chunk waits for "drain" when Git is not keeping up.
const INPUT_CHUNK_IDS = 256
const MAX_STDERR_BYTES = 64 * 1024
// The largest blob this runtime can hold in one Buffer. A declared size above it
// cannot be returned to `decode`, so it is rejected before anything is buffered.
// This is the platform's own limit, not a GitDB compatibility limit.
const MAX_BLOB_BYTES = bufferConstants.MAX_LENGTH

/**
 * Reads blobs by object ID through a single `git cat-file --batch` process and
 * returns `decode(content)` for each requested ID, in the requested order and
 * including repeats. IDs are full object names, so no ref or revision is
 * resolved and a concurrent ref update cannot change what is read.
 *
 * Responses are framed by the size Git declares in each header, never by
 * newlines in blob content. Only the object being received is buffered, in a
 * single buffer of its declared size, so transient memory is bounded by the
 * largest object and not by the request length; each blob is handed to `decode`
 * as soon as it is complete and is not retained. A declared size the runtime
 * cannot represent, or an allocation failure, fails the read like any other
 * malformed output.
 * Input is written in bounded chunks that respect stdin backpressure.
 *
 * The first failure wins, in request order: an invalid ID, a missing or
 * non-blob object, a decode error, malformed or truncated output, or Git
 * exiting early or unsuccessfully. On failure the Git process is killed and the
 * returned promise rejects only after it has exited and its pipes have closed.
 */
export async function readGitBlobs<T>(
  ids: readonly string[],
  decode: (content: Buffer, id: string, index: number) => T,
  options: GitBlobBatchOptions,
): Promise<T[]> {
  for (const id of ids) {
    if (!OBJECT_ID.test(id)) {
      throw new GitDbStorageError(`invalid Git object ID ${JSON.stringify(id)}`)
    }
  }
  if (ids.length === 0) {
    return []
  }
  return await new Promise<T[]>((resolve, reject) => {
    const child = spawn(
      options.gitBinary ?? "git",
      ["--git-dir", options.gitDir, "cat-file", "--batch", "--buffer"],
      {
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        stdio: ["pipe", "pipe", "pipe"],
      },
    )
    const results: T[] = []
    const stderr: Buffer[] = []
    let stderrBytes = 0
    let failure: Error | undefined
    let exited = false
    let spawnError: Error | undefined

    // Parser state: either awaiting a header line, or receiving `remaining`
    // content bytes into `body` at `filled`, followed by the single LF that
    // terminates every object.
    let header: Buffer = Buffer.alloc(0)
    let body: Buffer | null = null
    let filled = 0
    // Declared content bytes of every object framed so far (bounded mode).
    let declared = 0

    const fail = (error: Error): void => {
      if (failure !== undefined) return
      failure = error
      child.stdin?.destroy()
      child.stdout?.destroy()
      if (!exited) child.kill("SIGKILL")
    }

    const complete = (content: Buffer): void => {
      const index = results.length
      const id = ids[index] as string
      try {
        results.push(decode(content, id, index))
      } catch (error) {
        fail(error instanceof Error ? error : new GitDbStorageError(String(error)))
      }
    }

    const parseHeader = (line: string): void => {
      const index = results.length
      if (index >= ids.length) {
        fail(new GitDbStorageError("git cat-file --batch returned more objects than requested"))
        return
      }
      const id = ids[index] as string
      if (line === `${id} missing` || line === `${id} ambiguous`) {
        fail(new GitDbStorageError(`Git object ${id} is ${line.slice(id.length + 1)}`))
        return
      }
      const match = /^([0-9a-f]+) ([a-z]+) (\d+)$/.exec(line)
      if (match === null || match[1] !== id) {
        fail(
          new GitDbStorageError(
            `git cat-file --batch returned a malformed header for ${id}: ${JSON.stringify(line.slice(0, 120))}`,
          ),
        )
        return
      }
      if (match[2] !== "blob") {
        fail(new GitDbStorageError(`Git object ${id} is a ${match[2]}, not a blob`))
        return
      }
      const size = Number(match[3])
      if (!Number.isSafeInteger(size) || size > MAX_BLOB_BYTES) {
        fail(
          new GitDbStorageError(
            `git cat-file --batch declared size ${match[3]} for ${id}, which cannot be buffered`,
          ),
        )
        return
      }
      declared += size
      if (options.maxTotalBytes !== undefined && declared > options.maxTotalBytes) {
        fail(
          new GitBlobBatchLimitError(
            `git cat-file --batch objects exceed the read budget of ${options.maxTotalBytes} bytes at ${id} (object ${index + 1} of ${ids.length})`,
          ),
        )
        return
      }
      // Throws on allocation failure; `onStdout` routes that through `fail`.
      body = Buffer.allocUnsafe(size)
      filled = 0
    }

    const consume = (chunk: Buffer): void => {
      let offset = 0
      while (offset < chunk.length && failure === undefined) {
        if (body === null) {
          const newline = chunk.indexOf(0x0a, offset)
          const end = newline === -1 ? chunk.length : newline
          if (header.length + (end - offset) > MAX_HEADER_BYTES) {
            fail(new GitDbStorageError("git cat-file --batch returned an oversized header"))
            return
          }
          header = Buffer.concat([header, chunk.subarray(offset, end)])
          if (newline === -1) return
          offset = newline + 1
          const line = header.toString("utf8")
          header = Buffer.alloc(0)
          parseHeader(line)
          continue
        }
        if (filled < body.length) {
          const take = Math.min(body.length - filled, chunk.length - offset)
          chunk.copy(body, filled, offset, offset + take)
          filled += take
          offset += take
          continue
        }
        if (chunk[offset] !== 0x0a) {
          fail(new GitDbStorageError("git cat-file --batch object was not LF-terminated"))
          return
        }
        offset += 1
        const content = body
        body = null
        complete(content)
      }
    }

    const settle = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (failure !== undefined) {
        reject(failure)
        return
      }
      if (spawnError !== undefined) {
        reject(new GitDbStorageError(`could not run git: ${spawnError.message}`))
        return
      }
      const detail = Buffer.concat(stderr).toString("utf8").trim()
      if (code !== 0) {
        reject(
          new GitDbStorageError(
            `git cat-file --batch failed with ${code === null ? `signal ${signal}` : `exit code ${code}`}${detail === "" ? "" : `: ${detail}`}`,
          ),
        )
        return
      }
      if (results.length !== ids.length || body !== null || header.length > 0) {
        reject(
          new GitDbStorageError(
            `git cat-file --batch output was truncated after ${results.length} of ${ids.length} objects`,
          ),
        )
        return
      }
      resolve(results)
    }

    const onStdout = (chunk: Buffer): void => {
      // Any unexpected throw while framing (for example a failed allocation)
      // must reach the same kill-then-reject path, never escape the callback.
      try {
        consume(chunk)
      } catch (error) {
        fail(
          new GitDbStorageError(
            `could not buffer git cat-file --batch output: ${error instanceof Error ? error.message : String(error)}`,
          ),
        )
      }
    }

    child.stdout.on("data", onStdout)
    child.stdout.on("error", () => undefined)
    child.stderr.on("data", (chunk: Buffer) => {
      // Keep a bounded prefix of diagnostics; the rest is drained and dropped.
      if (stderrBytes < MAX_STDERR_BYTES) {
        stderr.push(chunk)
        stderrBytes += chunk.length
      }
    })
    child.on("error", (error) => {
      spawnError ??= error
      // A failed spawn never emits close for its stdio; settle directly.
      if (child.pid === undefined) {
        exited = true
        settle(null, null)
      }
    })
    child.on("exit", () => {
      exited = true
    })
    child.on("close", (code, signal) => {
      exited = true
      settle(code, signal)
    })

    const stdin = child.stdin
    // EPIPE here means Git stopped reading; the exit status and response count
    // decide the outcome, so the stream error itself is not reported.
    stdin.on("error", () => undefined)
    const writeInput = async (): Promise<void> => {
      for (let start = 0; start < ids.length; start += INPUT_CHUNK_IDS) {
        if (failure !== undefined || stdin.destroyed) return
        const lines = `${ids.slice(start, start + INPUT_CHUNK_IDS).join("\n")}\n`
        if (!stdin.write(lines)) {
          await new Promise<void>((resume) => {
            const done = (): void => {
              stdin.off("drain", done)
              stdin.off("close", done)
              resume()
            }
            stdin.on("drain", done)
            stdin.on("close", done)
          })
        }
      }
      if (!stdin.destroyed) stdin.end()
    }
    void writeInput()
  })
}
