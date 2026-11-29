import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"

/**
 * The cache ref where a `sync` store records the last remote revision it
 * fetched or published: `refs/gitdb/local/<remote key>/tracking/<branch>`
 * (`.../ref/<ref key>/tracking` for a custom ref), beside the store's other
 * remote-scoped bookkeeping. Derived from the store's `localCommittedRef`.
 */
export function syncTrackingRef(store: { readonly localCommittedRef: string }): string {
  const local = store.localCommittedRef
  return local.endsWith("/heads")
    ? `${local.slice(0, -"/heads".length)}/tracking`
    : local.replace(/^(refs\/gitdb\/local\/[0-9a-f]+)\/heads\//, "$1/tracking/")
}

/**
 * Keeps native Git subprocesses hermetic: no user or system config, fixed identity.
 */
export function hermeticGitEnvironment(): void {
  process.env["GIT_CONFIG_GLOBAL"] = "/dev/null"
  process.env["GIT_CONFIG_NOSYSTEM"] = "1"
  process.env["GIT_AUTHOR_NAME"] = "GitDB Fixture"
  process.env["GIT_AUTHOR_EMAIL"] = "fixture@gitdb.invalid"
  process.env["GIT_COMMITTER_NAME"] = "GitDB Fixture"
  process.env["GIT_COMMITTER_EMAIL"] = "fixture@gitdb.invalid"
}

export class FakeGitHubStatusError extends Error {
  constructor(readonly status: number) {
    super(`GitHub status ${status}`)
  }
}

const CUSTOM_REF_REST_ALIAS = "gitdb-custom-ref"

type TreeEntryInput = {
  readonly content: string
  readonly mode: string
  readonly path: string
  readonly type: string
}

/**
 * A temporary bare Git repository that answers the subset of GitHub REST calls
 * `GitHubPlaintextStore` makes. Writes go through real Git plumbing, so the
 * repository holds exactly the tree layout the REST backend produces on GitHub.
 */
export class BareGitHubRemote {
  readonly owner = "gitdb-fixture"
  readonly repo = "native-read"
  #commitClock = 0
  #treeCount = 0

  /**
   * The full database ref every fixture method reads and advances:
   * `refs/heads/<branch>` by default, or a custom ref (#27) when created with
   * `{ ref }`. A custom-ref remote still has its `branch` (GitHub's default
   * branch, at the initial commit), which GitDB must never touch.
   */
  readonly ref: string

  private constructor(
    readonly root: string,
    readonly gitDir: string,
    readonly branch: string,
    ref?: string,
  ) {
    this.ref = ref ?? `refs/heads/${branch}`
  }

  static async create(
    branch = "main",
    options: {
      readonly ref?: string
      /** Ref storage of the bare remote (Git's default, `files`, unless given). */
      readonly refFormat?: "files" | "reftable"
    } = {},
  ): Promise<BareGitHubRemote> {
    const root = await mkdtemp(join(tmpdir(), "gitdb-native-remote-"))
    const gitDir = join(root, "remote.git")
    await runGit([
      "init",
      "--bare",
      "--quiet",
      `--initial-branch=${branch}`,
      ...(options.refFormat === undefined ? [] : [`--ref-format=${options.refFormat}`]),
      gitDir,
    ])
    const remote = new BareGitHubRemote(root, gitDir, branch, options.ref)
    // Mirror GitHub's auto_init so the branch exists before GitDB commits to it.
    const readme = await remote.#git(["hash-object", "-w", "--stdin"], "# GitDB fixture\n")
    const tree = await remote.#git(["mktree"], `100644 blob ${readme}\tREADME.md\n`)
    const commit = await remote.#commitTree(tree, [], "Initial commit")
    await remote.#git(["update-ref", `refs/heads/${branch}`, commit])
    if (remote.ref !== `refs/heads/${branch}`) {
      await remote.#git(["update-ref", remote.ref, commit])
    }
    return remote
  }

  /** A bare remote whose database ref does not exist yet (no commits at all). */
  static async createEmpty(
    branch = "main",
    options: { readonly ref?: string } = {},
  ): Promise<BareGitHubRemote> {
    const root = await mkdtemp(join(tmpdir(), "gitdb-native-remote-"))
    const gitDir = join(root, "remote.git")
    await runGit(["init", "--bare", "--quiet", `--initial-branch=${branch}`, gitDir])
    return new BareGitHubRemote(root, gitDir, branch, options.ref)
  }

  /** The `branch` label targets and records carry: the branch name, or the full custom ref. */
  get databaseBranch(): string {
    return this.ref === `refs/heads/${this.branch}` ? this.branch : this.ref
  }

  /** The commit a ref of this remote points at, or `null` when it is absent. */
  async refAt(ref: string): Promise<string | null> {
    const result = await runGitAllowFailure([
      "--git-dir",
      this.gitDir,
      "rev-parse",
      "--verify",
      "--quiet",
      `${ref}^{commit}`,
    ])
    return result.exitCode === 0 ? result.stdout.toString("utf8").trim() : null
  }

  /** Every ref of this remote with its commit, for before/after comparisons. */
  async allRefs(): Promise<Readonly<Record<string, string>>> {
    const listed = await this.#git(["for-each-ref", "--format=%(refname) %(objectname)"])
    return Object.fromEntries(
      listed
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => line.split(" ") as [string, string]),
    )
  }

  /**
   * The branch name the REST emulation serves the database ref under. For a
   * custom-ref remote it is an alias, `gitdb-custom-ref`, that resolves to
   * the custom ref for reads and fast-forward updates, so the branch-only
   * legacy REST and browser adapters can read and write the same bytes a
   * custom ref holds (an interchange format check; real GitHub REST
   * publication of custom refs is not part of #27). No such ref is created.
   */
  get restBranch(): string {
    return this.ref === `refs/heads/${this.branch}` ? this.branch : CUSTOM_REF_REST_ALIAS
  }

  #restRef(ref: string): string {
    return ref === `refs/heads/${CUSTOM_REF_REST_ALIAS}` && this.restBranch !== this.branch
      ? this.ref
      : ref
  }

  /** Commits unrelated files on top of the branch, as another tool sharing the ref would. */
  async commitFiles(files: Readonly<Record<string, string>>, message: string): Promise<string> {
    const base = await this.head()
    const tree = await this.#createTree(
      `${base}^{tree}`,
      Object.entries(files).map(([path, content]) => ({
        content,
        mode: "100644",
        path,
        type: "blob",
      })),
    )
    const commit = await this.#commitTree(tree, [base], message)
    await this.#fastForward(this.ref, commit)
    return commit
  }

  /** File content at the branch head, or null when the path is absent. */
  async fileAt(path: string): Promise<string | null> {
    const result = await runGitAllowFailure([
      "--git-dir",
      this.gitDir,
      "cat-file",
      "blob",
      `${this.ref}:${path}`,
    ])
    return result.exitCode === 0 ? result.stdout.toString("utf8") : null
  }

  /** Every file path in the branch head tree. */
  async paths(): Promise<readonly string[]> {
    const listed = await this.#git(["ls-tree", "-r", "--name-only", this.ref])
    return listed === "" ? [] : listed.split("\n")
  }

  /** Commits reachable from the branch head, newest first, with the paths each changed. */
  async history(): Promise<readonly { readonly paths: readonly string[]; readonly sha: string }[]> {
    const shas = (await this.#git(["rev-list", this.ref])).split("\n")
    return await Promise.all(
      shas.map(async (sha) => {
        const changed = await this.#git([
          "diff-tree",
          "--root",
          "--no-commit-id",
          "--name-only",
          "-r",
          sha,
        ])
        return { paths: changed === "" ? [] : changed.split("\n"), sha }
      }),
    )
  }

  get url(): string {
    return `file://${this.gitDir}`
  }

  async head(): Promise<string> {
    return await this.#git(["rev-parse", this.ref])
  }

  /** Objects reachable from `to` that are not reachable from `from`. */
  async objectsBetween(from: string | null, to: string): Promise<number> {
    const range = from === null ? [to] : [to, `^${from}`]
    const listed = await this.#git(["rev-list", "--objects", ...range])
    return listed === "" ? 0 : listed.split("\n").length
  }

  async dispose(): Promise<void> {
    await rm(this.root, { force: true, recursive: true })
  }

  octokit(): unknown {
    return {
      git: {
        createCommit: async (input: {
          readonly message: string
          readonly parents: readonly string[]
          readonly tree: string
        }) => ({ data: { sha: await this.#commitTree(input.tree, input.parents, input.message) } }),
        createRef: async () => {
          throw new FakeGitHubStatusError(422)
        },
        createTree: async (input: {
          readonly base_tree: string
          readonly tree: readonly TreeEntryInput[]
        }) => ({ data: { sha: await this.#createTree(input.base_tree, input.tree) } }),
        getCommit: async (input: { readonly commit_sha: string }) => ({
          data: { tree: { sha: await this.#git(["rev-parse", `${input.commit_sha}^{tree}`]) } },
        }),
        getRef: async (input: { readonly ref: string }) => ({
          data: { object: { sha: await this.#resolveOr404(this.#restRef(`refs/${input.ref}`)) } },
        }),
        updateRef: async (input: { readonly ref: string; readonly sha: string }) => {
          await this.#fastForward(this.#restRef(`refs/${input.ref}`), input.sha)
          return { data: {} }
        },
      },
      repos: {
        get: async () => ({ data: { default_branch: this.branch } }),
        getBranch: async () => ({ data: {} }),
        getContent: async (input: { readonly path: string; readonly ref: string }) => ({
          data: await this.#content(input.ref, input.path),
        }),
      },
      users: {
        getAuthenticated: async () => ({ data: { login: this.owner } }),
      },
    }
  }

  async #content(ref: string, path: string): Promise<unknown> {
    const commit = await this.#resolveOr404(this.#restRef(`refs/heads/${ref}`))
    const object = `${commit}:${path}`
    const type = await runGitAllowFailure(["--git-dir", this.gitDir, "cat-file", "-t", object])
    if (type.exitCode !== 0) {
      throw new FakeGitHubStatusError(404)
    }
    if (type.stdout.toString("utf8").trim() === "tree") {
      const listing = await this.#git(["ls-tree", object])
      return listing
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => {
          const [meta, name] = line.split("\t")
          return { name, type: meta?.split(" ")[1] === "tree" ? "dir" : "file" }
        })
    }
    const content = await runGit(["--git-dir", this.gitDir, "cat-file", "blob", object])
    return {
      content: content.stdout.toString("base64"),
      sha: await this.#git(["rev-parse", object]),
    }
  }

  async #createTree(baseTree: string, entries: readonly TreeEntryInput[]): Promise<string> {
    this.#treeCount += 1
    const scratch = join(this.root, `tree-${this.#treeCount}`)
    await mkdir(scratch)
    const env = { GIT_INDEX_FILE: join(scratch, "index") }
    const files = await Promise.all(
      entries.map(async (entry, index) => {
        const file = join(scratch, `blob-${index}`)
        await writeFile(file, entry.content, "utf8")
        return file
      }),
    )
    const blobs = (await this.#git(["hash-object", "-w", "--stdin-paths"], files.join("\n")))
      .split("\n")
      .filter((line) => line !== "")
    await this.#git(["read-tree", baseTree], undefined, env)
    const indexInfo = entries
      .map((entry, index) => `${entry.mode} ${blobs[index]}\t${entry.path}\n`)
      .join("")
    await this.#git(["update-index", "--index-info"], indexInfo, env)
    const tree = await this.#git(["write-tree"], undefined, env)
    await rm(scratch, { force: true, recursive: true })
    return tree
  }

  async #commitTree(tree: string, parents: readonly string[], message: string): Promise<string> {
    this.#commitClock += 1
    const date = `${1_780_000_000 + this.#commitClock} +0000`
    return await this.#git(
      ["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-m", message],
      undefined,
      { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    )
  }

  async #fastForward(ref: string, sha: string): Promise<void> {
    const current = await this.#resolveOr404(ref)
    const ancestor = await runGitAllowFailure([
      "--git-dir",
      this.gitDir,
      "merge-base",
      "--is-ancestor",
      current,
      sha,
    ])
    if (ancestor.exitCode !== 0) {
      throw new FakeGitHubStatusError(422)
    }
    await this.#git(["update-ref", ref, sha, current])
  }

  async #resolveOr404(ref: string): Promise<string> {
    const result = await runGitAllowFailure([
      "--git-dir",
      this.gitDir,
      "rev-parse",
      "--verify",
      "--quiet",
      ref,
    ])
    if (result.exitCode !== 0) {
      throw new FakeGitHubStatusError(404)
    }
    return result.stdout.toString("utf8").trim()
  }

  async #git(
    args: readonly string[],
    input?: string,
    env?: Readonly<Record<string, string>>,
  ): Promise<string> {
    const result = await runGit(["--git-dir", this.gitDir, ...args], {
      ...(input === undefined ? {} : { input }),
      ...(env === undefined ? {} : { env }),
    })
    return result.stdout.toString("utf8").trim()
  }
}
