import { createHash } from "node:crypto"
import { ConfigError } from "../errors.js"
import { runGitAllowFailure } from "./git-cli.js"
import { directGitHubEndpoint, gitHubRoutingProblem } from "./native-git-github-atomic.js"
import { resolveRemoteRepository } from "./native-git-remote-identity.js"

const DEFAULT_MAX_PACK_BYTES = 1_048_576
const DEFAULT_MAX_CONTROL_BYTES = 262_144
const DEFAULT_TIMEOUT_MS = 15_000
const CAPABILITY_TTL_MS = 5 * 60_000
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const HEX4 = /^[0-9a-f]{4}$/
const MAX_PKT_LENGTH = 65_520
const SMART_HTTP_USER_AGENT = "gitdb-smart-http/1"

/**
 * Git HTTP config keys whose presence alters how native Git connects to the
 * remote (proxies, custom CAs, client certs, extra headers, cookies). When any
 * of these are configured for the repository, the pooled Node fetch transport
 * falls back to native `git fetch` so custom transport settings are respected
 * and never bypassed or leaked.
 */
const UNSUPPORTED_HTTP_CONFIG_KEYS = new Set([
  "http.proxy",
  "http.proxyauthmethod",
  "http.sslcainfo",
  "http.sslcapath",
  "http.sslcert",
  "http.sslkey",
  "http.sslbackend",
  "http.extraheader",
  "http.cookiefile",
  "http.schannelusesslcainfo",
  "http.pinnedpubkey",
])

/**
 * Opt-in pooled Git smart HTTPS protocol v2 read transport for
 * `remoteAuthoritative` stores targeting a verified direct
 * `https://github.com/<owner>/<repo>[.git]` remote (#65).
 *
 * Uses Git's own `git-upload-pack` protocol v2 service (`GET /info/refs` +
 * `POST /git-upload-pack` with `command=ls-refs` and bounded `command=fetch`),
 * avoiding REST ETag eventual-consistency gaps while reusing pooled HTTPS
 * keep-alive connections and zero network Git subprocesses on unchanged
 * refreshes. Always falls back to native `git fetch` on ineligibility, changed
 * bindings, custom Git HTTP transport settings, redirects, absent refs, budget
 * limits, malformed responses, or any uncertainty.
 *
 * Single-ref publication always stays on native `git push --force-with-lease`
 * (preserving pre-push hooks, exact-lease error classification, and #62
 * receipts).
 */
export type NativeGitGitHubTransportConfig = {
  /**
   * GitHub personal access token or GitHub App installation token with read
   * access to the repository, or a callback returning a fresh token. Sent via
   * HTTP Basic (`x-access-token:<token>`) strictly to the verified direct
   * `https://github.com/<owner>/<repo>.git` endpoint (never followed across
   * redirects, never logged or included in errors).
   */
  readonly token: string | (() => Promise<string> | string)
  /**
   * Whether to fetch bounded advances directly via pooled Git smart HTTPS v2
   * `command=fetch` + `git index-pack --stdin --strict --fix-thin` instead of
   * falling back to a native `git fetch` subprocess. Defaults to `true`.
   */
  readonly packFetch?: boolean
  /**
   * Maximum pack bytes accepted from pooled `command=fetch` before aborting and
   * falling back to native `git fetch`. Defaults to `1_048_576` (1 MiB).
   */
  readonly maxPackBytes?: number
  /**
   * Maximum response bytes accepted for capability discovery and `ls-refs`
   * responses before aborting and falling back to native `git fetch`.
   * Defaults to `262_144` (256 KiB).
   */
  readonly maxControlBytes?: number
  /** Per-request timeout in milliseconds. Defaults to `15_000`. */
  readonly timeoutMs?: number
}

