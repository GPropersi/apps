#!/usr/bin/env bash
# Tests for save-weights.sh: blend, miss, invalid prev (malformed, header-only, empty), invalid merged, out equal to prev,
# unset and empty PREV_KEY, unwritable output directory, usage, no .tmp left behind and the sha over the output file.
# SC1091: sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh.
# SC2034: rc and out are assigned here for expect_rc / expect_out_has, which read them.
# shellcheck disable=SC1091,SC2154,SC2034
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
script="$here/save-weights.sh"
shard="$here/../test/shard.sh"

t_init
hdr="# Seconds per file"
prev="$T_TMP/prev.txt"
printf '%s\n10 apps/a/test_a.sh\n20 platform/b/test_b.sh\n5 platform/gone/test_g.sh\n' "$hdr" > "$prev"
merged="$T_TMP/merged.txt"
printf '%s\n20 apps/a/test_a.sh\n30.5 platform/b/test_b.sh\n7 platform/new/test_n.sh\n' "$hdr" > "$merged"
out="$T_TMP/out.txt"

# sv <prev> <merged> <out>: runs with PREV_KEY=shard-weights-42; stdout in $so, stderr in $se, status in $rc.
sv() {
  rc=0
  so="$(PREV_KEY="shard-weights-42" "$script" "$1" "$2" "$3" 2>"$T_TMP/se.txt")" || rc=$?
  se="$(cat "$T_TMP/se.txt")"
}
line() { sed -n "${2}p" <<<"$1"; }
no_tmp() { [ ! -e "$out.tmp" ] && echo none || echo left; }

expected="$T_TMP/expected.txt"
bash "$shard" --blend-weights "$prev" "$merged" > "$expected" 2>/dev/null

sv "$prev" "$merged" "$out"
expect_rc "valid prev and merged" 0
expect_eq "blend source line" "$(line "$so" 1)" "weights-save: source=blend prev=shard-weights-42"
expect_out_has_text "$(line "$so" 2)" "blend: blended=" "blend summary copied"
expect_eq "output equals shard.sh --blend-weights" "$(cmp -s "$expected" "$out" && echo same)" "same"
expect_eq "output passes --check-weights" "$(bash "$shard" --check-weights "$out" >/dev/null 2>&1 && echo ok)" "ok"
expect_eq "no tmp left" "$(no_tmp)" "none"
sha="$(sha256sum "$out" | cut -d' ' -f1)"
expect_eq "last line files and sha" "$(tail -n 1 <<<"$so")" "weights-save: files=3 sha256=$sha"

rm -f "$out"
sv "$T_TMP/absent.txt" "$merged" "$out"
expect_rc "missing prev" 0
expect_eq "miss line" "$(line "$so" 1)" "weights-save: source=run reason=miss"
expect_eq "miss output is merged" "$(cmp -s "$merged" "$out" && echo same)" "same"

bad="$T_TMP/bad.txt"
printf '%s\nnotanumber apps/a/test_a.sh\n' "$hdr" > "$bad"
sv "$bad" "$merged" "$out"
expect_rc "malformed prev" 0
expect_eq "malformed reason" "$(line "$so" 1)" "weights-save: source=run reason=invalid: malformed weights line 2"
expect_out_has_text "$se" "previous weights rejected: malformed weights line 2" "malformed reason on stderr"
expect_eq "malformed output is merged" "$(cmp -s "$merged" "$out" && echo same)" "same"

printf '%s\n' "$hdr" > "$bad"
sv "$bad" "$merged" "$out"
expect_rc "header-only prev" 0
expect_eq "header-only reason" "$(line "$so" 1)" "weights-save: source=run reason=invalid: no weight lines"

: > "$bad"
sv "$bad" "$merged" "$out"
expect_rc "empty prev" 0
expect_eq "empty reason" "$(line "$so" 1)" "weights-save: source=run reason=invalid: is empty"
expect_eq "empty prev output is merged" "$(cmp -s "$merged" "$out" && echo same)" "same"

