// Benchmark-only instrumentation. Production code stays unmodified:
// - HTTP: wraps globalThis.fetch, which @octokit/request resolves per request.
// - Store: wraps a GitDbStore in a Proxy that times each method call.
// Neither records headers, so Authorization never reaches evidence.
import { performance } from "node:perf_hooks"
import { classifyGitHubRequest, contentsKind } from "./stats.mjs"

const RATE_HEADERS = ["x-ratelimit-remaining", "x-ratelimit-resource", "x-ratelimit-used"]

export class HttpRecorder {
  kind = "http"
  #events = []
  #currentMethod = null
  #prefix
  #installed = false
  #originalFetch = null
  lastRateLimit = {}

  constructor({ prefix }) {
    this.#prefix = prefix
  }

  install() {
    if (this.#installed) return
    this.#originalFetch = globalThis.fetch
    const original = this.#originalFetch
    globalThis.fetch = async (input, init) => await this.#recordedFetch(original, input, init)
    this.#installed = true
  }

  uninstall() {
    if (!this.#installed) return
    globalThis.fetch = this.#originalFetch
    this.#installed = false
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

  async #recordedFetch(original, input, init) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const method =
      init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")
    const requestBytes = bodyBytes(init?.body)
    const startedAt = performance.now()
    const response = await original(input, init)
    let responseBytes = 0
    try {
      responseBytes = (await response.clone().arrayBuffer()).byteLength
    } catch {
      responseBytes = 0
    }
    const ms = performance.now() - startedAt
    const { operation, target } = classifyGitHubRequest(method, url)
    const event = {
      ms,
      operation,
      requestBytes,
      responseBytes,
      status: response.status,
      storeMethod: this.#currentMethod,
      wireContentLength: numberOrNull(response.headers.get("content-length")),
    }
    if (operation === "contents.read") {
      event.contentsKind = contentsKind(target, this.#prefix)
    }
    this.#events.push(event)
    const rate = {}
    for (const header of RATE_HEADERS) {
      const value = response.headers.get(header)
      if (value !== null) rate[header] = value
    }
    if (Object.keys(rate).length > 0) this.lastRateLimit = rate
    return response
  }
}

function bodyBytes(body) {
  if (body === undefined || body === null) return 0
  if (typeof body === "string") return Buffer.byteLength(body)
  if (body instanceof ArrayBuffer) return body.byteLength
  if (ArrayBuffer.isView(body)) return body.byteLength
  return 0
}

function numberOrNull(value) {
  if (value === null) return null
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : null
}

const TRACED_METHODS = new Set([
  "readManifest",
  "writeManifest",
  "appendMutation",
  "readMutations",
  "readVisibleSnapshot",
  "writeVisibleSnapshot",
  "commitBatch",
  "compareAndSwapManifest",
  "acquireLock",
  "writeCheckpoint",
  "compact",
])

// Wraps a store so every engine-to-store call is timed and tagged. Calls are
// forwarded with the real store as `this`, so private fields keep working.
// `hideVisibleSnapshot` forces the replay path without touching the store.
export function traceStore(store, { recorder, calls, hideVisibleSnapshot = false }) {
  return new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (typeof property !== "string" || typeof value !== "function") {
        return value
      }
      if (hideVisibleSnapshot && property === "readVisibleSnapshot") {
        return async () => {
          calls.push({ method: "readVisibleSnapshot(hidden)", ms: 0 })
          return null
        }
      }
      if (!TRACED_METHODS.has(property)) {
        return value.bind(target)
      }
      return async (...args) => {
        const previous = recorder?.storeMethod ?? null
        if (recorder !== undefined) recorder.storeMethod = property
        const startedAt = performance.now()
        try {
          return await value.apply(target, args)
        } finally {
          calls.push({
            detail: describeArgs(property, args),
            method: property,
            ms: performance.now() - startedAt,
          })
          if (recorder !== undefined) recorder.storeMethod = previous
        }
      }
    },
  })
}

function describeArgs(method, args) {
  const [first] = args
  if (method === "commitBatch" && first !== undefined) {
    return { mutations: first.mutations.length, sequence: first.manifest.sequence }
  }
  if (method === "readMutations" && Array.isArray(first)) {
    return { segments: first.length }
  }
  if (method === "writeVisibleSnapshot" && first !== undefined) {
    return {
      rows: first.tables.reduce((sum, table) => sum + table.rows.length, 0),
      sequence: first.sequence ?? null,
    }
  }
  return undefined
}

export function summarizeCalls(calls) {
  const summary = {}
  for (const call of calls) {
    const bucket = summary[call.method] ?? { count: 0, ms: 0 }
    bucket.count += 1
    bucket.ms += call.ms
    summary[call.method] = bucket
  }
  return summary
}
