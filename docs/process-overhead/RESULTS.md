# Native Git process overhead (#41): results

Run `20261203T0036Z`, macOS (darwin 27.2.0, 8 CPUs), Git 2.54.0 (Apple
Git-157), Node 22.12.0. **Base** is `a94e4b4` built unchanged; **head** is this
branch. Hermetic local bare remotes only (no live GitHub run). Raw samples:
[`evidence/process-overhead/20261203T0036Z-darwin/`](../../evidence/process-overhead/20261203T0036Z-darwin/)
(full tables in its `SUMMARY.md`).

## Workload

Downstream-style append (#41 comment): one table `logs`, each write one
`transaction` that runs a head lookup (`SELECT … ORDER BY seq DESC LIMIT 1`)
and one `INSERT`, on a database seeded with 100 or 500 rows. Every mode on its
own fresh bare remote; 2 warm-up writes, then 20 measured writes on one
long-lived handle; then 10 reopens per open variant. Default snapshot policy
(`everyMutation`). Git binary: PATH `git` (the macOS `/usr/bin/git` xcrun
shim, "default") and the direct `git --exec-path` binary via `gitBinary`
("exec-path"). Base and head alternate within each configuration.

Process counts come from wrapping `child_process.spawn` (the
`scripts/compare/git-recorder.mjs` recorder): per-subcommand counts and
per-process wall time, and per call site with `SITES=1`. "Child-process ms
sum" adds the wall time of every Git process, including the two lock holders
that stay open across the push, so it is **not** elapsed time.

## Phase 3 (`remoteAuthoritative`) successful write

| | Base | Head | Δ |
| --- | ---: | ---: | ---: |
| Git processes per write (100 or 500 rows, SQL journal) | 45 | **31** | −31 % |
| Git processes per write (structured journal) | 47 | **31** | −34 % |
| Network per write | 1 push, 0 fetch | 1 push, 0 fetch | — |
| Write p50 / p95 ms, PATH git, 100 rows | 958.6 / 992.0 | 716.9 / 861.7 | −25.2 % |
| Write p50 / p95 ms, PATH git, 500 rows | 948.0 / 1014.2 | 695.8 / 727.8 | −26.6 % |
| Write p50 / p95 ms, direct binary, 100 rows | 413.2 / 436.6 | 345.7 / 363.9 | **−16.3 %** |
| Write p50 / p95 ms, direct binary, 500 rows | 426.2 / 450.1 | 352.7 / 375.9 | **−17.2 %** |
| Write p50 / p95 ms, structured, direct binary | 443.0 / 457.5 | 366.4 / 386.9 | −17.3 % |

Provisional targets: the **process-count** target (≥ 25 %; 42 → ≤ 31 against
the #13 figure, 45 → 31 measured against the matched base) is met. The
**direct-binary latency** target (≥ 25 %) is **not** met: −16 to −17 %. With
the direct binary the remaining write time is dominated by work that does not
scale with process count: the two prepared `update-ref --stdin` lock holders
open across the push (~430 ms of child time, overlapping the push and
publication bookkeeping), the push itself (~68 ms), `write-tree` and
`hash-object` with fsync (~90 ms).

Per command, direct binary, 100 rows (median count / summed ms per write):

| Command | Base | Head |
| --- | ---: | ---: |
| cat-file | 10 / 49.0 | 2 / 10.6 |
| rev-parse | 8 / 35.0 | 0 / 0 |
| for-each-ref | 1 / 5.4 | 6 / 30.3 |
| update-ref | 8 / 458.9 | 8 / 427.4 |
| ls-tree | 3 / 16.6 | 2 / 11.5 |
| merge-base | 2 / 10.0 | 1 / 4.9 |
| rev-list | 1 / 4.9 | 0 / 0 |
| hash-object, mktree, commit-tree | 3, 2, 3 | 3, 2, 3 |
| read-tree, update-index, write-tree | 1, 1, 1 | 1, 1, 1 |
| push | 1 / 67.1 | 1 / 68.5 |

## Other modes and opens (process counts; latency in `SUMMARY.md`)

| Operation | Base | Head | Network (unchanged) |
| --- | ---: | ---: | --- |
| Phase 1 `sync` write | 29 | 29 | 2 push |
| Phase 1 reopen | 12 | 9 | 1 fetch |
| Phase 2 `localFirst` ack | 9 | 9 | 0 |
| Phase 2 write + `flush()` | 37 | 31 | 1 push |
| Phase 2 reopen | 9 | 5 | 0 |
| Phase 3 validating reopen | 17 | 12 | 1 fetch |
| Phase 3 cached open | 13 | 8 | **0** |
| Phase 3 structured validating / cached open | 15 / 11 | 13 / 9 | 1 fetch / 0 |
| Phase 4 cross-database transaction, 2 refs | 92 | 71 | 1 atomic push, 0 fetch |

Phase 4 latency (2 refs, p50 / p95 ms): PATH 1,378 / 1,427 → 1,211 / 1,261
(−12 %); direct 616 / 653 → 548 / 567 (−11 %). No group-specific code was
changed (#48); the gain comes from the shared read paths.

## What changed

- Visible snapshot reads (pinned opens, candidate read-back, local-first and
  sync opens) prefetch the checkpoint and each table's `schema.json` and
  `pages.json` in one `cat-file --batch` pass (`git-blob-batch.ts`), through
  an optional `prefetch` hint of the shared reader. The base snapshot artifact
  scan of a candidate batches the same files. Opens fetch the manifest with
  them.
- A candidate's read-back (manifest, its journal segments or the structured
  files the engine compares, snapshot metadata and the pages it wrote up to
  1 MiB) is one batch; larger written files are read as before.
- The engine compares a structured candidate's files with one `readFiles`
  call where the store offers it.
- Confirming a revision the settlement just advanced reuses the candidate's
  view instead of listing its tree and manifest again.
- The settled outcome record is decoded from the content just written instead
  of read back (`cat-file` + `rev-list`).
- One ancestry check where acyclicity decides the other (settlement advance;
  confirmation advance).
- `readCommitRef` reads an absent or commit ref with one `for-each-ref`;
  anything else goes through the original two strict `rev-parse` reads.
- A store prunes stale staging refs of a namespace at most every 10 minutes
  (they become stale only after 24 h).

All batching is an optimization only: if a batch fails for any reason nothing
is kept and every file is read on its own, so missing, corrupt, legacy and
absent cases fail and classify exactly as before (covered by
`tests/native-git-process-overhead.test.ts`, which also passes on the base for
the error case, and the existing local-first corruption suites).

## Reproduce

```sh
corepack pnpm build
# Base: an unchanged build of a94e4b4
git archive a94e4b40879a9194736777d932840d5a1e1448d9 | tar -x -C /path/base
ln -s "$PWD/node_modules" /path/base/node_modules && (cd /path/base && ./node_modules/.bin/tsc -p tsconfig.json)
BASE=/path/base OUT=evidence/process-overhead/<run>-darwin sh scripts/process-overhead/run-matched.sh
node scripts/process-overhead/summarize.mjs evidence/process-overhead/<run>-darwin
# Call-site attribution of one configuration:
FRAMES=4 SITES=1 node scripts/process-overhead/profile-write.mjs --rows 100 --writes 3 --modes remoteAuthoritative
```

## Limits

- **No Linux control**: no Linux host or container was available in this
  environment. One macOS machine, one run, local bare remotes only.
- **No live GitHub run**; the remote here costs ~70 ms per push, so absolute
  savings (~0.24 s PATH, ~0.07 s direct per Phase 3 write) are the local
  share only; remote confirmation time on GitHub is dominated by the push.
- Head figures were recorded from the working tree before commit (same
  source as the commit); the evidence JSON names the base revision for both.
- CPU is the benchmark Node process's `cpuUsage` only; Git child CPU was not
  sampled. Transfer bytes were not collected.
- Not done (scope or safety): merging the confirmed advance and pending clear
  into one ref transaction (recovery protocol is documented as single-ref
  steps), holding the local-ref lock and group fence in one process (#48),
  fewer record-writing processes (`hash-object`/`mktree`/`commit-tree`), and
  a long-lived Git helper.
