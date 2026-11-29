# Atomic custom-ref groups on GitHub (Phase 4 follow-up)

Cross-database transactions (`transactAcross`, #31), their durable recovery
(#32) and lifecycle operations (`deleteDatabase`, `moveDatabase`, archive
and restore, #39) can be published to GitHub, **only** under an explicit,
controlled configuration. Everything else about GitHub stays refused, and the
default is unchanged: without the opt-in, every GitHub group is refused
before its callback runs with `GitDbGroupTransportUnsupportedError`
(`requirement: "provider"`).

The [live probe](GITHUB-ATOMIC.md) recorded 67 fenced scenarios that reached
GitHub, including nine with two competing pushes. In those scenarios, for custom
refs under a dedicated non-branch prefix, every outcome was "nothing
applied" or "one group applied whole", including injected advance, delete
and create races, competing groups, D/F collisions and policy refusals
(GH001, GH005). In all 45 refused runs GitHub reported the refs other than
the refused one as updated, created or deleted, with exit 1, although none
landed. The unfenced Git client skipped exact leases of refs already at
their new value or already absent. That evidence is a sample (3 repetitions
per scenario, one repository, HTTPS only), not a proof; the assumptions below
are what GitDB relies on beyond it.

## Opt-in

```ts
const store = new NativeGitPlaintextStore({
  cacheDir,
  publication: "remoteAuthoritative",
  remote: "https://github.com/acme/app-data.git",
  ref: "refs/gitdb-app/runs/42",
  githubAtomicRefPrefix: "refs/gitdb-app/",
})
// ...the same prefix on every store of the group...
await transactAcross({ a, b }, async (tx) => { /* ... */ })
await resolveGroupPublication({
  cacheDir,
  remote: "https://github.com/acme/app-data.git",
  githubAtomicRefPrefix: "refs/gitdb-app/",
  transactionId,
})
```

`githubAtomicRefPrefix` (optional string, per native store):

- A caller-owned namespace rooted in `refs/gitdb-<slug>/`, optionally scoped
  deeper (`refs/gitdb-app/tenant-7/`), lowercase ASCII, ending in `/`, under
  which a valid database ref exists (`validateGitHubAtomicRefPrefix`).
  `refs/gitdb/` (GitDB's bookkeeping), branches, tags, `refs/pull/` and every
  other reserved or provider-managed namespace are outside it by
  construction. `ConfigError` otherwise.
- The store's own `ref` must be strictly under it and at most 255 UTF-8
  bytes (`ConfigError` at construction). A move destination inherits it and
  is checked the same way when the move is requested.
- Local transports ignore it: local reftable groups behave exactly as before.

## Admission and the final push

Checked at admission (before the callback), again under the publication
guards right before recording (move destinations included), and again for
every recovery observation and retry. Refusals are
`GitDbGroupTransportUnsupportedError` with these requirements:

| Requirement | Refused |
| --- | --- |
| `provider` | No participant store opted in (the default). Also every non-GitHub hosted endpoint, unchanged |
| `githubRefPrefix` | Participants (including move destinations) do not all have exactly the same prefix, or some have none |
| `githubEndpoint` | The resolved endpoint is not exactly `https://github.com/<owner>/<repo>[.git]` (SSH, scp-like, `http://`, credentials or any user part, port, query, trailing slash, extra path, percent-encoding); the remote is a remote name or an `insteadOf`/`pushInsteadOf` rewrite instead of the URL itself; the canonical URL is rewritten by the cache's configuration; `http.sslVerify=false` for it or `GIT_SSL_NO_VERIFY` set |
| `githubRefScope` | A participant ref outside the prefix (full, case-exact prefix match plus at least one component), longer than 255 UTF-8 bytes, equal to another ignoring case, or nested with another (`X` and `X/y`, also a move from `X` to `X/y`) |
| `refCollision` | A ref the group creates (a move destination) is a directory of, or lies under, a ref the server advertises outside the group. Checked with one `ls-remote` right before recording, only when the group creates refs |

The default refusal message still names #27 probes 11 and 12 and now names
the opt-in.

## Push, verification and outcomes

Every GitHub group push is the one existing atomic push with an exact lease
per ref (create-only for a destination, the exact source revision for a
deletion), sent to the canonical credential-free endpoint with
`http.followRedirects=false`, **behind GitDB's push fence** (the #39 pre-push
hook, now used for every GitHub group, not only lifecycle groups). The fence
must demonstrably run before anything is recorded.

| Report | Outcome |
| --- | --- |
| Fence refused (nothing sent: a ref already at its new value or absent, or a stale lease), or the fence did not run and the client refused every ref with a stale lease | definite **conflict** (#29 `GitDbMultiRefConflictError`, observed with one exact fetch, no redirect followed) |
| Fence passed, exit 0, exactly one expected flag per participant (`*` create, ` ` update, `-` delete), no other ref, **and** one exact batched `ls-remote` read-back shows every participant at its candidate (absent for a deletion) | **acknowledged**: promoted and settled `acknowledgement` |
| Anything else: any nonzero exit after the fence passed (a lease lost on the server, a D/F race, a policy refusal such as GH001, `Internal Server Error`), a missing, duplicated, extra or `=`/`!` flag, a read-back that failed or disagrees, a lost report | **unknown** (`GitDbGroupPublicationUncertainError`): nothing installed, the group stays recorded, pinned and blocking |

GitHub's server-side refusal and its per-ref flags are never taken as proof
that nothing changed, so `GitDbGroupPublicationRejectedError` is never
produced for GitHub. Network operations of a successful group: one push and
one `ls-remote` (plus one `ls-remote` collision listing when the group
creates refs). `ls-remote` lists the whole advertisement (Git sends no
ref-prefix for it), so its cost grows with the repository's ref count.

A ref can advance after a successful push and before read-back. That group
stays pending until recovery verifies every candidate at its ref's tip or
in its ancestry. A verified group is settled without resending it.

## Durable recovery

The attempt record stores the endpoint as `{ kind: "github", url, refPrefix }`
(canonical URL, credential-free). Records written by earlier versions keep
the local `{ path, device, inode }` shape and are read unchanged; an older
GitDB reading a GitHub record fails closed (unparseable record). A GitHub
record whose participants are outside its recorded prefix is refused as
corrupt.

`resolveGroupPublication` for a GitHub group requires `githubAtomicRefPrefix`
equal to the recorded one (otherwise `unknown`, `remoteUnavailable`, nothing
fetched) and a remote that certifies to exactly the recorded canonical
endpoint (otherwise `unknown`, `repositoryChanged`, nothing fetched). It then
uses the existing #32/#39 evidence paths unchanged: one exact batched fetch
from the canonical endpoint with no redirect followed, `remoteHistory`
commitment, `excluded` non-commitment under the guards, durable history
violations (which block retries), sticky absence evidence and joint
attribution for lifecycle groups (absence alone never settles a deletion),
restart safety. An explicit `retry: true` re-sends exactly the recorded
group, fenced and verified by read-back like the first push, and is not sent
while a ref it creates collides with an advertised ref (remove the colliding
ref, then retry). No callback or SQL is ever re-run. A store's pending view
serves a GitHub group's base only through the exact recorded endpoint and
prefix.

## Assumptions and limits

- **Controlled namespace.** The caller owns the prefix on the repository: no
  other tool writes, protects or hides refs under it. GitHub's hidden or
  provider-managed refs are unsupported (the only GitHub partial publication
  ever observed involved `refs/pull/*`); safety relies on the prefix never
  becoming hidden.
- **Routing and trust.** Git's HTTPS transport, the user's credential helper
  and TLS reach the real GitHub. GitDB refuses rewrites, redirects and
  disabled TLS verification it can see in the cache's configuration and
  environment; it does not inspect proxies, `http.extraHeader` or credential
  helpers. GitDB binds to the canonical URL, not to GitHub's repository id:
  a repository deleted and recreated, or renamed with another created under
  the old name, at the same URL is not detected (a rename's redirect is
  refused). No REST call, token extraction or network service is used.
- **Push policies.** Branch protection and rulesets inside an atomic push were
  untestable on the probe's plan (403); branches and tags are outside every
  accepted prefix. Push rulesets (path, size, extension rules) apply to
  custom refs too and were not probed; a refusal by any of them is an unknown
  outcome that recovery leaves `remoteAtExpected` until it is lifted and the
  group retried.
- **Fail closed.** Every uncertain GitHub outcome becomes a durable, blocking
  unknown, never an acknowledgement or a non-commit. A D/F collision created
  after the collision check is refused by GitHub and stays unknown.
- **Provider limits.** 255-byte refs; GitHub's large-file and other
  pre-receive policies refuse the whole push; SSH is not supported for
  groups; GitHub Enterprise hosts are not recognized.
- **Not run.** No live write was made in this implementation pass; the live
  integration benchmark and fault checks are a separate step. The capability
  matrix and Phase 4 verification evidence are maintained separately.

## Tests

`tests/github-atomic-groups.test.ts`, through the public API against real
temporary reftable bare repositories. The stores certify and record the real
GitHub URL; a per-store `gitBinary` shim (`tests/support/github-shim.ts`)
routes only that URL's `push`, `fetch` and `ls-remote` to the bare
repository and rewrites stock receive-pack's report of a refused atomic push
into GitHub's observed shape. Races and policy refusals are decided by
receive-pack itself through `pre-receive` hooks. Covered: prefix, ref and
endpoint validation; every typed admission refusal with zero network
operations; one fenced atomic push plus exact read-back; client-side stale
leases (#29 conflict); server-side races and policy refusals (unknown, then
`excluded` or an explicit retry); fabricated, extra-ref, failed-read-back and
lost reports; a re-pointed remote and a wrong prefix in recovery; delete,
archive and restore; a destination collision, a nested or out-of-scope
destination, a destination already at the moved revision (fence); a source
deleted by a race (never settled from absence); unchanged local groups with
an opted-in prefix.
