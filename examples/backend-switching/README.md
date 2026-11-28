# Backend switching on one database ref

This example opens one plaintext GitDB database with two stores in turn. The
schema, the table API and `GitDb.open` stay the same. Only the `store` option
changes:

- `GitHubPlaintextStore`: the GitHub REST adapter.
- `NativeGitPlaintextStore`: the Node-only adapter that uses local `git fetch`
  and `git push`.

[`round-trip.mjs`](round-trip.mjs) writes with REST, reopens and writes with
native Git, then reopens and writes with REST again. After each switch it checks
rows, filtered queries, joins, transaction results and rollback. At the end it
reopens through both stores and checks that they return the same complete state.
The test suite runs this scenario against temporary local bare remotes.

## Single-writer limit

GitDB supports **one active writer per database ref**. Switch backends
sequentially: finish writing with one store, then open the next. Do not keep a
REST writer and a native writer open on the same ref at the same time. A native
publication that loses a race is rejected with `NativeGitRefConflictError` and
is not merged. Reopen the database to continue from the new state.

## Run it

The example writes synthetic rows to a branch that does not exist yet. It
refuses the repository's default branch and any existing branch.

```bash
GITDB_GITHUB_OWNER=your-user \
GITDB_GITHUB_REPO=your-test-db \
GITDB_GITHUB_TOKEN=... \
GITDB_EXAMPLE_BRANCH=gitdb-example/backend-switching-$(date +%s) \
corepack pnpm example:backend-switching
```

- `GITDB_GITHUB_TOKEN` authenticates the REST store.
- Native Git pushes to `https://github.com/<owner>/<repo>.git`, built from
  the same owner and repo as the REST store. It authenticates through your Git
  credential helper.
- To use SSH instead, set `GITDB_NATIVE_REMOTE` to
  `git@github.com:<owner>/<repo>.git` or `ssh://git@github.com/<owner>/<repo>.git`.
  The example rejects any override that names another host or repository, or
  that embeds credentials, before it makes a network request.
- `GITDB_GITHUB_PREFIX` defaults to `gitdb/v1`.

The example leaves the branch in place so you can inspect the commits. Delete it
when you are done.
