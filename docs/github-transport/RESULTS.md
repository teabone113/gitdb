# Pooled Git Smart HTTPS v2 Transport & Persistent Plumbing (#65): Results & Evidence

- **Baseline revision:** `2d27313d41ec94ae42576815b7a29fd185757b11` (`origin/main`, includes #61 and #62)
- **Measured code revision:** `0b4c773269c3d62a991dad8fbb7aaae02035c627`
- **Raw sanitized evidence:** [`evidence-local.json`](evidence-local.json), [`evidence-github.json`](evidence-github.json)
- **Environment:** macOS (`darwin arm64`), Node `v22.12.0`, `git version 2.54.0 (Apple Git-157)` (direct `--exec-path` binary)
- **Live GitHub target:** verified private `teabone113/gitdb_store` (`private: true`), unique run-specific refs under `refs/gitdb-bench-live/i65-smartv2-20261217a/`, preflight and post-run audit confirming zero changes to any unrelated ref or repository setting

## Summary of Production Changes

1. **Opt-in Pooled Git Smart HTTPS Protocol v2 Read Transport (`src/native-git/native-git-github-transport.ts`, `githubTransport` config on `NativeGitPlaintextStore` for `publication: "remoteAuthoritative"`):**
   - **Authoritative `ls-refs` tip check:** discovers protocol v2 capabilities via `GET /info/refs?service=git-upload-pack` (`Git-Protocol: version=2`), then queries the exact full database ref via pooled `POST /git-upload-pack` (`command=ls-refs`, `Cache-Control: no-cache`, `redirect: "manual"`, HTTP Basic `x-access-token`). Queries Git's own `git-upload-pack` service directly — no REST ETag eventual-consistency gap, zero GitHub REST/GraphQL API rate-limit consumption, and never caches observed tips across calls.
   - **Bounded pack fetch (`packFetch`, default `true`):** fetches advances within `maxPackBytes` (default `1 MiB`) via one pooled `POST /git-upload-pack` (`command=fetch` with `want <tip>` and `have <confirmed>`), enforces hard byte caps while streaming before buffering, and verifies + indexes objects strictly into the local bare cache via `git index-pack --stdin --strict --fix-thin` without touching any unrelated ref.
   - **Fail-closed fallback:** falls back cleanly to validated native `git fetch` on any ineligibility, changed binding (`insteadOf` / `pushInsteadOf`), disabled TLS verification, custom Git HTTP settings (`http.proxy`, custom CAs, extra headers), redirects, absent ref, unverified `target`, budget limit, malformed pkt-line frame, or `index-pack` error. No URL or authority overrides exist in the public API.
   - **Native publication untouched:** single-ref writes always run through native `git push --force-with-lease`, preserving pre-push hooks, exact-lease conflict and refusal classification, and `#62` external pending-publication receipts.
2. **Opt-in URL-scoped Native Git `proactiveAuth` (`proactiveAuth: true` on `NativeGitPlaintextStore`):**
   - Passes `-c http.<url>.proactiveAuth=basic` scoped strictly to the verified direct `https://github.com/<owner>/<repo>[.git]` URL on native `git push` and `git fetch`, using the existing Git credential helper (no secrets in flags or logs, no broad `http.proactiveAuth` change, no redirect or TLS policy relaxation). Defaults to `false`.
3. **Hardened Local Git Plumbing (`src/native-git/git-plumbing-worker.ts`, `readCommitRefs`):**
   - `readCommitRefs` batches `[localCommittedRef, inFlightAttemptRef]` into one `for-each-ref` call in `#acquirePublicationGuard` for all native stores (`31 -> 30` processes/write).
   - `GitPlumbingWorker` (`persistentPlumbing: true`, defaulted on when `githubTransport` is configured) reuses a lazy, idle-closing `git cat-file --batch` worker per store (`31 -> 28` processes/write locally, `16 -> 12` processes on local cross-replica refresh). Idle stdio pipe handles and child process are `unref()`'d so Node exits immediately, stdout/stdin errors and premature EOFs are handled cleanly, active requests enforce a hard timeout (`requestTimeoutMs`), and `GitBlobBatchLimitError` resets only the oversized request without poisoning queued callers.
4. **Single-transaction batching guidance:** documented in [`docs/API.md`](../API.md) (group commit remains separate under #42).

## Rejected Experiments (Removed from Production)

Earlier prototypes explored GitHub REST and GraphQL APIs for refresh and publication. Live probing against verified private `teabone113/gitdb_store` uncovered provider-side consistency and safety blockers, so all REST/GraphQL production code was removed:

1. **Rejected: REST conditional GET (`If-None-Match`) + REST delta import for `refresh()`:**
   - Live probing observed a transient stale `304 Not Modified` immediately after a cross-transport `git push` (1 of 8 post-`git push` trials). Because GitHub's REST `/git/ref` cache is eventually consistent with `git push`, neither plain nor targeted `validate` opens/refreshes can safely trust REST `304` or `200` responses without risking stale state, missed deletions, or false target/history failures.
   - REST delta import also required 3 sequential REST round-trips (slower than native `git fetch` on high-RTT links: ~1,509 ms vs ~1,189 ms) and consumed REST API rate-limit quota (~8 requests/advance).
   - Replaced by pooled Git smart HTTPS protocol v2 (`ls-refs` + `command=fetch`), which talks directly to Git's `git-upload-pack` service with zero consistency gap, zero REST rate-limit cost, and much lower latency.
2. **Rejected: REST `PATCH /git/refs` and GraphQL `updateRefs` for single-ref publication:**
   - REST `PATCH /git/refs` with `force: false` checks fast-forward ancestry rather than an exact lease (a rewind from `B` to `A` would still accept a candidate built on `B`).
   - GraphQL `updateRefs` with `beforeOid` + `afterOid` took ~2,220 ms total (`createTree` + `createCommit` + `updateRefs`) and returned HTTP 200 with an opaque internal server error (`"Something went wrong while executing your query..."`) on every `beforeOid` mismatch (create-only conflict, stale lease, rewind check). This made ordinary write conflicts indistinguishable from transient 500/lost-ACK failures, could report `data.updateRefs: false` or internal error strings even when applied, and bypassed local Git `pre-push` hooks and `#62` pinned push policies.
   - Single-ref publication therefore remains strictly on native `git push --force-with-lease`.

## Matched Benchmarks vs Baseline `2d27313`

All runs verify exact expected `(seq, payload)` rows across Pod A, Pod B, and a fresh cold reader, and fail nonzero on any stale read, row mismatch, cold-reader mismatch, or unrelated-ref audit failure.

### 1. Hermetic Local Bare Remote (macOS arm64, direct `git`, 10 samples, rev `0b4c773`)

| Variant | Write p50 / p95 (ms) | Write Git procs (p50) | No-op `refresh()` p50 / p95 (ms) | No-op procs / net | Cross-replica plain p50 / p95 (ms) | Cross-replica target p50 / p95 (ms) | Cross-replica procs | Stale / Integrity / Cold reader |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `baseline-2d27313` | 345.4 / 356.3 | 31 | 55.9 / 57.9 | 7 / 1 | 134.3 / 140.3 | 133.7 / 145.5 | 16 | 0 / pass / pass |
| `head-native` | 342.0 / 413.7 | 30 | 55.5 / 58.3 | 7 / 1 | 134.9 / 141.9 | 135.6 / 140.3 | 16 | 0 / pass / pass |
| `head-native-persistent-plumbing` | **318.7 / 324.2** | **28** | **50.9 / 52.5** | **6** / 1 | **115.1 / 118.0** | **119.1 / 122.9** | **12** | 0 / pass / pass |

### 2. Live GitHub (`teabone113/gitdb_store`, run `i65-smartv2-20261217a`, macOS arm64 from AU ~180–200 ms RTT, 6 samples, rev `0b4c773`)

| Variant | Write p50 / p95 (ms) | Write procs (net) | No-op `refresh()` p50 / p95 (ms) | No-op procs / net Git / HTTPS | Cross-replica plain p50 / p95 (ms) | Cross-replica target p50 / p95 (ms) | Cross-replica procs / net Git / HTTPS | Stale / Cold reader | Smart-HTTP v2 stats (Pod B) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| `baseline-2d27313` | 2,701.7 / 2,936.6 | 31 (1) | 823.1 / 951.3 | 7 / 1 / 0 | 1,142.3 / 1,278.7 | 1,170.9 / 1,273.7 | 16 / 1 / 0 | 0 / pass | — |
| `head-native` | 3,093.2 / 3,240.9 | 30 (1) | 1,070.6 / 1,174.7 | 7 / 1 / 0 | 1,508.0 / 1,575.1 | 1,436.7 / 1,652.7 | 16 / 1 / 0 | 0 / pass | — |
| `head-native-plumbing-proactive` | 2,726.7 / 3,102.6 | 33 (1) | 886.0 / 986.1 | 11 / 1 / 0 | 1,245.5 / 1,349.5 | 1,194.5 / 1,315.3 | 17 / 1 / 0 | 0 / pass | — |
| `head-smart-http-v2` (`packFetch: true`, `proactiveAuth: true`) | **2,571.5 / 2,928.7** | 33 (1) | **267.1 / 320.7** (**-67.5%**) | 9 / **0** / **1** | **719.3 / 731.0** (**-37.0%**) | **666.3 / 710.9** (**-43.1%**) | 24 / **0** / **2** | 0 / pass | 13 `ls-refs` hits / 0 fallback, 6 pack fetches ok / 0 fallback, 19 HTTPS reqs, 8,499 B imported, **0 REST rate cost** |

Notes on live GitHub timings:
- **No-op `refresh()`:** Cut p50 latency by **67.5%** (`823.1 ms -> 267.1 ms`, **0 network Git processes**, **1 pooled HTTPS POST**, **0 REST API rate-limit cost**) even from Australia (~180–200 ms RTT). On low-RTT US-hosted replicas (~10–20 ms RTT), a single pooled `ls-refs` POST targets ~40–80 ms.
- **Cross-replica 1-mutation `refresh()`:** Both plain (`1,142.3 ms -> 719.3 ms`, **-37.0%**) and targeted (`1,170.9 ms -> 666.3 ms`, **-43.1%**) refreshes improved substantially with **0 fallbacks**, **0 stale reads**, **0 network Git processes**, **2 pooled HTTPS POSTs** (`ls-refs` + `command=fetch`), **~1.4 KiB/advance** validated by `git index-pack --stdin --strict --fix-thin`, and **0 REST API rate-limit cost**.
- **Single-ref write & `proactiveAuth`:** Native `git push --force-with-lease` remains the dominant cost (~2.57–2.73 s from AU). `proactiveAuth: true` scopes `-c http.<url>.proactiveAuth=basic` to the verified direct GitHub URL without secrets in flags/logs, trimming ~130 ms vs baseline on `head-smart-http-v2` (within normal WAN jitter on 6 samples) while adding local `directGitHubEndpoint` verification checks (`+5` local git config calls per network op).

## Reproducing Benchmarks (macOS and Linux Container)

### macOS (host)

```sh
# Build current branch
corepack pnpm build

# 1. Hermetic local matched benchmark against baseline 2d27313
node scripts/bench-github-transport.mjs --target local --samples 10

# 2. Live GitHub matched benchmark against verified private teabone113/gitdb_store
GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
  node scripts/bench-github-transport.mjs --target github --run-id <unique-run-id> --samples 6
```

### Linux Container (Docker / Podman)

The benchmark runs `git archive 2d27313...` to build the baseline checkout, so the container needs access to full Git history (including the common `.git` directory if run from a `git worktree`) and container-native `node_modules` (isolated from host macOS `node_modules`).

```sh
# Resolve the real git common dir so worktrees can run `git archive 2d27313` inside Docker:
GIT_COMMON_DIR="$(git rev-parse --path-format=absolute --git-common-dir)"

# 1. Hermetic local matched benchmark in Linux container (no credentials)
docker run --rm \
  -v "$PWD:/work:ro" \
  -v "$GIT_COMMON_DIR:$GIT_COMMON_DIR:ro" \
  -w /tmp/gitdb-run \
  node:22-bookworm sh -c '
    set -eu
    git config --global --add safe.directory /work
    cp -a /work/. /tmp/gitdb-run/
    rm -rf /tmp/gitdb-run/node_modules /tmp/gitdb-run/dist
    corepack enable
    COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm install --frozen-lockfile
    COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm build
    node scripts/bench-github-transport.mjs --target local --samples 10
  '

# 2. Live GitHub matched benchmark in Linux container (safe token mount; never in CLI argv)
# First store your token in a mode-0600 file outside the repo (e.g. ~/.config/gitdb-bench-token):
docker run --rm \
  -v "$PWD:/work:ro" \
  -v "$GIT_COMMON_DIR:$GIT_COMMON_DIR:ro" \
  --mount "type=bind,readonly,source=$HOME/.config/gitdb-bench-token,target=/run/secrets/gh_token" \
  -e GITDB_BASELINE_OWNER=teabone113 \
  -e GITDB_BASELINE_REPO=gitdb_store \
  -w /tmp/gitdb-run \
  node:22-bookworm sh -c '
    set -eu
    export GITDB_GITHUB_TOKEN="$(tr -d "\r\n" < /run/secrets/gh_token)"
    git config --global --add safe.directory /work
    cp -a /work/. /tmp/gitdb-run/
    rm -rf /tmp/gitdb-run/node_modules /tmp/gitdb-run/dist
    corepack enable
    COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm install --frozen-lockfile
    COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm build
    node scripts/bench-github-transport.mjs --target github --run-id <unique-run-id> --samples 6
  '
```

## Remaining Limits & Blockers

- **No Linux container runtime available on this host:** `docker`, `podman`, `colima`, `limactl`, and `orb` are all absent on this macOS machine, so Linux container benchmarks could not be executed locally; exact reproducible local and live `docker run` commands (handling worktree Git history, container-local `node_modules`, and secret file mounts) are provided above.
- **Single-ref write latency on GitHub:** Because GitHub's GraphQL `updateRefs` returns opaque internal errors on `beforeOid` mismatches and bypasses pre-push hooks, single-ref publication stays on native `git push --force-with-lease`. Multi-statement callers should batch related writes inside a single `db.transaction(...)`; cross-caller group commit remains tracked under #42.
- **Local eligibility checks per operation:** `directGitHubEndpoint` + custom HTTP config verification run fresh on every smart-HTTP / `proactiveAuth` call (~5–6 local `git` config processes, ~25–40 ms on macOS) to guarantee changed bindings (`insteadOf`, `http.sslVerify`, `http.proxy`) are caught immediately.
- **High-RTT geography (Australia):** Live GitHub measurements reflect ~180–200 ms baseline RTT to `github.com`; low-RTT US-hosted measurements are needed to confirm sub-100 ms no-op refresh and sub-250 ms cross-replica refresh latency in production geography.
