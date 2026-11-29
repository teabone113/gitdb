import { createHash } from "node:crypto"
import { ConfigError } from "../errors.js"
import { validateBranch } from "./native-git-config.js"

const BRANCH_NAMESPACE = "refs/heads/"
const DEFAULT_BRANCH = "main"

/**
 * The full Git ref one native store reads and publishes, with the identity of
 * its local bookkeeping in the persistent cache.
 *
 * A branch (`refs/heads/<branch>`, configured by `branch` or by an equal
 * `ref`) keeps the Phase 1-3 bookkeeping layout exactly: every local ref is
 * `<root>/<kind>/<branch>`, and records carry `branch: <branch>`. Existing
 * caches therefore reopen with no migration.
 *
 * Any other supported ref (a custom ref such as `refs/gitdb-data/runs/42`)
 * gets bookkeeping in a disjoint layout, `<root>/ref/<ref key>/<kind>`, where
 * the key is a hash of the full ref name. Because `ref` is never one of the
 * kinds a branch layout uses (`heads`, `upstream`, `inflight`, `error`,
 * `confirmed`, `pending`, `settled`, `violations`, `fetch`, `candidate`,
 * `bootstrap`), no custom ref can collide with any branch, and because the key
 * is one fixed-length component, nested custom refs (`refs/x/a` and
 * `refs/x/a/b`) or names differing only in case never form a ref
 * file/directory conflict in the cache, including on case-insensitive file
 * systems.
 *
 * `label` is the stable string the public `branch` fields of sync and
 * recovery targets carry (and their records persist): the branch name for a
 * branch, unchanged from Phase 1-3, and the full ref for a custom ref. Those
 * targets and records also carry the canonical full ref, which is what tells
 * a branch from a custom ref (a branch named `refs/x/a` is `refs/heads/refs/x/a`).
 */
export type NativeGitDatabaseRef = {
  /** The full remote ref, such as `refs/heads/main` or `refs/gitdb-data/runs/42`. */
  readonly ref: string
  /** The branch name when `ref` is `refs/heads/<branch>`; `null` for a custom ref. */
  readonly branch: string | null
  /** How messages name the ref: the branch name, or the full custom ref. */
  readonly label: string
  /** Local bookkeeping ref `<root>/<kind>` for this database ref. */
  slot(root: string, kind: string): string
  /** Path suffix for a per-call staging ref under a unique `<time>-<nonce>` directory. */
  readonly stagingSuffix: string
}

/**
 * Namespaces a custom database ref may not use, compared case-insensitively
 * (a cache on a case-insensitive file system cannot tell them apart):
 *
 * - Git-defined meaning: tags (immutable by convention), remote-tracking refs,
 *   notes, replace refs (they change how every object is read), stash,
 *   bisect, worktree-local, rebase, prefetch and filter-branch backups.
 * - GitDB's own cache bookkeeping (`refs/gitdb/`).
 * - Provider-managed or magic namespaces that are read-only or rewrite the
 *   push: GitHub `refs/pull/`, GitLab `refs/merge-requests/`, `refs/pipelines/`,
 *   `refs/environments/`, `refs/keep-around/`, Gerrit `refs/for/`,
 *   `refs/changes/`, `refs/meta/`, `refs/users/`, `refs/drafts/`,
 *   `refs/publish/`, `refs/sequences/`, `refs/cache-automerge/`.
 *
 * Branches (`refs/heads/`) are accepted and handled as a branch.
 */
const RESERVED_NAMESPACES = [
  "tags",
  "remotes",
  "notes",
  "replace",
  "stash",
  "bisect",
  "worktree",
  "main-worktree",
  "rewritten",
  "prefetch",
  "original",
  "gitdb",
  "pull",
  "merge-requests",
  "pipelines",
  "environments",
  "keep-around",
  "for",
  "changes",
  "meta",
  "users",
  "drafts",
  "publish",
  "sequences",
  "cache-automerge",
] as const

