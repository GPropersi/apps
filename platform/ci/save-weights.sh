#!/usr/bin/env bash
# save-weights.sh <prev-file> <merged-file> <out-file>
# Picks what the CI weights-save job caches: the moving average of the previous cached weights and this run's merged
# timings (shard.sh --blend-weights), or this run's merged timings alone when there are no usable previous weights.
# The output is written to <out-file>.tmp, checked with shard.sh --check-weights and moved over <out-file>, so a failure
# never leaves a half-written or invalid file. <out-file> may be the same path as <prev-file>: the blend reads it fully
# before the move.
# Env: PREV_KEY (key the previous-weights restore matched; may be empty or unset).
# Stdout: `weights-save: source=blend prev=<key>` plus the blend's `blend: blended=N new=M dropped=K` line, or
# `weights-save: source=run reason=<miss|invalid: <reason>>`, then `weights-save: files=<N> sha256=<sha of out-file>`.
# Stderr: `save-weights.sh: previous weights rejected: <reason>` for an invalid prev, and for every exit-2 cause
# `save-weights.sh: <what failed>` (merged weights invalid, blend failed, cannot write, check failed, move failed).
# Exit: 0 on every previous-weights problem; 2 on a usage error or when no valid output can be produced (<out-file> and
# <out-file>.tmp untouched or removed).
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
shard="$here/../test/shard.sh"

if [ "$#" -ne 3 ]; then
  echo "usage: save-weights.sh <prev-file> <merged-file> <out-file>" >&2
  exit 2
fi
prev="$1"
merged="$2"
out="$3"
tmp="$out.tmp"

# Removes a leftover <out-file>.tmp on every exit (error, signal, or a stale one from a crashed run); after a
# successful mv it no longer exists.
trap 'rm -f "$tmp"' EXIT
trap 'exit 2' INT TERM

fail() {
  echo "save-weights.sh: $1" >&2
  exit 2
}

[ ! -d "$out" ] || fail "output path is a directory: $out"

if ! err="$(bash "$shard" --check-weights "$merged" 2>&1 >/dev/null)"; then
  echo "save-weights.sh: merged weights are invalid: ${err#shard.sh: "$merged": }" >&2
  exit 2
fi

mode=run
if [ ! -e "$prev" ]; then
  line="weights-save: source=run reason=miss"
elif err="$(bash "$shard" --check-weights "$prev" 2>&1 >/dev/null)"; then
  mode=blend
  line="weights-save: source=blend prev=${PREV_KEY:-}"
else
  reason="${err#shard.sh: "$prev": }"
  echo "save-weights.sh: previous weights rejected: $reason" >&2
  line="weights-save: source=run reason=invalid: $reason"
fi

blendline=""
if [ "$mode" = blend ]; then
  if ! berr="$(bash "$shard" --blend-weights "$prev" "$merged" 2>&1 >"$tmp")"; then
    fail "blend failed: $berr"
  fi
  blendline="$(grep '^blend: ' <<<"$berr")"
else
  cp "$merged" "$tmp" || fail "cannot write $tmp"
fi

if ! cerr="$(bash "$shard" --check-weights "$tmp" 2>&1 >/dev/null)"; then
  fail "output weights are invalid: ${cerr#shard.sh: "$tmp": }"
fi
mv -f "$tmp" "$out" || fail "cannot move $tmp to $out"

sha="$(sha256sum "$out" | cut -d' ' -f1)"
[ -n "$sha" ] || fail "sha256sum failed"
files="$(grep -cvE '^[[:space:]]*(#|$)' "$out")"

echo "$line"
[ -z "$blendline" ] || echo "$blendline"
echo "weights-save: files=$files sha256=$sha"