export type NativeGitGitHubTransportStats = {
  /** Number of `GET /info/refs?service=git-upload-pack` capability discovery requests sent. */
  readonly capabilityRequests: number
  /** Number of `POST /git-upload-pack` (`command=ls-refs`) requests sent. */
  readonly lsRefsRequests: number
  /** Number of `ls-refs` calls that returned a valid exact ref OID. */
  readonly lsRefsHits: number
  /** Number of `ls-refs` calls that fell back to native `git fetch`. */
  readonly lsRefsFallbacks: number
  /** Number of `POST /git-upload-pack` (`command=fetch`) requests sent. */
  readonly packFetchRequests: number
  /** Number of pooled pack fetches that passed strict `git index-pack` and verified the tip commit. */
  readonly packFetchesSucceeded: number
  /** Number of pooled pack fetches that fell back to native `git fetch`. */
  readonly packFetchesFallback: number
  /** Total HTTPS requests sent by this pooled transport. */
  readonly httpRequests: number
  /** Total pack bytes imported into the local bare cache via pooled `command=fetch`. */
  readonly packBytesImported: number
}

export type SmartHttpRefCheckResult =
  | { readonly status: "found"; readonly oid: string }
  | { readonly status: "fallback" }

export type SmartHttpPackImportResult =
  | { readonly status: "imported"; readonly packBytes: number }
  | { readonly status: "fallback" }

/**
 * Private hermetic test fixture binding for real local Git smart-HTTP servers.
 * Never exposed in the public API (`src/index.ts`).
 */
export type InternalSmartHttpTestFixture = {
  /** Exact loopback `http://127.0.0.1:<port>/...` endpoint served by real Git smart HTTP v2. */
  readonly allowedLoopbackEndpoint: string
}

const TEST_FIXTURES = new WeakMap<NativeGitGitHubTransportConfig, InternalSmartHttpTestFixture>()

/**
 * Internal test-only helper allowing hermetic tests to exercise the exact
 * Git smart HTTP v2 transport against a local loopback server backed by real
 * `git upload-pack --stateless-rpc`, without adding URL/authority overrides to
 * the public API.
 */
export function attachTestSmartHttpFixture(
  config: NativeGitGitHubTransportConfig,
  fixture: InternalSmartHttpTestFixture,
): void {
  const parsed = new URL(fixture.allowedLoopbackEndpoint)
  if (
    parsed.protocol !== "http:" ||
    (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost")
  ) {
    throw new Error("test smart-HTTP fixture must bind strictly to loopback http://127.0.0.1")
  }
  TEST_FIXTURES.set(config, fixture)
}

type CachedCapabilities = {
  readonly endpoint: string
  readonly authFingerprint: string
  readonly supportsFetch: boolean
  readonly objectFormat: "sha1" | "sha256"
  readonly expiresAt: number
}

type PktLine =
  | { readonly kind: "flush" }
  | { readonly kind: "delim" }
  | { readonly kind: "response-end" }
  | { readonly kind: "data"; readonly payload: Buffer }

export function encodePktLine(data: string | Buffer): Buffer {
  const payload = typeof data === "string" ? Buffer.from(data, "utf8") : data
  const length = payload.length + 4
  if (length > MAX_PKT_LENGTH) {
    throw new Error(`pkt-line payload too large (${payload.length} bytes)`)
  }
  return Buffer.concat([Buffer.from(length.toString(16).padStart(4, "0"), "ascii"), payload])
}

export const PKT_FLUSH = Buffer.from("0000", "ascii")
export const PKT_DELIM = Buffer.from("0001", "ascii")

export function parsePktLines(buffer: Buffer): readonly PktLine[] | null {
  const packets: PktLine[] = []
  let offset = 0
  while (offset < buffer.length) {
    if (offset + 4 > buffer.length) return null
    const header = buffer.subarray(offset, offset + 4).toString("ascii")
    if (!HEX4.test(header)) return null
    offset += 4
    if (header === "0000") {
      packets.push({ kind: "flush" })
      continue
    }
    if (header === "0001") {
      packets.push({ kind: "delim" })
      continue
    }
    if (header === "0002") {
      packets.push({ kind: "response-end" })
      continue
    }
    const len = Number.parseInt(header, 16)
    if (len < 4 || len > MAX_PKT_LENGTH) return null
    const payloadLen = len - 4
    if (offset + payloadLen > buffer.length) return null
    packets.push({ kind: "data", payload: buffer.subarray(offset, offset + payloadLen) })
    offset += payloadLen
  }
  return packets
}

async function readBoundedResponse(response: Response, maxBytes: number): Promise<Buffer | null> {
  const contentLength = response.headers.get("content-length")
  if (contentLength !== null) {
    const parsed = Number(contentLength)
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      await response.body?.cancel().catch(() => undefined)
      return null
    }
  }
  const body = response.body
  if (body === null) {
    return Buffer.alloc(0)
  }
  const reader = body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return null
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
    return Buffer.concat(chunks, total)
  } catch {
    await reader.cancel().catch(() => undefined)
    return null
  }
}

