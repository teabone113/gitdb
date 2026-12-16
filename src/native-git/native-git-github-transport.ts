import { createHash } from "node:crypto"
import { access } from "node:fs/promises"
import { join } from "node:path"
import { ConfigError } from "../errors.js"
import { runGitAllowFailure } from "./git-cli.js"
import { canonicalGitHubEndpoint } from "./native-git-github-atomic.js"

const DEFAULT_MAX_PACK_BYTES = 1_048_576
const DEFAULT_MAX_CONTROL_BYTES = 262_144
const DEFAULT_TIMEOUT_MS = 15_000
const CAPABILITY_TTL_MS = 5 * 60_000
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const HEX4 = /^[0-9a-f]{4}$/
const CAPABILITY_KEY = /^[a-z0-9][a-z0-9._-]*$/
const MAX_PKT_LENGTH = 65_520
const SMART_HTTP_USER_AGENT = "gitdb-smart-http/1"
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true })

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/**
 * Git `http.*` variable names that do not alter routing, trust, proxies, DNS
 * resolution, headers, cookies, or TLS validation when set to safe values.
 * Every other `http.*` variable applying to the target URL causes the pooled
 * Node fetch transport to fall back to native `git fetch` so custom native
 * Git transport policy is never bypassed.
 */
const SAFE_PASSTHROUGH_HTTP_KEYS = new Set([
  "postbuffer",
  "lowspeedlimit",
  "lowspeedtime",
  "maxrequests",
])

const NODE_TLS_FLAG_PATTERN =
  /(?:^|\s)--(?:no-)?(?:use-(?:openssl|system|bundled)-ca|tls-|openssl-)/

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
    // Node's ASCII decoder discards the high bit. Preserve every byte
    // until HEX4 has checked the header.
    const header = buffer.toString("latin1", offset, offset + 4)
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

function parsePktTextLine(payload: Buffer): string | null {
  let text: string
  try {
    text = UTF8_DECODER.decode(payload)
  } catch {
    return null
  }
  const line = text.endsWith("\n") ? text.slice(0, -1) : text
  if (line.length === 0) return null
  if (line.includes("\n") || line.includes("\r") || line.includes("\0")) return null
  if (line === "ERR" || line.startsWith("ERR ")) return null
  return line
}

export function parseCapabilities(
  packets: readonly PktLine[],
): { readonly supportsFetch: boolean; readonly objectFormat: "sha1" | "sha256" } | null {
  // Smart HTTP GET /info/refs?service=git-upload-pack must begin with
  // `# service=git-upload-pack\n` followed by a flush-pkt (`0000`).
  const first = packets[0]
  if (first === undefined || first.kind !== "data") return null
  if (first.payload.toString("utf8") !== "# service=git-upload-pack\n") return null
  if (packets[1]?.kind !== "flush") return null

  let index = 2
  const versionPkt = packets[index]
  if (versionPkt === undefined || versionPkt.kind !== "data") return null
  if (parsePktTextLine(versionPkt.payload) !== "version 2") {
    return null
  }
  index += 1
  let supportsLsRefs = false
  let supportsFetch = false
  let objectFormat: "sha1" | "sha256" | null = null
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
    const line = parsePktTextLine(pkt.payload)
    if (line === null) return null
    const eq = line.indexOf("=")
    const key = eq < 0 ? line : line.slice(0, eq)
    if (!CAPABILITY_KEY.test(key)) return null
    if (eq >= 0) {
      const value = line.slice(eq + 1)
      if (value.length === 0 || hasControlChar(value)) return null
    }
    if (key === "ls-refs") {
      supportsLsRefs = true
    } else if (key === "fetch") {
      supportsFetch = true
    } else if (key === "object-format") {
      if (eq < 0) return null
      const fmt = line.slice(eq + 1)
      if (fmt !== "sha1" && fmt !== "sha256") return null
      if (objectFormat !== null && objectFormat !== fmt) return null
      objectFormat = fmt
    }
  }
  if (!sawFlush || !supportsLsRefs) return null
  return { objectFormat: objectFormat ?? "sha1", supportsFetch }
}

