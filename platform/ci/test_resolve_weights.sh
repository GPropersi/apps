#!/usr/bin/env bash
# Tests for resolve-weights.sh: cache hit, miss, invalid cache (malformed, header-only, duplicate), empty key, sha over the
# output file, invalid fallback, usage, GITHUB_OUTPUT block, trailing-newline normalization and the round trip through
# verify-weights.sh.
# SC1091: sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh.
# SC2034: rc and out are assigned here for expect_rc / expect_out_has, which read them.
# shellcheck disable=SC1091,SC2154,SC2034
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
script="$here/resolve-weights.sh"
verify="$here/verify-weights.sh"

t_init
hdr="# Seconds per file"
good="$T_TMP/good.txt"
printf '%s\n12.5 apps/a/test_a.sh\n3 platform/b/test_b.sh\n' "$hdr" > "$good"
fb="$T_TMP/fallback.txt"
printf '%s\n7 platform/fb/test_fb.sh\n' "$hdr" > "$fb"
res_out="$T_TMP/resolved.txt"

# res <cache> <key> [fallback]: stdout in $so, stderr in $se, status in $rc.
res() {
  rc=0
  so="$(WEIGHTS_CACHE_KEY="$2" "$script" "$1" "${3:-$fb}" "$res_out" 2>"$T_TMP/se.txt")" || rc=$?
  se="$(cat "$T_TMP/se.txt")"
  out="$so"
}
line() { sed -n "${2}p" <<<"$1"; }

unset GITHUB_OUTPUT

res "$good" "shard-weights-42"
expect_rc "valid cache" 0
expect_eq "cache source line" "$(line "$so" 1)" "weights: source=cache key=shard-weights-42"
expect_eq "cache content used" "$(cmp -s "$good" "$res_out" && echo same)" "same"
sha="$(sha256sum "$res_out" | cut -d' ' -f1)"
expect_eq "line 2 sha is of the output file" "$(line "$so" 2)" "weights: sha256=$sha"

res "$T_TMP/absent.txt" "k"
expect_rc "missing cache" 0
expect_eq "miss line" "$(line "$so" 1)" "weights: source=checked-in reason=miss"
expect_eq "miss uses fallback" "$(cmp -s "$fb" "$res_out" && echo same)" "same"

bad="$T_TMP/bad.txt"
printf '%s\nnotanumber apps/a/test_a.sh\n' "$hdr" > "$bad"
res "$bad" "k"
expect_rc "malformed cache" 0
expect_eq "malformed reason" "$(line "$so" 1)" "weights: source=checked-in reason=invalid: malformed weights line 2"
expect_out_has_text "$se" "malformed weights line 2" "malformed reason on stderr"
expect_eq "malformed falls back" "$(cmp -s "$fb" "$res_out" && echo same)" "same"

printf '%s\n' "$hdr" > "$bad"
res "$bad" "k"
expect_rc "header-only cache" 0
expect_eq "header-only reason" "$(line "$so" 1)" "weights: source=checked-in reason=invalid: no weight lines"
expect_out_has_text "$se" "no weight lines" "header-only reason on stderr"

printf '%s\n1 apps/a/test_a.sh\n2 apps/a/test_a.sh\n' "$hdr" > "$bad"
res "$bad" "k"
expect_rc "duplicate cache" 0
expect_eq "duplicate reason" "$(line "$so" 1)" "weights: source=checked-in reason=invalid: duplicate path apps/a/test_a.sh"
expect_out_has_text "$se" "duplicate path apps/a/test_a.sh" "duplicate reason on stderr"

: > "$bad"
res "$bad" "k"
expect_rc "empty cache file" 0
expect_eq "empty file reason" "$(line "$so" 1)" "weights: source=checked-in reason=invalid: is empty"

res "$good" ""
expect_rc "empty key" 0
expect_eq "empty key logged" "$(line "$so" 1)" "weights: source=cache key="

