// Pure helpers for baseline statistics and request classification.
// Kept dependency-free so tests can import them without a build or network.

export function percentile(values, fraction) {
  if (values.length === 0) {
    return null
  }
  const sorted = [...values].sort((left, right) => left - right)
  const rank = Math.max(1, Math.ceil(fraction * sorted.length))
  return sorted[rank - 1] ?? null
}

export function summarize(values) {
  if (values.length === 0) {
    return { max: null, mean: null, median: null, min: null, n: 0, p95: null }
  }
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  const median =
    sorted.length % 2 === 0
      ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
      : (sorted[middle] ?? 0)
  return {
    max: sorted[sorted.length - 1] ?? null,
    mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
    median,
    min: sorted[0] ?? null,
    n: sorted.length,
    p95: percentile(sorted, 0.95),
  }
}

const PUBLICATION_OPERATIONS = new Set(["git.createTree", "git.createCommit", "git.updateRef"])

export function isPublicationOperation(operation) {
  return PUBLICATION_OPERATIONS.has(operation)
}

// Maps a GitHub REST request onto a stable operation name. Only the method and
// URL path are inspected; headers (including Authorization) are never read.
export function classifyGitHubRequest(method, url) {
  const parsed = new URL(url)
  const path = decodeURIComponent(parsed.pathname)
  const upper = method.toUpperCase()
  const repoMatch = /^\/repos\/[^/]+\/[^/]+(\/.*)?$/.exec(path)
  const rest = repoMatch?.[1] ?? ""
  if (repoMatch !== null && rest === "") {
    return { operation: upper === "GET" ? "repos.get" : `repos.${upper}`, target: "" }
  }
  if (rest.startsWith("/contents/")) {
    return { operation: `contents.${upper === "GET" ? "read" : upper}`, target: rest.slice(10) }
  }
  if (rest.startsWith("/git/ref/") && upper === "GET") {
    return { operation: "git.getRef", target: rest.slice(9) }
  }
  if (rest.startsWith("/git/refs") && upper === "PATCH") {
    return { operation: "git.updateRef", target: rest.slice(10) }
  }
  if (rest.startsWith("/git/refs") && upper === "POST") {
    return { operation: "git.createRef", target: "" }
  }
  if (rest.startsWith("/git/commits") && upper === "GET") {
    return { operation: "git.getCommit", target: "" }
  }
  if (rest.startsWith("/git/commits") && upper === "POST") {
    return { operation: "git.createCommit", target: "" }
  }
  if (rest.startsWith("/git/trees") && upper === "POST") {
    return { operation: "git.createTree", target: "" }
  }
  if (rest.startsWith("/branches/")) {
    return { operation: "repos.getBranch", target: rest.slice(10) }
  }
  return { operation: `other.${upper}`, target: path }
}

// Classifies a contents path relative to the GitDB prefix.
export function contentsKind(target, prefix) {
  const relative = target.startsWith(`${prefix}/`)
    ? target.slice(prefix.length + 1)
    : target === prefix
      ? ""
      : target
  if (relative === "") return "prefix-listing"
  if (relative === "manifest.json") return "manifest"
  if (relative === "snapshot.json") return "snapshot-checkpoint"
  if (relative.startsWith("log/")) return "log-segment"
  if (relative.endsWith("/schema.json")) return "table-schema"
  if (relative.endsWith("/pages.json")) return "table-page-index"
  if (relative.includes("/pages/")) return "table-page"
  if (relative.endsWith("/data.json")) return "table-data"
  return "other"
}

// Aggregates recorded HTTP events into counts and bytes.
export function aggregateHttp(events) {
  const byOperation = {}
  let requestBytes = 0
  let responseBytes = 0
  let publicationCalls = 0
  let refAdvances = 0
  let errors = 0
  for (const event of events) {
    const key =
      event.contentsKind === undefined
        ? event.operation
        : `${event.operation}:${event.contentsKind}`
    const bucket = byOperation[key] ?? { count: 0, requestBytes: 0, responseBytes: 0 }
    bucket.count += 1
    bucket.requestBytes += event.requestBytes
    bucket.responseBytes += event.responseBytes
    byOperation[key] = bucket
    requestBytes += event.requestBytes
    responseBytes += event.responseBytes
    if (isPublicationOperation(event.operation)) publicationCalls += 1
    if (event.operation === "git.updateRef" && event.status >= 200 && event.status < 300) {
      refAdvances += 1
    }
    if (event.status >= 400) errors += 1
  }
  return {
    byOperation,
    errors,
    publicationCalls,
    refAdvances,
    requestBytes,
    requests: events.length,
    responseBytes,
  }
}

const TOKEN_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/

// Throws if serialized evidence contains the supplied secret or anything shaped
// like a GitHub token. The message never echoes the matched value.
export function assertNoSecrets(serialized, secrets = []) {
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0 && serialized.includes(secret)) {
      throw new Error("refusing to write evidence: credential material detected")
    }
  }
  if (TOKEN_PATTERN.test(serialized)) {
    throw new Error("refusing to write evidence: token-shaped value detected")
  }
}
