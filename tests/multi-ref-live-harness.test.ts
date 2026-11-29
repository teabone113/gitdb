import { execFile } from "node:child_process"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { GitDbGroupTransportUnsupportedError, NativeGitPlaintextStore } from "../src/index.js"
import { NativeGitGroupPublisher } from "../src/native-git/native-git-group-publication.js"
import { hermeticGitEnvironment } from "./native-git-fixtures.js"

const run = promisify(execFile)

type Gate = {
  readonly certified: boolean
  readonly networkOperations: number
  readonly pushes: number
  readonly requirement?: string
}
type FinalCheck = {
  readonly changedOutside: number
  readonly healthy: boolean
  readonly unexpectedRefs: number
}
type LiveContext = {
  readonly gate: Gate
  readonly preflight: { readonly namespaceEmpty: boolean; readonly outsideRefs: number }
  readonly remote: string
  readonly finalCheck: () => Promise<FinalCheck>
}
type ParsedTarget = {
  readonly live: boolean
  readonly maxLiveRefs: number
  readonly preflightOnly: boolean
  readonly runId: string | null
  readonly target: string
}
type LiveTargetModule = {
  readonly GITHUB_GROUP_OPT_IN: Record<string, unknown>
  readonly LiveGateRefused: new (gate: Gate) => Error & { readonly gate: Gate }
  readonly assertInNamespace: (ref: string, namespace: string) => string
  readonly assertRefBudget: (planned: number, max: number) => void
  readonly liveNamespace: (runId: string, bench: string) => { bench: string; run: string }
  readonly liveOptIn: (target: string) => {
    readonly storeOptions: Record<string, unknown>
    readonly publisherOptions: unknown
    readonly transactAcrossOptions: unknown
  }
  readonly parseTargetArgs: (
    option: (name: string, fallback: string | null) => string | null,
    flag: (name: string) => boolean,
  ) => ParsedTarget
  readonly prepareLiveTarget: (input: Record<string, unknown>) => Promise<LiveContext>
}

const live = (await import(
  new URL("../scripts/multi-ref/live-target.mjs", import.meta.url).href
)) as LiveTargetModule

function parse(argv: readonly string[]): ParsedTarget {
  const option = (name: string, fallback: string | null) => {
    const index = argv.indexOf(name)
    return index === -1 ? fallback : (argv[index + 1] ?? null)
  }
  return live.parseTargetArgs(option, (name) => argv.includes(name))
}

const cleanup: string[] = []
let realGit = ""

async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "gitdb-live-harness-"))
  cleanup.push(dir)
  return dir
}

async function git(args: readonly string[]): Promise<string> {
  return (await run(realGit, [...args])).stdout.trim()
}

async function wrapperIn(dir: string): Promise<{ wrapper: string; logFile: string }> {
  const logFile = join(dir, "git.log")
  const wrapper = join(dir, "git-wrapper.sh")
  await writeFile(logFile, "")
  await writeFile(
    wrapper,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${logFile}'\nexec '${realGit}' "$@"\n`,
  )
  await chmod(wrapper, 0o755)
  return { logFile, wrapper }
}

/** A reftable bare remote with a default branch and one unrelated ref. */
async function rehearsalRemote(dir: string): Promise<{ remoteDir: string; head: string }> {
  const remoteDir = join(dir, "remote.git")
  await git([
    "init",
    "--bare",
    "--quiet",
    "--initial-branch=main",
    "--ref-format=reftable",
    remoteDir,
  ])
  const work = join(dir, "work")
  await git(["init", "--quiet", "--initial-branch=main", work])
  await writeFile(join(work, "README.md"), "# t\n")
  await git(["-C", work, "add", "."])
  await git(["-C", work, "commit", "--quiet", "-m", "initial"])
  await git(["-C", work, "push", "--quiet", remoteDir, "main"])
  const head = await git(["--git-dir", remoteDir, "rev-parse", "refs/heads/main"])
  await git(["--git-dir", remoteDir, "update-ref", "refs/other/keep", head])
  return { head, remoteDir }
}

