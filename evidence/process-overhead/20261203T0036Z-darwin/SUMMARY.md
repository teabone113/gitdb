### Latency (ms)

| Git | Rows | Journal | Mode | Measure | Base p50 / p95 | Head p50 / p95 | Δ p50 |
| --- | ---: | --- | --- | --- | ---: | ---: | ---: |
| default | 100 | structured | remoteAuthoritative | write ack | 985.4 / 1032.8 | 707.2 / 740.1 | -28.2 % |
| default | 100 | structured | remoteAuthoritative | reopen validate | 276.1 / 291.6 | 237.0 / 246.4 | -14.2 % |
| default | 100 | structured | remoteAuthoritative | reopen cached | 180.6 / 202.9 | 143.8 / 152.3 | -20.4 % |
| default | 100 | sql | sync | write ack | 642.2 / 687.4 | 632.8 / 659.2 | -1.5 % |
| default | 100 | sql | sync | reopen default | 239.4 / 254.9 | 191.5 / 216.4 | -20.0 % |
| default | 100 | sql | localFirst | write ack | 229.9 / 248.0 | 229.8 / 247.7 | -0.1 % |
| default | 100 | sql | localFirst | write ack + flush (remote confirmation) | 794.1 / 822.6 | 691.7 / 727.3 | -12.9 % |
| default | 100 | sql | localFirst | reopen default | 169.0 / 212.1 | 93.9 / 107.0 | -44.4 % |
| default | 100 | sql | remoteAuthoritative | write ack | 958.6 / 992.0 | 716.9 / 861.7 | -25.2 % |
| default | 100 | sql | remoteAuthoritative | reopen validate | 320.9 / 340.2 | 234.2 / 272.1 | -27.0 % |
| default | 100 | sql | remoteAuthoritative | reopen cached | 232.0 / 257.3 | 142.6 / 165.3 | -38.5 % |
| default | 500 | sql | sync | write ack | 675.2 / 698.0 | 674.5 / 697.5 | -0.1 % |
| default | 500 | sql | sync | reopen default | 289.3 / 314.7 | 227.6 / 260.5 | -21.3 % |
| default | 500 | sql | localFirst | write ack | 230.2 / 246.5 | 228.3 / 250.1 | -0.8 % |
| default | 500 | sql | localFirst | write ack + flush (remote confirmation) | 781.1 / 803.6 | 688.1 / 718.0 | -11.9 % |
| default | 500 | sql | localFirst | reopen default | 206.7 / 228.2 | 141.6 / 154.6 | -31.5 % |
| default | 500 | sql | remoteAuthoritative | write ack | 948.0 / 1014.2 | 695.8 / 727.8 | -26.6 % |
| default | 500 | sql | remoteAuthoritative | reopen validate | 375.0 / 401.3 | 273.6 / 289.1 | -27.0 % |
| default | 500 | sql | remoteAuthoritative | reopen cached | 266.2 / 289.0 | 187.6 / 204.5 | -29.5 % |
| exec-path | 100 | structured | remoteAuthoritative | write ack | 443.0 / 457.5 | 366.4 / 386.9 | -17.3 % |
| exec-path | 100 | structured | remoteAuthoritative | reopen validate | 101.5 / 124.5 | 91.9 / 111.7 | -9.5 % |
| exec-path | 100 | structured | remoteAuthoritative | reopen cached | 57.6 / 61.0 | 49.9 / 53.0 | -13.3 % |
| exec-path | 100 | sql | sync | write ack | 292.7 / 316.0 | 296.4 / 319.9 | 1.2 % |
| exec-path | 100 | sql | sync | reopen default | 100.4 / 117.9 | 88.3 / 102.0 | -12.0 % |
| exec-path | 100 | sql | localFirst | write ack | 126.0 / 138.9 | 127.8 / 142.5 | 1.4 % |
| exec-path | 100 | sql | localFirst | write ack + flush (remote confirmation) | 352.6 / 370.9 | 330.0 / 351.4 | -6.4 % |
| exec-path | 100 | sql | localFirst | reopen default | 61.8 / 64.0 | 42.3 / 47.0 | -31.5 % |
| exec-path | 100 | sql | remoteAuthoritative | write ack | 413.2 / 436.6 | 345.7 / 363.9 | -16.3 % |
| exec-path | 100 | sql | remoteAuthoritative | reopen validate | 121.8 / 141.6 | 100.9 / 111.4 | -17.1 % |
| exec-path | 100 | sql | remoteAuthoritative | reopen cached | 79.7 / 83.7 | 56.2 / 58.1 | -29.4 % |
| exec-path | 500 | sql | sync | write ack | 343.5 / 367.5 | 345.3 / 365.2 | 0.5 % |
| exec-path | 500 | sql | sync | reopen default | 141.8 / 160.6 | 128.6 / 149.9 | -9.3 % |
| exec-path | 500 | sql | localFirst | write ack | 128.1 / 144.2 | 127.7 / 145.3 | -0.3 % |
| exec-path | 500 | sql | localFirst | write ack + flush (remote confirmation) | 355.4 / 381.0 | 333.5 / 352.7 | -6.2 % |
| exec-path | 500 | sql | localFirst | reopen default | 101.8 / 108.9 | 82.3 / 102.5 | -19.1 % |
| exec-path | 500 | sql | remoteAuthoritative | write ack | 426.2 / 450.1 | 352.7 / 375.9 | -17.2 % |
| exec-path | 500 | sql | remoteAuthoritative | reopen validate | 167.0 / 203.4 | 139.5 / 153.2 | -16.5 % |
| exec-path | 500 | sql | remoteAuthoritative | reopen cached | 121.7 / 145.0 | 97.6 / 99.4 | -19.8 % |

