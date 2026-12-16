# GitHub refresh and publication latency (#65)

The opt-in pooled reader cut median unchanged refresh by 70% on
macOS and 69% on Linux. Catching up after one insert took
775 ms and 520 ms respectively with plain `refresh()`.
Publishing a single write still took over two seconds on both platforms.
All three provisional live targets remain open (150 ms unchanged, 400 ms
after one mutation and 800 ms for writes).

[Issue #65](https://github.com/teabone113/gitdb/issues/65) concerns two
replicas using independent caches. The optional reader talks to GitHub's
Git upload service over smart HTTPS v2. It checks the named ref on every
validating read and can request a bounded pack. Single-ref writes still use
native Git with an exact lease and durable recovery. Applications can put
related statements in [one transaction](../API.md) to pay for one push.
Batching across callers is a separate topic in #42.

## Matched measurements

The [harness](../../scripts/bench-github-transport.mjs) compares each variant
with `2d27313d41ec94ae42576815b7a29fd185757b11` on the same platform.
macOS measured `0e0c1906343135c62c725aa8b3cb472acdc42740`.
Linux measured its parent `321216d375b050c0d46e44cce5ab8cb57712a1cf`.
The follow-up extends native fallback to more forms of custom Node TLS options.
The Linux benchmark container had none of these options set.

Each trial checks an unchanged reader, inserts one SQL row on the writer,
then immediately refreshes the reader. Plain and target-revision calls
alternate. The reader warms up before timing. Each variant uses a separate
ref. Variants run in table order, so changes in service load can affect the
comparison. All variants use native pushes. The spread across the two variants with
proactive authentication shows why the write timings need a larger sample.

- **Native** uses the candidate's defaults, including batched guard ref reads.
- **Worker** enables a persistent `git cat-file --batch` process. **Worker + auth**
  also asks native Git to use URL-scoped proactive authentication.
- **Pooled** adds `githubTransport` with pack fetching to Worker + auth.

Each cell reports **p50 / p95 in milliseconds**. The last column gives median
Git processes started by the store in the same four operations, left to right.
It excludes Git's own subprocesses. Each live variant has six writes, six
unchanged reads, three plain and three targeted advances. Local variants
have ten, ten, five and five respectively. At these sizes nearest-rank p95
is the maximum. Environment links open the aggregate JSON for the whole run.

### Live GitHub

| Environment | Variant | Write | Unchanged | Plain advance | Targeted advance | Git processes |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| [macOS](../../evidence/github-transport/0e0c190/macos-github.json) | Baseline | 2719.9 / 2914.0 | 847.2 / 896.8 | 1174.0 / 1232.2 | 1180.1 / 1587.5 | 31 / 7 / 16 / 16 |
| [macOS](../../evidence/github-transport/0e0c190/macos-github.json) | Native | 2693.0 / 2845.7 | 851.3 / 1060.0 | 1185.7 / 1206.2 | 1249.9 / 1271.6 | 30 / 7 / 16 / 16 |
| [macOS](../../evidence/github-transport/0e0c190/macos-github.json) | Worker + auth | 2456.4 / 2920.7 | 623.1 / 710.4 | 961.1 / 1431.2 | 983.5 / 1025.4 | 33 / 11 / 17 / 17 |
| [macOS](../../evidence/github-transport/0e0c190/macos-github.json) | Pooled | 2550.3 / 3293.3 | 257.2 / 306.7 | 774.9 / 801.9 | 643.4 / 890.7 | 33 / 4 / 16 / 16 |
| [Linux](../../evidence/github-transport/321216d/linux-github.json) | Baseline | 2537.3 / 2696.2 | 745.5 / 1132.6 | 1189.3 / 1540.6 | 1072.5 / 1508.3 | 31 / 7 / 16 / 16 |
| [Linux](../../evidence/github-transport/321216d/linux-github.json) | Native | 2481.3 / 2696.6 | 795.7 / 801.3 | 1037.9 / 1115.8 | 1061.9 / 1120.0 | 30 / 7 / 16 / 16 |
| [Linux](../../evidence/github-transport/321216d/linux-github.json) | Worker + auth | 2208.0 / 2850.3 | 585.0 / 617.2 | 823.5 / 1008.9 | 933.0 / 1314.7 | 33 / 11 / 17 / 17 |
| [Linux](../../evidence/github-transport/321216d/linux-github.json) | Pooled | 2231.1 / 2299.7 | 230.3 / 236.3 | 520.2 / 563.1 | 612.3 / 616.4 | 33 / 4 / 16 / 16 |

### Live HTTPS requests per operation (median)

| Environment | Variant | Write | Unchanged | Plain advance | Targeted advance |
| --- | --- | ---: | ---: | ---: | ---: |
| macOS | Baseline | 3 | 3 | 4 | 4 |
| macOS | Native | 3 | 3 | 4 | 4 |
| macOS | Worker + auth | 2 | 2 | 3 | 3 |
| macOS | Pooled | 2 | 1 | 2 | 2 |
| Linux | Baseline | 3 | 3 | 4 | 4 |
| Linux | Native | 3 | 3 | 4 | 4 |
| Linux | Worker + auth | 2 | 2 | 3 | 3 |
| Linux | Pooled | 2 | 1 | 2 | 2 |

The unchanged read dropped from three HTTPS requests to one. Catch-up
dropped from four to two. Native pushes dropped from three to two with
proactive authentication, including in the variant without the pooled
reader. The extra URL checks brought the live write process count up to 33
from 31, despite the reduction to 28 on the local worker variant.

Each write used one native push. Each baseline refresh used one native
fetch. The counter records Git HTTP GET and POST attempts through a private
pipe, including authentication challenges, and adds the pooled reader's
requests. It stores counts only. DNS, TCP and TLS handshakes are excluded.
The measured operations consumed zero REST or GraphQL calls. Repository
identity checks used REST outside the timed window. A proxy or transport
with different authentication settings can change these counts.

### Local bare remote

| Environment | Variant | Write | Unchanged | Plain advance | Targeted advance | Git processes |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| [macOS](../../evidence/github-transport/0e0c190/macos-local.json) | Baseline | 390.8 / 519.7 | 63.3 / 86.1 | 154.7 / 174.8 | 157.7 / 174.9 | 31 / 7 / 16 / 16 |
| [macOS](../../evidence/github-transport/0e0c190/macos-local.json) | Native | 372.7 / 484.5 | 64.3 / 68.1 | 153.0 / 212.1 | 154.8 / 234.0 | 30 / 7 / 16 / 16 |
| [macOS](../../evidence/github-transport/0e0c190/macos-local.json) | Worker | 361.5 / 548.6 | 58.6 / 64.2 | 132.5 / 134.1 | 135.9 / 141.8 | 28 / 6 / 12 / 12 |
| [Linux](../../evidence/github-transport/321216d/linux-local.json) | Baseline | 71.7 / 87.4 | 13.0 / 14.4 | 33.8 / 39.8 | 34.7 / 36.7 | 31 / 7 / 16 / 16 |
| [Linux](../../evidence/github-transport/321216d/linux-local.json) | Native | 79.6 / 100.1 | 13.5 / 19.5 | 39.6 / 42.8 | 39.3 / 42.8 | 30 / 7 / 16 / 16 |
| [Linux](../../evidence/github-transport/321216d/linux-local.json) | Worker | 76.4 / 87.2 | 11.9 / 14.5 | 30.7 / 35.2 | 31.4 / 34.7 | 28 / 6 / 12 / 12 |

## What the runs verified

Every completed variant returned the writer's revision on all measured
advances. The writer, second cache and a fresh native reader ended at the
same revision with all expected row values. The completed live runs verified
the private repository identity before and after, and all refs outside the
run namespace retained their tips. These checks cover the observed trials.
They do not establish consistency under every response or configuration.

Both pooled runs served all six advances without a native fallback.
The two readers imported 8,507 bytes on macOS and 8,504 bytes on Linux
across six Git packs each. These counts exclude framing and other wire
overhead. Per reader, 19 pooled calls include the final verification read.
Initial discovery happened during setup. The local trials overlapped
some test and build activity. Each live run had its own ref namespace,
and the two live runs ran sequentially.

## Conflict handling and regression tests

The Linux suite exposed a race that also occurred on the baseline.
Git 2.47.3 can report a lost lease as `[remote rejected] (failed to update ref)`.
GitDB now classifies that rejection as a conflict only when Git also reports
the matching ref and exact lease mismatch on stderr. An absent report stays
uncertain. An ordinary policy refusal remains a refusal. The
[push status tests](../../tests/revision-aware-push-status.test.ts) cover
both positive and negative cases.

In a separate local probe, a pre-receive hook advanced the ref between
advertisement and update. All four Linux cases (create and update on a
branch and a custom ref) reported a conflict and preserved the winner.
This diagnostic change followed the benchmarks and affects rejected pushes
only. The live timings above measure successful operations.

On `c64fbcc65c80040c5f9f0a018b263eb38ee9539c`, `corepack pnpm check`
and `corepack pnpm build` passed on both platforms. The Linux run of
`corepack pnpm test --maxWorkers=3` passed all 1,563 tests across 89 files.
The macOS full run overlapped integration and failed the two new lease
tests. A fresh run on the integrated revision passed all 168 tests in
the seven affected suites, including those two cases.

## Environment and provenance

Both environments used the same Australian network. Linux ran on the same physical
machine inside a Debian 13 ARM64 VM with three virtual CPUs and 3 GiB memory,
using a Node 22 trixie container. These results do not predict US GKE latency.

| Environment | Node | Git | Local run | Live run |
| --- | --- | --- | --- | --- |
| macOS arm64 | 22.12.0 | 2.54.0 | `i65-mac-local-0e0c190` | `i65-mac-gh-0e0c190` |
| Linux arm64 | 22.24.0 | 2.47.3 | `i65-linux-local-321216d` | `i65-linux-gh-321216d` |

The first implementation at `0b4c773` predates fixes to policy checks,
object connectivity and protocol parsing. Its [archived results](../../evidence/github-transport/0b4c773/)
count only pooled requests. Native request counts were added later.

GitHub rejected a baseline push during the first Linux run
(`i65-linux-gh-20261217a`) with `fatal error in commit_refs_rules`.
That run stopped before the candidate ran and produced no timings or final
audit. A fresh namespace was used for the complete rerun. Live runs leave
their synthetic refs under `refs/gitdb-bench-live/<run-id>/`.

## Why the API prototypes were dropped

- A live REST conditional ref lookup returned a stale 304 immediately after
  one of eight acknowledged native pushes. Object hashes can prove content
  identity but cannot show whether a cached ref is current. REST delta
  import also took about 1.51 s against 1.19 s for native catch-up in the
  earlier trial.
- A REST fast-forward check can succeed after a rewind despite the expected
  base changing. GraphQL `updateRefs` returned opaque internal errors with
  HTTP 200 on live lease mismatches. The client could not distinguish those
  from uncertain outcomes. Independent **synthetic** tests also showed the
  prototype could mishandle a false success payload or an error after an
  applied update. Neither API path ships in the native store.

## Reproduction

Run from a clean checkout containing the baseline commit and the desired
candidate. The harness builds the baseline from `git archive` and uses the
candidate's existing build. Use a fresh run ID for every live invocation.
The live command writes synthetic data only to the configured private test
repository and requires an environment token or an authenticated GitHub CLI.

```sh
export COREPACK_ENABLE_AUTO_PIN=0
corepack pnpm install --frozen-lockfile
corepack pnpm build
node scripts/bench-github-transport.mjs --target local --samples 10
GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
  node scripts/bench-github-transport.mjs --target github --samples 6 \
  --run-id "i65-live-$(date -u +%Y%m%dt%H%M%S)"
```

For Linux, use a clean container checkout with the same two commits and
container-local dependencies. The measured run used nerdctl and a streamed
Git pack. This Docker equivalent uses a bundle so linked worktrees also work.
It defaults to local. Set `target=github` to run live with a token supplied
through stdin after the build.

```sh
set -eu
target=${target:-local}
tmp=$(mktemp -d)
git bundle create "$tmp/bench.bundle" HEAD
if [ "$target" = github ]; then
  gh auth token
else
  printf '\n'
fi | docker run --rm -i -v "$tmp/bench.bundle:/bench.bundle:ro" \
  -w /work -e COREPACK_ENABLE_AUTO_PIN=0 node:22-trixie sh -ec '
    (
      set -e
      git init -q
      git fetch -q /bench.bundle HEAD
      git checkout -q --detach FETCH_HEAD
      corepack prepare pnpm@10.33.2 --activate
      corepack pnpm install --frozen-lockfile
      corepack pnpm build
    ) </dev/null >&2
    if [ "$1" = github ]; then
      IFS= read -r GITDB_GITHUB_TOKEN
      test -n "$GITDB_GITHUB_TOKEN"
      export GITDB_GITHUB_TOKEN GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store
      samples=6
    else
      samples=10
    fi
    node scripts/bench-github-transport.mjs --target "$1" --samples "$samples" \
      --run-id "i65-linux-$(date -u +%Y%m%dt%H%M%S)"
  ' sh "$target"
rm "$tmp/bench.bundle"
rmdir "$tmp"
```
