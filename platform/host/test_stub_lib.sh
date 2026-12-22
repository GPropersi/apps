#!/usr/bin/env bash
# Tests for stub-lib.sh, the stub writers of the installer tests: the call-log line of a /bin/sh stub (mkstub) and of a
# bash stub (mkstub_bash) is byte for byte the line lib.sh's t_stub writes, for awkward arguments too, so every
# expect_calls_* assertion in the installer tests matches exactly what it matched against the old bash-only writer.
# SC1091: lib.sh and stub-lib.sh are sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh.
# SC2016: single-quoted arguments and stub bodies are literal on purpose.
# shellcheck disable=SC1091,SC2016,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
# shellcheck source=stub-lib.sh
. "$here/stub-lib.sh"

t_init

# The reference stub (lib.sh's writer) and the two new ones, all exiting 0 after logging.
t_stub refstub 0
printf 'exit 0\n' | mkstub shstub
printf 'exit 0\n' | mkstub_bash bashstub

expect_eq "mkstub runs its body under /bin/sh" "$(head -n1 "$STUB_BIN/shstub")" "#!/bin/sh"
expect_eq "mkstub_bash runs its body under bash" "$(head -n1 "$STUB_BIN/bashstub")" "#!/usr/bin/env bash"

# drive <stub>: the same calls in the same order; the log is then renamed to <stub>.log with the name replaced by NAME.
drive() {
  local s="$1"
  t_reset_calls
  "$s"
  "$s" ""
  "$s" a "b c" "" d
  "$s" -n -e -- '%s' '%d%%' 'back\slash\n' "\\\\""$(printf 'multi\nline')" "$(printf 'tab\tx')" '$HOME' '`x`' "'q'" '"dq"' '*' -
  "$s" "$(printf 'trail\nx\n\ny')" 'x\c y' '\0101' "$(printf '\001\177\303\251')"
  sed "s/^$s/NAME/" "$CALL_LOG" > "$T_TMP/$s.log"
}
drive refstub
drive shstub
drive bashstub

if cmp -s "$T_TMP/refstub.log" "$T_TMP/shstub.log"; then _pass; else _fail "a /bin/sh stub logs the same bytes as t_stub"; fi
if cmp -s "$T_TMP/refstub.log" "$T_TMP/bashstub.log"; then _pass; else _fail "a bash stub logs the same bytes as t_stub"; fi
# Guard the comparison itself: the reference log holds every call, with arguments verbatim.
expect_eq "the reference log has one line per call plus the embedded newlines" "$(wc -l < "$T_TMP/refstub.log")" "9"
expect_eq "an empty argument list logs the bare name" "$(head -n1 "$T_TMP/refstub.log")" "NAME"
if grep -qxF 'NAME a b c  d' "$T_TMP/refstub.log"; then _pass; else _fail "arguments are space-joined verbatim"; fi

# The stub's own body runs after the log line, with its arguments and exit status intact.
printf 'printf "%%s|" "$@"\nexit 7\n' | mkstub echo7
run_cmd echo7 "a b" c
expect_rc "a /bin/sh stub keeps its body's exit status" 7
expect_eq "a /bin/sh stub's body sees the arguments unchanged" "$out" "a b|c|"

# A name the writer cannot embed safely is refused, and nothing is written.
for bad in 'two words' 'a;b' 'x$y' ''; do
  run_cmd bash -c '. "$1"; STUB_BIN="$2"; mkstub "$3" </dev/null' _ "$here/stub-lib.sh" "$STUB_BIN" "$bad"
  expect_rc "stub name '$bad' is refused" 2
  expect_out_has "the refusal names the stub" "refusing stub name"
done
expect_eq "a refused name leaves no stub behind" "$(find "$STUB_BIN" -type f | wc -l)" "4"

t_finish