export function parseLsRefsExact(
  packets: readonly PktLine[],
  fullRef: string,
  expectedOidLen: number,
): { readonly found: boolean; readonly oid: string | null } | null {
  let matchedOid: string | null = null
  const seenRefs = new Set<string>()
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
    const line = parsePktTextLine(pkt.payload)
    if (line === null) return null
    const parts = line.split(" ")
    if (parts.length < 2) return null
    const oid = parts[0] as string
    const refName = parts[1] as string
    if (oid.length !== expectedOidLen || !OBJECT_ID.test(oid)) return null
    if (refName.length === 0 || hasControlChar(refName)) return null
    if (seenRefs.has(refName)) {
      // Duplicate ref advertisement is malformed.
      return null
    }
    seenRefs.add(refName)

    for (let a = 2; a < parts.length; a++) {
      const attr = parts[a] as string
      if (attr.length === 0 || hasControlChar(attr)) return null
      if (attr.startsWith("symref-target:")) {
        const target = attr.slice("symref-target:".length)
        if (target.length === 0 || hasControlChar(target)) return null
        // A symbolic database ref must be handled by native Git.
        if (refName === fullRef) return null
      } else if (attr.startsWith("peeled:")) {
        const peeledOid = attr.slice("peeled:".length)
        if (peeledOid.length !== expectedOidLen || !OBJECT_ID.test(peeledOid)) return null
      } else {
        // Unknown or malformed ref-attribute.
        return null
      }
    }

    if (refName === fullRef) {
      matchedOid = oid
    }
  }
  if (!sawFlush) return null
  return matchedOid === null ? { found: false, oid: null } : { found: true, oid: matchedOid }
}

function isValidAckLine(line: string, expectedOidLen: number): boolean {
  if (line === "NAK" || line === "ready") return true
  if (!line.startsWith("ACK ")) return false
  const parts = line.split(" ")
  if (parts.length !== 2 && parts.length !== 3) return false
  const oid = parts[1] as string
  if (oid.length !== expectedOidLen || !OBJECT_ID.test(oid)) return false
  if (parts.length === 3 && parts[2] !== "common" && parts[2] !== "ready") return false
  return true
}

