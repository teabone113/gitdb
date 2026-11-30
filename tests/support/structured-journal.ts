import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runGit } from "../../src/native-git/git-cli.js"
import type { BareGitHubRemote } from "../native-git-fixtures.js"
import type { StoredDatabase } from "../structured-journal-reference.js"

/**
 * Test support for the structured journal writer (#35): exact stored bytes
 * read back from a bare remote with Git plumbing (never through GitDB), in
 * the shape the independent reference reader (`structured-journal-reference.ts`)
 * replays.
 */

export const PREFIX = "gitdb/v1"

export const cleanup: (() => Promise<void>)[] = []

export async function scratch(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `gitdb-structured-${label}-`))
  cleanup.push(() => rm(root, { force: true, recursive: true }))
  return root
}

async function git(gitDir: string, args: readonly string[]): Promise<string> {
  return (await runGit(["--git-dir", gitDir, ...args])).stdout.toString("utf8")
}

/** Every file under `prefix` at `commit` of a bare repository, with its exact bytes. */
export async function filesAt(
  gitDir: string,
  commit: string,
  prefix = PREFIX,
): Promise<ReadonlyMap<string, string>> {
  const listed = (await git(gitDir, ["ls-tree", "-r", "--name-only", commit, "--", `${prefix}/`]))
    .split("\n")
    .filter((line) => line !== "")
  const files = new Map<string, string>()
  for (const path of listed) {
    files.set(
      path.slice(prefix.length + 1),
      await git(gitDir, ["cat-file", "blob", `${commit}:${path}`]),
    )
  }
  return files
}

/** The structured documents of `files` (paths relative to the prefix) by role. */
export function storedDatabase(files: ReadonlyMap<string, string>): StoredDatabase {
  const manifest = files.get("manifest.json")
  if (manifest === undefined) throw new Error("no manifest.json")
  const segments: Record<string, string> = {}
  const pages: Record<string, string> = {}
  for (const [path, content] of files) {
    const segment = /^log\/([0-9]{20})\.structured\.json$/.exec(path)
    if (segment !== null) segments[segment[1] as string] = content
    const page = /^log\/checkpoint\/([0-9a-f]{64})\.json$/.exec(path)
    if (page !== null) pages[page[1] as string] = content
  }
  const checkpoint = files.get("log/checkpoint.structured.json")
  return {
    manifest,
    pages,
    segments,
    ...(checkpoint === undefined ? {} : { checkpoint }),
  }
}

export async function remoteFiles(
  remote: BareGitHubRemote,
  ref = remote.ref,
): Promise<ReadonlyMap<string, string>> {
  const commit = await remote.refAt(ref)
  if (commit === null) throw new Error(`${ref} is absent`)
  return await filesAt(remote.gitDir, commit)
}

/** Commits on `ref` from `base` (exclusive) to its tip, oldest first. */
export async function commitsSince(
  gitDir: string,
  ref: string,
  base: string | null,
): Promise<readonly string[]> {
  const range = base === null ? ref : `${base}..${ref}`
  return (await git(gitDir, ["rev-list", "--reverse", range]))
    .split("\n")
    .filter((line) => line !== "")
}

/** Paths a commit adds, modifies or deletes relative to its first parent (or all, for a root). */
export async function changedPaths(
  gitDir: string,
  commit: string,
): Promise<readonly { readonly status: string; readonly path: string }[]> {
  const parents = (await git(gitDir, ["rev-list", "--parents", "-n", "1", commit]))
    .trim()
    .split(" ")
  const args =
    parents.length > 1
      ? ["diff-tree", "-r", "--no-commit-id", "--name-status", parents[1] as string, commit]
      : ["ls-tree", "-r", "--name-only", commit]
  const out = (await git(gitDir, args)).split("\n").filter((line) => line !== "")
  return out.map((line) => {
    if (parents.length <= 1) return { path: line, status: "A" }
    const [status, path] = line.split("\t") as [string, string]
    return { path, status }
  })
}

/**
 * A minimal in-memory structured-journal store (the #35 store seam, legacy
 * path): it keeps the exact documents of every publication and applies
 * `expectedSequence` like a manifest compare-and-swap. Every publication is
 * recorded, so tests can check that each logical transaction is one
 * publication.
 */
export class MemoryStructuredStore {
  readonly capabilities = {
    atomicLocal: true,
    atomicVisibleSnapshots: true,
    compaction: false,
    encrypted: false,
    locks: false,
    remote: false,
    structuredJournal: true,
    treeCommits: false,
    visibleSnapshots: true,
  } as const
  readonly files = new Map<string, string>()
  readonly publications: import("../../src/index.js").GitDbStructuredPublication[] = []

  async readStructuredLayout() {
    const manifest = this.files.get("manifest.json") ?? null
    if (manifest === null && this.files.size > 0) throw new Error("files without a manifest")
    const files = new Map(this.files)
    return {
      manifest,
      readFiles: async (paths: readonly string[]) => paths.map((path) => files.get(path) ?? null),
    }
  }

  async commitStructured(publication: import("../../src/index.js").GitDbStructuredPublication) {
    const current = this.files.get("manifest.json")
    const sequence =
      current === undefined ? null : (JSON.parse(current) as { sequence: number }).sequence
    if (sequence !== publication.expectedSequence) {
      throw new Error(`expected sequence ${publication.expectedSequence}, found ${sequence}`)
    }
    for (const path of publication.removals ?? []) this.files.delete(path)
    for (const file of publication.files) this.files.set(file.path, file.content)
    this.files.set("manifest.json", publication.manifest)
    this.publications.push(publication)
  }

  async readManifest(): Promise<never> {
    throw new Error("SQL journal read on a structured store")
  }

  async writeManifest(): Promise<never> {
    throw new Error("SQL journal write on a structured store")
  }

  async appendMutation(): Promise<never> {
    throw new Error("SQL journal write on a structured store")
  }

  async readMutations(): Promise<never> {
    throw new Error("SQL journal read on a structured store")
  }

  async commitBatch(): Promise<never> {
    throw new Error("SQL journal write on a structured store")
  }
}
