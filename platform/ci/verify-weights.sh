#!/usr/bin/env bash
# verify-weights.sh <dest-file>
# Writes the weights a shard received (env WEIGHTS) to <dest-file> as `printf '%s\n' "$WEIGHTS"`, logs
# `weights sha256=<sha>` of that file, and fails unless it equals env WEIGHTS_SHA256, so every shard runs on the same bytes.
# Exit: 0 match; 1 mismatch (stderr `verify-weights.sh: sha256 mismatch: expected <a> got <b>`); 2 usage error (wrong
# argument count, WEIGHTS unset, WEIGHTS_SHA256 unset or empty). An empty WEIGHTS is accepted as input.
set -uo pipefail

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  echo "usage: verify-weights.sh <dest-file>" >&2
  exit 2
fi
if [ -z "${WEIGHTS+x}" ]; then
  echo "verify-weights.sh: WEIGHTS is not set" >&2
  exit 2
fi
if [ -z "${WEIGHTS_SHA256:-}" ]; then
  echo "verify-weights.sh: WEIGHTS_SHA256 is not set or empty" >&2
  exit 2
fi
dest="$1"

printf '%s\n' "$WEIGHTS" > "$dest" || { echo "verify-weights.sh: cannot write $dest" >&2; exit 2; }
got="$(sha256sum "$dest" | cut -d' ' -f1)"
echo "weights sha256=$got"
if [ "$got" != "$WEIGHTS_SHA256" ]; then
  echo "verify-weights.sh: sha256 mismatch: expected $WEIGHTS_SHA256 got $got" >&2
  exit 1
fi
