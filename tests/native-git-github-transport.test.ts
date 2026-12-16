import { spawn } from "node:child_process"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ConfigError } from "../src/errors.js"
import {
  GitDb,
  GitDbPublicationUncertainError,
  GitDbRevisionHistoryError,
  GitDbRevisionTargetError,
  type NativeGitExternalPendingPublication,
  NativeGitPlaintextStore,
} from "../src/index.js"
import { GitBlobBatchLimitError } from "../src/native-git/git-blob-batch.js"
import { runGit } from "../src/native-git/git-cli.js"
import { GitPlumbingWorker } from "../src/native-git/git-plumbing-worker.js"
import {
  attachTestSmartHttpFixture,
  encodePktLine,
  NativeGitGitHubTransport,
  type NativeGitGitHubTransportConfig,
  PKT_DELIM,
  PKT_FLUSH,
  parseCapabilities,
  parseFetchPack,
  parseLsRefsExact,
  parsePktLines,
  verifyRawCommitConnectivity,
} from "../src/native-git/native-git-github-transport.js"
import { supportProcess } from "./support/git-control.js"

const IDENTITY = { email: "test@gitdb.local", name: "GitDB Test" }
const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = "gitdb-smart-http-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (closeables.length > 0) {
    const fn = closeables.pop()
    await fn?.()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { force: true, recursive: true }).catch(() => undefined)
    }
  }
})

type RecordedRequest = {
  readonly method: string
  readonly url: string
  readonly gitProtocol: string | undefined
  readonly authorization: string | undefined
}

type SmartHttpServerOptions = {
  readonly remoteDir: string
  readonly repoPath?: string
}

/**
 * Hermetic real-Git smart HTTP protocol v2 server backed by `git upload-pack
 * --stateless-rpc` and `git receive-pack --stateless-rpc`. Supports fault
 * injection for redirects, corrupted packs, and lost ACKs after apply.
 */
async function startRealGitSmartHttpServer(options: SmartHttpServerOptions) {
  const repoPath = options.repoPath ?? "/owner/repo.git"
  const requests: RecordedRequest[] = []
  let redirectTo: string | null = null
  let corruptNextPack = false
  let customNextFetchPack: Buffer | null = null
  let customNextLsRefsBody: Buffer | null = null
  let loseNextReceivePackAck = false
  let redirectedAuthSeen = false

  function readBody(req: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      req.on("data", (chunk: Buffer) => chunks.push(chunk))
      req.on("end", () => resolve(Buffer.concat(chunks)))
      req.on("error", reject)
    })
  }

  function runGitRpc(args: readonly string[], input: Buffer | null, gitProtocol?: string) {
    return new Promise<{ readonly code: number; readonly stdout: Buffer; readonly stderr: Buffer }>(
      (resolve, reject) => {
        const env: NodeJS.ProcessEnv = { ...process.env }
        if (gitProtocol !== undefined) {
          env["GIT_PROTOCOL"] = gitProtocol
        }
        const child = spawn("git", [...args], { env, stdio: ["pipe", "pipe", "pipe"] })
        const out: Buffer[] = []
        const err: Buffer[] = []
        child.stdout.on("data", (c: Buffer) => out.push(c))
        child.stderr.on("data", (c: Buffer) => err.push(c))
        child.on("error", reject)
        child.on("close", (code) =>
          resolve({ code: code ?? 1, stderr: Buffer.concat(err), stdout: Buffer.concat(out) }),
        )
        if (input !== null) {
          child.stdin.end(input)
        } else {
          child.stdin.end()
        }
      },
    )
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? "GET"
    const url = req.url ?? "/"
    const gitProtocol =
      typeof req.headers["git-protocol"] === "string" ? req.headers["git-protocol"] : undefined
    const authorization =
      typeof req.headers["authorization"] === "string" ? req.headers["authorization"] : undefined

    if (url.startsWith("/redirect-target")) {
      if (authorization !== undefined) {
        redirectedAuthSeen = true
      }
      res.writeHead(200, { "content-type": "text/plain" })
      res.end("redirected")
      return
    }

    requests.push({ authorization, gitProtocol, method, url })

    if (redirectTo !== null && url.startsWith(`${repoPath}/info/refs`)) {
      res.writeHead(302, { location: redirectTo })
      res.end()
      return
    }

    if (method === "GET" && url === `${repoPath}/info/refs?service=git-upload-pack`) {
      const rpc = await runGitRpc(
        ["upload-pack", "--stateless-rpc", "--advertise-refs", options.remoteDir],
        null,
        gitProtocol,
      )
      if (rpc.code !== 0) {
        res.writeHead(500)
        res.end(rpc.stderr)
        return
      }
      const header = Buffer.concat([encodePktLine("# service=git-upload-pack\n"), PKT_FLUSH])
      res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" })
      res.end(Buffer.concat([header, rpc.stdout]))
      return
    }

    if (method === "GET" && url === `${repoPath}/info/refs?service=git-receive-pack`) {
      const rpc = await runGitRpc(
        ["receive-pack", "--stateless-rpc", "--advertise-refs", options.remoteDir],
        null,
        gitProtocol,
      )
      if (rpc.code !== 0) {
        res.writeHead(500)
        res.end(rpc.stderr)
        return
      }
      const header = Buffer.concat([encodePktLine("# service=git-receive-pack\n"), PKT_FLUSH])
      res.writeHead(200, { "content-type": "application/x-git-receive-pack-advertisement" })
      res.end(Buffer.concat([header, rpc.stdout]))
      return
    }

    if (method === "POST" && url === `${repoPath}/git-upload-pack`) {
      const body = await readBody(req)
      const bodyText = body.toString("utf8")
      const isLsRefsCmd = bodyText.includes("command=ls-refs")
      const isFetchCmd = bodyText.includes("command=fetch")
      if (isLsRefsCmd && customNextLsRefsBody !== null) {
        const injected = customNextLsRefsBody
        customNextLsRefsBody = null
        res.writeHead(200, { "content-type": "application/x-git-upload-pack-result" })
        res.end(injected)
        return
      }
      if (isFetchCmd && customNextFetchPack !== null) {
        const injectedPack = customNextFetchPack
        customNextFetchPack = null
        const responseBody = Buffer.concat([
          encodePktLine("packfile\n"),
          encodePktLine(Buffer.concat([Buffer.from([1]), injectedPack])),
          PKT_FLUSH,
        ])
        res.writeHead(200, { "content-type": "application/x-git-upload-pack-result" })
        res.end(responseBody)
        return
      }
      if (isFetchCmd && corruptNextPack) {
        corruptNextPack = false
        const fakePack = Buffer.concat([
          encodePktLine("packfile\n"),
          encodePktLine(
            Buffer.concat([
              Buffer.from([1]),
              Buffer.from("PACK\x00\x00\x00\x02corrupted-pack-payload-padding-bytes"),
            ]),
          ),
          PKT_FLUSH,
        ])
        res.writeHead(200, { "content-type": "application/x-git-upload-pack-result" })
        res.end(fakePack)
        return
      }
      const rpc = await runGitRpc(
        ["upload-pack", "--stateless-rpc", options.remoteDir],
        body,
        gitProtocol,
      )
      if (rpc.code !== 0) {
        res.writeHead(500)
        res.end(rpc.stderr)
        return
      }
      res.writeHead(200, { "content-type": "application/x-git-upload-pack-result" })
      res.end(rpc.stdout)
      return
    }

    if (method === "POST" && url === `${repoPath}/git-receive-pack`) {
      const body = await readBody(req)
      const rpc = await runGitRpc(
        ["receive-pack", "--stateless-rpc", options.remoteDir],
        body,
        gitProtocol,
      )
      if (loseNextReceivePackAck) {
        loseNextReceivePackAck = false
        // Ref update was already applied by git receive-pack; simulate lost ACK.
        res.writeHead(500, { "content-type": "text/plain" })
        res.end("simulated lost ACK after receive-pack applied")
        return
      }
      if (rpc.code !== 0) {
        res.writeHead(500)
        res.end(rpc.stderr)
        return
      }
      res.writeHead(200, { "content-type": "application/x-git-receive-pack-result" })
      res.end(rpc.stdout)
      return
    }

    res.writeHead(404)
    res.end("not found")
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const address = server.address()
  if (address === null || typeof address === "string") {
    throw new Error("failed to bind loopback test server")
  }
  const baseUrl = `http://127.0.0.1:${address.port}`
  const remoteUrl = `${baseUrl}${repoPath}`
  closeables.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  )

  return {
    baseUrl,
    remoteUrl,
    requests,
    get redirectedAuthSeen() {
      return redirectedAuthSeen
    },
    setCorruptNextPack(v: boolean) {
      corruptNextPack = v
    },
    setCustomNextFetchPack(pack: Buffer | null) {
      customNextFetchPack = pack
    },
    setCustomNextLsRefsBody(body: Buffer | null) {
      customNextLsRefsBody = body
    },
    setLoseNextReceivePackAck(v: boolean) {
      loseNextReceivePackAck = v
    },
    setRedirectTo(url: string | null) {
      redirectTo = url
    },
  }
}

