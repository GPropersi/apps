#!/usr/bin/env bash
# resolve-weights.sh <cache-file> <fallback-file> <output-file>
# Picks the shard weights for one CI run: the cached merged file when it exists and shard.sh --check-weights accepts it,
# else the checked-in fallback. Writes the chosen content to <output-file> as `printf '%s\n' "$content"` and takes the
# sha256 of that same text, so a file without a trailing newline cannot change the bytes or the sha.
# Env: WEIGHTS_CACHE_KEY (key the cache restore matched; may be empty); GITHUB_OUTPUT (path; when set, appends the
# `weights` multi-line block and `weights_sha256=<sha>`).
# Stdout: `weights: source=cache key=<key>` or `weights: source=checked-in reason=<miss|invalid: <reason>>`, then
# `weights: sha256=<sha>`.
# Exit: 0 on every cache problem; 2 on a usage error or when the fallback itself fails --check-weights.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
shard="$here/../test/shard.sh"

if [ "$#" -ne 3 ]; then
  echo "usage: resolve-weights.sh <cache-file> <fallback-file> <output-file>" >&2
  exit 2
fi
cache="$1"
fallback="$2"
output="$3"

chosen=""
if [ ! -e "$cache" ]; then
  line="weights: source=checked-in reason=miss"
else
  if err="$(bash "$shard" --check-weights "$cache" 2>&1 >/dev/null)"; then
    chosen="$cache"
    line="weights: source=cache key=${WEIGHTS_CACHE_KEY:-}"
  else
    reason="${err#shard.sh: "$cache": }"
    echo "resolve-weights.sh: cache file rejected: $reason" >&2
    line="weights: source=checked-in reason=invalid: $reason"
  fi
fi

if [ -z "$chosen" ]; then
  if ! bash "$shard" --check-weights "$fallback"; then
    echo "resolve-weights.sh: fallback weights file is invalid" >&2
    exit 2
  fi
  chosen="$fallback"
fi

content="$(cat "$chosen")"
printf '%s\n' "$content" > "$output" || { echo "resolve-weights.sh: cannot write $output" >&2; exit 2; }
sha="$(sha256sum "$output" | cut -d' ' -f1)"
[ -n "$sha" ] || { echo "resolve-weights.sh: sha256sum failed" >&2; exit 2; }

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  delim="WEIGHTS_$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  {
    printf 'weights<<%s\n' "$delim"
    printf '%s\n' "$content"
    printf '%s\n' "$delim"
    printf 'weights_sha256=%s\n' "$sha"
  } >> "$GITHUB_OUTPUT" || { echo "resolve-weights.sh: cannot append to GITHUB_OUTPUT" >&2; exit 2; }
fi

echo "$line"
echo "weights: sha256=$sha"
