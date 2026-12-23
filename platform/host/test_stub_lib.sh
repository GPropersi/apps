#!/usr/bin/env bash
# Tests for stub-lib.sh, the stub writers of the installer tests: the call-log line of a /bin/sh stub (mkstub) and of a
# bash stub (mkstub_bash) is byte for byte the line lib.sh's t_stub writes, for awkward arguments too, so every
# expect_calls_* assertion in the installer tests matches exactly what it matched against the old bash-only writer. Then
# the privileged-call checks (expect_privileged, priv_watch) against hand-written call logs.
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

# ---- expect_privileged / priv_watch ----
# Each case runs in a child bash with its own call log and its own pass/fail counters, so a helper failure is observed
# as that child's exit status and output rather than counted here.

# priv_case <log> <code>: a call log holding <log>, then <code> (eval'd) and t_finish in a child; sets $rc and $out.
priv_case() {
  printf '%s' "$1" > "$T_TMP/priv.log"
  run_cmd bash -c '. "$1"; . "$2"; CALL_LOG="$3"; eval "$4"; t_finish' _ "$here/../test/lib.sh" "$here/stub-lib.sh" \
    "$T_TMP/priv.log" "$2"
}
GOOD=$'cat /etc/x\nfakesudo chown 0:0 /r/a\nchown 0:0 /r/a\nchowner z\nfakesudo install -m 0644 -- s /r/b\ninstall -m 0644 -- s /r/b\n'

priv_case "$GOOD" 'expect_privileged good chown install'
expect_rc "expect_privileged passes on privileged pairs (an unlisted or look-alike command is not checked)" 0
expect_out_has "the good log is one passed assertion" "1 passed, 0 failed"

priv_case "$GOOD"$'chown 0:0 /r/c\n' 'expect_privileged bare chown install'
expect_rc "expect_privileged fails on a call without the prefix" 1
expect_out_has "the unprefixed call is named with its log line" "not via fakesudo (log line 7): chown 0:0 /r/c"

priv_case $'fakesudo chown 0:0 /r/a\nchown 0:0 /r/b\n' 'expect_privileged mismatch chown'
expect_rc "expect_privileged fails on a prefixed line with different arguments" 1
expect_out_has "the mismatched call is named" "(log line 2): chown 0:0 /r/b"

priv_case $'fakesudo chown 0:0 /r/a\nlogger x\nchown 0:0 /r/a\n' 'expect_privileged apart chown'
expect_rc "expect_privileged fails when the prefixed line is not immediately before" 1

priv_case $'fakesudo timeout 20 docker pull img\ndocker pull img\nfakesudo env A=1 docker compose up\ndocker compose up\n' \
  'expect_privileged wrapped docker'
expect_rc "a call through an exec wrapper under fakesudo is privileged" 0

priv_case $'timeout 20 docker pull img\ndocker pull img\nfakesudo timeout 20 docker pull other\ndocker pull img\n' \
  'expect_privileged unwrapped docker'
expect_rc "a wrapper line without fakesudo, or a fakesudo wrapper with other arguments, is not privileged" 1
expect_out_has "the first bare wrapped call is named" "(log line 2): docker pull img"
expect_out_has "the mismatched wrapped call is named" "(log line 4): docker pull img"

priv_case $'cat /etc/x\nfakesudo cat /etc/y\n' 'expect_privileged none chown install'
expect_rc "expect_privileged fails closed when no listed call was logged" 1
expect_out_has "the empty check says nothing was checked" "no call of chown install in the call log"

priv_case $'chown a 1\nchown a 2\nchown a 3\nchown a 4\nchown a 5\nchown a 6\nchown a 7\n' 'expect_privileged many chown'
expect_rc "many offenders fail" 1
expect_out_has "the offender list is capped" "... and 2 more"
expect_out_lacks "the sixth offender is not printed" "chown a 6"

