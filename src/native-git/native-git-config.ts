import { createHash } from "node:crypto"
import { isAbsolute, resolve } from "node:path"
import { ConfigError } from "../errors.js"

export type NativeGitIdentity = {
  readonly email: string
  readonly name: string
}

// ASCII control characters and DEL. Built from code points so the source stays printable.
const CONTROL_CHARACTERS = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(31)}\u007f]`,
)
const REF_FORBIDDEN = /[ ~^:?*[\\]/
const REMOTE_HELPER_SYNTAX = /^[A-Za-z][A-Za-z0-9+.-]*::/
const PATH_FORBIDDEN = /[*?[\\]/

/**
 * Validates a branch name against `git check-ref-format` rules for
 * `refs/heads/<branch>`, and rejects names Git would parse as an option.
 */
export function validateBranch(branch: string): string {
  const invalid = (reason: string) =>
    new ConfigError(`native Git branch ${JSON.stringify(branch)} is invalid: ${reason}`)
  if (branch.length === 0) {
    throw invalid("it is empty")
  }
  if (CONTROL_CHARACTERS.test(branch) || REF_FORBIDDEN.test(branch)) {
    throw invalid("it contains a character Git does not allow in ref names")
  }
  if (branch.startsWith("-")) {
    throw invalid("it starts with '-'")
  }
  if (branch === "@" || branch.includes("@{") || branch.includes("..")) {
    throw invalid("it contains '@{', '..' or is '@'")
  }
  if (branch.startsWith("/") || branch.endsWith("/") || branch.includes("//")) {
    throw invalid("it has an empty path component")
  }
  if (branch.endsWith(".")) {
    throw invalid("it ends with '.'")
  }
  for (const component of branch.split("/")) {
    if (component.startsWith(".") || component.endsWith(".lock")) {
      throw invalid("a component starts with '.' or ends with '.lock'")
    }
  }
  return branch
}

/**
 * Accepts URLs, scp-like addresses and local paths that `git fetch` and
 * `git push` understand. Rejects option-like values and `<transport>::<address>`
 * remote-helper syntax, which can run arbitrary helper programs.
 */
export function validateRemote(remote: string): string {
  const invalid = (reason: string) => new ConfigError(`native Git remote is invalid: ${reason}`)
  if (remote.trim().length === 0) {
    throw invalid("it is empty")
  }
  if (CONTROL_CHARACTERS.test(remote)) {
    throw invalid("it contains control characters")
  }
  if (remote.startsWith("-")) {
    throw invalid("it starts with '-'")
  }
  if (REMOTE_HELPER_SYNTAX.test(remote)) {
    throw invalid("remote-helper '<transport>::<address>' syntax is not supported")
  }
  return remote
}

/** A repository-relative directory for the database files, such as `gitdb/v1`. */
export function validatePrefix(prefix: string): string {
  const invalid = (reason: string) =>
    new ConfigError(`native Git prefix ${JSON.stringify(prefix)} is invalid: ${reason}`)
  if (prefix.length === 0) {
    throw invalid("it is empty")
  }
  if (CONTROL_CHARACTERS.test(prefix) || PATH_FORBIDDEN.test(prefix) || prefix.startsWith(":")) {
    throw invalid("it contains a control, glob, backslash or leading ':' character")
  }
  for (const component of prefix.split("/")) {
    if (component === "" || component === "." || component === "..") {
      throw invalid("it has an empty, '.' or '..' path component")
    }
    if (component.toLowerCase() === ".git") {
      throw invalid("it contains a '.git' path component")
    }
  }
  return prefix
}

/** Resolves the cache path so Git never receives it as an option-like argument. */
export function resolveCacheDir(cacheDir: string): string {
  if (cacheDir.length === 0 || CONTROL_CHARACTERS.test(cacheDir)) {
    throw new ConfigError("native Git cacheDir must be a non-empty path")
  }
  return isAbsolute(cacheDir) ? cacheDir : resolve(cacheDir)
}

export function validateGitBinary(gitBinary: string): string {
  if (gitBinary.length === 0 || CONTROL_CHARACTERS.test(gitBinary)) {
    throw new ConfigError("native Git gitBinary must be a non-empty executable path")
  }
  return gitBinary
}

export function validateIdentity(identity: NativeGitIdentity): NativeGitIdentity {
  for (const [field, value] of [
    ["name", identity.name],
    ["email", identity.email],
  ] as const) {
    if (value.trim().length === 0 || CONTROL_CHARACTERS.test(value) || /[<>]/.test(value)) {
      throw new ConfigError(
        `native Git identity ${field} must be non-empty without '<', '>' or control characters`,
      )
    }
  }
  return identity
}

export function validatePageSize(bytes: number): number {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new ConfigError("native Git visibleSnapshotPageSizeBytes must be a positive integer")
  }
  return bytes
}

/** Removes `user:password@` credentials from URLs echoed in Git error output. */
export function redactCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, "$1***@")
}

const URL_USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i
const SCP_LIKE = /^[^/:]+:/
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i

/**
 * A stable, credential-free key for a remote: URLs lose their `user:password@`
 * part and local paths are made absolute, then the result is hashed. Two
 * spellings of one remote may get different keys, which keeps their local
 * state apart rather than mixing it; credentials never affect or appear in it.
 */
export function remoteIdentityKey(remote: string): string {
  const identity = URL_LIKE.test(remote)
    ? remote.replace(URL_USERINFO, "$1")
    : SCP_LIKE.test(remote)
      ? remote
      : resolve(remote)
  return createHash("sha256").update(identity, "utf8").digest("hex").slice(0, 32)
}
