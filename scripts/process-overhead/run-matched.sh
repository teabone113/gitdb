#!/bin/sh
# Issue #41: matched base/head runs of the process-overhead profiles.
# Usage: BASE=<built base checkout> OUT=<evidence dir> [WRITES=20] [GROUP_WRITES=10]
#        sh scripts/process-overhead/run-matched.sh
# Base and head alternate within each configuration, so drift affects both.
set -eu
: "${BASE:?set BASE to a built checkout of the base revision}"
: "${OUT:?set OUT to the evidence directory}"
WRITES="${WRITES:-20}"
GROUP_WRITES="${GROUP_WRITES:-10}"
HEAD_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$OUT"
for git in default exec-path; do
  for rows in 100 500; do
    for side in base head; do
      dist="$HEAD_DIR"; [ "$side" = base ] && dist="$BASE"
      node "$HEAD_DIR/scripts/process-overhead/profile-write.mjs" --dist "$dist" \
        --git-binary "$git" --rows "$rows" --writes "$WRITES" --warmup 2 \
        --out "$OUT/write-$side-$git-r$rows.json" | grep -E '^[a-zA-Z]|reopen'
    done
  done
  for side in base head; do
    dist="$HEAD_DIR"; [ "$side" = base ] && dist="$BASE"
    node "$HEAD_DIR/scripts/process-overhead/profile-write.mjs" --dist "$dist" \
      --git-binary "$git" --rows 100 --writes "$WRITES" --warmup 2 --journal structured \
      --modes remoteAuthoritative --out "$OUT/write-$side-$git-r100-structured.json" | grep -E '^[a-zA-Z]|reopen'
    node "$HEAD_DIR/scripts/process-overhead/profile-groups.mjs" --dist "$dist" \
      --git-binary "$git" --refs 2 --rows 100 --writes "$GROUP_WRITES" --warmup 2 \
      --out "$OUT/groups-$side-$git-r100.json" | head -1
  done
done