// ASCII control characters and DEL. Built from code points so the source stays printable.
const CONTROL_CHARACTERS = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(31)}\u007f]`,
)
const REF_FORBIDDEN = /[ ~^:?*[\\]/
/** Pseudo-ref style components (`HEAD`, `FETCH_HEAD`, ...) that Git resolves specially. */
const PSEUDO_REF = /^[A-Z_]*HEAD$/

/**
 * Resolves the store's database ref from `branch` and `ref`:
 *
 * - neither: the `main` branch;
 * - `branch` only: that branch (unchanged Phase 1-3 behavior);
 * - `ref` only: a full ref, validated by `validateDatabaseRef`;
 *   `refs/heads/<branch>` is exactly the branch configuration;
 * - both: allowed only when `ref` is `refs/heads/<branch>`.
 */
export function resolveDatabaseRef(input: {
  readonly branch?: string | undefined
  readonly ref?: string | undefined
}): NativeGitDatabaseRef {
  if (input.ref === undefined) {
    return branchRef(validateBranch(input.branch ?? DEFAULT_BRANCH))
  }
  const ref = validateDatabaseRef(input.ref)
  const resolved = ref.startsWith(BRANCH_NAMESPACE)
    ? branchRef(ref.slice(BRANCH_NAMESPACE.length))
    : customRef(ref)
  if (input.branch !== undefined && resolved.branch !== input.branch) {
    throw new ConfigError(
      `native Git branch ${JSON.stringify(input.branch)} and ref ${JSON.stringify(input.ref)} name different refs; configure one of them, or a ref equal to refs/heads/<branch>`,
    )
  }
  return resolved
}

/**
 * Validates a full database ref. A `refs/heads/<branch>` ref is held to
 * exactly the rules of the `branch` option (`validateBranch`), and nothing
 * else, so `ref: "refs/heads/<branch>"` is accepted precisely when
 * `branch: "<branch>"` is. Any other ref needs Git's `check-ref-format` rules
 * for a full ref name, at least `refs/<namespace>/<name>`, no option-like
 * (`-`) or pseudo-ref component, and no reserved namespace (see
 * `RESERVED_NAMESPACES`). Short names (`main`) are refused as ambiguous: a
 * database ref is always spelled in full.
 */
export function validateDatabaseRef(ref: string): string {
  const invalid = (reason: string) =>
    new ConfigError(`native Git ref ${JSON.stringify(ref)} is invalid: ${reason}`)
  if (typeof ref !== "string" || ref.length === 0) {
    throw invalid("it is empty")
  }
  if (ref.startsWith(BRANCH_NAMESPACE)) {
    try {
      validateBranch(ref.slice(BRANCH_NAMESPACE.length))
    } catch (error: unknown) {
      throw invalid(`as a branch, ${error instanceof Error ? error.message : String(error)}`)
    }
    return ref
  }
  if (CONTROL_CHARACTERS.test(ref) || REF_FORBIDDEN.test(ref)) {
    throw invalid("it contains a character Git does not allow in ref names")
  }
  if (!ref.startsWith("refs/")) {
    throw invalid(
      "it is not a full ref; spell it in full, such as refs/heads/<branch> or refs/<namespace>/<name>",
    )
  }
  if (ref === "@" || ref.includes("@{") || ref.includes("..")) {
    throw invalid("it contains '@{', '..' or is '@'")
  }
  if (ref.endsWith("/") || ref.includes("//")) {
    throw invalid("it has an empty path component")
  }
  if (ref.endsWith(".")) {
    throw invalid("it ends with '.'")
  }
  const components = ref.split("/")
  for (const component of components) {
    if (component.startsWith(".") || component.endsWith(".lock")) {
      throw invalid("a component starts with '.' or ends with '.lock'")
    }
    if (component.startsWith("-")) {
      throw invalid("a component starts with '-'")
    }
  }
  if (components.length < 3) {
    throw invalid("it needs at least a namespace and a name (refs/<namespace>/<name>)")
  }
  const namespace = (components[1] as string).toLowerCase()
  if (namespace === "heads") {
    // `refs/heads/` itself is handled above; this is a case variant of it.
    throw invalid("it differs from refs/heads/ only in case")
  }
  if ((RESERVED_NAMESPACES as readonly string[]).includes(namespace)) {
    throw invalid(
      `refs/${components[1]}/ is reserved by Git, a Git hosting provider or GitDB and is not a writable database ref`,
    )
  }
  if (namespace.startsWith("__")) {
    throw invalid("namespaces starting with '__' are reserved by Git hosting providers")
  }
  for (const component of components.slice(1)) {
    if (PSEUDO_REF.test(component)) {
      throw invalid(`its component ${JSON.stringify(component)} reads as a pseudo-ref`)
    }
  }
  return ref
}

function branchRef(branch: string): NativeGitDatabaseRef {
  return {
    branch,
    label: branch,
    ref: `${BRANCH_NAMESPACE}${branch}`,
    slot: (root, kind) => `${root}/${kind}/${branch}`,
    stagingSuffix: branch,
  }
}

function customRef(ref: string): NativeGitDatabaseRef {
  const key = createHash("sha256").update(ref, "utf8").digest("hex").slice(0, 32)
  return {
    branch: null,
    label: ref,
    ref,
    slot: (root, kind) => `${root}/ref/${key}/${kind}`,
    stagingSuffix: `ref/${key}`,
  }
}
