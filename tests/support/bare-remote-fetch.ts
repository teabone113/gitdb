import type { GitHubFetch } from "../../src/browser.js"
import { type BareGitHubRemote, FakeGitHubStatusError } from "../native-git-fixtures.js"

type FakeOctokit = {
  readonly git: {
    createCommit(input: { message: string; parents: string[]; tree: string }): Promise<Reply>
    createRef(input: unknown): Promise<Reply>
    createTree(input: { base_tree: string; tree: unknown[] }): Promise<Reply>
    getCommit(input: { commit_sha: string }): Promise<Reply>
    getRef(input: { ref: string }): Promise<Reply>
    updateRef(input: { ref: string; sha: string }): Promise<Reply>
  }
  readonly repos: {
    get(): Promise<Reply>
    getBranch(): Promise<Reply>
    getContent(input: { path: string; ref: string }): Promise<Reply>
  }
}

type Reply = { readonly data: unknown }

/**
 * A `fetch` for the browser `GitHubFetch*Store` adapters that answers the same
 * GitHub REST subset as `BareGitHubRemote.octokit()`, on the same temporary
 * bare repository. The browser adapters then read and write exactly the Git
 * history that the native Git and Octokit REST stores see, without a network.
 */
export function bareRemoteFetch(remote: BareGitHubRemote): GitHubFetch {
  const api = remote.octokit() as FakeOctokit
  const repoPath = `/repos/${remote.owner}/${remote.repo}`
  return async (url, init) => {
    const parsed = new URL(url)
    const path = parsed.pathname
    const method = (init?.method ?? "GET").toUpperCase()
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined
    try {
      if (!path.startsWith(repoPath)) {
        return json(404, { message: `unsupported path ${path}` })
      }
      const rest = path.slice(repoPath.length)
      const reply = await route(api, method, rest, parsed.searchParams, body)
      return reply === null ? json(404, { message: "Not Found" }) : json(200, reply.data)
    } catch (error) {
      if (error instanceof FakeGitHubStatusError) {
        return json(error.status, { message: error.message })
      }
      throw error
    }
  }
}

async function route(
  api: FakeOctokit,
  method: string,
  rest: string,
  query: URLSearchParams,
  body: Record<string, unknown> | undefined,
): Promise<Reply | null> {
  if (method === "GET" && rest === "") return await api.repos.get()
  if (method === "GET" && rest.startsWith("/contents/")) {
    return await api.repos.getContent({
      path: decodeURIComponent(rest.slice("/contents/".length)),
      ref: query.get("ref") ?? "",
    })
  }
  if (method === "GET" && rest.startsWith("/branches/")) return await api.repos.getBranch()
  if (method === "GET" && rest.startsWith("/git/ref/")) {
    return await api.git.getRef({ ref: decodeURIComponent(rest.slice("/git/ref/".length)) })
  }
  if (method === "GET" && rest.startsWith("/git/commits/")) {
    return await api.git.getCommit({
      commit_sha: decodeURIComponent(rest.slice("/git/commits/".length)),
    })
  }
  if (method === "POST" && rest === "/git/trees") {
    return await api.git.createTree(body as { base_tree: string; tree: unknown[] })
  }
  if (method === "POST" && rest === "/git/commits") {
    return await api.git.createCommit(body as { message: string; parents: string[]; tree: string })
  }
  if (method === "POST" && rest === "/git/refs") return await api.git.createRef(body)
  if (method === "PATCH" && rest.startsWith("/git/refs/")) {
    return await api.git.updateRef({
      ref: decodeURIComponent(rest.slice("/git/refs/".length)),
      sha: String(body?.["sha"]),
    })
  }
  return null
}

function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), {
    headers: { "content-type": "application/json" },
    status,
  })
}
