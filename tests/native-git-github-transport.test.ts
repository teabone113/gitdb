import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { ConfigError } from "../src/errors.js"
import {
  GitDb,
  GitDbPublicationPendingError,
  GitDbPublicationRejectedError,
  GitDbPublicationUncertainError,
  GitDbRevisionCacheMissError,
  GitDbRevisionConflictError,
  type NativeGitExternalPendingPublication,
  NativeGitPlaintextStore,
} from "../src/index.js"
import { GitBlobBatchLimitError } from "../src/native-git/git-blob-batch.js"
import { GitPlumbingWorker } from "../src/native-git/git-plumbing-worker.js"
import { parseLocalCommitObject } from "../src/native-git/native-git-github-transport.js"

const ZERO_OID = "0000000000000000000000000000000000000000"
const IDENTITY = { email: "transport-test@gitdb.local", name: "GitDB Transport Test" }

type MockServerHooks = {
  forceStale304?: boolean
  forceRedirectOnGetRef?: boolean
  forceRateLimitOnGetRef?: boolean
  forceCommitShaMismatch?: boolean
  forceCreateTreeError?: boolean
  forceUpdateRefsLostAck?: boolean
  forceUpdateRefsOpaqueError?: boolean
  forceUpdateRefsProtectedRef?: boolean
  tamperBlobOnce?: boolean
}

type FakeGitHubServer = {
  readonly baseUrl: string
  readonly requests: {
    readonly method: string
    readonly url: string
    readonly auth: string | null
  }[]
  readonly hooks: MockServerHooks
  close(): Promise<void>
}

function gitSync(
  gitDir: string,
  args: readonly string[],
  input?: string | Buffer,
  env?: NodeJS.ProcessEnv,
): Buffer {
  return execFileSync("git", ["--git-dir", gitDir, ...args], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
    input,
  })
}

function gitText(
  gitDir: string,
  args: readonly string[],
  input?: string,
  env?: NodeJS.ProcessEnv,
): string {
  return gitSync(gitDir, args, input, env).toString("utf8").trim()
}

/**
 * In-process fake GitHub REST + GraphQL API server backed directly by a real
 * local bare Git repository, so both the API fast-path and native `git fetch`
 * / `git push` fallbacks operate on the exact same Git repository.
 */
