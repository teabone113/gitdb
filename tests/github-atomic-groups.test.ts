import { rm } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { ConfigError } from "../src/errors.js"
import {
  deleteDatabase,
  type GitDb,
  GitDbGroupPublicationPendingError,
  GitDbGroupPublicationUncertainError,
  GitDbGroupTransportUnsupportedError,
  GitDbMultiRefConflictError,
  GitDbParticipantSetError,
  type GitDbParticipantTransaction,
  moveDatabase,
  NativeGitPlaintextStore,
  readPendingGroupPublications,
  refreshConflictedHandles,
  resolveGroupPublication,
  transactAcross,
} from "../src/index.js"
import { runGit } from "../src/native-git/git-cli.js"
import {
  canonicalGitHubEndpoint,
  gitHubGroupNestingProblem,
  gitHubRefProblem,
  gitHubRoutingProblem,
  githubNetworkConfig,
  validateGitHubAtomicRefPrefix,
} from "../src/native-git/native-git-github-atomic.js"
import {
  classifyGitHubGroupPush,
  NativeGitGroupPublisher,
  verifyGitHubReadBack,
} from "../src/native-git/native-git-group-publication.js"
import { hermeticGitEnvironment } from "./native-git-fixtures.js"
import { gitControl } from "./support/git-control.js"
import {
  type GitHubShim,
  githubShim,
  installServerHook,
  raceScript,
} from "./support/github-shim.js"
import {
  cleanup,
  coldRows,
  type Fleet,
  fleet,
  heldCandidates,
  Item,
  participants,
  refAt,
  remoteGit,
  remoteRefs,
  scratch,
} from "./support/group-fleet.js"

/**
 * Atomic cross-database groups on GitHub under an opted-in custom-ref
 * namespace (`githubAtomicRefPrefix`), through the public `transactAcross`,
 * `deleteDatabase`, `moveDatabase` and `resolveGroupPublication` paths.
 *
 * The stores certify and record the real GitHub URL; a per-store
 * GitHub-shaped transport shim (`support/github-shim.ts`) routes only that
 * URL's `push`/`fetch`/`ls-remote` to a real temporary reftable bare
 * repository and reproduces GitHub's misleading per-ref report of a refused
 * atomic push. Races and policy refusals are decided by receive-pack itself
 * (server hooks).
 */

const URL = "https://github.com/acme/data.git"
const PREFIX = "refs/gitdb-data/"
const ARCHIVE = (index: number) => `refs/gitdb-data/archive/r${index}`

type GitHubFleet = Fleet & { readonly shim: GitHubShim }

async function githubFleet(
  n: number,
  options: {
    readonly prefix?: string | null
    readonly refs?: readonly string[]
    readonly remote?: string
  } = {},
): Promise<GitHubFleet> {
  let shim: GitHubShim | undefined
  const prefix = options.prefix === undefined ? PREFIX : options.prefix
  const f = await fleet(n, {
    faults: {
      lostAck: { after: true, pattern: '*" push --atomic "*', script: "exit 128" },
    },
    refFormat: "reftable",
    remoteSpelling: () => options.remote ?? URL,
    ...(options.refs === undefined ? {} : { refs: options.refs }),
    ...(prefix === null ? {} : { storeConfig: { githubAtomicRefPrefix: prefix } }),
    wrapGit: async (binary, remote) => {
      shim = await githubShim(await scratch("github-shim"), binary, remote, {
        aliases: options.remote === undefined || options.remote === URL ? [] : [options.remote],
      })
      return shim.binary
    },
  })
  return { ...f, shim: shim as GitHubShim }
}

/** The shim's logged network commands from `start` on. */
async function networkSince(f: GitHubFleet, start: number): Promise<readonly string[]> {
  return (await f.shim.calls())
    .slice(start)
    .filter((line) => /(?:^| )(fetch|push|ls-remote|clone)(?: |$)/.test(line))
}

async function insertEach(tx: Readonly<Record<string, GitDbParticipantTransaction>>, id: string) {
  for (const [index, alias] of Object.keys(tx).entries()) {
    await tx[alias]?.table(Item).insert({ id: `${id}-${index}`, owner: "group", qty: index })
  }
}

