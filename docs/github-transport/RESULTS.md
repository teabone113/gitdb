# Pooled GitHub Transport & Persistent Plumbing (#65): Results & Evidence

Baseline: `2d27313d41ec94ae42576815b7a29fd185757b11` (`origin/main`, includes #61 and #62).
Environment: macOS (`darwin arm64`), Node `v22.12.0`, `git version 2.54.0 (Apple Git-157)` (direct `--exec-path` binary).
Live GitHub target: verified private `teabone113/gitdb_store` (`private: true`), unique run-specific refs under `refs/gitdb-bench-live/<runId>/`, preflight and post-run audit confirming zero changes to any unrelated ref or repository setting.

## Summary of Changes

1. **Opt-in Pooled GitHub API Transport (`src/native-git/native-git-github-transport.ts`, `githubTransport` config on `NativeGitPlaintextStore` for `publication: "remoteAuthoritative"`):**
   - **Conditional ETag `refresh()`:** Pooled authenticated `GET /repos/{owner}/{repo}/git/ref/{ref}` with `If-None-Match`. Validators are bound to `(apiBaseUrl, canonicalRepo, fullRef, authFingerprint, oid)`. A `304 Not Modified` only confirms that saved OID, never bypasses pending-publication, group-block, corrupt-cache, or `target` checks, and never follows HTTP redirects (`redirect: "manual"`).
   - **Bounded SHA-verified REST delta import (`deltaImport`, default `true`):** On small contiguous advances (default up to 4 commits, 16 blobs, 256 KiB), fetches commit + recursive tree in parallel, fetches changed blobs in parallel, writes them locally, and verifies every blob, tree, and commit SHA equals the remote OID before running normal history/database checks. Any mismatch, signature, truncation, or limit falls back cleanly to validated `git fetch`.
   - **Exact-lease GraphQL `updateRefs` publication (`publish: "graphqlUpdateRefs"`, disabled by default as `publish: "disabled"`):** Stages tree + commit via REST, verifies exact tree and commit SHA parity against locally staged candidate objects before touching the ref, falls back to `git push` only before `updateRefs` may have been sent, and never resubmits after uncertainty. Kept disabled by default due to the live GitHub provider limitation documented below.
   - **Diagnostics:** `store.githubTransportStats()` separates API hits (`refNotModified`, `deltaImportsSucceeded`, `apiPublishesSucceeded`) from fallbacks (`refFallbacks`, `deltaImportsFallback`, `apiPublishesFallbackBeforeSend`) and tracks `lastRateLimitRemaining`.
2. **Local Git Process Overhead Reductions (`src/native-git/git-plumbing-worker.ts`, `readCommitRefs`):**
   - `readCommitRefs` batches `[localCommittedRef, inFlightAttemptRef]` into one `for-each-ref` call in `#acquirePublicationGuard` for all native stores (31 -> 30 processes/write).
   - `GitPlumbingWorker` provides an opt-in (`persistentPlumbing: true`, defaulted on when `githubTransport` is configured) lazy, idle-closing, `unref()`'d `git cat-file --batch` worker per store, eliminating per-read `cat-file` spawns (31 -> 28 processes/write, 16 -> 12 processes on cross-replica refresh).
3. **Single-transaction batching guidance:** Added to [`docs/API.md`](../API.md) showing how to batch multi-statement writes into one `db.transaction(...)` (amortizing one remote lease round-trip without weakening conflict semantics; group commit remains separate under #42).

## Live GitHub Provider Probes & Safety Findings

Probed against verified private `teabone113/gitdb_store` in dedicated fresh refs under `refs/gitdb-bench-live/` (both custom refs and branches):

1. **REST `createTree` + `createCommit` OID parity:** Verified 100% exact SHA-1 match for both tree OIDs (including removals via `sha: null`) and commit OIDs (when explicit UTC ISO-8601 timestamps are used on unsigned commits).
2. **GraphQL `updateRefs` provider limitation (why `publish` defaults to `"disabled"`):**
   - `updateRefs` with `beforeOid` + `afterOid` works for create (`beforeOid = 0000...`) and advance on both custom refs and branches (~1,120–1,288 ms per `updateRefs` call; ~2,220 ms total across `createTree` + `createCommit` + `updateRefs`).
   - **Critical safety blocker:** On every `beforeOid` mismatch (create-only conflict, stale `beforeOid`, descendant-after-rewind check, and `force: true` with wrong `beforeOid`), GitHub's GraphQL `updateRefs` returns HTTP 200 with an opaque internal server error (`"Something went wrong while executing your query on <timestamp>. Please include <id> when reporting this issue."`, taking 1,249–2,968 ms). Because this is indistinguishable from a genuine transient 500/lost-ACK after the ref update landed, treating it as a definite conflict would violate `#62` recovery safety, while treating it as uncertain would turn every normal write conflict into `GitDbPublicationUncertainError`. Therefore `publish` stays `"disabled"` by default.
3. **Cross-transport `git push` -> REST `If-None-Match` read-after-write consistency:**
   - Across initial live probes (8 post-`git push` trials + 5 post-`updateRefs` trials), 1 of 8 immediate post-`git push` conditional GETs returned a transient stale `304 Not Modified` (`seq 4` of probe 2), while 0 of 5 post-`updateRefs` trials were stale.
   - In the matched live benchmark below (6 cross-replica trials, 3 plain + 3 `{ target }`), `stalePlain = 0` and `staleTarget = 0`.
   - `refresh({ target })` is strictly immune to stale `304`s because `pinRevision` refuses any `304` whose confirmed OID does not satisfy `target` and falls through to validated `git fetch`. Callers requiring strict cross-transport read-after-write linearizability immediately after another replica's `git push` should pass `{ target }` or use plain native `git fetch`.

## Matched Benchmarks vs Baseline `2d27313`

### 1. Hermetic Local Bare Remote (macOS arm64, direct `git`, 10 samples)

| Variant | Write p50 / p95 (ms) | Write Git procs (p50) | No-op `refresh()` p50 / p95 (ms) | No-op procs / net | Cross-replica plain p50 / p95 (ms) | Cross-replica target p50 / p95 (ms) | Cross-replica procs | Stale reads | Integrity |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `baseline-2d27313` | 348.2 / 432.6 | 31 | 54.5 / 58.9 | 7 / 1 | 145.3 / 167.6 | 135.0 / 140.5 | 16 | 0 | pass |
| `head-native` | 333.8 / 345.4 | 30 | 53.9 / 56.8 | 7 / 1 | 131.5 / 142.2 | 136.6 / 141.0 | 16 | 0 | pass |
| `head-native-persistent-plumbing` | **326.6 / 411.2** | **28** | **51.3 / 53.3** | **6** / 1 | **117.7 / 120.4** | **117.1 / 120.0** | **12** | 0 | pass |

### 2. Live GitHub (`teabone113/gitdb_store`, run `i65-live-20261216b`, macOS arm64 from AU ~180–200 ms RTT, 6 samples)

| Variant | Write p50 / p95 (ms) | Write procs | No-op `refresh()` p50 / p95 (ms) | No-op procs / net Git | Cross-replica plain p50 / p95 (ms) | Cross-replica target p50 / p95 (ms) | Stale (plain / target) | API stats (Pod B) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `baseline-2d27313` | 2,837.9 / 3,648.5 | 31 | 804.5 / 864.7 | 7 / 1 | 1,189.1 / 1,236.4 | 1,330.8 / 1,403.0 | 0 / 0 | — |
| `head-native` | 2,600.9 / 3,771.1 | 30 | 819.5 / 893.9 | 7 / 1 | 1,240.7 / 1,351.8 | 1,131.2 / 1,219.7 | 0 / 0 | — |
| `head-github-transport` (`publish: "disabled"`, `deltaImport: true`) | 2,804.9 / 3,175.5 | **28** | **401.0 / 461.7** (**-50.2%**) | 8 / **0** | 1,508.9 / 1,613.3 | 1,731.1 / 2,042.4 | 0 / 0 | 13 checks, **7× 304 (0 rate cost)**, **6× delta ok / 0 fallback**, 61 REST reqs, rem 4887 |

Notes on live GitHub timings:
- **No-op `refresh()`:** Cut p50 latency in half (`804.5 ms -> 401.0 ms`, **0 network Git processes**, **0 rate-limit cost on 304**) even from Australia (~180–200 ms RTT); on US-hosted replicas (~10–20 ms RTT to GitHub), the same single pooled conditional GET targets ~50–100 ms.
- **Cross-replica 1-mutation `refresh()`:** All 6 advances imported cleanly via SHA-verified REST delta (`deltaImportsSucceeded: 6`, `deltaImportsFallback: 0`), but at ~180–200 ms RTT, 3 sequential REST round-trips (ref check -> commit+tree -> blobs) cost ~1,509 ms vs ~1,189 ms for `git fetch`, and consume ~8 REST rate-limit units per advance. On high-RTT links, callers can set `deltaImport: false` to keep fast `304` no-op refreshes while using `git fetch` on actual advances; on low-RTT links (e.g. GKE US-Central), `deltaImport: true` avoids cold `git fetch` handshakes.
- **Single-ref write:** Local Git processes dropped `31 -> 28`, while live GitHub write latency remains dominated by `git push --force-with-lease` (~2.6–2.8 s from AU) because GraphQL `updateRefs` is kept disabled by default due to its opaque conflict errors.

## Reproducing Benchmarks (macOS and Linux Container)

```sh
# Build current branch
corepack pnpm build

# 1. Hermetic local matched benchmark against baseline 2d27313
node scripts/bench-github-transport.mjs --target local --samples 10

# 2. Live GitHub matched benchmark against verified private teabone113/gitdb_store
GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
  node scripts/bench-github-transport.mjs --target github --run-id <unique-run-id> --samples 6

# 3. Linux container reproduction (requires docker or podman on host)
docker run --rm -v "$PWD:/work" -w /work \
  -e GITDB_BASELINE_OWNER=teabone113 -e GITDB_BASELINE_REPO=gitdb_store \
  -e GITDB_GITHUB_TOKEN="$GITDB_GITHUB_TOKEN" \
  node:22-bookworm sh -c "corepack pnpm install --frozen-lockfile && corepack pnpm build && node scripts/bench-github-transport.mjs --target local --samples 10"
```

## Remaining Limits & Blockers

- **No Linux container runtime available on this host:** `docker`, `podman`, `colima`, `limactl`, and `orb` are all absent on this macOS machine, so Linux container benchmarks could not be executed locally; exact reproducible `docker run` commands are provided above.
- **GitHub `updateRefs` opaque conflict errors:** Live probing confirmed GitHub's GraphQL `updateRefs` returns an opaque internal server error on `beforeOid` mismatches rather than a structured conflict error, so API publication remains disabled by default (`publish: "disabled"`).
- **High-RTT geography (Australia):** Live GitHub measurements reflect ~180–200 ms baseline RTT to `api.github.com` / `github.com`; low-RTT GKE US-Central measurements are needed to verify the sub-150 ms no-op refresh and sub-400 ms cross-replica refresh targets in production geography.