function makeBoundTransportConfig(
  remoteUrl: string,
  overrides: Partial<NativeGitGitHubTransportConfig> = {},
): NativeGitGitHubTransportConfig {
  const cfg: NativeGitGitHubTransportConfig = {
    token: "synthetic-test-token-do-not-leak",
    ...overrides,
  }
  attachTestSmartHttpFixture(cfg, { allowedLoopbackEndpoint: remoteUrl })
  return cfg
}

function requireStats(store: NativeGitPlaintextStore) {
  const stats = store.githubTransportStats()
  if (stats === null) {
    throw new Error("expected githubTransportStats() to be non-null")
  }
  return stats
}

describe("GitPlumbingWorker (#65)", () => {
  it("reads blobs/commits, handles missing, enforces maxTotalBytes without poisoning queued requests", async () => {
    const dir = await makeTempDir("gitdb-plumbing-")
    const bare = join(dir, "cache.git")
    await runGit(["init", "--bare", "--quiet", bare])
    const small = (
      await runGit(["--git-dir", bare, "hash-object", "-w", "--stdin"], { input: "hello" })
    ).stdout
      .toString("utf8")
      .trim()
    const big = (
      await runGit(["--git-dir", bare, "hash-object", "-w", "--stdin"], {
        input: "x".repeat(2048),
      })
    ).stdout
      .toString("utf8")
      .trim()

    const worker = new GitPlumbingWorker({ gitDir: bare, idleMs: 1000 })
    closeables.push(() => worker.close())

    const obj = await worker.readObject(small)
    expect(obj?.type).toBe("blob")
    expect(obj?.content.toString("utf8")).toBe("hello")
    expect(await worker.readObject("0".repeat(40))).toBeNull()

    // Queue an oversized read followed immediately by a valid small read:
    // the oversized read must reject with GitBlobBatchLimitError while the
    // queued small read still succeeds on a respawned worker.
    const [bigRes, smallRes] = await Promise.allSettled([
      worker.readObject(big, 128),
      worker.readObject(small, 128),
    ])
    expect(bigRes.status).toBe("rejected")
    if (bigRes.status === "rejected") {
      expect(bigRes.reason).toBeInstanceOf(GitBlobBatchLimitError)
    }
    expect(smallRes.status).toBe("fulfilled")
    if (smallRes.status === "fulfilled") {
      expect(smallRes.value?.content.toString("utf8")).toBe("hello")
    }
  })

  it("unrefs idle stdio pipes so Node exits promptly without waiting for idleMs", async () => {
    const dir = await makeTempDir("gitdb-plumbing-exit-")
    const bare = join(dir, "cache.git")
    await runGit(["init", "--bare", "--quiet", bare])
    const oid = (
      await runGit(["--git-dir", bare, "hash-object", "-w", "--stdin"], { input: "exit-check" })
    ).stdout
      .toString("utf8")
      .trim()

    // Spawn a real Node subprocess running the actual GitPlumbingWorker with a
    // 30s idle timer and without calling close(); idle pipes must be unref()'d
    // so Node exits promptly instead of hanging for 30s.
    const start = Date.now()
    const proc = supportProcess("plumbing-idle-exit-worker.ts", [bare, oid])
    await proc.exited
    expect(proc.child.exitCode).toBe(0)
    expect(proc.stdout()).toBe("exit-check")
    expect(Date.now() - start).toBeLessThan(5_000)
  })

  it("enforces active request timeout on a stalled worker and respawns cleanly", async () => {
    const dir = await makeTempDir("gitdb-plumbing-stall-")
    const bare = join(dir, "cache.git")
    await runGit(["init", "--bare", "--quiet", bare])
    const fakeGit = join(dir, "stall-git.sh")
    await writeFile(fakeGit, "#!/bin/sh\nsleep 10\n", "utf8")
    await chmod(fakeGit, 0o755)

    const worker = new GitPlumbingWorker({
      gitBinary: fakeGit,
      gitDir: bare,
      idleMs: 1_000,
      requestTimeoutMs: 150,
    })
    closeables.push(() => worker.close())

    const start = Date.now()
    await expect(worker.readObject("a".repeat(40))).rejects.toThrow(/timed out/i)
    expect(Date.now() - start).toBeLessThan(2_000)
  })

  it("fails active and queued requests cleanly when subprocess exits unexpectedly", async () => {
    const dir = await makeTempDir("gitdb-plumbing-crash-")
    const bare = join(dir, "cache.git")
    await runGit(["init", "--bare", "--quiet", bare])
    const fakeGit = join(dir, "crash-git.sh")
    // Read one line then exit immediately without writing output.
    await writeFile(fakeGit, "#!/bin/sh\nread _line\nexit 1\n", "utf8")
    await chmod(fakeGit, 0o755)

    const worker = new GitPlumbingWorker({
      gitBinary: fakeGit,
      gitDir: bare,
      idleMs: 1_000,
      requestTimeoutMs: 2_000,
    })
    closeables.push(() => worker.close())

    const [r1, r2] = await Promise.allSettled([
      worker.readObject("a".repeat(40)),
      worker.readObject("b".repeat(40)),
    ])
    expect(r1.status).toBe("rejected")
    expect(r2.status).toBe("rejected")
  })
})