const lib = {
  GitDbGroupTransportUnsupportedError,
  NativeGitGroupPublisher,
  NativeGitPlaintextStore,
}

async function prepare(
  dir: string,
  extra: Record<string, unknown>,
): Promise<{ context: LiveContext; plannedRefs: string[] }> {
  const { logFile, wrapper } = await wrapperIn(dir)
  const ns = live.liveNamespace("t1", "publication")
  const plannedRefs = [`${ns.bench}g0`, `${ns.bench}g1`]
  const context = await live.prepareLiveTarget({
    bench: "publication",
    lib,
    logFile,
    maxLiveRefs: 10,
    plannedRefs,
    realGit,
    runId: "t1",
    scratch: dir,
    target: "rehearsal",
    wrapper,
    ...extra,
  })
  return { context, plannedRefs }
}

describe("live benchmark target guards (Phase 4 GitHub atomic follow-up)", () => {
  beforeAll(async () => {
    hermeticGitEnvironment()
    realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim()
  })

  afterEach(async () => {
    for (const dir of cleanup.splice(0)) await rm(dir, { force: true, recursive: true })
  })

  it("keeps the hermetic default and requires explicit live arguments", () => {
    expect(parse([])).toMatchObject({ live: false, runId: null, target: "local" })
    expect(() => parse(["--target", "gitlab"])).toThrow(/--target must be one of/)
    expect(() => parse(["--target", "github", "--max-live-refs", "5"])).toThrow(/--run-id/)
    expect(() => parse(["--target", "github", "--run-id", "r1"])).toThrow(/--max-live-refs/)
    expect(() => parse(["--target", "github", "--run-id", "../x", "--max-live-refs", "5"])).toThrow(
      /invalid run id/,
    )
    expect(() => parse(["--preflight-only"])).toThrow(/--preflight-only/)
    for (const max of ["0", "12.5", "12extra", "9007199254740992"]) {
      expect(() => parse(["--target", "github", "--run-id", "r1", "--max-live-refs", max])).toThrow(
        /positive integer/,
      )
    }
    expect(parse(["--target", "github", "--run-id", "r1", "--max-live-refs", "20"])).toMatchObject({
      live: true,
      maxLiveRefs: 20,
      runId: "r1",
      target: "github",
    })
  })

  it("confines refs to a per-run namespace and a ref budget", () => {
    const ns = live.liveNamespace("r1", "factory")
    expect(ns).toEqual({
      bench: "refs/gitdb-bench-live/r1/factory/",
      run: "refs/gitdb-bench-live/r1/",
    })
    expect(live.assertInNamespace(`${ns.bench}w1/tasks/t0`, ns.bench)).toBe(
      `${ns.bench}w1/tasks/t0`,
    )
    for (const ref of ["refs/heads/main", `${ns.bench}../../x`, "refs/gitdb-bench-live/r2/x"]) {
      expect(() => live.assertInNamespace(ref, ns.bench)).toThrow(/outside the run namespace/)
    }
    expect(() => live.assertRefBudget(21, 20)).toThrow(/above --max-live-refs 20/)
    expect(() => live.assertRefBudget(20, 20)).not.toThrow()
  })

  it("leaves every GitHub opt-in slot unwired and never applies it off GitHub", () => {
    expect(Object.values(live.GITHUB_GROUP_OPT_IN).every((value) => value === null)).toBe(true)
    for (const target of ["local", "rehearsal", "github"]) {
      expect(live.liveOptIn(target)).toMatchObject({
        publisherOptions: undefined,
        storeOptions: {},
        transactAcrossOptions: undefined,
      })
    }
  })

  it("stops GitHub at the publisher's own gate: zero network, no credential", async () => {
    const dir = await scratchDir()
    const { logFile, wrapper } = await wrapperIn(dir)
    const saved = {
      owner: process.env["GITDB_BASELINE_OWNER"],
      repo: process.env["GITDB_BASELINE_REPO"],
      token: process.env["GITDB_GITHUB_TOKEN"],
    }
    process.env["GITDB_BASELINE_OWNER"] = "teabone113"
    process.env["GITDB_BASELINE_REPO"] = "gitdb_store"
    delete process.env["GITDB_GITHUB_TOKEN"]
    try {
      const ns = live.liveNamespace("t1", "publication")
      const failure = await live
        .prepareLiveTarget({
          bench: "publication",
          lib,
          logFile,
          maxLiveRefs: 10,
          plannedRefs: [`${ns.bench}g0`, `${ns.bench}g1`],
          realGit,
          runId: "t1",
          scratch: dir,
          target: "github",
          wrapper,
        })
        .catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(live.LiveGateRefused)
      expect((failure as { gate: Gate }).gate).toMatchObject({
        certified: false,
        networkOperations: 0,
        pushes: 0,
        requirement: "provider",
      })
      expect(process.env["GITDB_GITHUB_TOKEN"]).toBeUndefined()
      const lines = (await readFile(logFile, "utf8")).split("\n").filter(Boolean)
      expect(lines.some((line) => /(^| )(fetch|push|ls-remote)( |$)/.test(line))).toBe(false)
    } finally {
      for (const [key, value] of [
        ["GITDB_BASELINE_OWNER", saved.owner],
        ["GITDB_BASELINE_REPO", saved.repo],
        ["GITDB_GITHUB_TOKEN", saved.token],
      ] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  it("refuses another repository before the gate", async () => {
    const dir = await scratchDir()
    const { logFile, wrapper } = await wrapperIn(dir)
    const saved = process.env["GITDB_BASELINE_OWNER"]
    process.env["GITDB_BASELINE_OWNER"] = "someone-else"
    try {
      await expect(
        live.prepareLiveTarget({
          bench: "publication",
          lib,
          logFile,
          maxLiveRefs: 10,
          plannedRefs: ["refs/gitdb-bench-live/t1/publication/g0"],
          realGit,
          runId: "t1",
          scratch: dir,
          target: "github",
          wrapper,
        }),
      ).rejects.toThrow(/only the private teabone113\/gitdb_store/)
    } finally {
      if (saved === undefined) delete process.env["GITDB_BASELINE_OWNER"]
      else process.env["GITDB_BASELINE_OWNER"] = saved
    }
  })

  it("requires a fresh, empty run namespace", async () => {
    const dir = await scratchDir()
    const { head, remoteDir } = await rehearsalRemote(dir)
    await git(["--git-dir", remoteDir, "update-ref", "refs/gitdb-bench-live/t1/factory/x", head])
    await expect(prepare(dir, { rehearsalRemoteDir: remoteDir })).rejects.toThrow(
      /populated or unreadable namespace refs\/gitdb-bench-live\/t1\//,
    )
  })

  it("certifies the rehearsal remote and detects outside or unplanned ref changes", async () => {
    const dir = await scratchDir()
    const { head, remoteDir } = await rehearsalRemote(dir)
    const { context, plannedRefs } = await prepare(dir, { rehearsalRemoteDir: remoteDir })
    expect(context.gate).toMatchObject({ certified: true, networkOperations: 0, pushes: 0 })
    expect(context.preflight).toMatchObject({ namespaceEmpty: true, outsideRefs: 2 })
    expect(await context.finalCheck()).toMatchObject({ healthy: false, missingRefs: 2 })
    for (const ref of plannedRefs) await git(["--git-dir", remoteDir, "update-ref", ref, head])
    expect(await context.finalCheck()).toMatchObject({
      changedOutside: 0,
      healthy: true,
      missingRefs: 0,
      unexpectedRefs: 0,
    })
    await git([
      "--git-dir",
      remoteDir,
      "update-ref",
      "refs/gitdb-bench-live/t1/publication/zz",
      head,
    ])
    await git(["--git-dir", remoteDir, "update-ref", "-d", "refs/other/keep"])
    expect(await context.finalCheck()).toMatchObject({
      changedOutside: 1,
      healthy: false,
      unexpectedRefs: 1,
    })
  })
})