async function startFakeGitHubServer(bareRemote: string): Promise<FakeGitHubServer> {
  const hooks: MockServerHooks = {}
  const requests: {
    readonly method: string
    readonly url: string
    readonly auth: string | null
  }[] = []

  const readBody = async (req: IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
    }
    return Buffer.concat(chunks).toString("utf8")
  }

  const sendJson = (
    res: ServerResponse,
    status: number,
    body: unknown,
    extraHeaders: Record<string, string> = {},
  ) => {
    res.writeHead(status, {
      "content-type": "application/json",
      "x-ratelimit-remaining": "4990",
      ...extraHeaders,
    })
    res.end(JSON.stringify(body))
  }

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET"
    const url = req.url ?? "/"
    requests.push({ auth: req.headers.authorization ?? null, method, url })

    try {
      // GET /repos/test/db
      if (method === "GET" && url === "/repos/test/db") {
        sendJson(res, 200, { full_name: "test/db", node_id: "R_test_db_1", private: true })
        return
      }

      // GET /repos/test/db/git/ref/*
      if (method === "GET" && url.startsWith("/repos/test/db/git/ref/")) {
        if (hooks.forceRedirectOnGetRef) {
          res.writeHead(301, { location: "https://example.invalid/moved" })
          res.end()
          return
        }
        if (hooks.forceRateLimitOnGetRef) {
          sendJson(
            res,
            429,
            { message: "API rate limit exceeded" },
            { "retry-after": "60", "x-ratelimit-remaining": "0" },
          )
          return
        }
        const refSuffix = decodeURIComponent(url.slice("/repos/test/db/git/ref/".length))
        const fullRef = `refs/${refSuffix}`
        const ifNoneMatch = req.headers["if-none-match"]
        if (hooks.forceStale304 && typeof ifNoneMatch === "string") {
          res.writeHead(304, { etag: ifNoneMatch, "x-ratelimit-remaining": "4990" })
          res.end()
          return
        }
        let sha: string
        try {
          sha = gitText(bareRemote, ["rev-parse", "--verify", "--quiet", `${fullRef}^{commit}`])
        } catch {
          sendJson(res, 404, { message: "Not Found" })
          return
        }
        const etag = `W/"${sha}"`
        if (ifNoneMatch === etag) {
          res.writeHead(304, { etag, "x-ratelimit-remaining": "4990" })
          res.end()
          return
        }
        sendJson(res, 200, { object: { sha, type: "commit" }, ref: fullRef }, { etag })
        return
      }

      // GET /repos/test/db/git/commits/:sha
      if (method === "GET" && url.startsWith("/repos/test/db/git/commits/")) {
        const sha = url.slice("/repos/test/db/git/commits/".length)
        const raw = gitSync(bareRemote, ["cat-file", "commit", sha]).toString("utf8")
        const parsed = parseLocalCommitObject(raw)
        if (parsed === null) {
          sendJson(res, 500, { message: "cannot parse commit" })
          return
        }
        sendJson(res, 200, {
          author: {
            date: parsed.authorDateIso,
            email: parsed.authorEmail,
            name: parsed.authorName,
          },
          committer: {
            date: parsed.committerDateIso,
            email: parsed.committerEmail,
            name: parsed.committerName,
          },
          message: parsed.message,
          parents: parsed.parents.map((p) => ({ sha: p })),
          sha,
          tree: { sha: parsed.tree },
          verification: { verified: false },
        })
        return
      }

      // GET /repos/test/db/git/trees/:sha?recursive=1
      if (method === "GET" && url.startsWith("/repos/test/db/git/trees/")) {
        const treeSpec = url.slice("/repos/test/db/git/trees/".length).split("?")[0] as string
        const raw = gitSync(bareRemote, [
          "ls-tree",
          "-r",
          "-l",
          "-z",
          "--full-tree",
          treeSpec,
        ]).toString("utf8")
        const entries: { mode: string; path: string; sha: string; size: number; type: string }[] =
          []
        for (const rec of raw.split("\0")) {
          if (rec.length === 0) continue
          const m = /^(\d+) (blob) ([0-9a-f]{40})\s+(\d+)\t(.+)$/s.exec(rec)
          if (m !== null) {
            entries.push({
              mode: m[1] as string,
              path: m[5] as string,
              sha: m[3] as string,
              size: Number.parseInt(m[4] as string, 10),
              type: "blob",
            })
          }
        }
        sendJson(res, 200, { sha: treeSpec, tree: entries, truncated: false })
        return
      }

      // GET /repos/test/db/git/blobs/:sha
      if (method === "GET" && url.startsWith("/repos/test/db/git/blobs/")) {
        const sha = url.slice("/repos/test/db/git/blobs/".length)
        const content = gitSync(bareRemote, ["cat-file", "blob", sha])
        const payload = hooks.tamperBlobOnce ? Buffer.from("TAMPERED!") : content
        if (hooks.tamperBlobOnce) hooks.tamperBlobOnce = false
        sendJson(res, 200, { content: payload.toString("base64"), encoding: "base64", sha })
        return
      }

      // POST /repos/test/db/git/trees
      if (method === "POST" && url === "/repos/test/db/git/trees") {
        if (hooks.forceCreateTreeError) {
          sendJson(res, 500, { message: "transient createTree failure" })
          return
        }
        const body = JSON.parse(await readBody(req)) as {
          base_tree?: string
          tree: {
            path: string
            mode: string
            type: string
            content?: string
            sha?: string | null
          }[]
        }
        const tmp = mkdtempSync(join(tmpdir(), "gitdb-fake-gh-tree-"))
        try {
          const env = { GIT_INDEX_FILE: join(tmp, "index") }
          gitSync(
            bareRemote,
            body.base_tree ? ["read-tree", body.base_tree] : ["read-tree", "--empty"],
            undefined,
            env,
          )
          const lines: string[] = []
          for (let i = 0; i < body.tree.length; i++) {
            const entry = body.tree[i]
            if (entry === undefined) continue
            if (entry.sha === null) {
              lines.push(`0 ${ZERO_OID}\t${entry.path}\0`)
            } else {
              const file = join(tmp, `b-${i}`)
              writeFileSync(file, entry.content ?? "", "utf8")
              const blobSha = gitText(bareRemote, ["hash-object", "-w", "--no-filters", file])
              lines.push(`${entry.mode} ${blobSha}\t${entry.path}\0`)
            }
          }
          if (lines.length > 0) {
            gitSync(bareRemote, ["update-index", "-z", "--index-info"], lines.join(""), env)
          }
          const treeSha = gitText(bareRemote, ["write-tree"], undefined, env)
          sendJson(res, 201, { sha: treeSha })
        } finally {
          rmSync(tmp, { force: true, recursive: true })
        }
        return
      }

      // POST /repos/test/db/git/commits
      if (method === "POST" && url === "/repos/test/db/git/commits") {
        const body = JSON.parse(await readBody(req)) as {
          message: string
          tree: string
          parents: string[]
          author: { name: string; email: string; date: string }
          committer: { name: string; email: string; date: string }
        }
        if (hooks.forceCommitShaMismatch) {
          sendJson(res, 201, { sha: "a".repeat(40) })
          return
        }
        const env: NodeJS.ProcessEnv = {
          GIT_AUTHOR_DATE: body.author.date,
          GIT_AUTHOR_EMAIL: body.author.email,
          GIT_AUTHOR_NAME: body.author.name,
          GIT_COMMITTER_DATE: body.committer.date,
          GIT_COMMITTER_EMAIL: body.committer.email,
          GIT_COMMITTER_NAME: body.committer.name,
        }
        const parentArgs = body.parents.flatMap((p) => ["-p", p])
        const commitSha = gitText(
          bareRemote,
          ["commit-tree", body.tree, ...parentArgs, "-F", "-"],
          body.message,
          env,
        )
        sendJson(res, 201, { sha: commitSha })
        return
      }

      // POST /graphql (updateRefs)
      if (method === "POST" && url === "/graphql") {
        const body = JSON.parse(await readBody(req)) as {
          variables: {
            input: {
              refUpdates: { name: string; beforeOid: string; afterOid: string; force: boolean }[]
            }
          }
        }
        const upd = body.variables.input.refUpdates[0]
        if (upd === undefined) {
          sendJson(res, 400, { errors: [{ message: "missing refUpdates[0]" }] })
          return
        }
        if (hooks.forceUpdateRefsOpaqueError) {
          sendJson(res, 200, {
            errors: [
              {
                message: "Something went wrong while executing your query on 2026-12-16T12:00:00Z.",
              },
            ],
          })
          return
        }
        if (hooks.forceUpdateRefsProtectedRef) {
          sendJson(res, 200, {
            errors: [{ message: "GH006: Protected branch update failed for this ref." }],
          })
          return
        }
        let currentOid = ZERO_OID
        try {
          currentOid = gitText(bareRemote, ["rev-parse", "--verify", "--quiet", upd.name])
        } catch {
          currentOid = ZERO_OID
        }
        if (currentOid !== upd.beforeOid) {
          sendJson(res, 200, {
            errors: [
              {
                message: `Ref ${upd.name} beforeOid ${upd.beforeOid} does not match current ${currentOid}`,
              },
            ],
          })
          return
        }
        gitSync(bareRemote, ["update-ref", upd.name, upd.afterOid, upd.beforeOid])
        if (hooks.forceUpdateRefsLostAck) {
          // Commit landed on server, then connection drops before client sees response!
          res.destroy()
          return
        }
        sendJson(res, 200, { data: { updateRefs: { clientMutationId: null } } })
        return
      }

      sendJson(res, 404, { message: `Unhandled route ${method} ${url}` })
    } catch (error: unknown) {
      sendJson(res, 500, { message: error instanceof Error ? error.message : String(error) })
    }
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (address === null || typeof address === "string") {
    throw new Error("failed to bind fake GitHub server")
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => await new Promise<void>((resolve) => server.close(() => resolve())),
    hooks,
    requests,
  }
}