describe("Pooled Git smart HTTPS v2 transport (#65)", () => {
  it("validates pkt-line framing strictly and rejects non-remoteAuthoritative or empty token", async () => {
    const encoded = Buffer.concat([encodePktLine("version 2\n"), PKT_FLUSH])
    const parsed = parsePktLines(encoded)
    expect(parsed).toHaveLength(2)
    expect(parsePktLines(Buffer.from("zzzz"))).toBeNull()
    expect(parsePktLines(Buffer.from("0003"))).toBeNull()
    expect(parsePktLines(Buffer.from("0010short"))).toBeNull()

    const dir = await makeTempDir("gitdb-cfg-")
    expect(
      () =>
        new NativeGitPlaintextStore({
          cacheDir: join(dir, "c1"),
          githubTransport: { token: "tok" },
          identity: IDENTITY,
          publication: "localFirst",
          remote: "https://github.com/owner/repo.git",
        }),
    ).toThrow(ConfigError)

    expect(
      () =>
        new NativeGitPlaintextStore({
          cacheDir: join(dir, "c2"),
          githubTransport: { token: "   " },
          identity: IDENTITY,
          publication: "remoteAuthoritative",
          remote: "https://github.com/owner/repo.git",
        }),
    ).toThrow(ConfigError)
  })

  it("refuses non-GitHub remotes without public URL overrides and falls back cleanly", async () => {
    const dir = await makeTempDir("gitdb-non-gh-")
    const bare = join(dir, "remote.git")
    await runGit(["init", "--bare", "--quiet", bare])
    const ref = "refs/gitdb-test/non-gh"

    const storeA = new NativeGitPlaintextStore({
      cacheDir: join(dir, "cache-a"),
      identity: IDENTITY,
      proactiveAuth: true,
      publication: "remoteAuthoritative",
      ref,
      remote: bare,
    })
    const dbA = await GitDb.open({ initialize: "ifMissing", store: storeA })
    await dbA.execute("CREATE TABLE t (id INT)")
    await dbA.execute("INSERT INTO t VALUES (1)")

    const storeB = new NativeGitPlaintextStore({
      cacheDir: join(dir, "cache-b"),
      githubTransport: { token: "synthetic-token" },
      identity: IDENTITY,
      proactiveAuth: true,
      publication: "remoteAuthoritative",
      ref,
      remote: bare,
    })
    closeables.push(() => {
      storeA.close()
      storeB.close()
    })
    const dbB = await GitDb.open({ store: storeB })
    await dbB.refresh()
    expect(await dbB.query("SELECT id FROM t")).toEqual([{ id: 1 }])
    const stats = storeB.githubTransportStats()
    expect(stats?.httpRequests).toBe(0)
    expect(stats?.lsRefsFallbacks).toBeGreaterThanOrEqual(1)
  })

  it("handles plain refresh, targeted refresh, pack fetch, and same-cache handles over real Git smart HTTP v2", async () => {
    const dir = await makeTempDir("gitdb-e2e-")
    const remoteDir = join(dir, "remote.git")
    await runGit(["init", "--bare", "--quiet", remoteDir])
    const srv = await startRealGitSmartHttpServer({ remoteDir })
    const ref = "refs/gitdb-test/smart-v2"

    const storeA = new NativeGitPlaintextStore({
      cacheDir: join(dir, "cache-a"),
      githubTransport: makeBoundTransportConfig(srv.remoteUrl),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    const storeB = new NativeGitPlaintextStore({
      cacheDir: join(dir, "cache-b"),
      githubTransport: makeBoundTransportConfig(srv.remoteUrl),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    // Handle B2 shares cache-a with Handle A (same-cache test).
    const storeSameCache = new NativeGitPlaintextStore({
      cacheDir: join(dir, "cache-a"),
      githubTransport: makeBoundTransportConfig(srv.remoteUrl),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    closeables.push(() => {
      storeA.close()
      storeB.close()
      storeSameCache.close()
    })

    const dbA = await GitDb.open({ initialize: "ifMissing", store: storeA })
    await dbA.execute("CREATE TABLE items (id INT, label TEXT)")
    await dbA.execute("INSERT INTO items VALUES (1, 'one')")
    const rev1 = dbA.getRevision()?.revision as string

    const dbB = await GitDb.open({ store: storeB })
    const dbSame = await GitDb.open({ store: storeSameCache })

    // 1. Unchanged refresh on Pod B: pooled ls-refs hit, 0 pack fetches.
    const beforeNoop = requireStats(storeB)
    const noopRes = await dbB.refresh()
    const afterNoop = requireStats(storeB)
    expect(noopRes.materialization.kind).toBe("unchanged")
    expect(afterNoop.lsRefsHits - beforeNoop.lsRefsHits).toBe(1)
    expect(afterNoop.packFetchRequests - beforeNoop.packFetchRequests).toBe(0)

    // 2. Pod A writes rev2; Pod B plain refresh imports via pooled command=fetch.
    await dbA.execute("INSERT INTO items VALUES (2, 'two')")
    const rev2 = dbA.getRevision()?.revision as string
    const beforePlain = requireStats(storeB)
    const plainRes = await dbB.refresh()
    const afterPlain = requireStats(storeB)
    expect(plainRes.revision).toBe(rev2)
    expect(await dbB.query("SELECT id FROM items ORDER BY id")).toEqual([{ id: 1 }, { id: 2 }])
    expect(afterPlain.lsRefsHits - beforePlain.lsRefsHits).toBe(1)
    expect(afterPlain.packFetchesSucceeded - beforePlain.packFetchesSucceeded).toBe(1)

    // 3. Same-cache handle refreshes to rev2 with 0 pack fetches (commit already local).
    const beforeSame = requireStats(storeSameCache)
    const sameRes = await dbSame.refresh()
    const afterSame = requireStats(storeSameCache)
    expect(sameRes.revision).toBe(rev2)
    expect(afterSame.lsRefsHits - beforeSame.lsRefsHits).toBe(1)
    expect(afterSame.packFetchRequests - beforeSame.packFetchRequests).toBe(0)

    // 4. Pod A writes rev3; Pod B targeted refresh({ target: rev3 }) succeeds via pooled pack fetch.
    await dbA.execute("INSERT INTO items VALUES (3, 'three')")
    const rev3 = dbA.getRevision()?.revision as string
    const targetRes = await dbB.refresh({ target: rev3 })
    expect(targetRes.revision).toBe(rev3)
    expect(await dbB.query("SELECT id FROM items ORDER BY id")).toEqual([
      { id: 1 },
      { id: 2 },
      { id: 3 },
    ])

    // 5. Targeted refresh for verified ancestor rev1 succeeds cleanly.
    const ancestorRes = await dbB.refresh({ target: rev1 })
    expect(ancestorRes.revision).toBe(rev3)

    // 6. Targeted refresh for unknown target falls back to native git fetch and throws GitDbRevisionTargetError.
    await expect(dbB.refresh({ target: "f".repeat(40) })).rejects.toThrow(GitDbRevisionTargetError)
  })

  it("detects deleted and rewritten remote refs accurately", async () => {
    const dir = await makeTempDir("gitdb-del-rew-")
    const remoteDir = join(dir, "remote.git")
    await runGit(["init", "--bare", "--quiet", remoteDir])
    const srv = await startRealGitSmartHttpServer({ remoteDir })
    const ref = "refs/gitdb-test/del-rew"

    const storeA = new NativeGitPlaintextStore({
      cacheDir: join(dir, "cache-a"),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    const storeB = new NativeGitPlaintextStore({
      cacheDir: join(dir, "cache-b"),
      githubTransport: makeBoundTransportConfig(srv.remoteUrl),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    closeables.push(() => {
      storeA.close()
      storeB.close()
    })

    const dbA = await GitDb.open({ initialize: "ifMissing", store: storeA })
    await dbA.execute("CREATE TABLE t (id INT)")
    const dbB = await GitDb.open({ store: storeB })

    // Rewrite remote ref to an unrelated orphan commit.
    const emptyTree = (
      await runGit(["--git-dir", remoteDir, "hash-object", "-t", "tree", "-w", "--stdin"], {
        input: "",
      })
    ).stdout
      .toString("utf8")
      .trim()
    const orphan = (
      await runGit(["--git-dir", remoteDir, "commit-tree", emptyTree, "-m", "orphan"], {
        env: {
          GIT_AUTHOR_EMAIL: "o@local",
          GIT_AUTHOR_NAME: "o",
          GIT_COMMITTER_EMAIL: "o@local",
          GIT_COMMITTER_NAME: "o",
        },
      })
    ).stdout
      .toString("utf8")
      .trim()
    await runGit(["--git-dir", remoteDir, "update-ref", ref, orphan])
    await expect(dbB.refresh()).rejects.toThrow(GitDbRevisionHistoryError)

    // Delete remote ref completely.
    await runGit(["--git-dir", remoteDir, "update-ref", "-d", ref])
    await expect(dbB.refresh()).rejects.toThrow(GitDbRevisionHistoryError)
  })

  it("falls back safely on wrong authority (insteadOf), redirects (no auth leak), custom HTTP proxy, oversized pack, and corrupted pack", async () => {
    const dir = await makeTempDir("gitdb-safety-")
    const remoteDir = join(dir, "remote.git")
    await runGit(["init", "--bare", "--quiet", remoteDir])
    const srv = await startRealGitSmartHttpServer({ remoteDir })
    const ref = "refs/gitdb-test/safety"

    const storeA = new NativeGitPlaintextStore({
      cacheDir: join(dir, "cache-a"),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    const storeB = new NativeGitPlaintextStore({
      cacheDir: join(dir, "cache-b"),
      githubTransport: makeBoundTransportConfig(srv.remoteUrl, { maxPackBytes: 1_048_576 }),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    closeables.push(() => {
      storeA.close()
      storeB.close()
    })

    const dbA = await GitDb.open({ initialize: "ifMissing", store: storeA })
    await dbA.execute("CREATE TABLE t (id INT, body TEXT)")
    await dbA.execute("INSERT INTO t VALUES (1, 'seed')")
    const dbB = await GitDb.open({ store: storeB })

    // 1. Corrupted pack from smart-HTTP fetch falls back to native git fetch cleanly.
    await dbA.execute("INSERT INTO t VALUES (2, 'after-corrupt')")
    srv.setCorruptNextPack(true)
    const beforeCorrupt = requireStats(storeB)
    await dbB.refresh()
    const afterCorrupt = requireStats(storeB)
    expect(afterCorrupt.packFetchesFallback - beforeCorrupt.packFetchesFallback).toBe(1)
    expect(await dbB.query("SELECT id FROM t ORDER BY id")).toEqual([{ id: 1 }, { id: 2 }])

    // 2. Oversized pack exceeds maxPackBytes -> streaming abort & fallback to native git fetch.
    const storeTinyBudget = new NativeGitPlaintextStore({
      cacheDir: join(dir, "cache-tiny"),
      githubTransport: makeBoundTransportConfig(srv.remoteUrl, { maxPackBytes: 32 }),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    closeables.push(() => storeTinyBudget.close())
    const dbTiny = await GitDb.open({ store: storeTinyBudget })
    await dbA.execute(`INSERT INTO t VALUES (3, '${"z".repeat(400)}')`)
    await dbTiny.refresh()
    expect(requireStats(storeTinyBudget).packFetchesFallback).toBeGreaterThanOrEqual(1)
    expect(await dbTiny.query("SELECT id FROM t ORDER BY id")).toEqual([
      { id: 1 },
      { id: 2 },
      { id: 3 },
    ])

    // 3. Redirect on info/refs is never followed (no Authorization header leaked to redirect target).
    const storeRedir = new NativeGitPlaintextStore({
      cacheDir: join(dir, "cache-redir"),
      githubTransport: makeBoundTransportConfig(srv.remoteUrl),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    closeables.push(() => storeRedir.close())
    const dbRedir = await GitDb.open({ store: storeRedir })
    srv.setRedirectTo(`${srv.baseUrl}/redirect-target`)
    // Clear capabilities by opening a fresh store on the same cache so GET /info/refs runs.
    const storeRedir2 = new NativeGitPlaintextStore({
      cacheDir: join(dir, "cache-redir"),
      githubTransport: makeBoundTransportConfig(srv.remoteUrl),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    closeables.push(() => storeRedir2.close())
    await storeRedir2.pinRevision({ freshness: "validate" }).catch(() => undefined)
    expect(srv.redirectedAuthSeen).toBe(false)
    expect(requireStats(storeRedir2).lsRefsFallbacks).toBeGreaterThanOrEqual(1)
    srv.setRedirectTo(null)
    await dbRedir.refresh()

    // 4. Custom http.proxy in cache config causes immediate fallback with 0 HTTP requests.
    await runGit(["--git-dir", join(dir, "cache-b"), "config", "http.proxy", "http://127.0.0.1:9"])
    const beforeProxy = requireStats(storeB)
    // Unset proxy after verifying fallback triggers cleanly (native fetch would fail on :9).
    await expect(dbB.refresh()).rejects.toThrow()
    const afterProxy = requireStats(storeB)
    expect(afterProxy.httpRequests - beforeProxy.httpRequests).toBe(0)
    expect(afterProxy.lsRefsFallbacks - beforeProxy.lsRefsFallbacks).toBe(1)
    await runGit(["--git-dir", join(dir, "cache-b"), "config", "--unset", "http.proxy"])

    // 5. insteadOf rewrite pointing to a different authority causes immediate fallback with 0 HTTP requests.
    await runGit([
      "--git-dir",
      join(dir, "cache-b"),
      "config",
      `url.${remoteDir}.insteadOf`,
      srv.remoteUrl,
    ])
    const beforeRewrite = requireStats(storeB)
    await dbB.refresh()
    const afterRewrite = requireStats(storeB)
    expect(afterRewrite.httpRequests - beforeRewrite.httpRequests).toBe(0)
    expect(afterRewrite.lsRefsFallbacks - beforeRewrite.lsRefsFallbacks).toBe(1)
  })

  it("preserves pre-push hook policy and #62 lost-ACK receipt recovery on writes", async () => {
    const dir = await makeTempDir("gitdb-hooks-ack-")
    const remoteDir = join(dir, "remote.git")
    await runGit(["init", "--bare", "--quiet", remoteDir])
    const srv = await startRealGitSmartHttpServer({ remoteDir })
    const ref = "refs/gitdb-test/hooks-ack"
    const cacheA = join(dir, "cache-a")

    const storePlain = new NativeGitPlaintextStore({
      cacheDir: join(dir, "cache-plain"),
      githubTransport: makeBoundTransportConfig(srv.remoteUrl),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    const receipts: NativeGitExternalPendingPublication[] = []
    const storeA = new NativeGitPlaintextStore({
      cacheDir: cacheA,
      githubTransport: makeBoundTransportConfig(srv.remoteUrl),
      identity: IDENTITY,
      persistPendingPublication: (record) => {
        receipts.push(record)
      },
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    closeables.push(() => {
      storePlain.close()
      storeA.close()
    })

    const dbPlain = await GitDb.open({ initialize: "ifMissing", store: storePlain })
    await dbPlain.execute("CREATE TABLE t (id INT)")

    // 1. Pre-push hook policy runs on native publication and rejects writes cleanly.
    const hooksDir = join(dir, "hooks")
    await mkdir(hooksDir, { recursive: true })
    const prePush = join(hooksDir, "pre-push")
    await writeFile(prePush, "#!/bin/sh\necho 'blocked by policy hook' >&2\nexit 1\n", "utf8")
    await chmod(prePush, 0o755)
    await runGit(["--git-dir", join(dir, "cache-plain"), "config", "core.hooksPath", hooksDir])

    await expect(dbPlain.execute("INSERT INTO t VALUES (1)")).rejects.toThrow(
      /blocked by policy hook/,
    )
    const resolvedPlain = await storePlain.resolvePendingPublication()
    expect(resolvedPlain.status).toBe("unknown")
    // Verify the remote ref was NOT updated by the hook-blocked push.
    expect(await dbPlain.query("SELECT id FROM t")).toEqual([])

    // 2. #62 pinned push refuses pre-push hooks with ConfigError (nothing recorded or pushed).
    const dbA = await GitDb.open({ store: storeA })
    await runGit(["--git-dir", cacheA, "config", "core.hooksPath", hooksDir])
    await expect(dbA.execute("INSERT INTO t VALUES (1)")).rejects.toThrow(ConfigError)
    await runGit(["--git-dir", cacheA, "config", "--unset", "core.hooksPath"])

    // 3. Lost ACK after server applies receive-pack: throws uncertain, keeps #62 receipt, resolves as committed.
    srv.setLoseNextReceivePackAck(true)
    await expect(dbA.execute("INSERT INTO t VALUES (2)")).rejects.toThrow(
      GitDbPublicationUncertainError,
    )
    expect(receipts.length).toBeGreaterThanOrEqual(1)
    const resolution = await storeA.resolvePendingPublication()
    expect(resolution.status).toBe("committed")

    // Reopen fresh handle and confirm row 2 is durably committed.
    const storeVerify = new NativeGitPlaintextStore({
      cacheDir: join(dir, "cache-verify"),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    closeables.push(() => storeVerify.close())
    const dbVerify = await GitDb.open({ store: storeVerify })
    expect(await dbVerify.query("SELECT id FROM t ORDER BY id")).toEqual([{ id: 2 }])
  })

  it.each([
    ["encoded Git URL", null],
    ["Node TLS alias", "--use_openssl_ca"],
    ["quoted TLS flag", '"--use-openssl-ca"'],
    ["escaped TLS flag", String.raw`"--use\_openssl_ca"`],
    ["OpenSSL configuration", "--openssl-config=custom.cnf"],
  ])("uses native Git before token resolution for %s", async (_policy, options) => {
    const cacheDir = await makeTempDir("gitdb-policy-alias-")
    await runGit(["init", "--bare", "--quiet", cacheDir])
    const token = vi.fn(() => "synthetic")
    const transport = new NativeGitGitHubTransport({
      cacheDir,
      config: { token },
      gitBinary: "git",
      ref: "refs/gitdb-test/policy",
      remote: "https://github.com/Owner/Repo",
    })
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected HTTP"))
    try {
      if (options === null) {
        await runGit([
          "--git-dir",
          cacheDir,
          "config",
          "http.https://github.com/%4Fwner/Repo.sslVerify",
          "false",
        ])
      } else {
        vi.stubEnv("NODE_OPTIONS", options)
      }
      expect((await transport.checkRef()).status).toBe("fallback")
      expect(token).not.toHaveBeenCalled()
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      fetch.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  it("enforces native Git transport policy and Node TLS env before any token lookup or HTTP call", async () => {
    const dir = await makeTempDir("gitdb-policy-")
    const cacheDir = join(dir, "cache.git")
    await runGit(["init", "--bare", "--quiet", cacheDir])
    const mixedCaseRemote = "https://github.com/Owner/Repo"
    const canonicalRemote = "https://github.com/owner/repo.git"
    const ref = "refs/gitdb-test/policy"

    const checkRejectedBeforeToken = async (
      setup: () => Promise<void> | void,
      teardown: () => Promise<void> | void,
    ) => {
      let tokenCalls = 0
      const transport = new NativeGitGitHubTransport({
        cacheDir,
        config: {
          token: () => {
            tokenCalls += 1
            return "should-never-be-read"
          },
        },
        gitBinary: "git",
        ref,
        remote: mixedCaseRemote,
      })
      await setup()
      try {
        const res = await transport.checkRef()
        expect(res.status).toBe("fallback")
        expect(tokenCalls).toBe(0)
        expect(transport.stats().httpRequests).toBe(0)
        expect(transport.stats().lsRefsFallbacks).toBe(1)
      } finally {
        await teardown()
      }
    }

    const withEnv = (key: string, value: string) => {
      const prev = process.env[key]
      return {
        setup: () => {
          process.env[key] = value
        },
        teardown: () => {
          if (prev === undefined) delete process.env[key]
          else process.env[key] = prev
        },
      }
    }

    const withGitConfig = (key: string, value: string) => ({
      setup: async () => {
        await runGit(["--git-dir", cacheDir, "config", key, value])
      },
      teardown: async () => {
        await runGit(["--git-dir", cacheDir, "config", "--unset-all", key])
      },
    })

    const cases = [
      withGitConfig("protocol.https.allow", "never"),
      withGitConfig("protocol.allow", "never"),
      withGitConfig("protocol.version", "1"),
      withGitConfig(`http.${mixedCaseRemote}.sslVerify`, "false"),
      withGitConfig(`http.${canonicalRemote}.sslVerify`, "false"),
      withGitConfig(`remote.${mixedCaseRemote}.proxy`, "http://127.0.0.1:9"),
      withGitConfig(`remote.${canonicalRemote}.proxy`, "http://127.0.0.1:9"),
      withGitConfig("http.curloptResolve", "github.com:443:127.0.0.1"),
      withGitConfig("url.https://mirror.example/.insteadOf", "https://github.com/Owner/"),
      withGitConfig("url.https://mirror.example/.insteadOf", "https://github.com/owner/"),
      withEnv("GIT_ALLOW_PROTOCOL", "file"),
      withEnv("GIT_ALLOW_PROTOCOL", ""),
      withEnv("GIT_SMART_HTTP", "0"),
      withEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0"),
      withEnv("NODE_EXTRA_CA_CERTS", "/nonexistent/extra-ca.pem"),
      withEnv("SSL_CERT_FILE", "/nonexistent/cert.pem"),
      withEnv("SSL_CERT_DIR", "/nonexistent/certs"),
      withEnv("NODE_OPTIONS", "--use-openssl-ca"),
    ]

    for (const c of cases) {
      await checkRejectedBeforeToken(c.setup, c.teardown)
    }

    // End-to-end verification on real loopback smart-HTTP server:
    // 1. protocol.http.allow=never and remote.<url>.proxy fall back with 0 token calls & 0 HTTP requests.
    // 2. Unrelated http.https://other.example/.proxy does NOT block eligible pooled refreshes.
    const remoteDir = join(dir, "remote.git")
    await runGit(["init", "--bare", "--quiet", remoteDir])
    const srv = await startRealGitSmartHttpServer({ remoteDir })
    let tokenCalls = 0
    const cfg: NativeGitGitHubTransportConfig = {
      token: () => {
        tokenCalls += 1
        return "synthetic-test-token"
      },
    }
    attachTestSmartHttpFixture(cfg, { allowedLoopbackEndpoint: srv.remoteUrl })
    const storeA = new NativeGitPlaintextStore({
      cacheDir: join(dir, "cache-a"),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    const cacheB = join(dir, "cache-b")
    const storeB = new NativeGitPlaintextStore({
      cacheDir: cacheB,
      githubTransport: cfg,
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    closeables.push(() => {
      storeA.close()
      storeB.close()
    })
    const dbA = await GitDb.open({ initialize: "ifMissing", store: storeA })
    await dbA.execute("CREATE TABLE t (id INT)")
    const dbB = await GitDb.open({ store: storeB })

    // Unrelated URL-scoped http proxy must not disable pooled transport.
    await runGit([
      "--git-dir",
      cacheB,
      "config",
      "http.https://other.example/.proxy",
      "http://127.0.0.1:9",
    ])
    const beforeUnrelated = requireStats(storeB)
    await dbB.refresh()
    const afterUnrelated = requireStats(storeB)
    expect(afterUnrelated.lsRefsHits - beforeUnrelated.lsRefsHits).toBe(1)
    await runGit(["--git-dir", cacheB, "config", "--unset", "http.https://other.example/.proxy"])

    // protocol.http.allow=never must prevent pooled token lookup & HTTP request and let native git reject.
    await runGit(["--git-dir", cacheB, "config", "protocol.http.allow", "never"])
    const tokenCallsBefore = tokenCalls
    const httpBefore = requireStats(storeB).httpRequests
    await expect(dbB.refresh()).rejects.toThrow()
    expect(tokenCalls).toBe(tokenCallsBefore)
    expect(requireStats(storeB).httpRequests).toBe(httpBefore)
    await runGit(["--git-dir", cacheB, "config", "--unset", "protocol.http.allow"])

    // http.curloptResolve must prevent pooled token lookup & HTTP request.
    await runGit(["--git-dir", cacheB, "config", "http.curloptResolve", "127.0.0.1:80:127.0.0.1"])
    const tokenCallsBeforeResolve = tokenCalls
    const httpBeforeResolve = requireStats(storeB).httpRequests
    await dbB.refresh()
    expect(tokenCalls).toBe(tokenCallsBeforeResolve)
    expect(requireStats(storeB).httpRequests).toBe(httpBeforeResolve)
    await runGit(["--git-dir", cacheB, "config", "--unset", "http.curloptResolve"])
  })

  it("verifies raw object connectivity before accepting commit-only packs, preseeded commits, or replace-ref tricks", async () => {
    const dir = await makeTempDir("gitdb-connectivity-")
    const remoteDir = join(dir, "remote.git")
    await runGit(["init", "--bare", "--quiet", remoteDir])
    const srv = await startRealGitSmartHttpServer({ remoteDir })
    const ref = "refs/gitdb-test/connectivity"

    const storeA = new NativeGitPlaintextStore({
      cacheDir: join(dir, "cache-a"),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    const cacheB = join(dir, "cache-b")
    const storeB = new NativeGitPlaintextStore({
      cacheDir: cacheB,
      githubTransport: makeBoundTransportConfig(srv.remoteUrl),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    closeables.push(() => {
      storeA.close()
      storeB.close()
    })

    const dbA = await GitDb.open({ initialize: "ifMissing", store: storeA })
    await dbA.execute("CREATE TABLE items (id INT)")
    await dbA.execute("INSERT INTO items VALUES (1)")
    const dbB = await GitDb.open({ store: storeB })
    const rev1 = dbB.getRevision()?.revision as string

    // Helper: create a valid descendant commit on remoteDir that preserves the
    // exact database tree while adding one unrelated blob at `extra-<tag>.txt`.
    const makeDescendantWithExtraBlob = async (parentOid: string, tag: string) => {
      const parentTreeText = (
        await runGit(["--git-dir", remoteDir, "ls-tree", parentOid])
      ).stdout.toString("utf8")
      const extraBlob = (
        await runGit(["--git-dir", remoteDir, "hash-object", "-w", "--stdin"], {
          input: `unrelated-blob-payload-${tag}`,
        })
      ).stdout
        .toString("utf8")
        .trim()
      const newTree = (
        await runGit(["--git-dir", remoteDir, "mktree"], {
          input: `${parentTreeText}100644 blob ${extraBlob}\textra-${tag}.txt\n`,
        })
      ).stdout
        .toString("utf8")
        .trim()
      const newCommit = (
        await runGit(["--git-dir", remoteDir, "commit-tree", newTree, "-p", parentOid, "-m", tag], {
          env: {
            GIT_AUTHOR_EMAIL: "test@gitdb.local",
            GIT_AUTHOR_NAME: "GitDB Test",
            GIT_COMMITTER_EMAIL: "test@gitdb.local",
            GIT_COMMITTER_NAME: "GitDB Test",
          },
        })
      ).stdout
        .toString("utf8")
        .trim()
      await runGit(["--git-dir", remoteDir, "update-ref", ref, newCommit])
      return { extraBlob, newCommit, newTree }
    }

    // 1. Cached tree missing one unrelated blob + commit-only pack from smart-HTTP fetch:
    //    `index-pack --strict` succeeds on the commit-only pack, but connectivity
    //    verification MUST reject it, NOT increment packFetchesSucceeded, and fall
    //    back cleanly to native `git fetch` which restores the missing blob.
    const c2 = await makeDescendantWithExtraBlob(rev1, "commit-only-pack")
    const c2TreeRaw = (await runGit(["--git-dir", remoteDir, "cat-file", "tree", c2.newTree]))
      .stdout
    await runGit(["--git-dir", cacheB, "hash-object", "-t", "tree", "-w", "--stdin"], {
      input: c2TreeRaw,
    })
    const commitOnlyPack = (
      await runGit(["--git-dir", remoteDir, "pack-objects", "--stdout"], {
        input: `${c2.newCommit}\n`,
      })
    ).stdout
    srv.setCustomNextFetchPack(commitOnlyPack)

    const statsBeforeC2 = requireStats(storeB)
    const resC2 = await dbB.refresh()
    const statsAfterC2 = requireStats(storeB)
    expect(resC2.revision).toBe(c2.newCommit)
    expect(statsAfterC2.packFetchesSucceeded - statsBeforeC2.packFetchesSucceeded).toBe(0)
    expect(statsAfterC2.packFetchesFallback - statsBeforeC2.packFetchesFallback).toBe(1)
    expect(
      await verifyRawCommitConnectivity({
        cacheDir: cacheB,
        gitBinary: "git",
        tipOid: c2.newCommit,
        trustedStopOid: rev1,
      }),
    ).toBe(true)

    // 2. Preseeded incomplete commit (commit + tree locally present, unrelated blob missing):
    //    Must NOT be promoted via local fast-path; must fall back to native `git fetch`.
    const c3 = await makeDescendantWithExtraBlob(c2.newCommit, "preseeded-incomplete")
    const c3TreeRaw = (await runGit(["--git-dir", remoteDir, "cat-file", "tree", c3.newTree]))
      .stdout
    const c3CommitRaw = (await runGit(["--git-dir", remoteDir, "cat-file", "commit", c3.newCommit]))
      .stdout
    await runGit(["--git-dir", cacheB, "hash-object", "-t", "tree", "-w", "--stdin"], {
      input: c3TreeRaw,
    })
    await runGit(["--git-dir", cacheB, "hash-object", "-t", "commit", "-w", "--stdin"], {
      input: c3CommitRaw,
    })
    expect(
      await verifyRawCommitConnectivity({
        cacheDir: cacheB,
        gitBinary: "git",
        tipOid: c3.newCommit,
        trustedStopOid: c2.newCommit,
      }),
    ).toBe(false)
    // A local ref can convince native fetch that it already has this tip.
    // Even a successful fallback must leave the confirmed view intact when
    // it fails to repair the blob.
    const other = "refs/heads/other"
    await runGit(["--git-dir", cacheB, "update-ref", other, c3.newCommit])
    await expect(dbB.refresh()).rejects.toThrow(/connectivity/)
    expect(dbB.getRevision()?.revision).toBe(c2.newCommit)
    const confirmed = await runGit(["--git-dir", cacheB, "rev-parse", storeB.confirmedRevisionRef])
    expect(confirmed.stdout.toString().trim()).toBe(c2.newCommit)
    await runGit(["--git-dir", cacheB, "update-ref", "-d", other, c3.newCommit])
    const statsBeforeC3 = requireStats(storeB)
    const resC3 = await dbB.refresh()
    const statsAfterC3 = requireStats(storeB)
    expect(resC3.revision).toBe(c3.newCommit)
    expect(statsAfterC3.packFetchesSucceeded - statsBeforeC3.packFetchesSucceeded).toBe(0)
    expect(
      await verifyRawCommitConnectivity({
        cacheDir: cacheB,
        gitBinary: "git",
        tipOid: c3.newCommit,
        trustedStopOid: c2.newCommit,
      }),
    ).toBe(true)

    // 3. Replace ref hiding a missing blob on a preseeded commit:
    //    Point `refs/replace/<c4>` to a complete sibling commit `c4Fake` (parent c3,
    //    c3's complete tree) so non-raw `git rev-list` is fooled, while raw-history
    //    connectivity MUST still reject c4 and fall back safely to native `git fetch`.
    const c4 = await makeDescendantWithExtraBlob(c3.newCommit, "replace-ref-hide")
    const c4TreeRaw = (await runGit(["--git-dir", remoteDir, "cat-file", "tree", c4.newTree]))
      .stdout
    const c4CommitRaw = (await runGit(["--git-dir", remoteDir, "cat-file", "commit", c4.newCommit]))
      .stdout
    await runGit(["--git-dir", cacheB, "hash-object", "-t", "tree", "-w", "--stdin"], {
      input: c4TreeRaw,
    })
    await runGit(["--git-dir", cacheB, "hash-object", "-t", "commit", "-w", "--stdin"], {
      input: c4CommitRaw,
    })
    const c3TreeOid = (
      await runGit(["--git-dir", cacheB, "rev-parse", `${c3.newCommit}^{tree}`])
    ).stdout
      .toString("utf8")
      .trim()
    const c4Fake = (
      await runGit(
        ["--git-dir", cacheB, "commit-tree", c3TreeOid, "-p", c3.newCommit, "-m", "fake"],
        {
          env: {
            GIT_AUTHOR_EMAIL: "test@gitdb.local",
            GIT_AUTHOR_NAME: "GitDB Test",
            GIT_COMMITTER_EMAIL: "test@gitdb.local",
            GIT_COMMITTER_NAME: "GitDB Test",
          },
        },
      )
    ).stdout
      .toString("utf8")
      .trim()
    await runGit(["--git-dir", cacheB, "update-ref", `refs/replace/${c4.newCommit}`, c4Fake])
    // Non-raw `git rev-list` is fooled by refs/replace and exits 0, while
    // `verifyRawCommitConnectivity` inspects raw history and returns false.
    await runGit([
      "--git-dir",
      cacheB,
      "rev-list",
      "--objects",
      "--quiet",
      c4.newCommit,
      `^${c3.newCommit}`,
      "--",
    ])
    expect(
      await verifyRawCommitConnectivity({
        cacheDir: cacheB,
        gitBinary: "git",
        tipOid: c4.newCommit,
        trustedStopOid: c3.newCommit,
      }),
    ).toBe(false)
    // Remove replace ref and verify native fallback still rejects an incomplete
    // commit-only pack if the fallback fetch fails (never promotes incomplete tip).
    await runGit(["--git-dir", cacheB, "update-ref", "-d", `refs/replace/${c4.newCommit}`])
    const resC4 = await dbB.refresh()
    expect(resC4.revision).toBe(c4.newCommit)
    expect(
      await verifyRawCommitConnectivity({
        cacheDir: cacheB,
        gitBinary: "git",
        tipOid: c4.newCommit,
        trustedStopOid: c3.newCommit,
      }),
    ).toBe(true)

    // 4. Fail-closed: if a commit-only pack fails connectivity AND native fallback
    //    cannot complete (e.g. protocol.http.allow=never after pooled fetch or
    //    redirect), the incomplete tip is NEVER promoted to confirmed.
    const c5 = await makeDescendantWithExtraBlob(c4.newCommit, "never-promote-incomplete")
    const c5TreeRaw = (await runGit(["--git-dir", remoteDir, "cat-file", "tree", c5.newTree]))
      .stdout
    await runGit(["--git-dir", cacheB, "hash-object", "-t", "tree", "-w", "--stdin"], {
      input: c5TreeRaw,
    })
    const c5CommitOnlyPack = (
      await runGit(["--git-dir", remoteDir, "pack-objects", "--stdout"], {
        input: `${c5.newCommit}\n`,
      })
    ).stdout
    srv.setCustomNextFetchPack(c5CommitOnlyPack)
    srv.setRedirectTo(`${srv.baseUrl}/redirect-target`)
    const statsBeforeC5 = requireStats(storeB)
    await expect(dbB.refresh()).rejects.toThrow()
    const statsAfterC5 = requireStats(storeB)
    expect(statsAfterC5.packFetchesSucceeded - statsBeforeC5.packFetchesSucceeded).toBe(0)
    expect(dbB.getRevision()?.revision).toBe(c4.newCommit)
    srv.setRedirectTo(null)
  })

  it("rejects high-bit bytes that would decode to an ASCII flush", () => {
    const ref = encodePktLine(`${"a".repeat(40)} refs/gitdb-test/grammar\n`)
    expect(parsePktLines(Buffer.concat([ref, Buffer.alloc(4, 0xb0)]))).toBeNull()
  })

  it("enforces strict pkt-line and response grammar in capabilities, ls-refs, and fetch", async () => {
    const oidA = "a".repeat(40)
    const oidB = "b".repeat(40)
    const ref = "refs/gitdb-test/grammar"
    const mustParsePkts = (buf: Buffer) => {
      const parsed = parsePktLines(buf)
      if (parsed === null) throw new Error("expected valid pkt-line framing in test input")
      return parsed
    }

    // 1. Capabilities grammar: valid GitHub/stock Git response vs malformed/ERR/trailing.
    const validCaps = mustParsePkts(
      Buffer.concat([
        encodePktLine("# service=git-upload-pack\n"),
        PKT_FLUSH,
        encodePktLine("version 2\n"),
        encodePktLine("agent=git/github-g12345678\n"),
        encodePktLine("ls-refs=unborn\n"),
        encodePktLine("fetch=shallow wait-for-done filter\n"),
        encodePktLine("server-option\n"),
        encodePktLine("object-format=sha1\n"),
        PKT_FLUSH,
      ]),
    )
    expect(parseCapabilities(validCaps)).toEqual({ objectFormat: "sha1", supportsFetch: true })

    // Missing smart-HTTP header or embedded newline or ERR or trailing pkt must be rejected.
    expect(
      parseCapabilities(
        mustParsePkts(
          Buffer.concat([encodePktLine("version 2\n"), encodePktLine("ls-refs\n"), PKT_FLUSH]),
        ),
      ),
    ).toBeNull()
    expect(
      parseCapabilities(
        mustParsePkts(
          Buffer.concat([
            encodePktLine("# service=git-upload-pack\n"),
            PKT_FLUSH,
            encodePktLine("version 2\n"),
            encodePktLine("ls-refs\nfetch\n"),
            PKT_FLUSH,
          ]),
        ),
      ),
    ).toBeNull()
    expect(
      parseCapabilities(
        mustParsePkts(
          Buffer.concat([
            encodePktLine("# service=git-upload-pack\n"),
            PKT_FLUSH,
            encodePktLine("version 2\n"),
            encodePktLine("ERR forbidden\n"),
            PKT_FLUSH,
          ]),
        ),
      ),
    ).toBeNull()

    // 2. ls-refs grammar: Astra's exact embedded-newline multi-ref packet + malformed attrs + ERR + trailing.
    const embeddedTwoRefs = mustParsePkts(
      Buffer.concat([encodePktLine(`${oidA} ${ref} bad\n${oidB} ${ref}\n`), PKT_FLUSH]),
    )
    expect(parseLsRefsExact(embeddedTwoRefs, ref, 40)).toBeNull()

    const malformedAttr = mustParsePkts(
      Buffer.concat([encodePktLine(`${oidA} ${ref} bad\n`), PKT_FLUSH]),
    )
    expect(parseLsRefsExact(malformedAttr, ref, 40)).toBeNull()

    const errPacket = mustParsePkts(
      Buffer.concat([encodePktLine("ERR repository unavailable\n"), PKT_FLUSH]),
    )
    expect(parseLsRefsExact(errPacket, ref, 40)).toBeNull()

    const trailingAfterFlush = mustParsePkts(
      Buffer.concat([
        encodePktLine(`${oidA} ${ref}\n`),
        PKT_FLUSH,
        encodePktLine(`${oidB} ${ref}\n`),
      ]),
    )
    expect(parseLsRefsExact(trailingAfterFlush, ref, 40)).toBeNull()

    const symrefOnExactRef = mustParsePkts(
      Buffer.concat([encodePktLine(`${oidA} ${ref} symref-target:refs/heads/main\n`), PKT_FLUSH]),
    )
    expect(parseLsRefsExact(symrefOnExactRef, ref, 40)).toBeNull()

    const validLsRefs = mustParsePkts(
      Buffer.concat([
        encodePktLine(`${oidB} refs/heads/other peeled:${oidA}\n`),
        encodePktLine(`${oidA} ${ref}\n`),
        PKT_FLUSH,
      ]),
    )
    expect(parseLsRefsExact(validLsRefs, ref, 40)).toEqual({ found: true, oid: oidA })

    // 3. fetch grammar: valid acknowledgments + packfile vs unexpected sections, ERR, malformed ACK, trailing.
    const fakeValidPack = Buffer.concat([Buffer.from("PACK"), Buffer.alloc(32)])
    const validFetchWithAcks = mustParsePkts(
      Buffer.concat([
        encodePktLine("acknowledgments\n"),
        encodePktLine(`ACK ${oidA} common\n`),
        encodePktLine("ready\n"),
        PKT_DELIM,
        encodePktLine("packfile\n"),
        encodePktLine(Buffer.concat([Buffer.from([1]), fakeValidPack])),
        PKT_FLUSH,
      ]),
    )
    expect(parseFetchPack(validFetchWithAcks, 1024, 40)).toEqual(fakeValidPack)

    const unexpectedSection = mustParsePkts(
      Buffer.concat([
        encodePktLine("wanted-refs\n"),
        encodePktLine(`${oidA} ${ref}\n`),
        PKT_DELIM,
        encodePktLine("packfile\n"),
        encodePktLine(Buffer.concat([Buffer.from([1]), fakeValidPack])),
        PKT_FLUSH,
      ]),
    )
    expect(parseFetchPack(unexpectedSection, 1024, 40)).toBeNull()

    const errBeforePackfile = mustParsePkts(
      Buffer.concat([
        encodePktLine("ERR pack generation failed\n"),
        encodePktLine("packfile\n"),
        encodePktLine(Buffer.concat([Buffer.from([1]), fakeValidPack])),
        PKT_FLUSH,
      ]),
    )
    expect(parseFetchPack(errBeforePackfile, 1024, 40)).toBeNull()

    const malformedAck = mustParsePkts(
      Buffer.concat([
        encodePktLine("acknowledgments\n"),
        encodePktLine("ACK not-an-oid\n"),
        PKT_DELIM,
        encodePktLine("packfile\n"),
        encodePktLine(Buffer.concat([Buffer.from([1]), fakeValidPack])),
        PKT_FLUSH,
      ]),
    )
    expect(parseFetchPack(malformedAck, 1024, 40)).toBeNull()

    // 4. End-to-end HTTP fallback when server injects Astra's exact malformed ls-refs packet.
    const dir = await makeTempDir("gitdb-grammar-e2e-")
    const remoteDir = join(dir, "remote.git")
    await runGit(["init", "--bare", "--quiet", remoteDir])
    const srv = await startRealGitSmartHttpServer({ remoteDir })
    const storeA = new NativeGitPlaintextStore({
      cacheDir: join(dir, "cache-a"),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    const storeB = new NativeGitPlaintextStore({
      cacheDir: join(dir, "cache-b"),
      githubTransport: makeBoundTransportConfig(srv.remoteUrl),
      identity: IDENTITY,
      publication: "remoteAuthoritative",
      ref,
      remote: srv.remoteUrl,
    })
    closeables.push(() => {
      storeA.close()
      storeB.close()
    })
    const dbA = await GitDb.open({ initialize: "ifMissing", store: storeA })
    await dbA.execute("CREATE TABLE t (id INT)")
    await dbA.execute("INSERT INTO t VALUES (1)")
    const dbB = await GitDb.open({ store: storeB })

    srv.setCustomNextLsRefsBody(
      Buffer.concat([encodePktLine(`${oidA} ${ref} bad\n${oidB} ${ref}\n`), PKT_FLUSH]),
    )
    const beforeMalformed = requireStats(storeB)
    await dbB.refresh()
    const afterMalformed = requireStats(storeB)
    expect(afterMalformed.lsRefsHits - beforeMalformed.lsRefsHits).toBe(0)
    expect(afterMalformed.lsRefsFallbacks - beforeMalformed.lsRefsFallbacks).toBe(1)
    expect(await dbB.query("SELECT id FROM t")).toEqual([{ id: 1 }])
  })
})
