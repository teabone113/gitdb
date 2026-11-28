# GitDB coding guidance

Read this at the start of each coding session. Use the current task and its acceptance criteria to define the scope. Check the source and existing tests for the affected behavior before changing it.

## Build parity through shared tests

- For each feature the native Git store adds, find the existing tests that cover it. Reuse the same schemas, fixtures, operations, and assertions. Parameterize shared scenarios so both the existing GitHub plaintext store and the native store run them as support lands. Keep the existing adapter in the test matrix.
- Exercise ordinary behavior through the public entry points, especially `GitDb.open({ store })`, table operations, SQL, and transactions. Compare externally visible results such as rows, return values, committed state after reopen, and rollback. Use [the existing store contract suite](tests/store-contract.test.ts), [engine tests](tests/sql-engine.test.ts), and [runtime tests](tests/index-runtime.test.ts) as starting points.
- Keep transport-specific assertions in the corresponding adapter suites. Use a real temporary bare Git remote for native integration tests. Add focused tests for newly specified guarantees or gaps in the shared suite, including failure and recovery behavior where relevant.
- For format compatibility, use fixtures produced by the existing backend. When testing interchange, write with the existing backend, reopen and write with the native backend, then reopen with the existing backend and verify the full committed state.

## Keep changes at the right boundary

- Keep both adapters selectable through store injection. Reuse existing codecs, fixtures, and engine behavior where they satisfy the task. Keep the persisted manifest, journal, and visible snapshot formats readable by their intended consumers.
- Extend the store and runtime contracts only where the issue requires new guarantees. Keep Git subprocess and filesystem code in Node-only modules so the browser entry point continues to build.
- Use temporary paths and local bare remotes for routine tests. For explicitly configured live GitHub runs, use synthetic data on dedicated test refs in [`teabone113/gitdb_store`](https://github.com/teabone113/gitdb_store). Use environment configuration or Git credential helpers for authentication and keep credentials out of reports and fixtures.

## Verify and report

- Run the affected suites while iterating. Before handing back a code change, run `corepack pnpm check`, `corepack pnpm test`, and `corepack pnpm build`. Report the commands, results, and any verification gaps.
- For performance work, use the [existing benchmark harness](docs/BENCHMARKS.md) as the starting point. Compare the two stores with the same data, history, freshness, snapshot policy, and workloads. Record the Git revision, commands, environment, sample counts, median and p95 latency, and network operations and bytes where measurable. Report local and live GitHub runs separately.
