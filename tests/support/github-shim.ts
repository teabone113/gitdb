import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { BareGitHubRemote } from "../native-git-fixtures.js"

/**
 * TEST-ONLY GitHub-shaped transport for the GitHub atomic group suite. It is
 * a per-store `gitBinary` (never a process-wide override) that wraps the
 * logging Git wrapper and:
 *
 * - routes exactly the listed GitHub URL spellings, and only for `push`,
 *   `fetch` and `ls-remote`, to a real temporary bare repository (everything
 *   else, including remote resolution and `git config`, runs unchanged, so
 *   GitDB sees and certifies the GitHub URL itself);
 * - rewrites the porcelain report of a refused atomic push into the shape
 *   GitHub produced in every refused group of the live probe
 *   (docs/multi-ref/GITHUB-GROUPS.md): the refs other than the refused one
 *   are reported created (`*`), updated (` `) or deleted (`-`) although
 *   nothing landed, and the push exits 1;
 * - injects the faults armed by marker files (`arm`), so a fault can be
 *   switched on between two calls of one test.
 *
 * Server-side races and refusals are produced by hooks of the bare
 * repository itself (receive-pack's own transaction decides them).
 */

export type GitHubShimFault =
  /** `push`: nothing is sent; a fabricated all-success report, exit 0. */
  | "lie"
  /** `push`: after a real push, one extra ref is reported updated. */
  | "extra"
  /** `ls-remote`: fails (exit 128) without reaching the server. */
  | "readbackFail"
  /** `push`: the real push runs, then its report is lost (exit 128). */
  | "lostAck"
  /** `push`: another writer advances one participant before the report returns. */
  | "advanceAfterPush"

export type GitHubShim = {
  readonly binary: string
  /** The canonical URL the shim serves. */
  readonly url: string
  arm(fault: GitHubShimFault): Promise<void>
  disarm(fault: GitHubShimFault): Promise<void>
  /** Every logged invocation of the shim, oldest first. */
  calls(): Promise<readonly string[]>
}

const TRANSFORM = fileURLToPath(new URL("./github-shim-report.mjs", import.meta.url))

export async function githubShim(
  root: string,
  inner: string,
  remote: BareGitHubRemote,
  options: {
    /** Canonical URL (default `https://github.com/acme/data.git`). */
    readonly url?: string
    /** Further spellings routed to the same repository. */
    readonly aliases?: readonly string[]
  } = {},
): Promise<GitHubShim> {
  await mkdir(root, { recursive: true })
  const url = options.url ?? "https://github.com/acme/data.git"
  const spellings = [url, ...(options.aliases ?? [])]
  const log = join(root, "calls.log")
  await writeFile(log, "")
  const binary = join(root, "git")
  const marker = (fault: GitHubShimFault) => join(root, `fault-${fault}`)
  const routed = spellings.map((spelling) => `'${spelling}') set -- "$@" '${remote.gitDir}' ;;`)
  await writeFile(
    binary,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
sub=""; skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in -c|--git-dir) skip=1 ;; -*) ;; *) sub="$a"; break ;; esac
done
case "$sub" in push|fetch|ls-remote) ;; *) exec '${inner}' "$@" ;; esac
routed=0
for a in "$@"; do
  shift
  case "$a" in
    ${routed.join("\n    ")}
    *) set -- "$@" "$a" ; continue ;;
  esac
  routed=1
done
if [ "$routed" = 0 ]; then exec '${inner}' "$@"; fi
if [ "$sub" = ls-remote ] && [ -e '${marker("readbackFail")}' ]; then
  echo "fatal: unable to access '${url}/': Could not resolve host: github.com" >&2; exit 128
fi
if [ "$sub" != push ]; then exec '${inner}' "$@"; fi
out=$(mktemp); err=$(mktemp)
if [ -e '${marker("lie")}' ]; then
  '${process.execPath}' '${TRANSFORM}' lie "$out" "$err" "$@"; status=0
else
  '${inner}' "$@" > "$out" 2> "$err"; status=$?
  cat "$err" >&2
  if [ -e '${marker("lostAck")}' ]; then rm -f "$out" "$err"; exit 128; fi
  if [ "$status" = 0 ] && [ -e '${marker("advanceAfterPush")}' ]; then
    ref=$(awk -F '\\t' '$1 == " " { sub(/^[^:]*:/, "", $2); print $2; exit }' "$out")
    candidate=$(git --git-dir '${remote.gitDir}' rev-parse --verify "$ref") || exit 1
    later=$(git --git-dir '${remote.gitDir}' commit-tree "$candidate^{tree}" -p "$candidate" -m "concurrent writer") || exit 1
    git --git-dir '${remote.gitDir}' update-ref "$ref" "$later" "$candidate" || exit 1
  fi
  '${process.execPath}' '${TRANSFORM}' shape "$out" "$err" "$@"
fi
if [ -e '${marker("extra")}' ] && [ "$status" = 0 ]; then
  printf '*\\t0000000000000000000000000000000000000001:refs/gitdb-data/zz-extra\\t[new reference]\\n'
fi
rm -f "$out" "$err"
exit "$status"
`,
  )
  await chmod(binary, 0o755)
  return {
    arm: async (fault) => await writeFile(marker(fault), ""),
    binary,
    calls: async () => (await readFile(log, "utf8")).split("\n").filter((line) => line !== ""),
    disarm: async (fault) => await rm(marker(fault), { force: true }),
    url,
  }
}

/**
 * Installs a hook in the bare repository (`pre-receive` runs after the
 * client's lease check, inside receive-pack, before its ref transaction:
 * exactly where a concurrent writer races a GitHub push).
 */
export async function installServerHook(
  remote: BareGitHubRemote,
  name: string,
  script: string,
): Promise<void> {
  const path = join(remote.gitDir, "hooks", name)
  await mkdir(join(remote.gitDir, "hooks"), { recursive: true })
  await writeFile(path, `#!/bin/sh\n${script}\n`)
  await chmod(path, 0o755)
}

/**
 * A one-shot `pre-receive` race: a concurrent writer outside quarantine
 * advances `ref` to a new child commit (or deletes it, or creates it at
 * `at`) after the client checked its lease and before receive-pack's ref
 * transaction.
 */
export function raceScript(
  action:
    | { readonly kind: "advance"; readonly ref: string }
    | { readonly kind: "delete"; readonly ref: string }
    | { readonly kind: "create"; readonly ref: string; readonly at: string },
): string {
  const lines = [
    "cat > /dev/null",
    "unset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES",
  ]
  if (action.kind === "advance") {
    lines.push(
      `cur=$(git rev-parse '${action.ref}')`,
      `next=$(git commit-tree "$cur^{tree}" -p "$cur" -m 'external writer')`,
      `git update-ref '${action.ref}' "$next" "$cur"`,
    )
  } else if (action.kind === "delete") {
    lines.push(`git update-ref -d '${action.ref}'`)
  } else {
    lines.push(`git update-ref '${action.ref}' '${action.at}' ''`)
  }
  lines.push('rm -f "$0"', "exit 0")
  return lines.join("\n")
}