priv_case "$GOOD" 'priv_watch chown install; t_reset_calls; t_reset_calls; printf "chown 0:0 /r/z\n" >> "$CALL_LOG"; t_reset_calls; [ ! -s "$CALL_LOG" ] || echo NOT-CLEARED; priv_watch_finish'
expect_rc "priv_watch fails a reset segment holding an unprefixed call" 1
expect_out_has "the failing segment is numbered (empty segments still count)" "call-log segment 3 has a chown install call"
expect_out_has "the sweep names the unprefixed call" "chown 0:0 /r/z"
expect_out_lacks "t_reset_calls still clears the log under a watch" "NOT-CLEARED"
expect_out_has "one good segment and both commands seen pass; the empty segments are not assertions" "3 passed, 1 failed"

priv_case "$GOOD" 'priv_watch chown install mv; priv_watch_finish'
expect_rc "priv_watch_finish fails a watched command that never ran privileged" 1
expect_out_has "the never-seen command is named" "mv never ran through the privilege prefix"

priv_case "$GOOD" 'priv_watch_finish'
expect_rc "priv_watch_finish without a watch list fails" 1

priv_case $'fakesudo sh -c x\nchown 0:0 /r/.restore-12\nchown 0:0 /r/other\n' \
  'priv_watch_exempt "^chown 0:0 /r/\\.restore-[0-9]+$" "inside a priv sh -c"; expect_privileged ex chown'
expect_rc "an exempt line is skipped, the rest is still checked" 1
expect_out_lacks "the exempt line is not reported" "restore-12"
expect_out_has "the other bare call is reported" "(log line 3): chown 0:0 /r/other"

priv_case $'chown 0:0 /r/bare\n' 'priv_watch chown; t_reset_calls; priv_watch_off "remote sudo"; printf "chown 0:0 /r/later\n" >> "$CALL_LOG"; t_reset_calls; priv_watch_finish'
expect_rc "priv_watch_off still checks the segment before it" 1
expect_out_has "the bare call before the pause is reported" "chown 0:0 /r/bare"
expect_out_lacks "calls after priv_watch_off are not checked" "/r/later"
expect_out_has "an unprivileged call does not count as the command having run privileged" "chown never ran through the privilege prefix"

priv_case '' 'priv_watch_off'
expect_rc "priv_watch_off without a reason is refused" 2

priv_case '' 'priv_watch chown; priv_watch_off "remote sudo"; printf "chown 0:0 /r/off\n" >> "$CALL_LOG"; priv_watch_on;
  printf "chown 0:0 /r/after\n" >> "$CALL_LOG"; t_reset_calls; priv_watch_finish'
expect_rc "priv_watch_on resumes the sweeps" 1
expect_out_has "a bare call after priv_watch_on is reported (segment 1 was the sweep before the pause)" \
  "call-log segment 2 has a chown call"
expect_out_has "the reported call is the one after the resume" "chown 0:0 /r/after"
expect_out_lacks "a call made while off is not checked after the resume" "/r/off"

priv_case '' 'priv_watch chown; priv_watch_off "remote sudo"; printf "chown 0:0 /r/off\n" >> "$CALL_LOG"; priv_watch_on;
  printf "fakesudo chown 0:0 /r/a\nchown 0:0 /r/a\n" >> "$CALL_LOG"; priv_watch_finish'
expect_rc "a privileged call after priv_watch_on passes" 0
expect_out_has "the resumed segment and the seen command pass" "2 passed, 0 failed"

priv_case '' 'priv_watch_on'
expect_rc "priv_watch_on without a watch list is refused" 2

priv_case "$GOOD" 't_reset_calls; [ ! -s "$CALL_LOG" ] || echo NOT-CLEARED'
expect_rc "without a watch t_reset_calls is a plain reset and checks nothing" 0
expect_out_lacks "the plain reset clears the log" "NOT-CLEARED"
expect_out_has "the plain reset is not an assertion" "0 passed, 0 failed"

t_finish
