# Process overhead run 20261203T0118Z (macOS, direct Git binary only)

Re-verification of #41 after bounding the read-back batches. Base
`a94e4b40879a9194736777d932840d5a1e1448d9` (an unchanged `git archive` build);
head `1c9c7da80bb70ee112611cc33ee27cde3acf4823` (committed, clean, built with
`corepack pnpm build`). Every JSON here records its side's revision in
`environment.revision`, set by `run-matched.sh`. darwin 27.2.0, 8 CPUs,
Git 2.54.0 (Apple Git-157) through `git --exec-path` (`gitBinary`), Node
22.12.0. Hermetic local bare remotes. No other tests or builds ran during it.

Command:

```sh
BASE=<base build> BASE_REVISION=a94e4b40879a9194736777d932840d5a1e1448d9 \
  OUT=evidence/process-overhead/20261203T0118Z-darwin ONLY_GIT=exec-path \
  sh scripts/process-overhead/run-matched.sh
node scripts/process-overhead/summarize.mjs evidence/process-overhead/20261203T0118Z-darwin
```

Order: per cell, the whole base run (2 warm-up writes, 20 measured writes,
then 10 reopens per variant; Phase 4: 2 warm-up, 10 measured) and then the
whole head run; cells in the order 100 rows, 500 rows, structured, Phase 4.
Samples are not interleaved. Each run's console output is in its `.log`.
PATH Git (the xcrun shim) was not rerun; see the 20261203T0036Z run.

### Latency (ms)

| Git | Rows | Journal | Mode | Measure | Base p50 / p95 | Head p50 / p95 | Δ p50 |
| --- | ---: | --- | --- | --- | ---: | ---: | ---: |
| exec-path | 100 | structured | remoteAuthoritative | write ack | 433.3 / 448.8 | 355.5 / 364.3 | -18.0 % |
| exec-path | 100 | structured | remoteAuthoritative | reopen validate | 98.1 / 107.3 | 90.1 / 97.2 | -8.1 % |
| exec-path | 100 | structured | remoteAuthoritative | reopen cached | 54.7 / 65.4 | 47.8 / 51.2 | -12.5 % |
| exec-path | 100 | sql | sync | write ack | 289.6 / 316.3 | 289.5 / 304.3 | -0.0 % |
| exec-path | 100 | sql | sync | reopen default | 97.6 / 106.4 | 83.7 / 92.7 | -14.2 % |
| exec-path | 100 | sql | localFirst | write ack | 122.6 / 128.5 | 120.9 / 129.2 | -1.4 % |
| exec-path | 100 | sql | localFirst | write ack + flush (remote confirmation) | 343.1 / 352.9 | 315.5 / 335.0 | -8.1 % |
| exec-path | 100 | sql | localFirst | reopen default | 60.9 / 62.9 | 42.6 / 46.6 | -30.0 % |
| exec-path | 100 | sql | remoteAuthoritative | write ack | 407.5 / 418.7 | 337.2 / 350.5 | -17.2 % |
| exec-path | 100 | sql | remoteAuthoritative | reopen validate | 116.1 / 125.9 | 93.8 / 105.0 | -19.2 % |
| exec-path | 100 | sql | remoteAuthoritative | reopen cached | 77.8 / 83.2 | 54.8 / 58.8 | -29.6 % |
| exec-path | 500 | sql | sync | write ack | 331.5 / 341.1 | 338.0 / 347.8 | 2.0 % |
| exec-path | 500 | sql | sync | reopen default | 139.6 / 155.3 | 126.4 / 132.5 | -9.4 % |
| exec-path | 500 | sql | localFirst | write ack | 126.9 / 131.9 | 126.8 / 138.2 | -0.1 % |
| exec-path | 500 | sql | localFirst | write ack + flush (remote confirmation) | 346.8 / 357.6 | 329.1 / 359.6 | -5.1 % |
| exec-path | 500 | sql | localFirst | reopen default | 101.5 / 110.3 | 82.8 / 86.5 | -18.4 % |
| exec-path | 500 | sql | remoteAuthoritative | write ack | 413.5 / 420.9 | 345.6 / 359.7 | -16.4 % |
| exec-path | 500 | sql | remoteAuthoritative | reopen validate | 163.2 / 170.5 | 136.5 / 141.9 | -16.4 % |
| exec-path | 500 | sql | remoteAuthoritative | reopen cached | 118.9 / 124.6 | 96.1 / 100.1 | -19.2 % |

### Git processes per operation (median)

