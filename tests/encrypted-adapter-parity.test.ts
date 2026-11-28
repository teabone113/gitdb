import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import {
  EXPECTED_FINAL,
  logicalState,
  runBackendSwitch,
} from "../examples/backend-switching/round-trip.mjs"
import { createWebAesGcmCipher, GitHubFetchEncryptedStore } from "../src/browser.js"
import type { GitHubConfig } from "../src/github/types.js"
import {
  createAesGcmCipher,
  defineTable,
  GitDb,
  type GitDbStore,
  GitHubEncryptedStore,
} from "../src/index.js"
import { type BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { bareRemoteFetch } from "./support/bare-remote-fetch.js"
import { PublicationModeLab } from "./support/publication-modes.js"

/**
 * Application-level coverage of the encrypted GitHub adapters (#20): the
 * Octokit REST `GitHubEncryptedStore` and the browser `GitHubFetchEncryptedStore`
 * run the same table/SQL scenario as the plaintext REST reference, on real Git
 * history in a temporary bare remote. Their results and reopened state must
 * equal the plaintext reference, the tree must hold no plaintext table names,
 * row values or SQL, and each adapter must read what the other wrote with the
 * same key. Encrypted stores have no visible snapshots and no local-first
 * mode, so they are not part of the publication-mode parity runner.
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

const TeamTable = defineTable({
  columns: { id: "STRING", name: "STRING" },
  name: "teams",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string() }),
})

const PersonTable = defineTable({
  columns: { id: "STRING", name: "STRING", team_id: "STRING" },
  name: "people",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string(), team_id: z.string() }),
})

const KEY = Buffer.alloc(32, 41).toString("base64url")
/** Plaintext that must never appear in an encrypted tree. */
const SECRETS = ["teams", "people", "Storage", "Oskar", "INSERT", "UPDATE"]

type Adapter = "rest" | "restEncrypted" | "browserEncrypted"

describe("encrypted GitHub adapters on real Git history", { timeout: 180_000 }, () => {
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

  async function storeFor(adapter: Adapter, remote: BareGitHubRemote): Promise<GitDbStore> {
    if (adapter === "rest") return lab.restStore(remote)
    if (adapter === "restEncrypted") {
      github.remote = remote
      return new GitHubEncryptedStore(config(remote), createAesGcmCipher(KEY))
    }
    return new GitHubFetchEncryptedStore(config(remote), await createWebAesGcmCipher(KEY), {
      fetch: bareRemoteFetch(remote),
    })
  }

  /** Runs the backend-switching scenario with one adapter serving every phase. */
  async function run(adapter: Adapter, remote: BareGitHubRemote) {
    // The scenario opens stores synchronously; encrypted browser ciphers are async to create.
    const cipher = await createWebAesGcmCipher(KEY)
    const open = () =>
      adapter === "browserEncrypted"
        ? new GitHubFetchEncryptedStore(config(remote), cipher, { fetch: bareRemoteFetch(remote) })
        : adapter === "restEncrypted"
          ? (() => {
              github.remote = remote
              return new GitHubEncryptedStore(config(remote), createAesGcmCipher(KEY))
            })()
          : lab.restStore(remote)
    return await runBackendSwitch({ gitdb: { defineTable, GitDb }, openStore: open })
  }

  it.each([
    "restEncrypted",
    "browserEncrypted",
  ] as const)("runs the backend-switching scenario on %s like the plaintext reference", async (adapter) => {
    // Given: the plaintext REST reference and the encrypted adapter on their own remotes.
    const referenceRemote = await lab.remote()
    const reference = await run("rest", referenceRemote)
    const remote = await lab.remote()

    // When: the same CRUD, upsert, filter, join, transaction and rollback scenario runs.
    const result = await run(adapter, remote)

    // Then: operation results and the reopened state equal the plaintext reference.
    expect(result.finalState).toEqual(EXPECTED_FINAL)
    expect(result).toEqual(reference)
    // Then: the tree holds only ciphertext under the database prefix.
    const paths = (await remote.paths()).filter((path) => path.startsWith("gitdb/v1/"))
    expect(paths.length).toBeGreaterThan(1)
    expect(paths.every((path) => path.endsWith(".enc"))).toBe(true)
    for (const path of paths) {
      const content = (await remote.fileAt(path)) ?? ""
      for (const secret of SECRETS) expect(content, `${path} ${secret}`).not.toContain(secret)
    }
  })

  it("lets each encrypted adapter read and extend what the other wrote with the same key", async () => {
    // Given: a database written by the Node encrypted REST adapter.
    const remote = await lab.remote()
    const writer = await GitDb.open({
      store: await storeFor("restEncrypted", remote),
      syncSchema: true,
      tables: [TeamTable, PersonTable],
    })
    await writer.table(TeamTable).insertMany([
      { id: "t1", name: "Storage" },
      { id: "t2", name: "Runtime" },
    ])
    await writer.table(PersonTable).insert({ id: "p1", name: "Lin", team_id: "t1" })

    // When: the browser encrypted adapter reopens it and writes, then the Node adapter reopens.
    const browser = await GitDb.open({ store: await storeFor("browserEncrypted", remote) })
    await browser.table(PersonTable).insert({ id: "p2", name: "Mara", team_id: "t2" })
    await browser.transaction(async (tx) => {
      await tx.execute("UPDATE teams SET name = 'Platform' WHERE id = 't2'")
    })
    const node = await GitDb.open({ store: await storeFor("restEncrypted", remote) })

    // Then: both see the complete state, and a wrong key cannot read it.
    const expected = {
      people: [
        { id: "p1", name: "Lin", team_id: "t1" },
        { id: "p2", name: "Mara", team_id: "t2" },
      ],
      teams: [
        { id: "t1", name: "Storage" },
        { id: "t2", name: "Platform" },
      ],
    }
    for (const db of [browser, node]) {
      expect({
        people: [...(await db.table(PersonTable).select())].sort(byId),
        teams: [...(await db.table(TeamTable).select())].sort(byId),
      }).toEqual(expected)
    }
    expect(await logicalState(node, TeamTable, PersonTable)).toEqual(
      await logicalState(browser, TeamTable, PersonTable),
    )
    github.remote = remote
    const wrongKey = new GitHubEncryptedStore(
      config(remote),
      createAesGcmCipher(Buffer.alloc(32, 7).toString("base64url")),
    )
    await expect(GitDb.open({ store: wrongKey })).rejects.toThrow()
  })
})

function config(remote: BareGitHubRemote): GitHubConfig {
  return {
    branch: remote.branch,
    owner: remote.owner,
    prefix: "gitdb/v1",
    repo: remote.repo,
    token: "redacted-token",
  }
}

function byId(a: { readonly id: string }, b: { readonly id: string }): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}