### Git processes per operation (median)

| Git | Rows | Journal | Mode | Operation | Base processes | Head processes | Δ | Network (base → head) |
| --- | ---: | --- | --- | --- | ---: | ---: | ---: | --- |
| default | 100 | structured | remoteAuthoritative | write | 47 | 31 | -34.0 % | 1 push / 0 fetch → 1 push / 0 fetch |
| default | 100 | structured | remoteAuthoritative | reopen validate | 15 | 13 | -13.3 % | 1 fetch → 1 fetch |
| default | 100 | structured | remoteAuthoritative | reopen cached | 11 | 9 | -18.2 % | 0 fetch → 0 fetch |
| default | 100 | sql | sync | write | 29 | 29 | 0.0 % | 2 push / 0 fetch → 2 push / 0 fetch |
| default | 100 | sql | sync | reopen default | 12 | 9 | -25.0 % | 1 fetch → 1 fetch |
| default | 100 | sql | localFirst | write + flush | 37 | 31 | -16.2 % | 1 push / 0 fetch → 1 push / 0 fetch |
| default | 100 | sql | localFirst | write ack only | 9 | 9 | 0.0 % | 0 → 0 (ack) |
| default | 100 | sql | localFirst | reopen default | 9 | 5 | -44.4 % | 0 fetch → 0 fetch |
| default | 100 | sql | remoteAuthoritative | write | 45 | 31 | -31.1 % | 1 push / 0 fetch → 1 push / 0 fetch |
| default | 100 | sql | remoteAuthoritative | reopen validate | 17 | 12 | -29.4 % | 1 fetch → 1 fetch |
| default | 100 | sql | remoteAuthoritative | reopen cached | 13 | 8 | -38.5 % | 0 fetch → 0 fetch |
| default | 500 | sql | sync | write | 29 | 29 | 0.0 % | 2 push / 0 fetch → 2 push / 0 fetch |
| default | 500 | sql | sync | reopen default | 12 | 9 | -25.0 % | 1 fetch → 1 fetch |
| default | 500 | sql | localFirst | write + flush | 37 | 31 | -16.2 % | 1 push / 0 fetch → 1 push / 0 fetch |
| default | 500 | sql | localFirst | write ack only | 9 | 9 | 0.0 % | 0 → 0 (ack) |
| default | 500 | sql | localFirst | reopen default | 9 | 5 | -44.4 % | 0 fetch → 0 fetch |
| default | 500 | sql | remoteAuthoritative | write | 45 | 31 | -31.1 % | 1 push / 0 fetch → 1 push / 0 fetch |
| default | 500 | sql | remoteAuthoritative | reopen validate | 17 | 12 | -29.4 % | 1 fetch → 1 fetch |
| default | 500 | sql | remoteAuthoritative | reopen cached | 13 | 8 | -38.5 % | 0 fetch → 0 fetch |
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
| default | 100 | structured | remoteAuthoritative | 1777.9 / 79.7 | 1380.0 / 54.6 |
| default | 100 | sql | sync | 996.4 / 64.2 | 968.6 / 62.8 |
| default | 100 | sql | localFirst | 845.2 / 59.3 | 749.0 / 50.6 |
| default | 100 | sql | remoteAuthoritative | 1778.2 / 70.3 | 1409.9 / 56.3 |
| default | 500 | sql | sync | 969.3 / 109.0 | 965.5 / 111.6 |
| default | 500 | sql | localFirst | 833.7 / 60.5 | 745.0 / 54.3 |
| default | 500 | sql | remoteAuthoritative | 1739.2 / 75.5 | 1364.8 / 52.8 |
| exec-path | 100 | structured | remoteAuthoritative | 825.4 / 40.1 | 720.2 / 31.3 |
| exec-path | 100 | sql | sync | 533.3 / 37.9 | 537.9 / 38.4 |
| exec-path | 100 | sql | localFirst | 407.0 / 29.0 | 384.7 / 28.3 |
| exec-path | 100 | sql | remoteAuthoritative | 788.9 / 33.1 | 697.9 / 26.1 |
| exec-path | 500 | sql | sync | 547.0 / 84.2 | 555.3 / 84.2 |
| exec-path | 500 | sql | localFirst | 405.5 / 33.8 | 387.6 / 26.9 |
| exec-path | 500 | sql | remoteAuthoritative | 808.5 / 38.7 | 704.2 / 29.2 |

### Phase 4 cross-database transaction (2 refs, 100 rows each)

| Git | Refs | Base p50 / p95 ms | Head p50 / p95 ms | Δ p50 | Base processes | Head processes | Network (head) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| default | 2 | 1378.4 / 1427.1 | 1211.1 / 1261.2 | -12.1 % | 92 | 71 | 1 push / 0 fetch |
| exec-path | 2 | 616.3 / 653.3 | 547.7 / 566.5 | -11.1 % | 92 | 71 | 1 push / 0 fetch |