function parseCapabilities(
  packets: readonly PktLine[],
): { readonly supportsFetch: boolean; readonly objectFormat: "sha1" | "sha256" } | null {
  let index = 0
  // Smart HTTP responses begin with `# service=git-upload-pack\n` followed by a flush pkt.
  const first = packets[0]
  if (first !== undefined && first.kind === "data") {
    const text = first.payload.toString("utf8")
    if (text === "# service=git-upload-pack\n") {
      if (packets[1]?.kind !== "flush") return null
      index = 2
    }
  }
  const versionPkt = packets[index]
  if (versionPkt === undefined || versionPkt.kind !== "data") return null
  if (versionPkt.payload.toString("utf8").replace(/\r?\n$/, "") !== "version 2") {
    return null
  }
  index += 1
  let supportsLsRefs = false
  let supportsFetch = false
  let objectFormat: "sha1" | "sha256" = "sha1"
  let sawFlush = false
  for (; index < packets.length; index++) {
    const pkt = packets[index]
    if (pkt === undefined) return null
    if (pkt.kind === "flush") {
      sawFlush = true
      if (index !== packets.length - 1) return null
      break
    }
    if (pkt.kind !== "data") return null
    const line = pkt.payload.toString("utf8").replace(/\r?\n$/, "")
    if (line === "ls-refs" || line.startsWith("ls-refs=")) {
      supportsLsRefs = true
    } else if (line === "fetch" || line.startsWith("fetch=")) {
      supportsFetch = true
    } else if (line.startsWith("object-format=")) {
      const fmt = line.slice("object-format=".length)
      if (fmt === "sha1" || fmt === "sha256") {
        objectFormat = fmt
      } else {
        return null
      }
    }
  }
  if (!sawFlush || !supportsLsRefs) return null
  return { objectFormat, supportsFetch }
}

function parseLsRefsExact(
  packets: readonly PktLine[],
  fullRef: string,
  expectedOidLen: number,
): { readonly found: boolean; readonly oid: string | null } | null {
  let matchedOid: string | null = null
  let sawFlush = false
  for (let i = 0; i < packets.length; i++) {
    const pkt = packets[i]
    if (pkt === undefined) return null
    if (pkt.kind === "flush") {
      sawFlush = true
      if (i !== packets.length - 1) return null
      break
    }
    if (pkt.kind !== "data") return null
    const line = pkt.payload.toString("utf8").replace(/\r?\n$/, "")
    const firstSpace = line.indexOf(" ")
    if (firstSpace < 0) return null
    const oid = line.slice(0, firstSpace)
    if (oid.length !== expectedOidLen || !OBJECT_ID.test(oid)) return null
    const rest = line.slice(firstSpace + 1)
    const nextSpace = rest.indexOf(" ")
    const refName = nextSpace < 0 ? rest : rest.slice(0, nextSpace)
    if (refName !== fullRef) continue
    if (matchedOid !== null) {
      // Duplicate exact ref advertisement is malformed.
      return null
    }
    matchedOid = oid
  }
  if (!sawFlush) return null
  return matchedOid === null ? { found: false, oid: null } : { found: true, oid: matchedOid }
}