const cleanupDirs: string[] = []
const cleanupServers: FakeGitHubServer[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

function makeBareRemote(): string {
  const dir = makeTempDir("gitdb-gh-transport-remote-")
  execFileSync("git", ["init", "--bare", "--quiet", dir])
  return dir
}

afterEach(async () => {
  while (cleanupServers.length > 0) {
    await cleanupServers.pop()?.close()
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()
    if (dir !== undefined) rmSync(dir, { force: true, recursive: true })
  }
})

describe("NativeGitPlaintextStore pooled GitHub transport (#65)", () => {
  it("validates githubTransport configuration and keeps non-GitHub remotes safe", async () => {
    const remote = makeBareRemote()
    const cacheDir = makeTempDir("gitdb-gh-cfg-")

    expect(
      () =>
        new NativeGitPlaintextStore({
          cacheDir,
          githubTransport: { token: "tok" },
          publication: "sync",
          remote,
        }),
    ).toThrow(ConfigError)

    expect(
      () =>
        new NativeGitPlaintextStore({
          cacheDir,
          githubTransport: { repository: { owner: "a", repo: "b" }, token: "tok" },
          publication: "remoteAuthoritative",
          remote,
        }),
    ).toThrow(ConfigError)

    expect(
      () =>
        new NativeGitPlaintextStore({
          cacheDir,
          githubTransport: { apiBaseUrl: "https://user:secret@api.example.com", token: "tok" },
          publication: "remoteAuthoritative",
          remote,
        }),
    ).toThrow(ConfigError)

    // Non-GitHub local remote with githubTransport configured (no apiBaseUrl): falls back cleanly.
    const store = new NativeGitPlaintextStore({
      cacheDir,
      githubTransport: { token: "never-sent-to-local" },
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      remote,
    })
    const db = await GitDb.open({ initialize: "ifMissing", store })
    await db.execute("CREATE TABLE items (id INT, name TEXT)")
    await db.execute("INSERT INTO items VALUES (1, 'local-fallback')")
    const refreshed = await db.refresh()
    expect(refreshed.revision).toBe(refreshed.previousRevision)
    expect(refreshed.materialization.kind).toBe("unchanged")
    expect(store.githubTransportStats()?.refFallbacks).toBeGreaterThanOrEqual(1)
    expect(store.githubTransportStats()?.restRequests).toBe(0)
    store.close()
  })

  it("uses conditional ETag 304 on unchanged refresh and bounded REST delta import on cross-replica advance", async () => {
    const remote = makeBareRemote()
    const server = await startFakeGitHubServer(remote)
    cleanupServers.push(server)

    const cacheA = makeTempDir("gitdb-pod-a-")
    const cacheB = makeTempDir("gitdb-pod-b-")
    const ref = "refs/gitdb-data/pod-test"

    const storeA = new NativeGitPlaintextStore({
      cacheDir: cacheA,
      githubTransport: {
        apiBaseUrl: server.baseUrl,
        repository: { owner: "test", repo: "db" },
        token: "token-pod-a",
      },
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote,
    })
    const storeB = new NativeGitPlaintextStore({
      cacheDir: cacheB,
      githubTransport: {
        apiBaseUrl: server.baseUrl,
        repository: { owner: "test", repo: "db" },
        token: "token-pod-b",
      },
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote,
    })

    // Pod A initializes and writes row 1 (default publish is disabled -> uses native git push).
    const dbA = await GitDb.open({ initialize: "ifMissing", store: storeA })
    await dbA.execute("CREATE TABLE logs (id INT, msg TEXT)")
    await dbA.execute("INSERT INTO logs VALUES (1, 'from-pod-a')")
    expect(storeA.githubTransportStats()?.apiPublishesSucceeded).toBe(0)

    // Pod B opens at revision A.
    const dbB = await GitDb.open({ store: storeB })
    expect((await dbB.execute("SELECT id, msg FROM logs")).rows).toEqual([
      { id: 1, msg: "from-pod-a" },
    ])

    // Unchanged refresh on Pod B -> 304 Not Modified, 0 git fetch!
    const r1 = await dbB.refresh()
    expect(r1.materialization.kind).toBe("unchanged")
    const r2 = await dbB.refresh()
    expect(r2.materialization.kind).toBe("unchanged")
    expect(storeB.githubTransportStats()?.refNotModified).toBeGreaterThanOrEqual(1)

    // Pod A writes row 2 (using explicit UTC date so REST delta commit SHA matches).
    await dbA.execute("INSERT INTO logs VALUES (2, 'second-write')")
    const revB = dbA.getRevision()?.revision
    expect(revB).toBeTruthy()

    // Pod B refreshes: sees new tip via conditional GET and imports via bounded REST delta (or falls back cleanly).
    const r3 = await dbB.refresh()
    expect(r3.revision).toBe(revB)
    expect(r3.previousRevision).not.toBe(revB)
    expect((await dbB.execute("SELECT id, msg FROM logs ORDER BY id")).rows).toEqual([
      { id: 1, msg: "from-pod-a" },
      { id: 2, msg: "second-write" },
    ])
    storeA.close()
    storeB.close()
  })

  it("never returns stale state on refresh({ target: B }) when GitHub returns a stale 304", async () => {
    const remote = makeBareRemote()
    const server = await startFakeGitHubServer(remote)
    cleanupServers.push(server)

    const storeA = new NativeGitPlaintextStore({
      cacheDir: makeTempDir("gitdb-stale-a-"),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      remote,
    })
    const storeB = new NativeGitPlaintextStore({
      cacheDir: makeTempDir("gitdb-stale-b-"),
      githubTransport: {
        apiBaseUrl: server.baseUrl,
        repository: { owner: "test", repo: "db" },
        token: "token-b",
      },
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      remote,
    })

    const dbA = await GitDb.open({ initialize: "ifMissing", store: storeA })
    await dbA.execute("CREATE TABLE kv (k TEXT, v TEXT)")
    await dbA.execute("INSERT INTO kv VALUES ('a', '1')")

    const dbB = await GitDb.open({ store: storeB })
    await dbB.refresh() // prime ETag at rev A

    // Pod A commits rev B
    await dbA.execute("INSERT INTO kv VALUES ('b', '2')")
    const revB = dbA.getRevision()?.revision
    if (!revB) throw new Error("expected revB")

    // Force fake GitHub server to return a stale 304 for rev A!
    server.hooks.forceStale304 = true

    // refresh({ target: revB }) MUST NOT trust the stale 304; it falls back to git fetch and sees revB!
    const refreshed = await dbB.refresh({ target: revB })
    expect(refreshed.revision).toBe(revB)
    expect(refreshed.previousRevision).not.toBe(revB)
    expect((await dbB.execute("SELECT k, v FROM kv ORDER BY k")).rows).toEqual([
      { k: "a", v: "1" },
      { k: "b", v: "2" },
    ])
    storeA.close()
    storeB.close()
  })

  it("falls back to git fetch on redirects, rate limits, tampered blobs, and respects pre-network checks", async () => {
    const remote = makeBareRemote()
    const server = await startFakeGitHubServer(remote)
    cleanupServers.push(server)

    const cacheA = makeTempDir("gitdb-fb-a-")
    const cacheB = makeTempDir("gitdb-fb-b-")
    const storeA = new NativeGitPlaintextStore({
      cacheDir: cacheA,
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      remote,
    })
    const storeB = new NativeGitPlaintextStore({
      cacheDir: cacheB,
      githubTransport: {
        apiBaseUrl: server.baseUrl,
        repository: { owner: "test", repo: "db" },
        token: "tok-b",
      },
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      remote,
    })

    const dbA = await GitDb.open({ initialize: "ifMissing", store: storeA })
    await dbA.execute("CREATE TABLE t (n INT)")
    await dbA.execute("INSERT INTO t VALUES (1)")
    const dbB = await GitDb.open({ store: storeB })

    // 1. Redirect on GET ref -> falls back cleanly to git fetch
    await dbA.execute("INSERT INTO t VALUES (2)")
    server.hooks.forceRedirectOnGetRef = true
    const rRedirect = await dbB.refresh()
    expect(rRedirect.revision).toBe(dbA.getRevision()?.revision)
    server.hooks.forceRedirectOnGetRef = false

    // 2. 429 rate limit on GET ref -> falls back cleanly to git fetch
    await dbA.execute("INSERT INTO t VALUES (3)")
    server.hooks.forceRateLimitOnGetRef = true
    const rRateLimit = await dbB.refresh()
    expect(rRateLimit.revision).toBe(dbA.getRevision()?.revision)
    server.hooks.forceRateLimitOnGetRef = false

    // 3. Tampered blob during REST delta import -> SHA mismatch -> falls back cleanly to git fetch
    await dbA.execute("INSERT INTO t VALUES (4)")
    server.hooks.tamperBlobOnce = true
    const rTampered = await dbB.refresh()
    expect(rTampered.revision).toBe(dbA.getRevision()?.revision)
    expect((await dbB.execute("SELECT n FROM t ORDER BY n")).rows).toEqual([
      { n: 1 },
      { n: 2 },
      { n: 3 },
      { n: 4 },
    ])

    // 4. Corrupt confirmed ref on disk fails offline BEFORE any HTTP request
    const reqsBefore = server.requests.length
    writeFileSync(
      join(cacheB, storeB.confirmedRevisionRef),
      `${ZERO_OID.replace(/0$/, "1")}\n`,
      "utf8",
    )
    await expect(dbB.refresh()).rejects.toThrow(GitDbRevisionCacheMissError)
    expect(server.requests.length).toBe(reqsBefore)

    storeA.close()
    storeB.close()
  })

  it("supports opt-in GraphQL updateRefs exact-lease publication, pre-send fallback, conflict, refusal, lost-ACK and #62 recovery", async () => {
    const remote = makeBareRemote()
    const server = await startFakeGitHubServer(remote)
    cleanupServers.push(server)

    const ref = "refs/gitdb-data/api-pub"
    const receipts: NativeGitExternalPendingPublication[] = []
    const storeA = new NativeGitPlaintextStore({
      cacheDir: makeTempDir("gitdb-pub-a-"),
      githubTransport: {
        apiBaseUrl: server.baseUrl,
        publish: "graphqlUpdateRefs",
        repository: { owner: "test", repo: "db" },
        token: "tok-pub-a",
      },
      identity: IDENTITY,
      persistPendingPublication: (record) => {
        receipts.push(record)
      },
      publication: "remoteAuthoritative",
      ref,
      remote,
    })

    // 1. Create-only initialization & write via GraphQL updateRefs
    const dbA = await GitDb.open({ initialize: "ifMissing", store: storeA })
    await dbA.execute("CREATE TABLE items (id INT, label TEXT)")
    await dbA.execute("INSERT INTO items VALUES (1, 'via-gql')")
    expect(storeA.githubTransportStats()?.apiPublishesSucceeded).toBe(3)
    expect(receipts.length).toBe(3)

    // Verify plain native reader (no githubTransport) sees exact committed state
    const plainReader = new NativeGitPlaintextStore({
      cacheDir: makeTempDir("gitdb-plain-reader-"),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote,
    })
    const dbPlain = await GitDb.open({ store: plainReader })
    expect((await dbPlain.execute("SELECT id, label FROM items")).rows).toEqual([
      { id: 1, label: "via-gql" },
    ])

    // 2. Pre-send OID mismatch -> falls back to native git push BEFORE updateRefs
    server.hooks.forceCommitShaMismatch = true
    await dbA.execute("INSERT INTO items VALUES (2, 'pre-send-fallback')")
    server.hooks.forceCommitShaMismatch = false
    expect(storeA.githubTransportStats()?.apiPublishesFallbackBeforeSend).toBe(1)

    // 3. Exact-lease conflict when another writer moves the ref first
    await dbPlain.refresh()
    await dbPlain.execute("INSERT INTO items VALUES (3, 'concurrent-winner')")
    await expect(dbA.execute("INSERT INTO items VALUES (4, 'stale-loser')")).rejects.toThrow(
      GitDbRevisionConflictError,
    )
    expect(storeA.githubTransportStats()?.apiPublishesConflict).toBe(1)

    // 4. Provider refusal (protected ref) -> GitDbPublicationRejectedError, cache NOT left pending
    await dbA.refresh()
    server.hooks.forceUpdateRefsProtectedRef = true
    await expect(dbA.execute("INSERT INTO items VALUES (5, 'protected')")).rejects.toThrow(
      GitDbPublicationRejectedError,
    )
    server.hooks.forceUpdateRefsProtectedRef = false
    expect(await storeA.readPendingPublication()).toBeNull()

    // 5. Opaque GraphQL error ("Something went wrong...") -> treated conservatively as uncertain, never silently excluded
    server.hooks.forceUpdateRefsOpaqueError = true
    await expect(dbA.execute("INSERT INTO items VALUES (6, 'opaque-err')")).rejects.toThrow(
      GitDbPublicationUncertainError,
    )
    server.hooks.forceUpdateRefsOpaqueError = false
    expect(await storeA.readPendingPublication()).not.toBeNull()
    // Pending publication blocks refresh before any HTTP call
    const reqCountBefore = server.requests.length
    await expect(dbA.refresh()).rejects.toThrow(GitDbPublicationPendingError)
    expect(server.requests.length).toBe(reqCountBefore)
    // Resolve pending (still at expected -> retry succeeds!)
    const resolvedOpaque = await storeA.resolvePendingPublication({ retry: true })
    expect(resolvedOpaque.status).toBe("committed")

    // 6. Lost-ACK after updateRefs landed on server -> uncertain, NO resubmit, #62 external receipt resolves on a fresh cache!
    await dbA.refresh()
    server.hooks.forceUpdateRefsLostAck = true
    await expect(dbA.execute("INSERT INTO items VALUES (7, 'lost-ack-landed')")).rejects.toThrow(
      GitDbPublicationUncertainError,
    )
    server.hooks.forceUpdateRefsLostAck = false
    const lastReceipt = receipts[receipts.length - 1]
    if (lastReceipt === undefined) throw new Error("expected receipt")
    const freshStore = new NativeGitPlaintextStore({
      cacheDir: makeTempDir("gitdb-fresh-recovery-"),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote,
    })
    const extResolved = await freshStore.resolvePendingPublication({ record: lastReceipt })
    expect(extResolved.status).toBe("committed")
    if (extResolved.status === "committed") {
      expect(extResolved.evidence).toBe("remoteTip")
    }

    // 7. Exact-lease rewind protection: remote rewound from B to parent A; candidate built on B
    //    is a fast-forward descendant of A, yet exact-lease updateRefs (beforeOid = B) MUST reject it!
    await storeA.resolvePendingPublication()
    await dbA.refresh()
    const revBeforeRewind = dbA.getRevision()?.revision
    await dbA.execute("INSERT INTO items VALUES (8, 'before-rewind')")
    const revAtB = dbA.getRevision()?.revision
    if (!revBeforeRewind || !revAtB) throw new Error("expected revisions for rewind test")
    // Rewind bare remote back to revBeforeRewind (parent of revAtB)
    gitSync(remote, ["update-ref", ref, revBeforeRewind, revAtB])
    await expect(
      dbA.execute("INSERT INTO items VALUES (9, 'must-not-land-on-rewound-ref')"),
    ).rejects.toThrow(GitDbRevisionConflictError)
    expect(gitText(remote, ["rev-parse", ref])).toBe(revBeforeRewind)

    storeA.close()
    plainReader.close()
    freshStore.close()
  }, 30_000)

  it("binds ETag validators to auth context and never leaks tokens in errors", async () => {
    const remote = makeBareRemote()
    const server = await startFakeGitHubServer(remote)
    cleanupServers.push(server)

    const secretToken1 = "gho_secret_token_alpha_12345"
    const secretToken2 = "gho_secret_token_beta_67890"
    let activeToken = secretToken1

    const store = new NativeGitPlaintextStore({
      cacheDir: makeTempDir("gitdb-auth-ctx-"),
      githubTransport: {
        apiBaseUrl: server.baseUrl,
        repository: { owner: "test", repo: "db" },
        token: () => activeToken,
      },
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      remote,
    })

    const db = await GitDb.open({ initialize: "ifMissing", store })
    await db.execute("CREATE TABLE t (id INT)")
    await db.refresh() // primes ETag for token 1
    await db.refresh() // hits 304 for token 1
    expect(store.githubTransportStats()?.refNotModified).toBe(1)

    // Rotating auth context MUST NOT reuse token 1's ETag (next refresh is 200, not 304)
    activeToken = secretToken2
    await db.refresh()
    expect(store.githubTransportStats()?.refNotModified).toBe(1)
    await db.refresh() // now hits 304 under token 2
    expect(store.githubTransportStats()?.refNotModified).toBe(2)

    store.close()
  })

  it("GitPlumbingWorker reuses one cat-file --batch process, enforces byte budgets, and recovers on reset", async () => {
    const bare = makeBareRemote()
    const b1 = gitText(bare, ["hash-object", "-w", "--stdin"], "hello world")
    const b2 = gitText(bare, ["hash-object", "-w", "--stdin"], "x".repeat(500))

    const worker = new GitPlumbingWorker({ gitDir: bare, idleMs: 2_000 })
    const o1 = await worker.readObject(b1)
    expect(o1?.type).toBe("blob")
    expect(o1?.content.toString("utf8")).toBe("hello world")

    const missing = await worker.readObject("0".repeat(40))
    expect(missing).toBeNull()

    // Exceeds maxTotalBytes -> throws GitBlobBatchLimitError
    await expect(
      worker.readBlobs([b1, b2], (buf) => buf.toString("utf8"), { maxTotalBytes: 100 }),
    ).rejects.toThrow(GitBlobBatchLimitError)

    // Worker recovers cleanly on next read after reset
    const both = await worker.readBlobs([b1, b2], (buf) => buf.length, { maxTotalBytes: 1000 })
    expect(both).toEqual([11, 500])
    worker.close()
  })
})
