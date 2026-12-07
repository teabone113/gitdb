import { spawn } from "node:child_process"
import {
  access,
  chmod,
  cp,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { basename, dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { ConfigError, GitDbStorageError } from "../src/errors.js"
import {
  defineTable,
  GitDb,
  GitDbPublicationUncertainError,
  type NativeGitExternalPendingPublication,
  NativeGitRecoveryRecordError,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { remoteIdentityKey } from "../src/native-git/native-git-config.js"
import {
  pinRemoteEndpoint,
  resolveRemoteRepository,
} from "../src/native-git/native-git-remote-identity.js"
import { type BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { type GitFault, gitControl, waitUntil } from "./support/git-control.js"
import { PublicationModeLab } from "./support/publication-modes.js"

/**
 * Evidence, routing and input rules of external pending-publication recovery
 * (#62): what may count as absence, which violation wins, which repository an
 * invocation reaches, which transports are accepted, and how a call is routed.
 */

const github = vi.hoisted(() => ({ remote: undefined as { octokit(): unknown } | undefined }))

vi.mock("@octokit/rest", () => ({
  Octokit: vi.fn(function MockOctokit() {
    if (github.remote === undefined) {
      throw new Error("no bare GitHub remote configured for this test")
    }
    return github.remote.octokit()
  }),
}))

const Task = defineTable({
  columns: { id: "STRING", status: "STRING" },
  name: "tasks",
  primaryKey: "id",
  row: z.object({ id: z.string(), status: z.string() }),
})

const insertOf = (id: string) => `INSERT INTO tasks (id, status) VALUES ('${id}', 'pending')`

const FAULTS = {
  uncertainAfterPush: { after: true, pattern: '*" push "*', script: "exit 1" },
  uncertainBeforePush: { pattern: '*" push "*', script: "exit 1" },
} as const satisfies Record<string, GitFault>

/** Git reads that decide an attempt, each failing as an I/O error and as a killed process. */
const LOOKUP_FAULTS: Readonly<Record<string, GitFault>> = Object.fromEntries(
  Object.entries({
    shallow: "--is-shallow-repository",
    walk: "rev-list",
  }).flatMap(([name, command]) => [
    [`${name}Error`, { pattern: `*" ${command} "*`, script: "echo 'io error' >&2; exit 128" }],
    [`${name}Exit1`, { pattern: `*" ${command} "*`, script: "exit 1" }],
    [`${name}Killed`, { pattern: `*" ${command} "*`, script: "kill -9 $$" }],
  ]),
)

describe("external pending-publication recovery hardening (#62)", { timeout: 120_000 }, () => {
  const lab = new PublicationModeLab((remote) => {
    github.remote = remote
  })

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    await lab.dispose()
    github.remote = undefined
  })

  async function seeded() {
    const remote = await lab.remote()
    const legacy = await GitDb.open({
      store: lab.native({ cacheDir: await lab.cacheDir(), remote: remote.url }),
      syncSchema: true,
      tables: [Task],
    })
    await legacy.table(Task).insertMany([{ id: "task-1", status: "pending" }])
    return { legacy, remote }
  }

  async function remoteHead(remote: BareGitHubRemote): Promise<string | null> {
    const result = await runGitAllowFailure([
      "--git-dir",
      remote.gitDir,
      "rev-parse",
      "--verify",
      "-q",
      remote.ref,
    ])
    return result.exitCode === 0 ? result.stdout.toString("utf8").trim() : null
  }

  function authoritativeStore(
    cacheDir: string,
    remote: string,
    extra: {
      readonly gitBinary?: string
      readonly persistPendingPublication?: (
        record: NativeGitExternalPendingPublication,
      ) => Promise<void> | void
    } = {},
  ) {
    return lab.native({
      cacheDir,
      publication: "remoteAuthoritative",
      remote,
      ...extra,
    })
  }

  type Receipt = NativeGitExternalPendingPublication

  async function fixtureGit(gitDir: string, ...args: readonly string[]) {
    return (await runGit(["--git-dir", gitDir, ...args])).stdout.toString("utf8").trim()
  }

  /** An opt-in write whose push outcome is unknown, with the originating cache still pending. */
  async function uncertainWrite(
    remote: string,
    push: keyof typeof FAULTS,
    faults: Readonly<Record<string, GitFault>> = {},
    cacheDir?: string,
    task = "task-uncertain",
  ) {
    const cache = cacheDir ?? (await lab.cacheDir())
    const control = await gitControl(await lab.scratch("git"), { ...FAULTS, ...faults })
    let saved: Receipt | undefined
    const store = authoritativeStore(cache, remote, {
      gitBinary: control.binary,
      persistPendingPublication: (record) => {
        saved = record
      },
    })
    const db = await GitDb.open({ store })
    await control.arm(push)
    await expect(db.execute(insertOf(task))).rejects.toThrow(GitDbPublicationUncertainError)
    await control.disarm(push)
    return { cache, control, db, record: JSON.parse(JSON.stringify(saved)) as Receipt, store }
  }

  it("(1) never reads a failed or killed history lookup as absence, on a fresh or the originating cache", async () => {
    const { remote } = await seeded()
    const origin = await uncertainWrite(remote.url, "uncertainAfterPush", LOOKUP_FAULTS)
    const { record } = origin
    // The candidate is an ancestor, not the tip: a false negative would exclude it.
    const advancer = await GitDb.open({
      store: authoritativeStore(await lab.cacheDir(), remote.url),
    })
    await advancer.execute(insertOf("task-after"))

    const candidateFaults: Record<string, GitFault> = {
      candidateError: { pattern: '*" cat-file commit "*', script: "echo corrupt >&2; exit 128" },
      candidateKilled: { pattern: '*" cat-file commit "*', script: "kill -9 $$" },
    }
    const control = await gitControl(await lab.scratch("git"), {
      ...LOOKUP_FAULTS,
      ...candidateFaults,
    })
    const fresh = authoritativeStore(await lab.cacheDir(), remote.url, {
      gitBinary: control.binary,
    })
    for (const fault of [...Object.keys(LOOKUP_FAULTS), ...Object.keys(candidateFaults)]) {
      await control.arm(fault)
      expect(await fresh.resolvePendingPublication({ record }), fault).toMatchObject({
        reason: "historyIncomplete",
        status: "unknown",
      })
      await control.disarm(fault)
    }
    expect(await fresh.resolvePendingPublication({ record })).toMatchObject({
      evidence: "remoteAncestry",
      status: "committed",
    })

    const classifyOnly = Object.keys(LOOKUP_FAULTS).filter((fault) => fault.startsWith("shallow"))
    for (const fault of classifyOnly) {
      await origin.control.arm(fault)
      for (const input of [{ retry: false }, { retry: true }, { record }]) {
        expect(await origin.store.resolvePendingPublication(input), fault).toMatchObject({
          reason: "historyIncomplete",
          status: "unknown",
        })
      }
      await origin.control.disarm(fault)
    }
    expect((await origin.store.readPendingPublication())?.attemptId).toBe(record.attemptId)
    expect(await origin.store.resolvePendingPublication()).toMatchObject({
      evidence: "remoteAncestry",
      status: "committed",
    })
  })

  it("(1) fails closed when the originating cache's history walk is killed or its refs cannot be read", async () => {
    const { remote } = await seeded()
    // The journal reads its own records with `rev-list --parents`; only the walk fails here.
    const walk = `case " $* " in *" --parents "*) ;; *) FAIL ;; esac`
    const origin = await uncertainWrite(remote.url, "uncertainAfterPush", {
      refsKilled: { pattern: '*" for-each-ref "*|*" rev-parse --verify "*', script: "kill -9 $$" },
      walkError: {
        pattern: '*" rev-list "*',
        script: walk.replace("FAIL", "echo 'io error' >&2; exit 128"),
      },
      walkKilled: { pattern: '*" rev-list "*', script: walk.replace("FAIL", () => "kill -9 $$") },
    })
    const advancer = await GitDb.open({
      store: authoritativeStore(await lab.cacheDir(), remote.url),
    })
    await advancer.execute(insertOf("task-after"))
    for (const fault of ["walkError", "walkKilled"]) {
      await origin.control.arm(fault)
      for (const input of [{ retry: false }, { record: origin.record }]) {
        expect(await origin.store.resolvePendingPublication(input), fault).toMatchObject({
          reason: "historyIncomplete",
          status: "unknown",
        })
      }
      await origin.control.disarm(fault)
    }
    // A killed ref read is not "nothing pending".
    await origin.control.arm("refsKilled")
    await expect(origin.store.resolvePendingPublication()).rejects.toThrow(
      NativeGitRecoveryRecordError,
    )
    await origin.control.disarm("refsKilled")
    expect(await origin.store.resolvePendingPublication()).toMatchObject({ status: "committed" })
  })

  it("(2) a violation on the receipt overrides an exclusion the originating cache already settled", async () => {
    const { remote } = await seeded()
    const base = (await remoteHead(remote)) as string
    const origin = await uncertainWrite(remote.url, "uncertainAfterPush")
    const { record } = origin
    expect(await remoteHead(remote)).toBe(record.candidateRevision)

    // Landed, then deleted: a fresh cache observes it and returns the updated receipt.
    await fixtureGit(remote.gitDir, "update-ref", "-d", remote.ref)
    const fresh = authoritativeStore(await lab.cacheDir(), remote.url)
    const deleted = await fresh.resolvePendingPublication({ record })
    if (deleted.status !== "historyViolation") throw new Error("expected historyViolation")
    expect(deleted.kind).toBe("deleted")
    const updated = deleted.record

    // Recreated with a sibling; the originating cache, which saw no violation, excludes.
    await fixtureGit(remote.gitDir, "update-ref", remote.ref, base)
    const sibling = await GitDb.open({
      store: authoritativeStore(await lab.cacheDir(), remote.url),
    })
    await sibling.execute(insertOf("task-sibling"))
    const siblingTip = await remoteHead(remote)
    expect(await origin.store.resolvePendingPublication()).toMatchObject({
      evidence: "excluded",
      status: "notCommitted",
    })

    for (const store of [fresh, origin.store]) {
      expect(await store.resolvePendingPublication({ record: updated })).toMatchObject({
        kind: "deleted",
        observedRevision: siblingTip,
        record: { historyViolation: updated.historyViolation },
        status: "historyViolation",
      })
    }
    // No evidence either way still does not bring the cached exclusion back.
    const parked = `${remote.gitDir}.offline`
    await rename(remote.gitDir, parked)
    expect((await origin.store.resolvePendingPublication({ record: updated })).status).toBe(
      "unknown",
    )
    await rename(parked, remote.gitDir)
    // Only the candidate itself settles it.
    await fixtureGit(remote.gitDir, "update-ref", remote.ref, record.candidateRevision)
    for (const store of [fresh, origin.store]) {
      expect(await store.resolvePendingPublication({ record: updated })).toMatchObject({
        evidence: "remoteTip",
        status: "committed",
      })
    }
  })

  it("(2) a receipt learns a violation only the originating cache recorded, even from an unknown result", async () => {
    const { remote } = await seeded()
    const base = (await remoteHead(remote)) as string
    const origin = await uncertainWrite(remote.url, "uncertainAfterPush")
    await fixtureGit(remote.gitDir, "update-ref", "-d", remote.ref)
    expect((await origin.store.resolvePendingPublication()).status).toBe("historyViolation")
    await fixtureGit(remote.gitDir, "update-ref", remote.ref, base)
    expect(await origin.store.resolvePendingPublication({ record: origin.record })).toMatchObject({
      reason: "remoteAtExpected",
      record: { historyViolation: { kind: "deleted" } },
      status: "unknown",
    })
  })

  it("(3) reaches only the verified repository when routing changes immediately before git push or git fetch runs", async () => {
    const { remote } = await seeded()
    const decoy = await lab.remote()
    const decoyHead = await remoteHead(decoy)
    const cache = await lab.cacheDir()
    const globalConfig = join(await lab.scratch("config"), "gitconfig")
    await writeFile(globalConfig, "")
    // The exact endpoint Git is given: a rule for any other spelling would not match.
    const verified = pathToFileURL(await realpath(remote.gitDir)).href
    const poison = [`--git-dir '${cache}' config`, `config --file '${globalConfig}'`]
      .flatMap((config) =>
        ["insteadOf", "pushInsteadOf"].map(
          (rule) =>
            `git ${config} 'url.${pathToFileURL(decoy.gitDir).href}.${rule}' '${verified}' || exit 99`,
        ),
      )
      .join("; ")
    const faults = {
      poisonFetch: { pattern: '*" fetch "*', script: poison },
      poisonPush: { pattern: '*" push "*', script: poison },
    }
    const heal = async () => {
      await writeFile(globalConfig, "")
      await runGit([
        "--git-dir",
        cache,
        "config",
        "--remove-section",
        `url.${pathToFileURL(decoy.gitDir).href}`,
      ])
    }
    const previous = process.env["GIT_CONFIG_GLOBAL"]
    process.env["GIT_CONFIG_GLOBAL"] = globalConfig
    try {
      const origin = await uncertainWrite(remote.url, "uncertainBeforePush", faults, cache)
      // Observation: the base is seen on the verified remote, not the decoy's.
      await origin.control.arm("poisonFetch")
      expect(await origin.store.resolvePendingPublication()).toMatchObject({
        observed: { revision: origin.record.expectedRevision, status: "observed" },
        reason: "remoteAtExpected",
      })
      await origin.control.disarm("poisonFetch")
      await heal()
      // Retry.
      await origin.control.arm("poisonPush")
      expect(await origin.store.resolvePendingPublication({ retry: true })).toMatchObject({
        evidence: "acknowledgement",
        status: "committed",
      })
      await heal()
      expect(await remoteHead(remote)).toBe(origin.record.candidateRevision)
      // First push.
      await origin.control.disarm("poisonPush")
      await origin.db.refresh()
      await origin.control.arm("poisonPush")
      await origin.db.execute(insertOf("task-direct"))
      expect(await remoteHead(remote)).not.toBe(origin.record.candidateRevision)
      expect(await remoteHead(decoy)).toBe(decoyHead)
    } finally {
      process.env["GIT_CONFIG_GLOBAL"] = previous
    }
  })

  it("(3) does not trust an acknowledgement when the local repository was replaced during the push", async () => {
    const { remote } = await seeded()
    const parked = `${remote.gitDir}.moved`
    const control = await gitControl(await lab.scratch("git"), {
      swap: {
        after: true,
        pattern: '*" push "*',
        script: `mv '${remote.gitDir}' '${parked}'; cp -R '${parked}' '${remote.gitDir}'`,
      },
    })
    const store = authoritativeStore(await lab.cacheDir(), remote.url, {
      gitBinary: control.binary,
      persistPendingPublication: () => undefined,
    })
    const db = await GitDb.open({ store })
    await control.arm("swap")
    await expect(db.execute(insertOf("task-swap"))).rejects.toThrow(GitDbPublicationUncertainError)
    expect(await store.readPendingPublication()).not.toBeNull()
    expect(await store.resolvePendingPublication()).toMatchObject({
      reason: "remoteUnavailable",
      status: "unknown",
    })
  })

  it("(3) keeps the local remote's own hooks and configuration scopes in force", async () => {
    const { remote } = await seeded()
    const config = await lab.scratch("config")
    const hooks = join(config, "it's hooks")
    await mkdir(hooks)
    await writeFile(join(hooks, "pre-receive"), "#!/bin/sh\necho policy >&2\nexit 1\n", {
      mode: 0o755,
    })
    const globalConfig = join(config, "it's global")
    await runGit(["config", "--file", globalConfig, "core.hooksPath", hooks])
    const before = await remoteHead(remote)
    const store = authoritativeStore(await lab.cacheDir(), remote.url, {
      persistPendingPublication: () => undefined,
    })
    const db = await GitDb.open({ store })
    const previous = process.env["GIT_CONFIG_GLOBAL"]
    process.env["GIT_CONFIG_GLOBAL"] = globalConfig
    try {
      await expect(db.execute(insertOf("task-policy"))).rejects.toThrow(/rejected/)
    } finally {
      process.env["GIT_CONFIG_GLOBAL"] = previous
    }
    expect(await remoteHead(remote)).toBe(before)
  })

  it("(3) supports normal url.<base>.insteadOf aliases for opt-in push, retry, and fresh-cache observation", async () => {
    const { remote } = await seeded()
    const parentDir = dirname(remote.gitDir)
    const repoName = basename(remote.gitDir)
    const aliasPrefix = "gitdb-alias:"
    const aliasRemote = `${aliasPrefix}${repoName}`

    const cache = await lab.cacheDir()
    await runGit(["init", "--bare", cache])
    await runGit([
      "--git-dir",
      cache,
      "config",
      `url.${pathToFileURL(parentDir).href}/.insteadOf`,
      aliasPrefix,
    ])

    const { record, store } = await uncertainWrite(aliasRemote, "uncertainBeforePush", {}, cache)

    // Retry succeeds through the verified alias.
    expect(await store.resolvePendingPublication({ retry: true })).toMatchObject({
      evidence: "acknowledgement",
      status: "committed",
    })

    // Fresh cache configured with the same alias observes committed.
    const freshCache = await lab.cacheDir()
    await runGit(["init", "--bare", freshCache])
    await runGit([
      "--git-dir",
      freshCache,
      "config",
      `url.${pathToFileURL(parentDir).href}/.insteadOf`,
      aliasPrefix,
    ])
    const freshStore = authoritativeStore(freshCache, aliasRemote)
    expect(await freshStore.resolvePendingPublication({ record })).toMatchObject({
      evidence: "remoteTip",
      status: "committed",
    })
  })

  it("(4) refuses SSH, other transports and HTTP(S) userinfo instead of guessing the repository", async () => {
    const cache = await lab.cacheDir()
    await runGit(["init", "--bare", cache])
    await fixtureGit(cache, "config", "url.ssh://git@host.example/.insteadOf", "work:")
    const pin = async (remote: string) =>
      await pinRemoteEndpoint({ cacheDir: cache, gitBinary: "git", remote }, "test")
    for (const remote of [
      "ssh://alice@host.example/~/repo.git",
      "ssh://host.example/srv/repo.git",
      "git+ssh://alice@host.example/repo.git",
      "alice@host.example:repo.git",
      "host.example:/srv/repo.git",
      "work:repo.git",
      "git://host.example/repo.git",
      "https://user:secret@host.example/repo.git",
      "https://token@host.example/repo.git",
    ]) {
      const error = await pin(remote).then(
        () => null,
        (reason: unknown) => reason,
      )
      expect(error, remote).toBeInstanceOf(ConfigError)
      expect(String(error)).not.toMatch(/secret|token@/)
    }
    expect(await pin("https://host.example/org/repo.git")).toMatchObject({
      endpoint: "https://host.example/org/repo.git",
      kind: "http",
    })
  })

  /** Serves `root` over smart HTTP with basic authentication; `/moved/` redirects to the real path. */
  async function httpRemote(root: string) {
    const authorization = `Basic ${Buffer.from("robot:s3cret").toString("base64")}`
    const seen: { readonly authorized: boolean; readonly url: string }[] = []
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost")
      const authorized = request.headers.authorization === authorization
      seen.push({ authorized, url: url.pathname })
      if (url.pathname.startsWith("/moved/")) {
        response.writeHead(302, { Location: `${url.pathname.slice("/moved".length)}${url.search}` })
        response.end()
        return
      }
      if (!authorized) {
        response.writeHead(401, { "WWW-Authenticate": 'Basic realm="gitdb"' })
        response.end()
        return
      }
      const backend = spawn("git", ["http-backend"], {
        env: {
          ...process.env,
          CONTENT_TYPE: request.headers["content-type"] ?? "",
          GIT_HTTP_EXPORT_ALL: "1",
          GIT_PROJECT_ROOT: root,
          GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
          HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          REMOTE_USER: "robot",
          REQUEST_METHOD: request.method ?? "GET",
        },
        stdio: ["pipe", "pipe", "ignore"],
      })
      request.pipe(backend.stdin)
      backend.stdin.on("error", () => undefined)
      const output: Buffer[] = []
      backend.stdout.on("data", (chunk: Buffer) => output.push(chunk))
      backend.on("close", () => {
        const all = Buffer.concat(output)
        const split = all.indexOf("\r\n\r\n")
        for (const line of all.subarray(0, split).toString("utf8").split("\r\n")) {
          const colon = line.indexOf(":")
          const value = line.slice(colon + 1).trim()
          if (line.slice(0, colon) === "Status") response.statusCode = Number.parseInt(value, 10)
          else response.setHeader(line.slice(0, colon), value)
        }
        response.end(all.subarray(split + 4))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    return {
      close: async () => {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      },
      origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      seen,
    }
  }

  async function httpCache(configs: Readonly<Record<string, string>> = {}) {
    const cache = await lab.cacheDir()
    await runGit(["init", "--bare", cache])
    await fixtureGit(
      cache,
      "config",
      "credential.helper",
      '!f() { test "$1" = get && printf "username=robot\\npassword=s3cret\\n"; }; f',
    )
    for (const [key, value] of Object.entries(configs)) {
      await fixtureGit(cache, "config", key, value)
    }
    return cache
  }

  it("(4) publishes, retries and recovers over authenticated HTTP with a credential helper", async () => {
    const { remote } = await seeded()
    await fixtureGit(remote.gitDir, "config", "http.receivepack", "true")
    const http = await httpRemote(dirname(remote.gitDir))
    try {
      const url = `${http.origin}/${basename(remote.gitDir)}`
      const landed = await uncertainWrite(url, "uncertainAfterPush", {}, await httpCache())
      expect(landed.record.localRepository).toBeUndefined()
      expect(JSON.stringify(landed.record)).not.toMatch(/s3cret|127\.0\.0\.1/)
      const fresh = authoritativeStore(await httpCache(), url)
      expect(await fresh.resolvePendingPublication({ record: landed.record })).toMatchObject({
        evidence: "remoteTip",
        status: "committed",
      })
      const retry = await uncertainWrite(
        url,
        "uncertainBeforePush",
        {},
        await httpCache(),
        "task-held",
      )
      expect(await fresh.resolvePendingPublication({ record: retry.record })).toMatchObject({
        reason: "remoteAtExpected",
        status: "unknown",
      })
      expect(await retry.store.resolvePendingPublication({ retry: true })).toMatchObject({
        evidence: "acknowledgement",
        status: "committed",
      })
      expect(await remoteHead(remote)).toBe(retry.record.candidateRevision)
    } finally {
      await http.close()
    }
  })

  it("(4) never follows an HTTP redirect for an opt-in push, whatever the URL-specific configuration says", async () => {
    const { remote } = await seeded()
    await fixtureGit(remote.gitDir, "config", "http.receivepack", "true")
    const http = await httpRemote(dirname(remote.gitDir))
    try {
      const url = `${http.origin}/moved/${basename(remote.gitDir)}`
      const before = await remoteHead(remote)
      const cache = await httpCache({
        "http.followRedirects": "true",
        [`http.${http.origin}/.followRedirects`]: "true",
        [`http.${url}.followRedirects`]: "true",
        [`http.${url}/info/refs.followRedirects`]: "true",
      })
      let persisted = 0
      const store = authoritativeStore(cache, url, {
        persistPendingPublication: () => {
          persisted += 1
        },
      })
      // Ordinary reads keep Git's configured behavior and follow it.
      const db = await GitDb.open({ store })
      const seen = http.seen.length
      await expect(db.execute(insertOf("task-redirect"))).rejects.toThrow(
        GitDbPublicationUncertainError,
      )
      expect(persisted).toBe(1)
      expect(await store.resolvePendingPublication()).toMatchObject({
        reason: "remoteUnavailable",
        status: "unknown",
      })
      const requests = http.seen.slice(seen)
      expect(requests.length).toBeGreaterThan(0)
      expect(requests.filter((request) => !request.url.startsWith("/moved/"))).toEqual([])
      expect(await remoteHead(remote)).toBe(before)
    } finally {
      await http.close()
    }
  })

  it("(5) treats any call with a `record` property as observation-only and settles nothing on bad input", async () => {
    const { remote } = await seeded()
    // The candidate landed: falling through to local resolution would settle it.
    const { record, store } = await uncertainWrite(remote.url, "uncertainAfterPush")
    const { attemptId } = record
    for (const [input, error] of [
      [{ record: undefined }, NativeGitRecoveryRecordError],
      [{ record: null }, NativeGitRecoveryRecordError],
      [{ record: undefined, retry: false }, NativeGitRecoveryRecordError],
      [{ record: undefined, retry: true }, ConfigError],
      [{ attemptId, record: undefined }, ConfigError],
      [{ record, retry: true }, ConfigError],
      [{ record, retry: "yes" }, ConfigError],
      [{ attemptId, record }, ConfigError],
    ] as const) {
      await expect(
        store.resolvePendingPublication(input as unknown as { readonly record: Receipt }),
      ).rejects.toThrow(error)
      expect((await store.readPendingPublication())?.attemptId).toBe(attemptId)
    }
    expect(await store.resolvePendingPublication()).toMatchObject({
      attemptId,
      evidence: "remoteTip",
      status: "committed",
    })
  })

  /** A bare cache with `configs` set, so policy exists before the store first uses it. */
  async function configuredCache(configs: readonly (readonly [string, string])[] = []) {
    const cache = await lab.cacheDir()
    await runGit(["init", "--bare", cache])
    for (const [key, value] of configs) await fixtureGit(cache, "config", "--add", key, value)
    return cache
  }

  async function prePushHook(directory: string, mode = 0o755) {
    await mkdir(directory, { recursive: true })
    const hook = join(directory, "pre-push")
    await writeFile(hook, "#!/bin/sh\necho 'client policy' >&2\nexit 1\n")
    await chmod(hook, mode)
    return hook
  }

  it("(6) refuses an opt-in push that would bypass client pre-push hooks or push policy", async () => {
    const { remote } = await seeded()
    const before = await remoteHead(remote)
    const hooks = await lab.scratch("hooks")
    await prePushHook(hooks)
    const globalConfig = join(await lab.scratch("config"), "gitconfig")
    await runGit(["config", "--file", globalConfig, "core.hooksPath", hooks])
    const withHook = await configuredCache()
    await prePushHook(join(withHook, "hooks"))
    const cases: readonly {
      readonly name: string
      readonly cache: string
      readonly global?: string
    }[] = [
      { cache: withHook, name: "hooks directory" },
      { cache: await configuredCache([["core.hooksPath", hooks]]), name: "core.hooksPath" },
      { cache: await configuredCache(), global: globalConfig, name: "global core.hooksPath" },
      {
        cache: await configuredCache([
          ["hook.no.leaks.command", "exit 1"],
          ["hook.no.leaks.event", "pre-commit"],
          ["hook.no.leaks.event", "pre-push"],
        ]),
        name: "configured hook",
      },
      { cache: await configuredCache([["push.gpgSign", "if-asked"]]), name: "push.gpgSign" },
      {
        cache: await configuredCache([["push.recurseSubmodules", "only"]]),
        name: "push.recurseSubmodules",
      },
    ]
    const previous = process.env["GIT_CONFIG_GLOBAL"]
    for (const { cache, global, name } of cases) {
      let persisted = 0
      const store = authoritativeStore(cache, remote.url, {
        persistPendingPublication: () => {
          persisted += 1
        },
      })
      if (global !== undefined) process.env["GIT_CONFIG_GLOBAL"] = global
      try {
        const db = await GitDb.open({ store })
        await expect(db.execute(insertOf("task-policy")), name).rejects.toThrow(ConfigError)
      } finally {
        process.env["GIT_CONFIG_GLOBAL"] = previous
      }
      expect(persisted, name).toBe(0)
      expect(await store.readPendingPublication(), name).toBeNull()
      expect(await remoteHead(remote), name).toBe(before)
    }
    // Without the callback the same hook simply runs, as before.
    const ordinary = await GitDb.open({ store: authoritativeStore(withHook, remote.url) })
    await expect(ordinary.execute(insertOf("task-policy"))).rejects.toThrow(/client policy/)
    expect(await remoteHead(remote)).toBe(before)
  })

  it("(6) publishes when Git itself would run no pre-push hook", async () => {
    const { remote } = await seeded()
    const notExecutable = await configuredCache()
    await prePushHook(join(notExecutable, "hooks"), 0o644)
    const overridden = await configuredCache([["core.hooksPath", "/dev/null"]])
    await prePushHook(join(overridden, "hooks"))
    const disabled = await configuredCache([
      ["hook.off.command", "exit 1"],
      ["hook.off.event", "pre-push"],
      ["hook.off.enabled", "false"],
      ["hook.cleared.command", "exit 1"],
      ["hook.cleared.event", "pre-push"],
      ["hook.cleared.event", ""],
      ["push.gpgSign", "true"],
      ["push.gpgSign", "false"],
    ])
    for (const [index, cache] of [notExecutable, overridden, disabled].entries()) {
      const before = await remoteHead(remote)
      const store = authoritativeStore(cache, remote.url, {
        persistPendingPublication: () => undefined,
      })
      await (await GitDb.open({ store })).execute(insertOf(`task-allowed-${index}`))
      expect(await remoteHead(remote)).not.toBe(before)
    }
  })

  it("(6) applies a pre-push hook that appears during persistence or before a retry", async () => {
    const { remote } = await seeded()
    const before = await remoteHead(remote)
    const cache = await configuredCache()
    const hooks = join(cache, "hooks")
    const store = authoritativeStore(cache, remote.url, {
      persistPendingPublication: async () => {
        await prePushHook(hooks)
      },
    })
    const db = await GitDb.open({ store })
    await expect(db.execute(insertOf("task-late-hook"))).rejects.toThrow(GitDbStorageError)
    expect(await store.readPendingPublication()).toBeNull()
    expect(await remoteHead(remote)).toBe(before)
    await rm(join(hooks, "pre-push"))

    const origin = await uncertainWrite(remote.url, "uncertainBeforePush", {}, cache)
    const hook = await prePushHook(hooks)
    const pushes = (await origin.control.pushes()).length
    expect(await origin.store.resolvePendingPublication({ retry: true })).toMatchObject({
      reason: "retryRejected",
      retried: false,
      status: "unknown",
    })
    expect((await origin.control.pushes()).length).toBe(pushes)
    expect(await remoteHead(remote)).toBe(before)
    // Observation sends nothing, so the hook does not affect it.
    expect(await origin.store.resolvePendingPublication({ record: origin.record })).toMatchObject({
      reason: "remoteAtExpected",
    })
    await rm(hook)
    expect(await origin.store.resolvePendingPublication({ retry: true })).toMatchObject({
      evidence: "acknowledgement",
      status: "committed",
    })
  })

  it("(6) sends the configured push options with the first push and the retry", async () => {
    const { remote } = await seeded()
    await fixtureGit(remote.gitDir, "config", "receive.advertisePushOptions", "true")
    const seen = join(await lab.scratch("options"), "seen")
    await writeFile(
      join(remote.gitDir, "hooks", "pre-receive"),
      `#!/bin/sh\necho "$GIT_PUSH_OPTION_COUNT:$GIT_PUSH_OPTION_0:$GIT_PUSH_OPTION_1" >> '${seen}'\n`,
      { mode: 0o755 },
    )
    const cache = await configuredCache([
      ["push.pushOption", "inherited"],
      ["push.pushOption", ""],
      ["push.pushOption", "ci.skip"],
      ["push.pushOption", "note=a b"],
    ])
    const origin = await uncertainWrite(remote.url, "uncertainBeforePush", {}, cache)
    expect(await origin.store.resolvePendingPublication({ retry: true })).toMatchObject({
      status: "committed",
    })
    await origin.db.refresh()
    await origin.db.execute(insertOf("task-direct"))
    expect(await readFile(seen, "utf8")).toBe("2:ci.skip:note=a b\n".repeat(2))
  })

  it("(6) keeps configured verification of fetched objects for pinned observation", async () => {
    const { remote } = await seeded()
    const { record } = await uncertainWrite(remote.url, "uncertainAfterPush")
    const tree = await fixtureGit(remote.gitDir, "rev-parse", `${record.candidateRevision}^{tree}`)
    // A commit without an author email: ordinary Git reads it, fsck reports it.
    const malformed = (
      await runGit(
        ["--git-dir", remote.gitDir, "hash-object", "-t", "commit", "-w", "--literally", "--stdin"],
        {
          input: `tree ${tree}\nparent ${record.candidateRevision}\nauthor A 1 +0000\ncommitter A <a@example.test> 1 +0000\n\nmalformed\n`,
        },
      )
    ).stdout
      .toString("utf8")
      .trim()
    await fixtureGit(remote.gitDir, "update-ref", remote.ref, malformed)
    const observe = async (...configs: readonly (readonly [string, string])[]) =>
      await authoritativeStore(
        await configuredCache(configs),
        remote.url,
      ).resolvePendingPublication({ record })
    const refused = { reason: "remoteUnavailable", status: "unknown" }
    const accepted = { evidence: "remoteAncestry", status: "committed" }
    expect(await observe()).toMatchObject(accepted)
    expect(await observe(["transfer.fsckObjects", "true"])).toMatchObject(refused)
    expect(await observe(["fetch.fsckObjects", "true"])).toMatchObject(refused)
    expect(
      await observe(["transfer.fsckObjects", "true"], ["fetch.fsckObjects", "false"]),
    ).toMatchObject(accepted)
    expect(
      await observe(["fetch.fsckObjects", "true"], ["fetch.fsck.missingEmail", "ignore"]),
    ).toMatchObject(accepted)
  })

  it("(7) pins a named remote only when its effective fetch and push URLs are the same URL", async () => {
    const plain = "https://host.example/org/repo.git"
    const pin = async (configs: readonly (readonly [string, string])[], remote = "origin") =>
      await pinRemoteEndpoint(
        { cacheDir: await configuredCache(configs), gitBinary: "git", remote },
        "test",
      ).then(
        (pinned) => pinned,
        (reason: unknown) => reason,
      )
    const url = (value: string) => ["remote.origin.url", value] as const
    const pushurl = (value: string) => ["remote.origin.pushurl", value] as const
    const local = (await lab.remote()).gitDir
    for (const [configs, remote] of [
      [[url(plain), pushurl("https://user:secret@host.example/org/repo.git")]],
      [[url("https://secret@host.example/org/repo.git"), pushurl(plain)]],
      [
        [
          url("https://alice:secret@host.example/org/repo.git"),
          pushurl("https://bob:secret@host.example/org/repo.git"),
        ],
      ],
      [[url(plain), ["url.https://secret@host.example/.pushInsteadOf", "https://host.example/"]]],
      [[["url.https://secret@host.example/.pushInsteadOf", "https://host.example/"]], plain],
      [[url(plain), pushurl("https://host.example/org/other.git")]],
      // One key, two spellings: only an identical URL is known to be the same endpoint.
      [[url(local), pushurl(`${dirname(local)}/./${basename(local)}`)]],
    ] as const) {
      const error = await pin(configs, remote)
      expect(error, JSON.stringify(configs)).toBeInstanceOf(ConfigError)
      expect(String(error)).not.toContain("secret")
    }
    expect(await pin([url(plain), pushurl(plain)])).toMatchObject({ endpoint: plain, kind: "http" })
    expect(await pin([url(local), pushurl(local)])).toMatchObject({ kind: "local" })
    // The credential-free key itself is unchanged: ordinary stores still accept the split.
    const split = {
      cacheDir: await configuredCache([
        url(plain),
        pushurl("https://user:secret@host.example/org/repo.git"),
      ]),
      gitBinary: "git",
      remote: "origin",
    }
    expect(await resolveRemoteRepository(split)).toMatchObject({
      endpoint: plain,
      key: remoteIdentityKey(plain),
      status: "verified",
    })
  })

  it("(8) an unknown result carries a violation another process recorded during the resolution", async () => {
    const { remote } = await seeded()
    const base = (await remoteHead(remote)) as string
    const gate = await lab.scratch("gate")
    const origin = await uncertainWrite(remote.url, "uncertainAfterPush", {
      heldFetch: {
        pattern: '*" fetch "*',
        script: `: > '${gate}/held'; while [ ! -e '${gate}/go' ]; do sleep 0.05; done`,
      },
    })
    await origin.control.arm("heldFetch")
    const resolving = origin.store.resolvePendingPublication({ record: origin.record })
    await waitUntil(
      async () =>
        await access(join(gate, "held")).then(
          () => true,
          () => false,
        ),
    )
    // Meanwhile another handle of the same cache sees the ref deleted; then it is rewound.
    await fixtureGit(remote.gitDir, "update-ref", "-d", remote.ref)
    const other = authoritativeStore(origin.cache, remote.url)
    expect((await other.resolvePendingPublication()).status).toBe("historyViolation")
    const recorded = (await other.readPendingPublication())?.historyViolation
    await fixtureGit(remote.gitDir, "update-ref", remote.ref, base)
    await writeFile(join(gate, "go"), "")
    const result = await resolving
    if (result.status !== "unknown") throw new Error(`expected unknown, got ${result.status}`)
    expect(result.reason).toBe("remoteAtExpected")
    expect(result.record.historyViolation).toEqual(recorded)

    // After cache loss the returned receipt alone prevents a false exclusion.
    await rm(origin.cache, { force: true, recursive: true })
    const sibling = await GitDb.open({
      store: authoritativeStore(await lab.cacheDir(), remote.url),
    })
    await sibling.execute(insertOf("task-sibling"))
    const fresh = authoritativeStore(await lab.cacheDir(), remote.url)
    expect(await fresh.resolvePendingPublication({ record: result.record })).toMatchObject({
      historyViolation: recorded,
      status: "historyViolation",
    })
  })

  it("(8) an unreachable remote does not hide the local violation, and the earliest evidence is kept", async () => {
    const { remote } = await seeded()
    const origin = await uncertainWrite(remote.url, "uncertainAfterPush")
    await fixtureGit(remote.gitDir, "update-ref", "-d", remote.ref)
    await origin.store.resolvePendingPublication()
    const local = (await origin.store.readPendingPublication())?.historyViolation
    if (local === null || local === undefined) throw new Error("expected a recorded violation")
    await rename(remote.gitDir, `${remote.gitDir}.offline`)
    const at = (detectedAt: string) => ({ ...local, detail: "seen elsewhere", detectedAt })
    const earlier = at("2000-01-01T00:00:00.000Z")
    for (const [known, expected] of [
      [null, local],
      [at("2999-01-01T00:00:00.000Z"), local],
      [earlier, earlier],
    ] as const) {
      expect(
        await origin.store.resolvePendingPublication({
          record: { ...origin.record, historyViolation: known },
        }),
      ).toMatchObject({
        reason: "remoteUnavailable",
        record: { historyViolation: expected },
        status: "unknown",
      })
    }
  })

  it("(8) a receipt's violation keeps its detection time when the originating cache records it", async () => {
    const { remote } = await seeded()
    const base = (await remoteHead(remote)) as string
    const origin = await uncertainWrite(remote.url, "uncertainBeforePush")
    const historyViolation = {
      detail: "seen elsewhere",
      detectedAt: "2000-01-01T00:00:00.000Z",
      kind: "deleted",
      observedRevision: null,
    } as const
    expect(await remoteHead(remote)).toBe(base)
    await origin.store.resolvePendingPublication({ record: { ...origin.record, historyViolation } })
    expect((await origin.store.readPendingPublication())?.historyViolation).toEqual(
      historyViolation,
    )
  })

  it("(9) default recovery reports an interrupted ancestry check as historyIncomplete", async () => {
    const { remote } = await seeded()
    const base = (await remoteHead(remote)) as string
    for (const landed of [true, false]) {
      const root = await lab.scratch("git")
      const target = join(await lab.scratch("target"), "commit")
      const control = await gitControl(root, {
        ...FAULTS,
        ancestryKilled: {
          pattern: '*" merge-base --is-ancestor "*',
          script: `case " $* " in *" --is-ancestor $(cat '${target}') "*) kill -9 $$ ;; esac`,
        },
      })
      const store = authoritativeStore(await lab.cacheDir(), remote.url, {
        gitBinary: control.binary,
      })
      const db = await GitDb.open({ store })
      const push = landed ? "uncertainAfterPush" : "uncertainBeforePush"
      await control.arm(push)
      await expect(db.execute(insertOf(`task-${push}`))).rejects.toThrow(
        GitDbPublicationUncertainError,
      )
      await control.disarm(push)
      const advancer = await GitDb.open({
        store: authoritativeStore(await lab.cacheDir(), remote.url),
      })
      await advancer.execute(insertOf(`task-after-${push}`))
      const pending = await store.readPendingPublication()
      if (pending === null) throw new Error("expected a pending attempt")
      // Killed while asking for the candidate (a false negative would exclude or
      // misreport it), then, when that is a definite no, for the expected base.
      const asked = landed
        ? [pending.candidateRevision]
        : [pending.candidateRevision, pending.expectedRevision ?? base]
      await control.arm("ancestryKilled")
      for (const commit of asked) {
        await writeFile(target, commit)
        for (const input of [{}, { retry: true }]) {
          expect(await store.resolvePendingPublication(input)).toMatchObject({
            attempt: { historyViolation: null },
            reason: "historyIncomplete",
            retried: false,
            status: "unknown",
          })
        }
      }
      await control.disarm("ancestryKilled")
      expect((await store.readPendingPublication())?.historyViolation).toBeNull()
      expect(await store.resolvePendingPublication()).toMatchObject(
        landed
          ? { evidence: "remoteAncestry", status: "committed" }
          : { evidence: "excluded", status: "notCommitted" },
      )
    }
  })

  /** A fault script that gives `cache` the violation another handle recorded in `source`. */
  const importViolation = (cache: string, source: string) =>
    `git --git-dir '${cache}' fetch -q --no-write-fetch-head '${source}' '+refs/gitdb/revisions/*:refs/gitdb/revisions/*' || exit 99`

  /**
   * A landed write whose ref was then deleted; `violated` is a copy of its
   * cache that holds only that attempt's recorded violation.
   */
  async function landedThenDeleted() {
    const { remote } = await seeded()
    const base = (await remoteHead(remote)) as string
    const origin = await uncertainWrite(remote.url, "uncertainAfterPush")
    await fixtureGit(remote.gitDir, "update-ref", "-d", remote.ref)
    const observer = await lab.cacheDir()
    await cp(origin.cache, observer, { recursive: true })
    const seen = await authoritativeStore(observer, remote.url).resolvePendingPublication()
    if (seen.status !== "historyViolation") throw new Error("expected historyViolation")
    const recorded = seen.attempt.historyViolation
    if (recorded === null) throw new Error("expected a recorded violation")
    const violated = await lab.cacheDir()
    await runGit(["init", "--bare", violated])
    const refs = (await fixtureGit(observer, "for-each-ref", "--format=%(refname)")).split("\n")
    const ref = refs.find(
      (name) => name.includes("violations") && name.endsWith(origin.record.attemptId),
    )
    if (ref === undefined) throw new Error("expected a violation ref")
    await fixtureGit(violated, "fetch", "-q", observer, `+${ref}:${ref}`)
    return { base, origin, recorded, ref, remote, violated }
  }

  it("(10) every direct-observation result carries a violation recorded before it returns", async () => {
    const { base, origin, recorded, ref, remote, violated } = await landedThenDeleted()
    const { record } = origin
    await fixtureGit(remote.gitDir, "update-ref", remote.ref, base)
    const sibling = await GitDb.open({
      store: authoritativeStore(await lab.cacheDir(), remote.url),
    })
    await sibling.execute(insertOf("task-sibling"))
    const siblingTip = (await remoteHead(remote)) as string
    const onReceipt = { record: { historyViolation: recorded } }
    const late = { ...recorded, detail: "seen later", detectedAt: "2999-01-01T00:00:00.000Z" }
    const cases = [
      {
        expected: {
          ...onReceipt,
          historyViolation: recorded,
          kind: "deleted",
          observedRevision: siblingTip,
          status: "historyViolation",
        },
        name: "excluded",
        tip: siblingTip,
      },
      {
        expected: { ...onReceipt, reason: "remoteAtExpected", status: "unknown" },
        name: "still at the base",
        tip: base,
      },
      {
        expected: { evidence: "remoteTip", historyViolation: recorded, status: "committed" },
        name: "committed",
        tip: record.candidateRevision,
      },
      {
        expected: { ...onReceipt, historyViolation: recorded, status: "historyViolation" },
        name: "a later violation on the receipt",
        receipt: { ...record, historyViolation: late },
        tip: siblingTip,
      },
      {
        expected: { ...onReceipt, reason: "remoteUnavailable", status: "unknown" },
        fault: "failedFetch",
        name: "fetch failure",
        tip: siblingTip,
      },
      {
        expected: { ...onReceipt, reason: "remoteUnavailable", status: "unknown" },
        fault: "failedPin",
        name: "pin failure",
        tip: siblingTip,
      },
    ]
    for (const { expected, fault, name, receipt, tip } of cases) {
      await fixtureGit(remote.gitDir, "update-ref", remote.ref, tip)
      const cache = await lab.cacheDir()
      const parked = `${remote.gitDir}.offline`
      const control = await gitControl(await lab.scratch("git"), {
        failedFetch: { pattern: '*" fetch "*', script: "exit 128" },
        failedPin: {
          pattern: '*" config --list "*',
          script: `${importViolation(cache, violated)}; mv '${remote.gitDir}' '${parked}'`,
        },
        // The last Git command of a direct observation: removing its private ref.
        violationAtCleanup: {
          after: true,
          pattern: '*" update-ref -d "*external-observe*',
          script: importViolation(cache, violated),
        },
      })
      const store = authoritativeStore(cache, remote.url, { gitBinary: control.binary })
      // Creates the cache, so that the refs before and after can be compared.
      expect(await store.readPendingPublication()).toBeNull()
      const refs = async () => await fixtureGit(cache, "for-each-ref", "--format=%(refname)")
      expect(await refs(), name).toBe("")
      await control.arm("violationAtCleanup")
      if (fault !== undefined) await control.arm(fault)
      const result = await store.resolvePendingPublication({ record: receipt ?? record })
      if (fault === "failedPin") await rename(parked, remote.gitDir)
      expect(result, name).toMatchObject(expected)
      // Only the other handle's violation appeared: the observation wrote no ref.
      expect(await refs(), name).toBe(ref)
    }
  })

  it("(10) an exclusion the originating cache settles does not outlive a violation recorded meanwhile", async () => {
    const { base, origin, recorded, remote, violated } = await landedThenDeleted()
    await fixtureGit(remote.gitDir, "update-ref", remote.ref, base)
    const sibling = await GitDb.open({
      store: authoritativeStore(await lab.cacheDir(), remote.url),
    })
    await sibling.execute(insertOf("task-sibling"))
    const control = await gitControl(await lab.scratch("git"), {
      // Between recording the exclusion and clearing the pending attempt.
      violationAtClear: {
        pattern: '*" update-ref -d "*/pending/*',
        script: importViolation(origin.cache, violated),
      },
    })
    const store = authoritativeStore(origin.cache, remote.url, { gitBinary: control.binary })
    await control.arm("violationAtClear")
    for (const attempt of ["settling", "settled"]) {
      expect(
        await store.resolvePendingPublication({ record: origin.record }),
        attempt,
      ).toMatchObject({
        historyViolation: recorded,
        observedRevision: await remoteHead(remote),
        record: { historyViolation: recorded },
        status: "historyViolation",
      })
      expect(await store.readPendingPublication(), attempt).toBeNull()
    }
  })

  it("(10) a cached commit or refusal stands and carries the receipt's violation", async () => {
    const { remote } = await seeded()
    const historyViolation = {
      detail: "seen elsewhere",
      detectedAt: "2000-01-01T00:00:00.000Z",
      kind: "deleted",
      observedRevision: null,
    } as const
    const hook = join(remote.gitDir, "hooks", "pre-receive")
    for (const evidence of ["acknowledgement", "rejected"] as const) {
      let saved: Receipt | undefined
      const store = authoritativeStore(await lab.cacheDir(), remote.url, {
        persistPendingPublication: (record) => {
          saved = record
        },
      })
      const db = await GitDb.open({ store })
      if (evidence === "rejected") {
        await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 })
        await expect(db.execute(insertOf("task-refused"))).rejects.toThrow(/rejected/)
      } else {
        await db.execute(insertOf("task-acknowledged"))
      }
      const record = saved as Receipt
      const status = evidence === "rejected" ? "notCommitted" : "committed"
      const plain = await store.resolvePendingPublication({ record })
      expect(plain).toMatchObject({ evidence, historyViolation: null, status })
      expect(
        await store.resolvePendingPublication({ record: { ...record, historyViolation } }),
      ).toEqual({ ...plain, historyViolation })
    }
  })

  const REFUSED_REMOTE_SETTINGS = [
    ["vcs", "synthetic"],
    ["proxy", "http://user:secret@proxy.example:8080"],
    ["proxy", ""],
    ["proxyAuthMethod", "basic"],
    ["receivepack", "git-receive-pack"],
    ["uploadpack", "git-upload-pack"],
    ["serverOption", "synthetic"],
    ["mirror", "true"],
    ["promisor", "true"],
    ["someLaterTransport", "synthetic"],
  ] as const

  it("(11) pins a remote only when none of its own settings would be dropped", async () => {
    const plain = "https://host.example/org/repo.git"
    const local = (await lab.remote()).gitDir
    const pin = async (cacheDir: string, remote: string) =>
      await pinRemoteEndpoint({ cacheDir, gitBinary: "git", remote }, "test").then(
        (pinned) => pinned,
        (reason: unknown) => reason,
      )
    for (const url of [plain, local]) {
      for (const [variable, value] of REFUSED_REMOTE_SETTINGS) {
        for (const remote of ["origin", "team.origin", url]) {
          const cache = await configuredCache([
            [`remote.${remote}.url`, url],
            [`remote.${remote}.${variable}`, value],
          ])
          const error = await pin(cache, remote)
          expect(error, `${remote} ${variable}`).toBeInstanceOf(ConfigError)
          expect(String(error)).toContain(`remote.<name>.${variable.toLowerCase()} `)
          expect(String(error)).not.toContain("secret")
          // Identity, and so every default store, is unaffected.
          expect(
            await resolveRemoteRepository({ cacheDir: cache, gitBinary: "git", remote }),
          ).toMatchObject({ key: remoteIdentityKey(url), status: "verified" })
        }
      }
    }
    // Ordinary settings, another remote's settings and http.* proxies are fine.
    const ordinary = await configuredCache([
      ["remote.origin.url", plain],
      ["remote.origin.pushurl", plain],
      ["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
      ["remote.origin.push", "refs/heads/*:refs/heads/*"],
      ["remote.origin.prune", "true"],
      ["remote.origin.pruneTags", "true"],
      ["remote.origin.tagOpt", "--no-tags"],
      ["remote.origin.skipDefaultUpdate", "true"],
      ["remote.origin.skipFetchAll", "true"],
      ["remote.origin.followRemoteHEAD", "never"],
      ["remote.origin.other.proxy", "http://proxy.example:8080"],
      ["remote.pushDefault", "elsewhere"],
      ["http.proxy", "http://proxy.example:8080"],
      [`http.${plain}.proxy`, ""],
      ["credential.helper", "synthetic"],
    ])
    expect(await pin(ordinary, "origin")).toMatchObject({
      endpoint: plain,
      kind: "http",
      transportConfig: [
        ["http.proxy", "http://proxy.example:8080"],
        [`http.${plain}.proxy`, ""],
        ["credential.helper", "synthetic"],
        ["http.followredirects", "false"],
      ],
    })
  })

  it("(11) refuses dropped remote settings before the callback, after it and before a retry", async () => {
    const { remote } = await seeded()
    const before = await remoteHead(remote)
    const named = [
      ["remote.origin.url", remote.url],
      ["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
    ] as const
    for (const [key, value] of [
      ["remote.origin.vcs", "synthetic"],
      ["remote.origin.proxy", ""],
    ] as const) {
      const cache = await configuredCache(named)
      const control = await gitControl(await lab.scratch("git"))
      let persisted = 0
      const store = authoritativeStore(cache, "origin", {
        gitBinary: control.binary,
        persistPendingPublication: async () => {
          persisted += 1
          await fixtureGit(cache, "config", key, value)
        },
      })
      const db = await GitDb.open({ store })
      // It appears while the callback runs, then is there from the start.
      await expect(db.execute(insertOf("task-late")), key).rejects.toThrow(GitDbStorageError)
      expect(persisted, key).toBe(1)
      await expect(db.execute(insertOf("task-early")), key).rejects.toThrow(ConfigError)
      expect(persisted, key).toBe(1)
      expect(await store.readPendingPublication(), key).toBeNull()
      expect(await control.pushes(), key).toEqual([])
      expect(await remoteHead(remote), key).toBe(before)
    }

    const cache = await configuredCache(named)
    const origin = await uncertainWrite("origin", "uncertainBeforePush", {}, cache)
    const network = (await origin.control.networkCalls()).length
    await fixtureGit(cache, "config", "remote.origin.vcs", "synthetic")
    for (const retry of [true, false]) {
      expect(await origin.store.resolvePendingPublication({ retry })).toMatchObject({
        reason: "remoteUnavailable",
        retried: false,
        status: "unknown",
      })
    }
    await expect(origin.store.resolvePendingPublication({ record: origin.record })).rejects.toThrow(
      ConfigError,
    )
    expect((await origin.control.networkCalls()).length).toBe(network)
    await fixtureGit(cache, "config", "--unset", "remote.origin.vcs")
    expect(await origin.store.resolvePendingPublication({ retry: true })).toMatchObject({
      evidence: "acknowledgement",
      status: "committed",
    })
  })
})