function parseFetchPack(packets: readonly PktLine[], maxPackBytes: number): Buffer | null {
  let index = 0
  // Advance to the `packfile\n` section. Refuse shallow-info responses.
  let inPackfile = false
  while (index < packets.length) {
    const pkt = packets[index]
    index += 1
    if (pkt === undefined) return null
    if (pkt.kind === "data") {
      const text = pkt.payload.toString("utf8").replace(/\r?\n$/, "")
      if (text === "packfile") {
        inPackfile = true
        break
      }
      if (text === "shallow-info") {
        return null
      }
    } else if (pkt.kind === "flush") {
      return null
    }
  }
  if (!inPackfile) return null

  const packChunks: Buffer[] = []
  let packBytes = 0
  let sawFlush = false
  for (; index < packets.length; index++) {
    const pkt = packets[index]
    if (pkt === undefined) return null
    if (pkt.kind === "flush") {
      sawFlush = true
      if (index !== packets.length - 1) return null
      break
    }
    if (pkt.kind !== "data" || pkt.payload.length < 1) return null
    const channel = pkt.payload[0]
    if (channel === 1) {
      const slice = pkt.payload.subarray(1)
      packBytes += slice.length
      if (packBytes > maxPackBytes) return null
      packChunks.push(slice)
    } else if (channel === 2) {
      // Progress message on sideband 2: ignore.
    } else {
      // Sideband 3 (fatal error) or unknown channel: abort and fall back.
      return null
    }
  }
  if (!sawFlush || packBytes < 32) return null
  const pack = Buffer.concat(packChunks, packBytes)
  // Valid Git packfile starts with 4-byte ASCII "PACK".
  if (pack[0] !== 0x50 || pack[1] !== 0x41 || pack[2] !== 0x43 || pack[3] !== 0x4b) {
    return null
  }
  return pack
}

async function hasCustomHttpTransportSettings(input: {
  readonly cacheDir: string
  readonly gitBinary: string
}): Promise<boolean> {
  if (
    process.env["GIT_HTTP_PROXY"] ||
    process.env["HTTPS_PROXY"] ||
    process.env["https_proxy"] ||
    process.env["HTTP_PROXY"] ||
    process.env["http_proxy"] ||
    process.env["ALL_PROXY"] ||
    process.env["all_proxy"] ||
    process.env["GIT_SSL_CAINFO"] ||
    process.env["GIT_SSL_CAPATH"] ||
    process.env["GIT_SSL_CERT"] ||
    process.env["GIT_SSL_KEY"]
  ) {
    return true
  }
  const listed = await runGitAllowFailure(
    ["--git-dir", input.cacheDir, "config", "--null", "--get-regexp", "^http\\."],
    { env: { GIT_CONFIG: undefined }, gitBinary: input.gitBinary },
  )
  if (listed.signal !== null || (listed.exitCode !== 0 && listed.exitCode !== 1)) {
    return true
  }
  if (listed.exitCode === 1) return false
  for (const entry of listed.stdout.toString("utf8").split("\0")) {
    if (entry.length === 0) continue
    const nl = entry.indexOf("\n")
    const fullKey = (nl < 0 ? entry : entry.slice(0, nl)).toLowerCase()
    const value = nl < 0 ? "" : entry.slice(nl + 1).trim()
    if (value.length === 0) continue
    // Normalize `http.<url>.<key>` -> `http.<key>`
    const lastDot = fullKey.lastIndexOf(".")
    const leaf = lastDot >= 0 ? `http.${fullKey.slice(lastDot + 1)}` : fullKey
    if (UNSUPPORTED_HTTP_CONFIG_KEYS.has(leaf)) {
      return true
    }
  }
  return false
}

function validatePositiveInt(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ConfigError(`native Git githubTransport.${name} must be a positive integer`)
  }
  return value
}

export class NativeGitGitHubTransport {
  readonly #cacheDir: string
  readonly #gitBinary: string
  readonly #remote: string
  readonly #ref: string
  readonly #token: string | (() => Promise<string> | string)
  readonly #packFetch: boolean
  readonly #maxPackBytes: number
  readonly #maxControlBytes: number
  readonly #timeoutMs: number
  readonly #testFixture: InternalSmartHttpTestFixture | null