async function journalRefs(cacheDir: string): Promise<readonly string[]> {
  return (
    await runGit([
      "--git-dir",
      cacheDir,
      "for-each-ref",
      "--format=%(refname)",
      "refs/gitdb/groups/",
    ])
  ).stdout
    .toString("utf8")
    .split("\n")
    .filter((ref) => /\/(attempts|blocks)\//.test(ref))
}

function resolve(f: GitHubFleet, transactionId: string, extra: { readonly retry?: boolean } = {}) {
  return resolveGroupPublication({
    cacheDir: f.cacheDir,
    githubAtomicRefPrefix: PREFIX,
    gitBinary: f.gitBinary,
    remote: URL,
    transactionId,
    ...extra,
  })
}

describe("GitHub atomic custom-ref groups (Phase 4 follow-up)", { timeout: 600_000 }, () => {
  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  })

  describe("configuration", () => {
    it("accepts only a lowercase caller-owned refs/gitdb-<slug>/ namespace", () => {
      for (const ok of [
        "refs/gitdb-data/",
        "refs/gitdb-acme-prod/",
        "refs/gitdb-x/tenant-42/runs/",
      ]) {
        expect(validateGitHubAtomicRefPrefix(ok)).toBe(ok)
      }
      for (const bad of [
        "refs/gitdb-data",
        "refs/gitdb/",
        "refs/gitdb-/",
        "refs/gitdb--x/",
        "refs/GitDB-data/",
        "refs/gitdb-data/Tenant/",
        "refs/heads/",
        "refs/tags/",
        "refs/pull/",
        "refs/data/",
        "refs/gitdb-data//",
        "refs/gitdb-data/x.lock/",
        `refs/gitdb-data/${"a".repeat(260)}/`,
        "",
      ]) {
        expect(() => validateGitHubAtomicRefPrefix(bad), bad).toThrow(ConfigError)
      }
    })

    it("checks full ref match, 255 bytes, case and nesting", () => {
      expect(gitHubRefProblem(PREFIX, "refs/gitdb-data/runs/a")).toBeNull()
      expect(gitHubRefProblem(PREFIX, "refs/gitdb-database/a")).toMatch(/outside/)
      expect(gitHubRefProblem(PREFIX, "refs/GITDB-DATA/a")).toMatch(/outside/)
      expect(gitHubRefProblem("refs/gitdb-data/runs/", "refs/gitdb-data/archive/a")).toMatch(
        /outside/,
      )
      expect(gitHubRefProblem(PREFIX, `${PREFIX}${"é".repeat(120)}`)).toMatch(/255 bytes/)
      expect(gitHubRefProblem(PREFIX, `${PREFIX}${"a".repeat(255 - PREFIX.length)}`)).toBeNull()
      expect(gitHubRefProblem(PREFIX, `${PREFIX}${"a".repeat(256 - PREFIX.length)}`)).toMatch(
        /255 bytes/,
      )
      expect(gitHubGroupNestingProblem([`${PREFIX}a`, `${PREFIX}A`])).toMatch(/case/)
      expect(gitHubGroupNestingProblem([`${PREFIX}x`, `${PREFIX}X/y`])).toMatch(/nested/)
      expect(gitHubGroupNestingProblem([`${PREFIX}x`, `${PREFIX}xy`])).toBeNull()
    })

    it("recognizes only the exact direct GitHub.com HTTPS endpoint", () => {
      expect(canonicalGitHubEndpoint("https://github.com/Acme/Data")).toBe(URL)
      expect(canonicalGitHubEndpoint("https://github.com/acme/data.git")).toBe(URL)
      for (const other of [
        "git@github.com:acme/data.git",
        "ssh://git@github.com/acme/data.git",
        "http://github.com/acme/data.git",
        "https://user:token@github.com/acme/data.git",
        "https://x-access-token@github.com/acme/data.git",
        "https://github.com:443/acme/data.git",
        "https://www.github.com/acme/data.git",
        "https://github.com/acme/data.git/",
        "https://github.com/acme/data/extra.git",
        "https://github.com/acme/data.git?x=1",
        "https://github.com/acme/d%61ta.git",
        "https://github.example.com/acme/data.git",
      ]) {
        expect(canonicalGitHubEndpoint(other), other).toBeNull()
      }
    })

    it("uses Git's effective TLS and redirect configuration for the exact endpoint", async () => {
      const cacheDir = join(await scratch("github-url-config"), "cache.git")
      await runGit(["init", "--bare", "--quiet", cacheDir])
      await runGit(["--git-dir", cacheDir, "config", `http.${URL}.followRedirects`, "true"])
      const effective = await runGit([
        ...githubNetworkConfig(URL),
        "--git-dir",
        cacheDir,
        "config",
        "--get-urlmatch",
        "http.followRedirects",
        URL,
      ])
      expect(effective.stdout.toString("utf8").trim()).toBe("false")
      await runGit(["--git-dir", cacheDir, "config", `http.${URL}.sslVerify`, "false"])
      const previous = process.env["GIT_CONFIG"]
      process.env["GIT_CONFIG"] = "/dev/null"
      try {
        expect(
          await gitHubRoutingProblem({ cacheDir, canonical: URL, gitBinary: "git" }),
        ).toContain("http.sslVerify is false")
      } finally {
        if (previous === undefined) delete process.env["GIT_CONFIG"]
        else process.env["GIT_CONFIG"] = previous
      }
    })

    it("refuses a store whose ref is outside its githubAtomicRefPrefix", async () => {
      const cacheDir = join(await scratch("cfg"), "cache.git")
      const make = (ref: string, prefix: string) =>
        new NativeGitPlaintextStore({ cacheDir, githubAtomicRefPrefix: prefix, ref, remote: URL })
      expect(() => make("refs/heads/main", PREFIX)).toThrow(/outside/)
      expect(() => make("refs/gitdb-other/a", PREFIX)).toThrow(/outside/)
      expect(() => make(`${PREFIX}${"a".repeat(250)}`, PREFIX)).toThrow(/255 bytes/)
      expect(make(`${PREFIX}runs/a`, PREFIX).ref).toBe(`${PREFIX}runs/a`)
    })
  })

  describe("admission refuses unsupported GitHub configurations with zero network operations", () => {
    async function admit(
      remote: string,
      stores: readonly { readonly ref: string; readonly prefix?: string }[],
      configure: readonly (readonly string[])[] = [],
    ) {
      const root = await scratch("admit")
      const control = await gitControl(root)
      const cacheDir = join(root, "cache.git")
      await runGit(["init", "--bare", "--quiet", cacheDir])
      for (const args of configure) await runGit(["--git-dir", cacheDir, ...args])
      const built = stores.map(
        (entry) =>
          new NativeGitPlaintextStore({
            cacheDir,
            gitBinary: control.binary,
            publication: "remoteAuthoritative",
            ref: entry.ref,
            remote,
            ...(entry.prefix === undefined ? {} : { githubAtomicRefPrefix: entry.prefix }),
          }),
      )
      const error = await new NativeGitGroupPublisher()
        .admit({
          cache: cacheDir,
          participants: built.map((store, index) => ({
            alias: `p${index}`,
            prefix: store.prefix,
            ref: store.ref,
            store,
          })),
          repository: "unused",
        })
        .then(
          () => null,
          (caught: unknown) => caught,
        )
      expect(await control.networkCalls()).toEqual([])
      return error as GitDbGroupTransportUnsupportedError | null
    }
    const pair = (prefix?: string) => [
      { ref: `${PREFIX}a`, ...(prefix === undefined ? {} : { prefix }) },
      { ref: `${PREFIX}b`, ...(prefix === undefined ? {} : { prefix }) },
    ]

    it("GitHub stays off by default (provider)", async () => {
      const error = await admit(URL, pair())
      expect(error).toBeInstanceOf(GitDbGroupTransportUnsupportedError)
      expect(error?.requirement).toBe("provider")
      expect(error?.message).toMatch(/GitHub.*#27 probes 11 and 12.*githubAtomicRefPrefix/)
    })

    it("admits the exact direct endpoint when every store opts in with the same prefix", async () => {
      expect(await admit(URL, pair(PREFIX))).toBeNull()
      expect(await admit("https://github.com/Acme/Data", pair(PREFIX))).toBeNull()
    })

    it.each([
      [
        "a store without the prefix",
        [{ prefix: PREFIX, ref: `${PREFIX}a` }, { ref: `${PREFIX}b` }],
      ],
      [
        "different prefixes",
        [
          { prefix: PREFIX, ref: `${PREFIX}runs/a` },
          { prefix: `${PREFIX}runs/`, ref: `${PREFIX}runs/b` },
        ],
      ],
    ])("githubRefPrefix: %s", async (_label, stores) => {
      expect((await admit(URL, stores))?.requirement).toBe("githubRefPrefix")
    })

    it.each([
      ["SSH", "git@github.com:acme/data.git"],
      ["ssh://", "ssh://git@github.com/acme/data.git"],
      ["credentials in the URL", "https://user:secret@github.com/acme/data.git"],
      ["a port", "https://github.com:443/acme/data.git"],
      ["a trailing slash", "https://github.com/acme/data.git/"],
    ])("githubEndpoint: %s", async (_label, remote) => {
      const error = await admit(remote, pair(PREFIX))
      expect(error?.requirement).toBe("githubEndpoint")
      expect(error?.message).not.toContain("secret")
    })

    it("githubEndpoint: a remote name, a rewrite to GitHub, a rewritten canonical URL, TLS off", async () => {
      expect(
        (await admit("origin", pair(PREFIX), [["remote", "add", "origin", URL]]))?.requirement,
      ).toBe("githubEndpoint")
      expect(
        (
          await admit("gh:acme/data.git", pair(PREFIX), [
            ["config", "url.https://github.com/.insteadOf", "gh:"],
          ])
        )?.requirement,
      ).toBe("githubEndpoint")
      // The canonical URL itself rewritten elsewhere: routing is not exact.
      expect(
        (
          await admit("https://github.com/Acme/Data", pair(PREFIX), [
            ["config", "url.https://mirror.invalid/.insteadOf", "https://github.com/acme/"],
          ])
        )?.requirement,
      ).toBe("githubEndpoint")
      expect(
        (await admit(URL, pair(PREFIX), [["config", "http.sslVerify", "false"]]))?.requirement,
      ).toBe("githubEndpoint")
    })

    it("githubRefScope: case variants and nested refs in one group", async () => {
      expect(
        (
          await admit(URL, [
            { prefix: PREFIX, ref: `${PREFIX}a` },
            { prefix: PREFIX, ref: `${PREFIX}A` },
          ])
        )?.requirement,
      ).toBe("githubRefScope")
      expect(
        (
          await admit(URL, [
            { prefix: PREFIX, ref: `${PREFIX}x` },
            { prefix: PREFIX, ref: `${PREFIX}x/y` },
          ])
        )?.requirement,
      ).toBe("githubRefScope")
    })
  })

  describe("publication", () => {
    it("publishes every candidate in one fenced atomic push, acknowledged only after an exact read-back", async () => {
      const f = await githubFleet(3)
      const bases = await remoteRefs(f)
      const start = (await f.shim.calls()).length
      const result = await transactAcross(participants(f.dbs), async (tx) => {
        await insertEach(tx, "claim")
      })
      const network = await networkSince(f, start)
      // One atomic push and one batched read-back; nothing else.
      expect(network).toHaveLength(2)
      expect(network[0]).toMatch(
        /^-c http\.followRedirects=false -c http\.\S+\.followRedirects=false -c core\.hooksPath=\S+ --git-dir \S+ push --atomic /,
      )
      expect(network[0]).toContain(`-- ${URL} `)
      for (const [index, ref] of f.refs.entries()) {
        expect(network[0]).toContain(`--force-with-lease=${ref}:${bases[index]}`)
      }
      expect(network[1]).toMatch(
        /^-c http\.followRedirects=false -c http\.\S+\.followRedirects=false --git-dir \S+ ls-remote --refs -- /,
      )
      for (const [index, ref] of f.refs.entries()) {
        const head = (await refAt(f.remote, ref)) as string
        expect(head).not.toBe(bases[index])
        expect(result.participants.find((p) => p.ref === ref)?.revision).toBe(head)
        expect((f.dbs[index] as GitDb).getRevision()?.revision).toBe(head)
        expect((await coldRows(f.remote, ref)).rows).toContainEqual({
          id: `claim-${index}`,
          owner: "group",
          qty: index,
        })
      }
      expect(await journalRefs(f.cacheDir)).toEqual([])
      expect(await heldCandidates(f.cacheDir)).toEqual([])
      // The durable outcome is bound to the canonical endpoint and namespace.
      const outcome = await resolve(f, result.transactionId as string)
      expect(outcome).toMatchObject({ evidence: "acknowledgement", status: "committed" })
    })

    it.each([
      URL,
      "https://github.com/Acme/Data",
    ])("a client-side stale lease on %s observes via the certified endpoint", async (remote) => {
      const f = await githubFleet(2, { remote })
      const peer = await f.peer([f.refs[1] as string])
      if (remote !== URL) {
        await runGit(["--git-dir", f.cacheDir, "config", `http.${remote}.sslVerify`, "false"])
      }
      const start = (await f.shim.calls()).length
      const error = await transactAcross(participants(f.dbs), async (tx) => {
        await insertEach(tx, "claim")
        await (peer.dbs[0] as GitDb).table(Item).insert({ id: "external", owner: "peer", qty: 1 })
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GitDbMultiRefConflictError)
      const conflict = error as GitDbMultiRefConflictError
      expect(conflict.stale.map((p) => p.identity.ref)).toEqual([f.refs[1]])
      const network = await networkSince(f, start)
      expect(network.filter((line) => / push /.test(line))).toHaveLength(1)
      // The observation never follows a redirect either.
      const fetches = network.filter((line) => / fetch /.test(line))
      expect(fetches).toHaveLength(1)
      expect(fetches[0]).toMatch(/^-c http\.followRedirects=false /)
      expect(fetches[0]).toContain(`-- ${URL} `)
      expect(await journalRefs(f.cacheDir)).toEqual([])
      if (remote !== URL) {
        await runGit(["--git-dir", f.cacheDir, "config", "--unset", `http.${remote}.sslVerify`])
      }
      const refreshed = await refreshConflictedHandles(conflict, [...f.dbs])
      expect(refreshed.refreshes.map((entry) => entry.outcome)).toEqual(["skipped", "installed"])
    })

    it("a server-side lease race with GitHub's misleading report is unknown, never a conflict, and recovery excludes it", async () => {
      const f = await githubFleet(2)
      const bases = await remoteRefs(f)
      const raced = f.refs[1] as string
      await installServerHook(f.remote, "pre-receive", raceScript({ kind: "advance", ref: raced }))
      const error = await transactAcross(participants(f.dbs), async (tx) => {
        await insertEach(tx, "claim")
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GitDbGroupPublicationUncertainError)
      expect((error as Error).message).toMatch(/never taken as proof/)
      // The external writer won; no candidate landed; no handle moved.
      expect(await refAt(f.remote, f.refs[0] as string)).toBe(bases[0])
      const external = (await refAt(f.remote, raced)) as string
      expect(external).not.toBe(bases[1])
      for (const [index, db] of f.dbs.entries()) {
        expect(db.getRevision()?.revision).toBe(bases[index])
      }
      const transactionId = (error as GitDbGroupPublicationUncertainError).transactionId
      expect(await readPendingGroupPublications({ cacheDir: f.cacheDir })).toEqual([
        expect.objectContaining({
          endpoint: { kind: "github", refPrefix: PREFIX, url: URL },
          transactionId,
        }),
      ])
      // Blocked until resolved, also for a fresh handle on the cache.
      await expect(
        (f.dbs[0] as GitDb).execute("INSERT INTO items (id, owner, qty) VALUES ('x', 'x', 1)"),
      ).rejects.toBeInstanceOf(GitDbGroupPublicationPendingError)
      // Recovery needs the same explicit opt-in: nothing is fetched without it.
      const before = (await f.shim.calls()).length
      const refused = await resolveGroupPublication({
        cacheDir: f.cacheDir,
        gitBinary: f.gitBinary,
        remote: URL,
        transactionId,
      })
      expect(refused).toMatchObject({ reason: "remoteUnavailable", status: "unknown" })
      expect(await networkSince(f, before)).toEqual([])
      const settled = await resolve(f, transactionId)
      expect(settled).toMatchObject({ evidence: "excluded", status: "notCommitted" })
      expect(await journalRefs(f.cacheDir)).toEqual([])
    })

    it("a GitHub policy refusal of the whole push is unknown; an explicit retry after the policy is lifted commits", async () => {
      const f = await githubFleet(2)
      const bases = await remoteRefs(f)
      await installServerHook(
        f.remote,
        "pre-receive",
        "cat > /dev/null; echo 'GH001: Large files detected.' >&2; exit 1",
      )
      const error = await transactAcross(participants(f.dbs), async (tx) => {
        await insertEach(tx, "claim")
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GitDbGroupPublicationUncertainError)
      expect(await remoteRefs(f)).toEqual(bases)
      const transactionId = (error as GitDbGroupPublicationUncertainError).transactionId
      expect(await resolve(f, transactionId)).toMatchObject({
        reason: "remoteAtExpected",
        status: "unknown",
      })
      await rm(join(f.remote.gitDir, "hooks", "pre-receive"))
      const retried = await resolve(f, transactionId, { retry: true })
      expect(retried).toMatchObject({ evidence: "acknowledgement", status: "committed" })
      for (const [index, ref] of f.refs.entries()) {
        expect(await refAt(f.remote, ref)).not.toBe(bases[index])
      }
    })

    it.each([
      ["a fabricated exit-0 report (nothing applied)", "lie", "remoteAtExpected"],
      ["an extra ref in the report", "extra", "committed"],
      ["a read-back that fails after a real push", "readbackFail", "committed"],
      ["a lost report after a real push", "lostAck", "committed"],
    ] as const)("%s is never acknowledged; recovery decides from evidence", async (_label, fault, decided) => {
      const f = await githubFleet(2)
      const bases = await remoteRefs(f)
      await f.shim.arm(fault)
      const error = await transactAcross(participants(f.dbs), async (tx) => {
        await insertEach(tx, "claim")
      }).catch((caught: unknown) => caught)
      await f.shim.disarm(fault)
      expect(error).toBeInstanceOf(GitDbGroupPublicationUncertainError)
      for (const [index, db] of f.dbs.entries()) {
        expect(db.getRevision()?.revision).toBe(bases[index])
      }
      const transactionId = (error as GitDbGroupPublicationUncertainError).transactionId
      // A restart: fresh handles on the cache see the group blocked.
      await expect(f.open(f.refs[0] as string)).resolves.toBeDefined()
      const resolved = await resolve(f, transactionId)
      if (decided === "committed") {
        expect(resolved).toMatchObject({ evidence: "remoteHistory", status: "committed" })
      } else {
        expect(resolved).toMatchObject({ reason: decided, status: "unknown" })
        expect(await remoteRefs(f)).toEqual(bases)
      }
    })

    it("recovers the original group when a ref advances between the push and read-back", async () => {
      const f = await githubFleet(2)
      const start = (await f.shim.calls()).length
      await f.shim.arm("advanceAfterPush")
      const result = await transactAcross(participants(f.dbs), async (tx) => {
        await insertEach(tx, "claim")
      }).catch((caught: unknown) => caught)
      await f.shim.disarm("advanceAfterPush")
      expect(result).toBeInstanceOf(GitDbGroupPublicationUncertainError)
      expect((result as Error).message).toContain("exact read-back disagrees")
      const group = result as GitDbGroupPublicationUncertainError
      const tips = await remoteRefs(f)
      const advanced = group.participants.filter((entry) => {
        return tips[f.refs.indexOf(entry.ref)] !== entry.candidateRevision
      })
      expect(advanced).toHaveLength(1)
      const entry = advanced[0] as (typeof advanced)[number]
      expect(await remoteGit(f.remote, ["rev-parse", `${entry.ref}^`])).toBe(
        entry.candidateRevision,
      )
      expect(await resolve(f, group.transactionId)).toMatchObject({
        evidence: "remoteHistory",
        status: "committed",
      })
      expect(await remoteRefs(f)).toEqual(tips)
      expect(await journalRefs(f.cacheDir)).toEqual([])
      expect((await networkSince(f, start)).filter((line) => / push /.test(line))).toHaveLength(1)
      expect(
        (await coldRows(f.remote, entry.ref)).rows.filter((row) =>
          String(row["id"]).startsWith("claim-"),
        ),
      ).toHaveLength(1)
    })

    it("a remote re-pointed to another GitHub repository leaves the group unknown", async () => {
      const f = await githubFleet(2)
      await f.shim.arm("lostAck")
      const error = await transactAcross(participants(f.dbs), async (tx) => {
        await insertEach(tx, "claim")
      }).catch((caught: unknown) => caught)
      await f.shim.disarm("lostAck")
      const transactionId = (error as GitDbGroupPublicationUncertainError).transactionId
      const before = (await f.shim.calls()).length
      const other = await resolveGroupPublication({
        cacheDir: f.cacheDir,
        githubAtomicRefPrefix: PREFIX,
        gitBinary: f.gitBinary,
        remote: "https://github.com/acme/other.git",
        transactionId,
      })
      expect(other).toMatchObject({ reason: "repositoryChanged", status: "unknown" })
      const wrongPrefix = await resolveGroupPublication({
        cacheDir: f.cacheDir,
        githubAtomicRefPrefix: "refs/gitdb-other/",
        gitBinary: f.gitBinary,
        remote: URL,
        transactionId,
      })
      expect(wrongPrefix).toMatchObject({ reason: "remoteUnavailable", status: "unknown" })
      expect(await networkSince(f, before)).toEqual([])
      expect(await resolve(f, transactionId)).toMatchObject({ status: "committed" })
    })
  })

  describe("lifecycle: delete, archive and restore", () => {
    it("deletes under the exact lease and verifies the absence by read-back", async () => {
      const f = await githubFleet(2)
      const db = f.dbs[0] as GitDb
      const ref = f.refs[0] as string
      const base = db.getRevision()?.revision as string
      const start = (await f.shim.calls()).length
      const deleted = await deleteDatabase(db, { expectedRevision: base })
      expect(deleted).toMatchObject({ expectedRevision: base, ref })
      expect(await refAt(f.remote, ref)).toBeNull()
      const network = await networkSince(f, start)
      expect(network.filter((line) => / push /.test(line))).toHaveLength(1)
      expect(network.filter((line) => / ls-remote /.test(line))).toHaveLength(1)
      expect(network.find((line) => / push /.test(line))).toContain(
        `--force-with-lease=${ref}:${base}`,
      )
    })

    it("archives and restores in one atomic push each, checking the new ref for collisions first", async () => {
      const f = await githubFleet(1)
      const db = f.dbs[0] as GitDb
      const source = f.refs[0] as string
      const base = db.getRevision()?.revision as string
      const start = (await f.shim.calls()).length
      const moved = await moveDatabase(db, { expectedRevision: base, to: ARCHIVE(0) })
      expect(moved.destination).toEqual({ ref: ARCHIVE(0), revision: base })
      expect(await refAt(f.remote, source)).toBeNull()
      expect(await refAt(f.remote, ARCHIVE(0))).toBe(base)
      const network = await networkSince(f, start)
      // Collision listing, one atomic push, one read-back.
      expect(network.map((line) => / (push|ls-remote) /.exec(line)?.[1])).toEqual([
        "ls-remote",
        "push",
        "ls-remote",
      ])
      const archived = await f.open(ARCHIVE(0))
      const restored = await moveDatabase(archived, { expectedRevision: base, to: source })
      expect(restored.destination).toEqual({ ref: source, revision: base })
      expect(await refAt(f.remote, source)).toBe(base)
      expect(await refAt(f.remote, ARCHIVE(0))).toBeNull()
    })

    it("refuses a destination that collides with an advertised ref before recording or pushing", async () => {
      const f = await githubFleet(1)
      const db = f.dbs[0] as GitDb
      const base = db.getRevision()?.revision as string
      // Out of the group: refs/gitdb-data/archive exists as a ref, so
      // refs/gitdb-data/archive/r0 would be a directory/file conflict.
      await remoteGit(f.remote, ["update-ref", "refs/gitdb-data/archive", base])
      const start = (await f.shim.calls()).length
      const error = await moveDatabase(db, { expectedRevision: base, to: ARCHIVE(0) }).catch(
        (caught: unknown) => caught,
      )
      expect(error).toBeInstanceOf(GitDbGroupTransportUnsupportedError)
      expect((error as GitDbGroupTransportUnsupportedError).requirement).toBe("refCollision")
      expect((await networkSince(f, start)).filter((line) => / push /.test(line))).toEqual([])
      expect(await journalRefs(f.cacheDir)).toEqual([])
      expect(await refAt(f.remote, f.refs[0] as string)).toBe(base)
    })

    it("refuses a destination outside the namespace or nested with the source", async () => {
      const f = await githubFleet(1)
      const db = f.dbs[0] as GitDb
      const base = db.getRevision()?.revision as string
      const outside = await moveDatabase(db, {
        expectedRevision: base,
        to: "refs/gitdb-other/archive/r0",
      }).catch((caught: unknown) => caught)
      expect(outside).toBeInstanceOf(ConfigError)
      const nested = await moveDatabase(db, {
        expectedRevision: base,
        to: `${f.refs[0]}/archived`,
      }).catch((caught: unknown) => caught)
      // Refused before the GitHub check by the #39 participant-set rule (a
      // destination nested with another ref of the transaction).
      expect(nested).toBeInstanceOf(GitDbParticipantSetError)
      expect(await refAt(f.remote, f.refs[0] as string)).toBe(base)
      expect(await journalRefs(f.cacheDir)).toEqual([])
    })

    it("a destination already at the moved revision is refused by the push fence (never skipped)", async () => {
      const f = await githubFleet(1)
      const db = f.dbs[0] as GitDb
      const base = db.getRevision()?.revision as string
      // Another writer created the destination at exactly the moved commit:
      // unfenced, Git marks it up to date, skips its create-only lease and
      // still deletes the source (reproduced on GitHub).
      await remoteGit(f.remote, ["update-ref", ARCHIVE(0), base])
      const error = await moveDatabase(db, { expectedRevision: base, to: ARCHIVE(0) }).catch(
        (caught: unknown) => caught,
      )
      expect(error).toBeInstanceOf(GitDbMultiRefConflictError)
      expect(await refAt(f.remote, f.refs[0] as string)).toBe(base)
      expect(await refAt(f.remote, ARCHIVE(0))).toBe(base)
      expect(await journalRefs(f.cacheDir)).toEqual([])
    })

    it("a server-side race deleting the source is unknown, and recovery never settles it from absence", async () => {
      const f = await githubFleet(1)
      const db = f.dbs[0] as GitDb
      const source = f.refs[0] as string
      const base = db.getRevision()?.revision as string
      await installServerHook(f.remote, "pre-receive", raceScript({ kind: "delete", ref: source }))
      const error = await moveDatabase(db, { expectedRevision: base, to: ARCHIVE(0) }).catch(
        (caught: unknown) => caught,
      )
      expect(error).toBeInstanceOf(GitDbGroupPublicationUncertainError)
      expect(await refAt(f.remote, ARCHIVE(0))).toBeNull()
      const transactionId = (error as GitDbGroupPublicationUncertainError).transactionId
      const resolved = await resolve(f, transactionId)
      // The source is absent and the destination was never created: absence
      // alone never attributes the move to the group.
      expect(resolved.status).toBe("unknown")
      expect(await resolve(f, transactionId, { retry: true })).toMatchObject({ status: "unknown" })
      expect(await refAt(f.remote, ARCHIVE(0))).toBeNull()
    })
  })

  describe("GitHub-shaped reports (live probe evidence)", () => {
    const a = {
      candidateRevision: "c".repeat(40),
      expectedRevision: "a".repeat(40),
      prefix: "p",
      ref: `${PREFIX}a`,
    }
    const b = {
      candidateRevision: "d".repeat(40),
      expectedRevision: null,
      prefix: "p",
      ref: `${PREFIX}b`,
    }
    const report = (exitCode: number, lines: readonly string[]) => ({
      exitCode,
      stderr: exitCode === 0 ? "" : "error: failed to push some refs",
      stdout: Buffer.from(lines.join("\n")),
    })
    it("never reads a server outcome from the per-ref flags", () => {
      // GitHub's refused race: the other refs reported applied, exit 1.
      expect(
        classifyGitHubGroupPush(
          report(1, [
            `!\tc:${a.ref}\t[remote rejected] (cannot lock ref '${a.ref}': is at x but expected y)`,
            `*\td:${b.ref}\t[new reference]`,
          ]),
          [a, b],
          "ok",
        ).kind,
      ).toBe("unknown")
      // Internal Server Error on every ref.
      expect(
        classifyGitHubGroupPush(
          report(1, [
            `!\tc:${a.ref}\t[remote rejected] (Internal Server Error)`,
            `!\td:${b.ref}\t[remote rejected] (Internal Server Error)`,
          ]),
          [a, b],
          "ok",
        ).kind,
      ).toBe("unknown")
      const clean = report(0, [` \tc:${a.ref}\taaaaaaa..ccccccc`, `*\td:${b.ref}\t[new reference]`])
      expect(classifyGitHubGroupPush(clean, [a, b], "ok").kind).toBe("verify")
      expect(classifyGitHubGroupPush(clean, [a, b], null).kind).toBe("unknown")
      expect(
        classifyGitHubGroupPush(report(0, [` \tc:${a.ref}\taaaaaaa..ccccccc`]), [a, b], "ok").kind,
      ).toBe("unknown")
      expect(
        classifyGitHubGroupPush(
          report(0, [` \tc:${a.ref}\taaaaaaa..ccccccc`, `=\td:${b.ref}\t[up to date]`]),
          [a, b],
          "ok",
        ).kind,
      ).toBe("unknown")
      expect(classifyGitHubGroupPush(report(1, []), [a, b], "refused").kind).toBe("conflict")
      expect(
        classifyGitHubGroupPush(
          report(1, [
            `!\tc:${a.ref}\t[rejected] (stale info)`,
            `!\td:${b.ref}\t[rejected] (atomic push failed)`,
          ]),
          [a, b],
          null,
        ).kind,
      ).toBe("conflict")
    })

    it("acknowledges only an exact read-back of every participant", () => {
      const del = { ...a, candidateRevision: null, operation: "delete" as const }
      expect(
        verifyGitHubReadBack(
          new Map([
            [a.ref, a.candidateRevision],
            [b.ref, b.candidateRevision],
          ]),
          [a, b],
        ),
      ).toEqual({ kind: "acknowledged" })
      expect(verifyGitHubReadBack(new Map([[a.ref, null]]), [del])).toEqual({
        kind: "acknowledged",
      })
      expect(verifyGitHubReadBack(new Map([[a.ref, a.expectedRevision]]), [del]).kind).toBe(
        "unknown",
      )
      expect(verifyGitHubReadBack(new Map([[a.ref, a.candidateRevision]]), [a, b]).kind).toBe(
        "unknown",
      )
      expect(verifyGitHubReadBack(undefined, [a]).kind).toBe("unknown")
    })
  })

  it("local reftable groups are unchanged by an opted-in prefix", async () => {
    const f = await fleet(2, {
      refFormat: "reftable",
      storeConfig: { githubAtomicRefPrefix: PREFIX },
    })
    const start = (await f.control.calls()).length
    await transactAcross(participants(f.dbs), async (tx) => {
      await insertEach(tx, "claim")
    })
    const network = (await f.control.calls())
      .slice(start)
      .filter((line) => /(?:^| )(fetch|push|ls-remote)(?: |$)/.test(line))
    expect(network).toHaveLength(1)
    expect(network[0]).toMatch(/^--git-dir \S+ push --atomic .*--no-verify/)
  })
})