| Git | Rows | Journal | Mode | Operation | Base processes | Head processes | Δ | Network (base → head) |
| --- | ---: | --- | --- | --- | ---: | ---: | ---: | --- |
| exec-path | 100 | structured | remoteAuthoritative | write | 47 | 31 | -34.0 % | 1 push / 0 fetch → 1 push / 0 fetch |
| exec-path | 100 | structured | remoteAuthoritative | reopen validate | 15 | 13 | -13.3 % | 1 fetch → 1 fetch |
| exec-path | 100 | structured | remoteAuthoritative | reopen cached | 11 | 9 | -18.2 % | 0 fetch → 0 fetch |
| exec-path | 100 | sql | sync | write | 29 | 29 | 0.0 % | 2 push / 0 fetch → 2 push / 0 fetch |
| exec-path | 100 | sql | sync | reopen default | 12 | 9 | -25.0 % | 1 fetch → 1 fetch |
| exec-path | 100 | sql | localFirst | write + flush | 37 | 31 | -16.2 % | 1 push / 0 fetch → 1 push / 0 fetch |
| exec-path | 100 | sql | localFirst | write ack only | 9 | 9 | 0.0 % | 0 → 0 (ack) |
| exec-path | 100 | sql | localFirst | reopen default | 9 | 5 | -44.4 % | 0 fetch → 0 fetch |
| exec-path | 100 | sql | remoteAuthoritative | write | 45 | 31 | -31.1 % | 1 push / 0 fetch → 1 push / 0 fetch |
| exec-path | 100 | sql | remoteAuthoritative | reopen validate | 17 | 12 | -29.4 % | 1 fetch → 1 fetch |
| exec-path | 100 | sql | remoteAuthoritative | reopen cached | 13 | 8 | -38.5 % | 0 fetch → 0 fetch |
| exec-path | 500 | sql | sync | write | 29 | 29 | 0.0 % | 2 push / 0 fetch → 2 push / 0 fetch |
| exec-path | 500 | sql | sync | reopen default | 12 | 9 | -25.0 % | 1 fetch → 1 fetch |
| exec-path | 500 | sql | localFirst | write + flush | 37 | 31 | -16.2 % | 1 push / 0 fetch → 1 push / 0 fetch |
| exec-path | 500 | sql | localFirst | write ack only | 9 | 9 | 0.0 % | 0 → 0 (ack) |
| exec-path | 500 | sql | localFirst | reopen default | 9 | 5 | -44.4 % | 0 fetch → 0 fetch |
| exec-path | 500 | sql | remoteAuthoritative | write | 45 | 31 | -31.1 % | 1 push / 0 fetch → 1 push / 0 fetch |
| exec-path | 500 | sql | remoteAuthoritative | reopen validate | 17 | 12 | -29.4 % | 1 fetch → 1 fetch |
| exec-path | 500 | sql | remoteAuthoritative | reopen cached | 13 | 8 | -38.5 % | 0 fetch → 0 fetch |

### Child-process time sum and Node CPU per write (median, ms)

The child-process sum adds the wall time of every Git process (including the two lock holders that stay open across the push), so it exceeds elapsed time and is not a latency.

| Git | Rows | Journal | Mode | Base child-process ms sum / Node CPU ms (p50) | Head child-process ms sum / Node CPU ms (p50) |
| --- | ---: | --- | --- | ---: | ---: |
| exec-path | 100 | structured | remoteAuthoritative | 809.1 / 40.1 | 699.0 / 28.2 |
| exec-path | 100 | sql | sync | 530.5 / 36.5 | 527.9 / 38.0 |
| exec-path | 100 | sql | localFirst | 397.0 / 29.1 | 368.6 / 24.6 |
| exec-path | 100 | sql | remoteAuthoritative | 780.3 / 32.5 | 669.9 / 24.4 |
| exec-path | 500 | sql | sync | 530.5 / 81.6 | 539.0 / 82.7 |
| exec-path | 500 | sql | localFirst | 399.8 / 30.4 | 382.0 / 26.7 |
| exec-path | 500 | sql | remoteAuthoritative | 782.0 / 37.6 | 687.5 / 27.8 |

### Phase 4 cross-database transaction (2 refs, 100 rows each)

| Git | Refs | Base p50 / p95 ms | Head p50 / p95 ms | Δ p50 | Base processes | Head processes | Network (head) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| exec-path | 2 | 590.8 / 605.2 | 542.4 / 593.2 | -8.2 % | 92 | 71 | 1 push / 0 fetch |
