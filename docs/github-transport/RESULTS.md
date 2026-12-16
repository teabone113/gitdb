# GitHub refresh and publication latency (#65)

The pooled reader cut median unchanged refresh by about two thirds on both
platforms. Catching up after one insert took 0.57–0.72 s. Single writes still
took 2.4–2.6 s. All three provisional live targets remain open (150 ms
unchanged, 400 ms after one mutation and 800 ms for writes).

[Issue #65](https://github.com/teabone113/gitdb/issues/65) concerns two
replicas using independent caches. The optional reader talks to GitHub's
Git upload service over smart HTTPS v2. It checks the named ref on every
validating read and can request a bounded pack. Single-ref writes still use
native Git with an exact lease and durable recovery. Applications can put
related statements in [one transaction](../API.md) to pay for one push.
Batching across callers is a separate topic in #42.

## Initial measurements at `0b4c773`

The [harness](../../scripts/bench-github-transport.mjs) compared
`2d27313d41ec94ae42576815b7a29fd185757b11` with
`0b4c773269c3d62a991dad8fbb7aaae02035c627`. These measurements predate
review fixes for transport policy, pack connectivity and response parsing.
They establish the cost of the initial implementation only.

Each trial checks an unchanged reader, inserts one SQL row on the writer,
then immediately refreshes the reader. Plain and target-revision calls
alternate. The reader warms up before timing. Each variant uses a separate
ref. Variants run in table order, so changes in service load can affect the
comparison. The difference between the two native push measurements is too
noisy to attribute a write improvement to the read transport.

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
| [macOS](../../evidence/github-transport/0b4c773/macos-github.json) | Baseline | 2701.7 / 2936.6 | 823.1 / 951.3 | 1142.3 / 1278.7 | 1170.9 / 1273.7 | 31 / 7 / 16 / 16 |
| [macOS](../../evidence/github-transport/0b4c773/macos-github.json) | Native | 3093.2 / 3240.9 | 1070.6 / 1174.7 | 1508.0 / 1575.1 | 1436.7 / 1652.7 | 30 / 7 / 16 / 16 |
| [macOS](../../evidence/github-transport/0b4c773/macos-github.json) | Worker + auth | 2726.7 / 3102.6 | 886.0 / 986.1 | 1245.5 / 1349.5 | 1194.5 / 1315.3 | 33 / 11 / 17 / 17 |
| [macOS](../../evidence/github-transport/0b4c773/macos-github.json) | Pooled | 2571.5 / 2928.7 | 267.1 / 320.7 | 719.3 / 731.0 | 666.3 / 710.9 | 33 / 9 / 24 / 24 |
| [Linux](../../evidence/github-transport/0b4c773/linux-github.json) | Baseline | 2713.5 / 3218.0 | 756.2 / 927.3 | 1082.8 / 1087.7 | 1113.9 / 1404.8 | 31 / 7 / 16 / 16 |
| [Linux](../../evidence/github-transport/0b4c773/linux-github.json) | Native | 2499.5 / 3042.6 | 746.1 / 817.0 | 1201.6 / 1210.2 | 1049.2 / 1118.7 | 30 / 7 / 16 / 16 |
| [Linux](../../evidence/github-transport/0b4c773/linux-github.json) | Worker + auth | 2653.0 / 3736.8 | 564.9 / 742.2 | 793.6 / 801.6 | 866.8 / 872.9 | 33 / 11 / 17 / 17 |
| [Linux](../../evidence/github-transport/0b4c773/linux-github.json) | Pooled | 2406.7 / 2719.5 | 261.1 / 275.2 | 628.4 / 650.8 | 567.9 / 577.7 | 33 / 9 / 24 / 24 |

### Local bare remote

| Environment | Variant | Write | Unchanged | Plain advance | Targeted advance | Git processes |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| [macOS](../../evidence/github-transport/0b4c773/macos-local.json) | Baseline | 345.4 / 356.3 | 55.9 / 57.9 | 134.3 / 140.3 | 133.7 / 145.5 | 31 / 7 / 16 / 16 |
| [macOS](../../evidence/github-transport/0b4c773/macos-local.json) | Native | 342.0 / 413.7 | 55.5 / 58.3 | 134.9 / 141.9 | 135.6 / 140.3 | 30 / 7 / 16 / 16 |
| [macOS](../../evidence/github-transport/0b4c773/macos-local.json) | Worker | 318.7 / 324.2 | 50.9 / 52.5 | 115.1 / 118.0 | 119.1 / 122.9 | 28 / 6 / 12 / 12 |
| [Linux](../../evidence/github-transport/0b4c773/linux-local.json) | Baseline | 84.4 / 99.8 | 13.0 / 15.0 | 40.2 / 43.7 | 36.7 / 41.0 | 31 / 7 / 16 / 16 |
| [Linux](../../evidence/github-transport/0b4c773/linux-local.json) | Native | 85.5 / 116.9 | 14.5 / 16.7 | 40.7 / 43.8 | 38.9 / 44.1 | 30 / 7 / 16 / 16 |
| [Linux](../../evidence/github-transport/0b4c773/linux-local.json) | Worker | 85.6 / 97.1 | 12.4 / 13.8 | 32.4 / 38.2 | 29.9 / 32.2 | 28 / 6 / 12 / 12 |

## What the runs verified

Every completed variant returned the writer's revision on all measured
advances. The writer, second cache and a fresh native reader ended at the
same revision with all expected row values. The completed live runs verified
the private repository identity before and after, and all refs outside the
run namespace retained their tips. These checks cover the observed trials.
They do not establish consistency under every response or configuration.

Each write used one native push. The baseline used one native fetch per
refresh. The warm pooled reader needed one HTTPS POST on an unchanged tip
and two on an advance, with no fallback fetches in these trials. It still
launched local Git processes to check routing and verify objects. Six packs
totalled 8,499 bytes on macOS and 8,497 on Linux. The pooled reader's
19 HTTP calls include one final verification read. Discovery and setup
precede the measured window. No timed operation called REST or GraphQL.
The repository identity checks used REST outside the window.

The original JSON files count pooled requests only. A zero in those files
gives no information about native Git's HTTPS exchanges. A separate counter
on the Linux run counted 54 receive-pack GETs, 36 receive-pack POSTs, 94
upload-pack GETs and 82 upload-pack POSTs across all four variants, including
setup and audit. The newer harness marks reports with
`httpRequestScope: "nativeGitAndPooled"` and counts GET and POST attempts per
operation, including authentication challenges. The counter uses Git's
redacted header trace through a private pipe and keeps only counts. These
are HTTP request counts, excluding DNS, TCP/TLS handshakes and wire bytes.

## Environment and provenance

Both hosts used the same Australian network. Linux ran on the same physical
machine inside a Debian 13 ARM64 VM with three virtual CPUs and 3 GiB memory,
using a Node 22 trixie container. These results do not predict US GKE latency.

| Environment | Node | Git | Local run | Live run |
| --- | --- | --- | --- | --- |
| macOS arm64 | 22.12.0 | 2.54.0 | `i65-mxq5sqvt` | `i65-smartv2-20261217a` |
| Linux arm64 | 22.24.0 | 2.47.3 | `i65-linux-local-20261217a` | `i65-linux-gh-20261217b` |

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
