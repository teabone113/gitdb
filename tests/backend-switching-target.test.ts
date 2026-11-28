import { describe, expect, it, vi } from "vitest"
import {
  nativeRemoteFor,
  refuseUnintendedTarget,
  resolveExampleConfig,
} from "../examples/backend-switching/target.mjs"

const BASE_ENV = {
  GITDB_EXAMPLE_BRANCH: "gitdb-example/backend-switching-1",
  GITDB_GITHUB_OWNER: "teabone113",
  GITDB_GITHUB_REPO: "gitdb_store",
  GITDB_GITHUB_TOKEN: "test-token",
}

function githubApi(fullName = "teabone113/gitdb_store") {
  return vi.fn(async (url: string) =>
    url.endsWith("/repos/teabone113/gitdb_store")
      ? Response.json({ default_branch: "main", full_name: fullName })
      : new Response(null, { status: 404 }),
  )
}

describe("backend-switching example target", () => {
  it("derives the default HTTPS remote from the REST owner and repo", async () => {
    // Given: no native remote override.
    const config = resolveExampleConfig(BASE_ENV)

    // Then: native Git targets the same repository over HTTPS.
    expect(config.nativeRemote).toBe("https://github.com/teabone113/gitdb_store.git")

    // And: the read-only checks pass for a new, non-default branch.
    const fetchImpl = githubApi()
    await expect(refuseUnintendedTarget(config, fetchImpl)).resolves.toBeUndefined()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it.each([
    "https://github.com/teabone113/gitdb_store.git",
    "https://github.com/teabone113/gitdb_store",
    "https://github.com/TeaBone113/GitDB_Store.git",
    "git@github.com:teabone113/gitdb_store.git",
    "ssh://git@github.com/teabone113/gitdb_store.git",
  ])("accepts the same-repository override %s", (override) => {
    expect(nativeRemoteFor({ owner: "teabone113", override, repo: "gitdb_store" })).toBe(override)
  })

  it.each([
    ["another repository", "https://github.com/teabone113/gitdb.git"],
    ["another owner", "git@github.com:someone-else/gitdb_store.git"],
    ["another host", "https://gitlab.com/teabone113/gitdb_store.git"],
    ["a look-alike host", "https://github.com.example.org/teabone113/gitdb_store.git"],
    ["a local path", "/tmp/gitdb_store.git"],
    ["a file URL", "file:///tmp/teabone113/gitdb_store.git"],
    ["an HTTP URL", "http://github.com/teabone113/gitdb_store.git"],
    ["an embedded token", "https://x-access-token:secret@github.com/teabone113/gitdb_store.git"],
    ["an embedded user", "https://teabone113@github.com/teabone113/gitdb_store.git"],
    ["a custom port", "ssh://git@github.com:2222/teabone113/gitdb_store.git"],
    ["a query string", "https://github.com/teabone113/gitdb_store.git?ref=x"],
    ["a nested path", "https://github.com/teabone113/gitdb_store/extra.git"],
  ])("rejects %s before any network request", async (_label, override) => {
    // Given: a native remote override that does not name the REST repository safely.
    const fetchImpl = githubApi()

    // Then: configuration fails before the example contacts GitHub or writes.
    expect(() => resolveExampleConfig({ ...BASE_ENV, GITDB_NATIVE_REMOTE: override })).toThrow(
      /GITDB_NATIVE_REMOTE/,
    )
    const config = { ...resolveExampleConfig(BASE_ENV), nativeRemote: override }
    await expect(refuseUnintendedTarget(config, fetchImpl)).rejects.toThrow()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("rejects a repository that resolves to another name", async () => {
    // Given: GitHub redirects the configured repository to a renamed one.
    const fetchImpl = githubApi("teabone113/renamed_store")

    // Then: the example stops after the read-only repository lookup.
    await expect(refuseUnintendedTarget(resolveExampleConfig(BASE_ENV), fetchImpl)).rejects.toThrow(
      /resolves to teabone113\/renamed_store/,
    )
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("rejects owner and repo values that cannot form a GitHub remote", () => {
    expect(() => resolveExampleConfig({ ...BASE_ENV, GITDB_GITHUB_OWNER: "a/b" })).toThrow(
      /GITDB_GITHUB_OWNER/,
    )
    expect(() => resolveExampleConfig({ ...BASE_ENV, GITDB_GITHUB_REPO: ".." })).toThrow(
      /GITDB_GITHUB_REPO/,
    )
  })
})