  #capabilities: CachedCapabilities | null = null
  #stats = {
    capabilityRequests: 0,
    httpRequests: 0,
    lsRefsFallbacks: 0,
    lsRefsHits: 0,
    lsRefsRequests: 0,
    packBytesImported: 0,
    packFetchRequests: 0,
    packFetchesFallback: 0,
    packFetchesSucceeded: 0,
  }

  constructor(input: {
    readonly cacheDir: string
    readonly gitBinary: string
    readonly remote: string
    readonly ref: string
    readonly config: NativeGitGitHubTransportConfig
  }) {
    const { config } = input
    if (typeof config.token !== "string" && typeof config.token !== "function") {
      throw new ConfigError(
        "native Git githubTransport.token must be a non-empty string or token callback",
      )
    }
    if (typeof config.token === "string" && config.token.trim().length === 0) {
      throw new ConfigError("native Git githubTransport.token must not be empty")
    }
    this.#cacheDir = input.cacheDir
    this.#gitBinary = input.gitBinary
    this.#remote = input.remote
    this.#ref = input.ref
    this.#token = config.token
    this.#packFetch = config.packFetch ?? true
    this.#maxPackBytes = validatePositiveInt(
      "maxPackBytes",
      config.maxPackBytes,
      DEFAULT_MAX_PACK_BYTES,
    )
    this.#maxControlBytes = validatePositiveInt(
      "maxControlBytes",
      config.maxControlBytes,
      DEFAULT_MAX_CONTROL_BYTES,
    )
    this.#timeoutMs = validatePositiveInt("timeoutMs", config.timeoutMs, DEFAULT_TIMEOUT_MS)
    this.#testFixture = TEST_FIXTURES.get(config) ?? null
  }

  get packFetchEnabled(): boolean {
    return this.#packFetch
  }

  stats(): NativeGitGitHubTransportStats {
    return { ...this.#stats }
  }

  /**
   * Resolves the eligible direct Git smart-HTTP endpoint from the cache's live
   * Git configuration on every call. Returns `null` on any ineligibility,
   * changed binding, `insteadOf` rewrite, disabled TLS verification, or custom
   * Git HTTP transport setting.
   */
  async #resolveEligibleEndpoint(): Promise<string | null> {
    if (this.#testFixture !== null) {
      const resolved = await resolveRemoteRepository({
        cacheDir: this.#cacheDir,
        gitBinary: this.#gitBinary,
        remote: this.#remote,
      })
      if (
        resolved.status !== "verified" ||
        resolved.endpoint !== this.#remote ||
        resolved.endpoint !== this.#testFixture.allowedLoopbackEndpoint
      ) {
        return null
      }
      const routing = await gitHubRoutingProblem({
        cacheDir: this.#cacheDir,
        canonical: resolved.endpoint,
        gitBinary: this.#gitBinary,
      })
      if (routing !== null) return null
      if (
        await hasCustomHttpTransportSettings({
          cacheDir: this.#cacheDir,
          gitBinary: this.#gitBinary,
        })
      ) {
        return null
      }
      return resolved.endpoint
    }

    const direct = await directGitHubEndpoint({
      cacheDir: this.#cacheDir,
      gitBinary: this.#gitBinary,
      remote: this.#remote,
    })
    if ("problem" in direct) return null
    if (
      await hasCustomHttpTransportSettings({
        cacheDir: this.#cacheDir,
        gitBinary: this.#gitBinary,
      })
    ) {
      return null
    }
    return direct.canonical
  }

  async #resolveAuth(): Promise<{ readonly header: string; readonly fingerprint: string } | null> {
    try {
      const raw = typeof this.#token === "function" ? await this.#token() : this.#token
      if (typeof raw !== "string" || raw.trim().length === 0) return null
      const encoded = Buffer.from(`x-access-token:${raw}`, "utf8").toString("base64")
      const fingerprint = createHash("sha256").update(raw, "utf8").digest("hex")
      return { fingerprint, header: `Basic ${encoded}` }
    } catch {
      return null
    }
  }

  async #ensureCapabilities(
    endpoint: string,
    auth: { readonly header: string; readonly fingerprint: string },
  ): Promise<CachedCapabilities | null> {
    const now = Date.now()
    if (
      this.#capabilities !== null &&
      this.#capabilities.endpoint === endpoint &&
      this.#capabilities.authFingerprint === auth.fingerprint &&
      this.#capabilities.expiresAt > now
    ) {
      return this.#capabilities
    }
    this.#capabilities = null
    this.#stats.capabilityRequests += 1
    this.#stats.httpRequests += 1
    let response: Response
    try {
      response = await fetch(`${endpoint}/info/refs?service=git-upload-pack`, {
        headers: {
          Accept: "application/x-git-upload-pack-advertisement",
          Authorization: auth.header,
          "Cache-Control": "no-cache",
          "Git-Protocol": "version=2",
          Pragma: "no-cache",
          "User-Agent": SMART_HTTP_USER_AGENT,
        },
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(this.#timeoutMs),
      })
    } catch {
      // Never rethrow raw fetch exceptions that may carry auth or URL context.
      return null
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined)
      return null
    }
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? ""
    if (!contentType.startsWith("application/x-git-upload-pack-advertisement")) {
      await response.body?.cancel().catch(() => undefined)
      return null
    }
    const body = await readBoundedResponse(response, this.#maxControlBytes)
    if (body === null) return null
    const packets = parsePktLines(body)
    if (packets === null) return null
    const parsed = parseCapabilities(packets)
    if (parsed === null) return null
    const cached: CachedCapabilities = {
      authFingerprint: auth.fingerprint,
      endpoint,
      expiresAt: Date.now() + CAPABILITY_TTL_MS,
      objectFormat: parsed.objectFormat,
      supportsFetch: parsed.supportsFetch,
    }
    this.#capabilities = cached
    return cached
  }

  /**
   * Queries Git's own `git-upload-pack` protocol v2 `ls-refs` for the exact
   * full database ref. Never caches or reuses an observed OID across calls.
   * Returns `{ status: "fallback" }` on any ineligibility, absent ref,
   * redirect, malformed packet, timeout, or transport error.
   */
  async checkRef(): Promise<SmartHttpRefCheckResult> {
    const endpoint = await this.#resolveEligibleEndpoint()
    if (endpoint === null) {
      this.#stats.lsRefsFallbacks += 1
      return { status: "fallback" }
    }
    const auth = await this.#resolveAuth()
    if (auth === null) {
      this.#stats.lsRefsFallbacks += 1
      return { status: "fallback" }
    }
    const caps = await this.#ensureCapabilities(endpoint, auth)
    if (caps === null) {
      this.#stats.lsRefsFallbacks += 1
      return { status: "fallback" }
    }

    const requestBody = Buffer.concat([
      encodePktLine("command=ls-refs\n"),
      PKT_DELIM,
      encodePktLine(`ref-prefix ${this.#ref}\n`),
      PKT_FLUSH,
    ])
    this.#stats.lsRefsRequests += 1
    this.#stats.httpRequests += 1
    let response: Response
    try {
      response = await fetch(`${endpoint}/git-upload-pack`, {
        body: requestBody,
        headers: {
          Accept: "application/x-git-upload-pack-result",
          Authorization: auth.header,
          "Cache-Control": "no-cache",
          "Content-Type": "application/x-git-upload-pack-request",
          "Git-Protocol": "version=2",
          Pragma: "no-cache",
          "User-Agent": SMART_HTTP_USER_AGENT,
        },
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(this.#timeoutMs),
      })
    } catch {
      this.#capabilities = null
      this.#stats.lsRefsFallbacks += 1
      return { status: "fallback" }
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined)
      this.#capabilities = null
      this.#stats.lsRefsFallbacks += 1
      return { status: "fallback" }
    }
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? ""
    if (!contentType.startsWith("application/x-git-upload-pack-result")) {
      await response.body?.cancel().catch(() => undefined)
      this.#capabilities = null
      this.#stats.lsRefsFallbacks += 1
      return { status: "fallback" }
    }
    const body = await readBoundedResponse(response, this.#maxControlBytes)
    if (body === null) {
      this.#stats.lsRefsFallbacks += 1
      return { status: "fallback" }
    }
    const packets = parsePktLines(body)
    if (packets === null) {
      this.#stats.lsRefsFallbacks += 1
      return { status: "fallback" }
    }
    const expectedOidLen = caps.objectFormat === "sha256" ? 64 : 40
    const parsed = parseLsRefsExact(packets, this.#ref, expectedOidLen)
    if (parsed === null || !parsed.found || parsed.oid === null) {
      // Absent ref or malformed response falls back to native `git fetch`.
      this.#stats.lsRefsFallbacks += 1
      return { status: "fallback" }
    }
    this.#stats.lsRefsHits += 1
    return { oid: parsed.oid, status: "found" }
  }

  /**
   * Fetches a bounded pack for `wantOid` (negotiating `haveOid` when present in
   * the local bare cache) via pooled Git smart HTTPS v2 `command=fetch`, and
   * verifies + indexes it strictly into the local bare cache with
   * `git index-pack --stdin --strict --fix-thin` without touching any ref.
   */
  async fetchPack(input: {
    readonly wantOid: string
    readonly haveOid: string | null
    readonly durableConfig: readonly string[]
  }): Promise<SmartHttpPackImportResult> {
    if (!this.#packFetch || !OBJECT_ID.test(input.wantOid)) {
      this.#stats.packFetchesFallback += 1
      return { status: "fallback" }
    }
    const endpoint = await this.#resolveEligibleEndpoint()
    if (endpoint === null) {
      this.#stats.packFetchesFallback += 1
      return { status: "fallback" }
    }
    const auth = await this.#resolveAuth()
    if (auth === null) {
      this.#stats.packFetchesFallback += 1
      return { status: "fallback" }
    }
    const caps = await this.#ensureCapabilities(endpoint, auth)
    if (caps === null || !caps.supportsFetch) {
      this.#stats.packFetchesFallback += 1
      return { status: "fallback" }
    }

    const parts: Buffer[] = [
      encodePktLine("command=fetch\n"),
      PKT_DELIM,
      encodePktLine("no-progress\n"),
      encodePktLine("ofs-delta\n"),
      encodePktLine(`want ${input.wantOid}\n`),
    ]
    if (input.haveOid !== null && OBJECT_ID.test(input.haveOid)) {
      parts.push(encodePktLine(`have ${input.haveOid}\n`))
    }
    parts.push(encodePktLine("done\n"), PKT_FLUSH)

    this.#stats.packFetchRequests += 1
    this.#stats.httpRequests += 1
    let response: Response
    try {
      response = await fetch(`${endpoint}/git-upload-pack`, {
        body: Buffer.concat(parts),
        headers: {
          Accept: "application/x-git-upload-pack-result",
          Authorization: auth.header,
          "Cache-Control": "no-cache",
          "Content-Type": "application/x-git-upload-pack-request",
          "Git-Protocol": "version=2",
          Pragma: "no-cache",
          "User-Agent": SMART_HTTP_USER_AGENT,
        },
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(this.#timeoutMs),
      })
    } catch {
      this.#capabilities = null
      this.#stats.packFetchesFallback += 1
      return { status: "fallback" }
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined)
      this.#capabilities = null
      this.#stats.packFetchesFallback += 1
      return { status: "fallback" }
    }
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? ""
    if (!contentType.startsWith("application/x-git-upload-pack-result")) {
      await response.body?.cancel().catch(() => undefined)
      this.#capabilities = null
      this.#stats.packFetchesFallback += 1
      return { status: "fallback" }
    }
    // Enforce hard byte cap while streaming before buffering.
    const body = await readBoundedResponse(response, this.#maxPackBytes + this.#maxControlBytes)
    if (body === null) {
      this.#stats.packFetchesFallback += 1
      return { status: "fallback" }
    }
    const packets = parsePktLines(body)
    if (packets === null) {
      this.#stats.packFetchesFallback += 1
      return { status: "fallback" }
    }
    const pack = parseFetchPack(packets, this.#maxPackBytes)
    if (pack === null) {
      this.#stats.packFetchesFallback += 1
      return { status: "fallback" }
    }
    const indexed = await runGitAllowFailure(
      [
        ...input.durableConfig,
        "--git-dir",
        this.#cacheDir,
        "index-pack",
        "--stdin",
        "--strict",
        "--fix-thin",
      ],
      { gitBinary: this.#gitBinary, input: pack },
    )
    if (indexed.exitCode !== 0 || indexed.signal !== null) {
      this.#stats.packFetchesFallback += 1
      return { status: "fallback" }
    }
    this.#stats.packFetchesSucceeded += 1
    this.#stats.packBytesImported += pack.length
    return { packBytes: pack.length, status: "imported" }
  }
}