# Invalid merged: exit 2, out keeps its bytes, no tmp.
printf 'keep\n' > "$out"
: > "$bad"
printf 'stale\n' > "$out.tmp"
sv "$prev" "$bad" "$out"
expect_rc "invalid merged" 2
expect_out_has_text "$se" "save-weights.sh: merged weights are invalid: is empty" "merged reason on stderr"
expect_eq "out untouched" "$(cat "$out")" "keep"
expect_eq "no tmp after invalid merged" "$(no_tmp)" "none"

# out equal to prev: blend of the old contents.
cp "$prev" "$T_TMP/inplace.txt"
sv "$T_TMP/inplace.txt" "$merged" "$T_TMP/inplace.txt"
expect_rc "out equals prev" 0
expect_eq "in-place result is the blend" "$(cmp -s "$expected" "$T_TMP/inplace.txt" && echo same)" "same"

# PREV_KEY empty and unset.
rc=0
so="$(PREV_KEY="" "$script" "$prev" "$merged" "$out" 2>"$T_TMP/se.txt")" || rc=$?
expect_rc "empty PREV_KEY" 0
expect_eq "empty key logged" "$(line "$so" 1)" "weights-save: source=blend prev="
rc=0
so="$(env -u PREV_KEY "$script" "$prev" "$merged" "$out" 2>"$T_TMP/se.txt")" || rc=$?
expect_rc "unset PREV_KEY, valid prev" 0
expect_eq "unset key logged" "$(line "$so" 1)" "weights-save: source=blend prev="
expect_eq "no unbound variable error" "$(grep -c unbound "$T_TMP/se.txt")" "0"
rc=0
so="$(env -u PREV_KEY "$script" "$T_TMP/absent.txt" "$merged" "$out" 2>"$T_TMP/se.txt")" || rc=$?
expect_rc "unset PREV_KEY, missing prev" 0
expect_eq "unset key miss" "$(line "$so" 1)" "weights-save: source=run reason=miss"
expect_eq "unset key miss output is merged" "$(cmp -s "$merged" "$out" && echo same)" "same"

# Unwritable output directory, for both the blend and the run path.
sv "$prev" "$merged" "$T_TMP/nodir/out.txt"
expect_rc "unwritable dir (blend)" 2
expect_out_has_text "$se" "save-weights.sh: blend failed:" "blend failure named on stderr"
sv "$T_TMP/absent.txt" "$merged" "$T_TMP/nodir/out.txt"
expect_rc "unwritable dir (run)" 2
expect_out_has_text "$se" "save-weights.sh: cannot write" "run failure named on stderr"

# Blend failure on a prev that passes --check-weights (weight over the blend limit): exit 2, out untouched, no tmp.
huge="$T_TMP/huge.txt"
printf '%s\n300000000.0 apps/a/test_a.sh\n' "$hdr" > "$huge"
printf 'keep\n' > "$out"
sv "$huge" "$merged" "$out"
expect_rc "blend failed" 2
expect_out_has_text "$se" "save-weights.sh: blend failed:" "blend failed on stderr"
expect_eq "out untouched after blend failure" "$(cat "$out")" "keep"
expect_eq "no tmp after blend failure" "$(no_tmp)" "none"

# Output path that is a directory: refused, nothing moved into it.
mkdir -p "$T_TMP/outdir"
sv "$prev" "$merged" "$T_TMP/outdir"
expect_rc "out is a directory" 2
expect_out_has_text "$se" "output path is a directory" "directory reason on stderr"
expect_eq "nothing moved into the directory" "$(find "$T_TMP/outdir" -mindepth 1 | wc -l | tr -d ' ')" "0"

# Usage.
rc=0
se="$("$script" "$prev" "$merged" 2>&1 >/dev/null)" || rc=$?
expect_rc "too few args" 2
expect_eq "usage line" "$se" "usage: save-weights.sh <prev-file> <merged-file> <out-file>"
rc=0
"$script" "$prev" "$merged" "$out" extra >/dev/null 2>&1 || rc=$?
expect_rc "too many args" 2

t_finish
