#!/bin/sh
# Issue #41: matched base/head runs of the process-overhead profiles.
# Usage: BASE=<built base checkout> BASE_REVISION=<commit BASE was built from>
#        OUT=<evidence dir> [WRITES=20] [GROUP_WRITES=10] [ONLY_GIT=default|exec-path]
#        sh scripts/process-overhead/run-matched.sh
# Build this checkout first (`corepack pnpm build`); its samples are labelled
# with its HEAD commit, suffixed "+dirty" when src, scripts or package.json
# differ from that commit, so evidence never names the wrong revision.
#
# Order: for each cell (Git binary x rows x profile), one complete base run
# (warm-up and every sample) and then one complete head run, back to back.
# Samples are not interleaved between base and head; adjacent blocks share
# the machine state of that moment, but drift within a cell is not cancelled.
#
# Each profile's full output goes to a log next to its JSON; only a summary is
# echoed. A failing profile (non-zero exit) stops the script with its status:
# output is never piped, so POSIX sh (no pipefail) cannot mask the failure.
set -eu
: "${BASE:?set BASE to a built checkout of the base revision}"
: "${BASE_REVISION:?set BASE_REVISION to the commit BASE was built from}"
: "${OUT:?set OUT to the evidence directory}"
WRITES="${WRITES:-20}"
GROUP_WRITES="${GROUP_WRITES:-10}"
HEAD_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
HEAD_REVISION="$(git -C "$HEAD_DIR" rev-parse HEAD)"
if [ -n "$(git -C "$HEAD_DIR" status --porcelain --untracked-files=no -- src scripts package.json)" ]; then
  HEAD_REVISION="$HEAD_REVISION+dirty"
fi
GITS="${ONLY_GIT:-default exec-path}"
mkdir -p "$OUT"
echo "run-matched: base $BASE_REVISION, head $HEAD_REVISION" >&2

# side <base|head>: selects the checkout and the revision its samples record.
side() {
  if [ "$1" = base ]; then
    dist="$BASE"
    GITDB_PERF_REVISION="$BASE_REVISION"
  else
    dist="$HEAD_DIR"
    GITDB_PERF_REVISION="$HEAD_REVISION"
  fi
  export GITDB_PERF_REVISION
}

# run <name> <grep pattern> <profile script> <args...>: runs one profile into
# $OUT/<name>.log, fails with its exit status, then echoes the matching lines.
run() {
  name="$1"
  pattern="$2"
  shift 2
  status=0
  node "$@" >"$OUT/$name.log" 2>&1 || status=$?
  if [ "$status" -ne 0 ]; then
    echo "run-matched: $name failed with exit status $status; see $OUT/$name.log" >&2
    tail -n 20 "$OUT/$name.log" >&2
    exit "$status"
  fi
  grep -E "$pattern" "$OUT/$name.log" || true
}

for git in $GITS; do
  for rows in 100 500; do
    for side in base head; do
      side "$side"
      run "write-$side-$git-r$rows" '^[a-zA-Z]|reopen' \
        "$HEAD_DIR/scripts/process-overhead/profile-write.mjs" --dist "$dist" \
        --git-binary "$git" --rows "$rows" --writes "$WRITES" --warmup 2 \
        --out "$OUT/write-$side-$git-r$rows.json"
    done
  done
  for side in base head; do
    side "$side"
    run "write-$side-$git-r100-structured" '^[a-zA-Z]|reopen' \
      "$HEAD_DIR/scripts/process-overhead/profile-write.mjs" --dist "$dist" \
      --git-binary "$git" --rows 100 --writes "$WRITES" --warmup 2 --journal structured \
      --modes remoteAuthoritative --out "$OUT/write-$side-$git-r100-structured.json"
  done
  for side in base head; do
    side "$side"
    run "groups-$side-$git-r100" '^[a-zA-Z]' \
      "$HEAD_DIR/scripts/process-overhead/profile-groups.mjs" --dist "$dist" \
      --git-binary "$git" --refs 2 --rows 100 --writes "$GROUP_WRITES" --warmup 2 \
      --out "$OUT/groups-$side-$git-r100.json"
  done
done
