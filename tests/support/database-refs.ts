/**
 * The database refs shared suites run under (#27): the Phase 1-3 `branch`
 * configuration, and a nested custom ref outside `refs/heads/`. Every
 * scenario of a parameterized suite runs unchanged on both, with the same
 * fixtures and assertions; only the ref the remote fixture and the native
 * stores address differs (see `PublicationModeLab` and `BareGitHubRemote.ref`).
 */
export const DATABASE_REFS: readonly {
  readonly name: string
  readonly ref: string | undefined
}[] = [
  { name: "branch", ref: undefined },
  { name: "custom ref", ref: "refs/gitdb-data/projects/p-27" },
]
