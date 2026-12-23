#!/usr/bin/env bash
# Tests for verify-weights.sh: matching sha, changed byte, unset or empty inputs, missing argument, no trailing newline and an
# empty WEIGHTS.
# SC1091: sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh.
# shellcheck disable=SC1091,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
script="$here/verify-weights.sh"

t_init
dest="$T_TMP/dest.txt"
text=$'# Seconds per file\n12.5 apps/a/test_a.sh\n3 platform/b/test_b.sh'
sha="$(printf '%s\n' "$text" | sha256sum | cut -d' ' -f1)"

run_cmd env WEIGHTS="$text" WEIGHTS_SHA256="$sha" "$script" "$dest"
expect_rc "matching sha" 0
expect_eq "sha logged" "$out" "weights sha256=$sha"
expect_eq "dest is the printed text" "$(sha256sum "$dest" | cut -d' ' -f1)" "$sha"

changed="${text/12.5/12.6}"
changed_sha="$(printf '%s\n' "$changed" | sha256sum | cut -d' ' -f1)"
run_cmd env WEIGHTS="$changed" WEIGHTS_SHA256="$sha" "$script" "$dest"
expect_rc "changed byte" 1
expect_out_has "mismatch text" "verify-weights.sh: sha256 mismatch: expected $sha got $changed_sha"

run_cmd env -u WEIGHTS_SHA256 WEIGHTS="$text" "$script" "$dest"
expect_rc "WEIGHTS_SHA256 unset" 2
run_cmd env WEIGHTS="$text" WEIGHTS_SHA256="" "$script" "$dest"
expect_rc "WEIGHTS_SHA256 empty" 2
run_cmd env -u WEIGHTS WEIGHTS_SHA256="$sha" "$script" "$dest"
expect_rc "WEIGHTS unset" 2
run_cmd env WEIGHTS="$text" WEIGHTS_SHA256="$sha" "$script"
expect_rc "missing dest argument" 2

# mismatch text goes to stderr, the sha line to stdout.
so="$(WEIGHTS="$changed" WEIGHTS_SHA256="$sha" "$script" "$dest" 2>"$T_TMP/se.txt")"
expect_eq "stdout is only the sha line" "$so" "weights sha256=$changed_sha"
expect_eq "mismatch text on stderr" "$(cat "$T_TMP/se.txt")" "verify-weights.sh: sha256 mismatch: expected $sha got $changed_sha"

# A WEIGHTS value without a trailing newline (as $(cat file) yields) matches the sha of a file that has one.
resolved="$T_TMP/resolved.txt"
printf '%s\n' "$text" > "$resolved"
rsha="$(sha256sum "$resolved" | cut -d' ' -f1)"
run_cmd env WEIGHTS="$(cat "$resolved")" WEIGHTS_SHA256="$rsha" "$script" "$dest"
expect_rc "no trailing newline in WEIGHTS" 0
expect_eq "dest equals the resolved file" "$(cmp -s "$resolved" "$dest" && echo same)" "same"

# An empty WEIGHTS is input, not a usage error: it yields a one-newline file and a sha mismatch.
run_cmd env WEIGHTS="" WEIGHTS_SHA256="$sha" "$script" "$dest"
expect_rc "empty WEIGHTS with other sha" 1
expect_eq "empty WEIGHTS writes one newline" "$(wc -c < "$dest" | tr -d ' ')" "1"
nl_sha="$(printf '\n' | sha256sum | cut -d' ' -f1)"
run_cmd env WEIGHTS="" WEIGHTS_SHA256="$nl_sha" "$script" "$dest"
expect_rc "empty WEIGHTS with its own sha" 0

# An unwritable destination (a directory) is a usage-class failure.
run_cmd env WEIGHTS="$text" WEIGHTS_SHA256="$sha" "$script" "$T_TMP"
expect_rc "unwritable destination" 2
expect_out_has "unwritable destination text" "verify-weights.sh: cannot write $T_TMP"

t_finish
