// A `gitBinary` wrapper for the Phase 3 gates (#13): it runs the real Git
// binary and, when a fault is armed by a marker file, injects it. Marker files
// work across processes, so a fault armed by the harness applies to an
// independent worker process given the same binary.
//
// The wrapper logs only the Git subcommand (never arguments, URLs or the
// environment) to `calls.log` in its own scratch directory. The credential
// helper configuration comes from the inherited GIT_CONFIG_* environment
// (`scripts/compare/native-env.mjs`), so HTTPS runs authenticate exactly as
// unwrapped stores do.
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

// `case` patterns are matched against " <args> ".
export const FAULTS = {
  // Every fetch fails as a connection failure would: the observation after a
  // rejected push becomes unavailable, and a refresh fails.
  failFetch: {
    after: false,
    pattern: "*' fetch '*",
    script: "echo 'fatal: injected fetch failure' >&2; exit 128",
  },
  // The push waits (before it starts) until the fault is disarmed.
  holdPush: {
    after: false,
    pattern: "*' push '*",
    script: 'while [ -e "$fault" ]; do sleep 0.05; done',
  },
  // The push really runs and the remote accepts it; the writing Node process
  // (the wrapper's parent) is killed before it sees the acknowledgement.
  killAfterAcceptedPush: {
    after: true,
    pattern: "*' push '*",
    script: 'if [ "$status" = 0 ]; then kill -9 "$PPID"; exit 128; fi',
  },
}

export async function gitFaults({ directory, realGit }) {
  await mkdir(directory, { recursive: true })
  const log = join(directory, "calls.log")
  await writeFile(log, "")
  const section = (after) =>
    Object.entries(FAULTS)
      .filter(([, fault]) => fault.after === after)
      .map(
        ([name, fault]) =>
          `fault='${join(directory, name)}'; if [ -e "$fault" ]; then case " $* " in ${fault.pattern}) ${fault.script} ;; esac; fi`,
      )
  const binary = join(directory, "git")
  await writeFile(
    binary,
    [
      "#!/bin/sh",
      // The subcommand only: skip global options (and their values).
      'sub=""; skip=0; for a in "$@"; do if [ "$skip" = 1 ]; then skip=0; continue; fi; case "$a" in --git-dir|-C|-c|--work-tree|--namespace) skip=1 ;; -*) ;; *) sub="$a"; break ;; esac; done',
      `printf '%s\\n' "$sub" >> '${log}'`,
      ...section(false),
      `'${realGit}' "$@"`,
      "status=$?",
      ...section(true),
      'exit "$status"',
      "",
    ].join("\n"),
  )
  await chmod(binary, 0o755)
  const calls = async () => (await readFile(log, "utf8")).split("\n").filter((line) => line !== "")
  return {
    arm: async (fault) => {
      if (!(fault in FAULTS)) throw new Error(`unknown fault ${fault}`)
      await writeFile(join(directory, fault), "")
    },
    binary,
    calls,
    disarm: async (fault) => await rm(join(directory, fault), { force: true }),
    network: async () =>
      (await calls()).filter((sub) => ["fetch", "push", "ls-remote", "clone"].includes(sub)),
  }
}
