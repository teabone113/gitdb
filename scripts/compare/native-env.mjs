// Git process environment for the live native-store comparison.
//
// - No user or system Git configuration (GIT_CONFIG_GLOBAL=/dev/null,
//   GIT_CONFIG_NOSYSTEM=1), so every Git process sees the same settings.
// - HTTPS transport with a single credential helper scoped to
//   https://github.com; any inherited helper is cleared first. The helper
//   prints the token from GITDB_GITHUB_TOKEN in the Git process environment,
//   so the configuration values themselves contain no credential.
// - Auto-gc and background maintenance are off so a sample never pays for an
//   unrelated repack.
export const CREDENTIAL_HELPER =
  '!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$GITDB_GITHUB_TOKEN"; }; f'

export function nativeGitEnv() {
  const config = [
    ["credential.helper", ""],
    ["credential.https://github.com.helper", CREDENTIAL_HELPER],
    ["gc.auto", "0"],
    ["maintenance.auto", "false"],
    ["fetch.writeCommitGraph", "false"],
  ]
  const env = {
    GIT_CONFIG_COUNT: String(config.length),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  }
  for (const [index, [key, value]] of config.entries()) {
    env[`GIT_CONFIG_KEY_${index}`] = key
    env[`GIT_CONFIG_VALUE_${index}`] = value
  }
  return env
}

// Applies the environment to this process (inherited by every Git child and by
// cold-open child processes) and returns the keys it set, for evidence.
export function applyNativeGitEnv(target = process.env) {
  const env = nativeGitEnv()
  Object.assign(target, env)
  return Object.keys(env).sort()
}

export function httpsRemote({ owner, repo }) {
  return `https://github.com/${owner}/${repo}.git`
}