res "$good" "k" "$bad"
expect_rc "valid cache ignores a bad fallback" 0
res "$T_TMP/absent.txt" "k" "$bad"
expect_rc "invalid fallback" 2
expect_out_has_text "$se" "is empty" "fallback reason on stderr"

rc=0
"$script" "$good" "$fb" >/dev/null 2>&1 || rc=$?
expect_rc "too few args" 2
rc=0
"$script" "$good" "$fb" "$res_out" extra >/dev/null 2>&1 || rc=$?
expect_rc "too many args" 2

# GITHUB_OUTPUT unset: no block written anywhere.
gh="$T_TMP/gh-output.txt"
rc=0
so="$(env -u GITHUB_OUTPUT WEIGHTS_CACHE_KEY=k "$script" "$good" "$fb" "$res_out" 2>"$T_TMP/se.txt")" || rc=$?
expect_rc "GITHUB_OUTPUT unset" 0
expect_eq "stdout is exactly two lines" "$(wc -l <<<"$so" | tr -d ' ')" "2"
expect_eq "stderr empty" "$(cat "$T_TMP/se.txt")" ""

# No trailing newline gives the same file and sha as with one.
nonl="$T_TMP/nonl.txt"
printf '%s\n12.5 apps/a/test_a.sh\n3 platform/b/test_b.sh' "$hdr" > "$nonl"
res "$nonl" "k"
expect_rc "no trailing newline" 0
expect_eq "no-newline output equals newline output" "$(cmp -s "$good" "$res_out" && echo same)" "same"
expect_eq "no-newline sha equals" "$(line "$so" 2)" "weights: sha256=$sha"

# GITHUB_OUTPUT block: delimiter on its own line, round trip through verify-weights.sh.
: > "$gh"
rc=0
GITHUB_OUTPUT="$gh" WEIGHTS_CACHE_KEY=k "$script" "$nonl" "$fb" "$res_out" >/dev/null 2>&1 || rc=$?
expect_rc "with GITHUB_OUTPUT" 0
first="$(sed -n 1p "$gh")"
delim="${first#weights<<}"
expect_eq "block opens with weights<<" "${first%%<<*}" "weights"
expect_eq "delimiter closes on its own line" "$(grep -cx -- "$delim" "$gh")" "1"
expect_eq "last data line is not the delimiter" "$(sed -n 4p "$gh")" "3 platform/b/test_b.sh"
block="$(awk -v d="$delim" 'NR == 1 { next } $0 == d { exit } { print }' "$gh")"
blocksha="$(sed -n 's/^weights_sha256=//p' "$gh")"
expect_eq "block sha is the output file sha" "$blocksha" "$sha"
rc=0
vout="$(WEIGHTS="$block" WEIGHTS_SHA256="$blocksha" "$verify" "$T_TMP/verified.txt" 2>&1)" || rc=$?
out="$vout"
expect_rc "block round-trips through verify-weights.sh" 0
expect_eq "verified file equals resolved file" "$(cmp -s "$res_out" "$T_TMP/verified.txt" && echo same)" "same"

# Error exits: an output path that is a directory, an unwritable GITHUB_OUTPUT, a cache path that is a directory.
rc=0
WEIGHTS_CACHE_KEY=k "$script" "$good" "$fb" "$T_TMP" >/dev/null 2>"$T_TMP/se.txt" || rc=$?
expect_rc "output path is a directory" 2
expect_out_has_text "$(cat "$T_TMP/se.txt")" "cannot write" "unwritable output reason on stderr"
rc=0
GITHUB_OUTPUT="$T_TMP" WEIGHTS_CACHE_KEY=k "$script" "$good" "$fb" "$res_out" >/dev/null 2>"$T_TMP/se.txt" || rc=$?
expect_rc "GITHUB_OUTPUT is a directory" 2
res "$T_TMP" "k"
expect_rc "cache path is a directory" 0
expect_out_has_text "$so" "reason=invalid: cannot read" "directory cache reason"
expect_eq "directory cache falls back" "$(cmp -s "$fb" "$res_out" && echo same)" "same"

t_finish