export function parseFetchPack(
  packets: readonly PktLine[],
  maxPackBytes: number,
  expectedOidLen = 40,
): Buffer | null {
  let index = 0
  let sawAcknowledgments = false
  let inPackfile = false

  while (index < packets.length) {
    const pkt = packets[index]
    index += 1
    if (pkt === undefined || pkt.kind !== "data") return null
    const header = parsePktTextLine(pkt.payload)
    if (header === null) return null

    if (header === "acknowledgments" && !sawAcknowledgments) {
      sawAcknowledgments = true
      let sawDelim = false
      while (index < packets.length) {
        const ackPkt = packets[index]
        index += 1
        if (ackPkt === undefined) return null
        if (ackPkt.kind === "delim") {
          sawDelim = true
          break
        }
        if (ackPkt.kind !== "data") return null
        const ackLine = parsePktTextLine(ackPkt.payload)
        if (ackLine === null || !isValidAckLine(ackLine, expectedOidLen)) return null
      }
      if (!sawDelim) return null
      continue
    }

    if (header === "packfile") {
      inPackfile = true
      break
    }

    // Refuse shallow-info, wanted-refs, packfile-uris, ERR, duplicate
    // acknowledgments, or any unexpected section.
    return null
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
  const minPackBytes = 12 + expectedOidLen / 2
  if (!sawFlush || packBytes < minPackBytes) return null
  const pack = Buffer.concat(packChunks, packBytes)
  // Valid Git packfile starts with 4-byte ASCII "PACK".
  if (pack[0] !== 0x50 || pack[1] !== 0x41 || pack[2] !== 0x43 || pack[3] !== 0x4b) {
    return null
  }
  return pack
}

type UrlRewriteRule = { readonly base: string; readonly prefix: string }

function rewriteUrlLongestPrefix(
  url: string,
  rules: readonly UrlRewriteRule[],
): string | null | undefined {
  let best: UrlRewriteRule | undefined
  let tie = false
  for (const rule of rules) {
    if (!url.startsWith(rule.prefix)) continue
    if (best === undefined || rule.prefix.length > best.prefix.length) {
      best = rule
      tie = false
    } else if (rule.prefix.length === best.prefix.length && rule.base !== best.base) {
      tie = true
    }
  }
  if (best === undefined) return null
  if (tie) return undefined
  return best.base + url.slice(best.prefix.length)
}

function defaultPortForProtocol(protocol: string): string {
  if (protocol === "https:") return "443"
  if (protocol === "http:") return "80"
  return ""
}

/**
 * Conservatively checks whether a Git `http.<pattern>.<key>` subsection may
 * match any of `targets` under Git's `urlmatch` rules. Unparseable patterns
 * or wildcard hosts are treated as matching so custom policy is never missed.
 */
function httpPatternMayMatch(pattern: string, targets: readonly URL[]): boolean {
  // Git normalizes escaped unreserved characters while URL.pathname
  // keeps them encoded. Leave ambiguous URL matching to Git.
  if (pattern.includes("%")) return true
  let parsed: URL
  try {
    parsed = new URL(pattern)
  } catch {
    return true
  }
  const patProtocol = parsed.protocol.toLowerCase()
  const patHost = parsed.hostname.toLowerCase()
  const patPort = parsed.port || defaultPortForProtocol(patProtocol)
  const patPath = parsed.pathname.replace(/\/+$/, "").toLowerCase()

  for (const target of targets) {
    const tgtProtocol = target.protocol.toLowerCase()
    if (patProtocol !== tgtProtocol) continue
    const tgtHost = target.hostname.toLowerCase()
    if (!patHost.includes("*") && patHost !== tgtHost) continue
    const tgtPort = target.port || defaultPortForProtocol(tgtProtocol)
    if (patPort !== tgtPort) continue
    if (patPath.length === 0) return true
    const tgtPath = target.pathname.replace(/\/+$/, "").toLowerCase()
    if (tgtPath === patPath || tgtPath.startsWith(`${patPath}/`) || tgtPath.startsWith(patPath)) {
      return true
    }
  }
  return false
}

function isSafeHttpConfigValue(leaf: string, hasValue: boolean, value: string): boolean {
  const trimmed = value.trim().toLowerCase()
  if (leaf === "sslverify") {
    return (
      !hasValue || trimmed === "true" || trimmed === "yes" || trimmed === "on" || trimmed === "1"
    )
  }
  if (leaf === "followredirects") {
    return (
      hasValue &&
      (trimmed === "false" ||
        trimmed === "0" ||
        trimmed === "no" ||
        trimmed === "off" ||
        trimmed === "initial")
    )
  }
  if (leaf === "proactiveauth") {
    return (
      hasValue &&
      (trimmed === "basic" ||
        trimmed === "auto" ||
        trimmed === "none" ||
        trimmed === "false" ||
        trimmed === "0" ||
        trimmed === "no" ||
        trimmed === "off" ||
        trimmed === "")
    )
  }
  if (SAFE_PASSTHROUGH_HTTP_KEYS.has(leaf)) {
    return true
  }
  // Empty explicit value (e.g. `http.proxy = `) is a reset/no-op; any
  // non-empty value or implicit boolean true on an unallowlisted key falls
  // back to native Git.
  return hasValue && trimmed.length === 0
}

// Node accepts underscores for hyphens in option names.
function hasTlsFlag(options: string): boolean {
  return NODE_TLS_FLAG_PATTERN.test(options.replaceAll("_", "-"))
}

function hasUnsupportedTransportEnv(protocol: "http" | "https"): boolean {
  const allowProtocol = process.env["GIT_ALLOW_PROTOCOL"]
  if (allowProtocol !== undefined) {
    const allowed = allowProtocol.split(":")
    if (!allowed.includes(protocol)) return true
  }
  if (process.env["GIT_SMART_HTTP"] === "0") return true
  if (process.env["GIT_NAMESPACE"]) return true
  if (
    process.env["GIT_HTTP_PROXY"] ||
    process.env["HTTPS_PROXY"] ||
    process.env["https_proxy"] ||
    process.env["HTTP_PROXY"] ||
    process.env["http_proxy"] ||
    process.env["ALL_PROXY"] ||
    process.env["all_proxy"] ||
    process.env["GIT_SSL_NO_VERIFY"] ||
    process.env["GIT_SSL_CAINFO"] ||
    process.env["GIT_SSL_CAPATH"] ||
    process.env["GIT_SSL_CERT"] ||
    process.env["GIT_SSL_KEY"] ||
    process.env["GIT_SSL_CIPHER_LIST"] ||
    process.env["GIT_SSL_VERSION"] ||
    process.env["GIT_SSL_BACKEND"] ||
    process.env["GIT_HTTP_USER_AGENT"]
  ) {
    return true
  }
  if (protocol === "https") {
    const rejectUnauthorized = process.env["NODE_TLS_REJECT_UNAUTHORIZED"]
    if (
      rejectUnauthorized !== undefined &&
      rejectUnauthorized !== "" &&
      rejectUnauthorized !== "1"
    ) {
      return true
    }
    if (
      process.env["NODE_USE_SYSTEM_CA"] ||
      process.env["OPENSSL_CONF"] ||
      process.env["NODE_EXTRA_CA_CERTS"] ||
      process.env["SSL_CERT_FILE"] ||
      process.env["SSL_CERT_DIR"]
    ) {
      return true
    }
    const nodeOptions = process.env["NODE_OPTIONS"]
    // Node processes quoted strings and escapes in NODE_OPTIONS before
    // parsing flags. Leave these ambiguous command lines to native Git.
    if (
      nodeOptions !== undefined &&
      (nodeOptions.includes('"') || nodeOptions.includes("\\") || hasTlsFlag(nodeOptions))
    ) {
      return true
    }
    for (const arg of process.execArgv) {
      if (hasTlsFlag(arg)) return true
    }
  }
  return false
}

/**
 * Verifies in one `git config` subprocess that native Git's transport policy
 * (protocol allow/version, `insteadOf`/`pushInsteadOf` on both original and
 * canonical URLs, `remote.<url>.*` overrides, and `http.*` / `http.<url>.*`
 * trust, proxy, DNS, and header settings) is proven equivalent to the pooled
 * smart-HTTP client. Returns `false` on any custom policy or uncertainty.
 */
async function hasEquivalentNativeGitTransportPolicy(input: {
  readonly cacheDir: string
  readonly gitBinary: string
  readonly originalUrl: string
  readonly canonicalUrl: string
  readonly protocol: "http" | "https"
}): Promise<boolean> {
  if (hasUnsupportedTransportEnv(input.protocol)) return false

  let targetUrls: readonly URL[]
  try {
    targetUrls =
      input.originalUrl === input.canonicalUrl
        ? [new URL(input.originalUrl)]
        : [new URL(input.originalUrl), new URL(input.canonicalUrl)]
  } catch {
    return false
  }

  const listed = await runGitAllowFailure(
    [
      "--git-dir",
      input.cacheDir,
      "config",
      "--null",
      "--get-regexp",
      "^(url\\.|http\\.|protocol\\.|remote\\.)",
    ],
    { env: { GIT_CONFIG: undefined }, gitBinary: input.gitBinary },
  )
  if (listed.signal !== null || (listed.exitCode !== 0 && listed.exitCode !== 1)) {
    return false
  }
  if (listed.exitCode === 1) {
    return true
  }

  const insteadOf: UrlRewriteRule[] = []
  const pushInsteadOf: UrlRewriteRule[] = []
  let protocolAllow: string | undefined
  let schemeAllow: string | undefined
  let protocolVersion: string | undefined

  for (const entry of listed.stdout.toString("utf8").split("\0")) {
    if (entry.length === 0) continue
    const nl = entry.indexOf("\n")
    const hasValue = nl >= 0
    const key = hasValue ? entry.slice(0, nl) : entry
    const value = hasValue ? entry.slice(nl + 1) : ""

    if (key.startsWith("url.")) {
      const dot = key.lastIndexOf(".")
      if (dot <= "url.".length || !hasValue || value.length === 0) continue
      const base = key.slice("url.".length, dot)
      const variable = key.slice(dot + 1).toLowerCase()
      if (variable === "insteadof") insteadOf.push({ base, prefix: value })
      else if (variable === "pushinsteadof") pushInsteadOf.push({ base, prefix: value })
      continue
    }

    if (key.startsWith("remote.")) {
      const dot = key.lastIndexOf(".")
      if (dot <= "remote.".length) continue
      const subsection = key.slice("remote.".length, dot)
      if (subsection === input.originalUrl || subsection === input.canonicalUrl) {
        return false
      }
      continue
    }

    if (key.startsWith("protocol.")) {
      const rest = key.slice("protocol.".length)
      const dot = rest.lastIndexOf(".")
      if (dot < 0) {
        const variable = rest.toLowerCase()
        if (variable === "allow") protocolAllow = hasValue ? value : "true"
        else if (variable === "version") protocolVersion = hasValue ? value : ""
      } else {
        const scheme = rest.slice(0, dot).toLowerCase()
        const variable = rest.slice(dot + 1).toLowerCase()
        if (scheme === input.protocol && variable === "allow") {
          schemeAllow = hasValue ? value : "true"
        }
      }
      continue
    }

    if (key.startsWith("http.")) {
      const rest = key.slice("http.".length)
      const dot = rest.lastIndexOf(".")
      const pattern = dot < 0 ? null : rest.slice(0, dot)
      const leaf = (dot < 0 ? rest : rest.slice(dot + 1)).toLowerCase()
      if (pattern === null || httpPatternMayMatch(pattern, targetUrls)) {
        if (!isSafeHttpConfigValue(leaf, hasValue, value)) {
          return false
        }
      }
    }
  }

  // Enforce protocol allow & version policy.
  const effectiveAllow = schemeAllow ?? protocolAllow
  if (effectiveAllow !== undefined) {
    const normalized = effectiveAllow.trim().toLowerCase()
    if (normalized === "always") {
      // Explicitly allowed.
    } else if (normalized === "user") {
      if (process.env["GIT_PROTOCOL_FROM_USER"] === "0") return false
    } else {
      return false
    }
  }
  if (protocolVersion !== undefined) {
    const trimmedVersion = protocolVersion.trim()
    if (trimmedVersion.length > 0 && trimmedVersion !== "2") return false
  }

  // Ensure neither the original remote URL nor the canonical URL is rewritten
  // by `insteadOf` or `pushInsteadOf`.
  const urlsToCheck =
    input.originalUrl === input.canonicalUrl
      ? [input.originalUrl]
      : [input.originalUrl, input.canonicalUrl]
  for (const url of urlsToCheck) {
    const fetchRewritten = rewriteUrlLongestPrefix(url, insteadOf)
    if (fetchRewritten === undefined || (fetchRewritten !== null && fetchRewritten !== url)) {
      return false
    }
    const pushRewritten = rewriteUrlLongestPrefix(url, pushInsteadOf)
    if (pushRewritten === undefined || (pushRewritten !== null && pushRewritten !== url)) {
      return false
    }
  }

  return true
}

/**
 * Verifies that `tipOid` is a real commit in `cacheDir` and that every object
 * (commit, tree, subtree, blob) reachable from `tipOid` outside `trustedStopOid`
 * exists in the local object store, using raw history (no replace refs, no
 * grafts, no commit-graph, no lazy fetch). Only native Git can negotiate
 * shallow boundaries. A pooled import always requires full history.
 */
export async function verifyRawCommitConnectivity(input: {
  readonly cacheDir: string
  readonly gitBinary: string
  readonly tipOid: string
  readonly trustedStopOid: string | null
  readonly afterNativeFetch?: boolean
}): Promise<boolean> {
  if (!OBJECT_ID.test(input.tipOid)) return false
  if (input.trustedStopOid !== null && !OBJECT_ID.test(input.trustedStopOid)) return false
  if (!input.afterNativeFetch) {
    if (process.env["GIT_SHALLOW_FILE"]) return false
    const isShallow = await access(join(input.cacheDir, "shallow")).then(
      () => true,
      () => false,
    )
    if (isShallow) return false
  }

  const rawEnv: NodeJS.ProcessEnv = {
    GIT_GRAFT_FILE: join(input.cacheDir, "gitdb-no-grafts"),
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_REPLACE_REF_BASE: undefined,
  }
  const baseArgs = [
    "--no-replace-objects",
    "-c",
    "core.commitGraph=false",
    "--git-dir",
    input.cacheDir,
  ]

  const kind = await runGitAllowFailure([...baseArgs, "cat-file", "-t", input.tipOid], {
    env: rawEnv,
    gitBinary: input.gitBinary,
  })
  if (
    kind.signal !== null ||
    kind.exitCode !== 0 ||
    kind.stdout.toString("utf8").trim() !== "commit"
  ) {
    return false
  }

  const revListArgs = [
    ...baseArgs,
    "rev-list",
    "--objects",
    "--quiet",
    "--missing=error",
    input.tipOid,
  ]
  if (input.trustedStopOid !== null) {
    revListArgs.push(`^${input.trustedStopOid}`)
  }
  revListArgs.push("--")

  const walked = await runGitAllowFailure(revListArgs, {
    env: rawEnv,
    gitBinary: input.gitBinary,
  })
  return walked.signal === null && walked.exitCode === 0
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
   * Git configuration on every call before any token lookup or HTTP request.
   * Returns `null` on any ineligibility, changed binding, `insteadOf` rewrite,
   * protocol restriction, disabled TLS verification, Node TLS override, or
   * custom Git HTTP/remote transport setting.
   */
  async #resolveEligibleEndpoint(): Promise<string | null> {
    if (this.#testFixture !== null) {
      if (this.#remote !== this.#testFixture.allowedLoopbackEndpoint) {
        return null
      }
      const ok = await hasEquivalentNativeGitTransportPolicy({
        cacheDir: this.#cacheDir,
        canonicalUrl: this.#remote,
        gitBinary: this.#gitBinary,
        originalUrl: this.#remote,
        protocol: "http",
      })
      return ok ? this.#remote : null
    }

    const canonical = canonicalGitHubEndpoint(this.#remote)
    if (canonical === null) return null
    const ok = await hasEquivalentNativeGitTransportPolicy({
      cacheDir: this.#cacheDir,
      canonicalUrl: canonical,
      gitBinary: this.#gitBinary,
      originalUrl: this.#remote,
      protocol: "https",
    })
    return ok ? canonical : null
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
    const expectedOidLen = caps.objectFormat === "sha256" ? 64 : 40
    const pack = parseFetchPack(packets, this.#maxPackBytes, expectedOidLen)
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
    const connected = await verifyRawCommitConnectivity({
      cacheDir: this.#cacheDir,
      gitBinary: this.#gitBinary,
      tipOid: input.wantOid,
      trustedStopOid: input.haveOid,
    })
    if (!connected) {
      this.#stats.packFetchesFallback += 1
      return { status: "fallback" }
    }
    this.#stats.packFetchesSucceeded += 1
    this.#stats.packBytesImported += pack.length
    return { packBytes: pack.length, status: "imported" }
  }
}
