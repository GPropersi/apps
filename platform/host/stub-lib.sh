#!/usr/bin/env bash
# Stub writers shared by the installer tests (platform/host/test_install_*.sh). Source it after lib.sh's t_init (it needs
# $STUB_BIN); do not run it.
#
#   mkstub <name> <<'EOF' ... EOF        the body (stdin) runs under /bin/sh: POSIX only
#   mkstub_bash <name> <<'EOF' ... EOF   the body runs under bash: for arrays, ${v//a/b}, ${@: -1}, [[ ]], declare -A
#
# Every stub first appends one line to $CALL_LOG, byte for byte what lib.sh's t_stub writes: the name, then " <arg>" for
# each argument verbatim (unquoted, so an argument holding a space or a newline is written as is), then "\n".
#
# Why: an installer run makes thousands of stub calls (test_install_admin.sh made ~28k fakesudo calls alone). A bash
# start per call plus a separate open-and-append of the log per argument made these files CPU-bound; /bin/sh starts
# several times faster and one redirection opens the log once per call.

# _stub_write <shebang> <name>: the shared writer.
_stub_write() {
  local shebang="$1" name="$2"
  # The name is written into the stub unquoted, so refuse anything but a plain command name.
  if ! [[ "$name" =~ ^[A-Za-z0-9_.-]+$ ]]; then
    echo "stub-lib: refusing stub name '$name'" >&2
    exit 2
  fi
  {
    printf '%s\n' "$shebang"
    # shellcheck disable=SC2016 # $@, $a and $CALL_LOG expand when the stub runs.
    printf '{ printf %%s %s; for a in "$@"; do printf '"' %%s'"' "$a"; done; printf '"'\\\\n'"'; } >> "$CALL_LOG"\n' "$name"
    cat
  } > "$STUB_BIN/$name"
  chmod +x "$STUB_BIN/$name"
}

mkstub() { _stub_write '#!/bin/sh' "$1"; }
mkstub_bash() { _stub_write '#!/usr/bin/env bash' "$1"; }

# ---- privileged-call checks ----
#
# The installer tests run with INSTALL_<X>_SUDO=fakesudo, a stub that logs "fakesudo <cmd> <args>" and then execs <cmd>.
# When <cmd> is itself a stub it logs "<cmd> <args>" next, so a call made through `priv` is two adjacent identical lines
# but for the prefix, and a call that skipped `priv` is a "<cmd> <args>" line with no such line right before it. A call
# through an unstubbed exec wrapper (`priv timeout 20 docker ...`, `priv env K=V docker compose ...`) is the line
# "fakesudo timeout 20 docker ..." right before "docker ...", so a preceding fakesudo line that ends in " <the same
# line>" counts as privileged too. Only a stubbed command is observable: an unstubbed one (chmod, mkdir, cp, rm in most
# files) logs nothing of its own, so its lost prefix is not seen here. A call whose argument holds a newline spans
# several log lines and would be misread; no watched command takes one.
#
#   expect_privileged <label> <cmd>...  one assertion over the current call log: every logged call of a listed command
#                                       is privileged, and at least one was logged (zero means nothing was checked: fail);
#                                       it reads the log only, so it can run any number of times between resets
#   priv_watch <cmd>...                 from here on every t_reset_calls first checks the log it is about to clear the
#                                       same way (one assertion per segment that logged a listed call; a segment with
#                                       none, such as a refused precondition, is not an assertion)
#   priv_watch_exempt <ERE> <why>       a call line matching the ERE is not checked: only for a call that is privileged by
#                                       an enclosing `priv sh -c '...'` (the shell, not the call, carries the prefix)
#   priv_watch_off <why>                checks the current segment, then stops the sweeps: for a test section whose
#                                       privilege is not the fakesudo prefix (e.g. a remote `sudo -n` run locally)
#   priv_watch_on                       ends a priv_watch_off: clears the log unswept (calls made while off are not
#                                       checked), then sweeps again with the same list and exemption
#   priv_watch_finish                  call right before t_finish: checks the last segment, then fails for each listed
#                                       command that never ran privileged in the whole file (a stale list, or a file
#                                       that stopped exercising the sudo path, is visible rather than silently passing)
#
# Cost: one awk pass over the log per check, not one per line.

PRIV_WATCH=()
PRIV_SEGMENT=0
PRIV_PAUSED=0
PRIV_EXEMPT=""
declare -A PRIV_SEEN=()

# _priv_scan <cmd>...: prints "SEEN <cmd>=<privileged calls>..." then up to five offending lines (and a count of the rest).
_priv_scan() {
  awk -v cmds="$*" -v skip="$PRIV_EXEMPT" '
    BEGIN { n = split(cmds, c, " "); for (i = 1; i <= n; i++) { want[c[i]] = 1; seen[c[i]] = 0 } }
    ($1 in want) && !(skip != "" && $0 ~ skip) {
      ok = prev == "fakesudo " $0
      # through an exec wrapper (priv timeout 20 docker ..., priv env K=V docker compose ...): the line ends the same
      if (!ok && index(prev, "fakesudo ") == 1 && length(prev) > length($0) + 9) ok = substr(prev, length(prev) - length($0)) == " " $0
      if (ok) seen[$1]++
      else { nbad++; if (nbad <= 5) bad = bad "\nnot via fakesudo (log line " NR "): " $0 }
    }
    { prev = $0 }
    END {
      line = "SEEN"
      for (i = 1; i <= n; i++) line = line " " c[i] "=" seen[c[i]]
      if (nbad > 5) bad = bad "\n... and " (nbad - 5) " more"
      printf "%s%s\n", line, bad
    }' "$CALL_LOG"
}

# _priv_check <label> <cmd>...: runs the scan; sets PRIV_TOTAL (privileged calls seen) and PRIV_BAD (offenders, empty if none),
# and adds the per-command counts to PRIV_SEEN.
_priv_check() {
  shift
  local res kv
  res="$(_priv_scan "$@")"
  PRIV_BAD=""
  [ "$res" = "${res#*$'\n'}" ] || PRIV_BAD="${res#*$'\n'}"
  PRIV_TOTAL=0
  for kv in ${res%%$'\n'*}; do
    [ "$kv" != SEEN ] || continue
    PRIV_TOTAL=$((PRIV_TOTAL + ${kv#*=}))
    PRIV_SEEN[${kv%%=*}]=$((${PRIV_SEEN[${kv%%=*}]:-0} + ${kv#*=}))
  done
}

expect_privileged() {
  local label="$1"
  _priv_check "$@"
  if [ -n "$PRIV_BAD" ]; then
    _fail "$label: every ${*:2} call runs through the privilege prefix" "${PRIV_BAD#$'\n'}"
  elif [ "$PRIV_TOTAL" -eq 0 ]; then
    _fail "$label: a privileged call was logged" "no call of ${*:2} in the call log, so nothing was checked"
  else
    _pass
  fi
}

priv_watch() {
  local c
  PRIV_WATCH=("$@")
  for c in "$@"; do PRIV_SEEN[$c]=0; done
}

# _priv_sweep: the t_reset_calls check of the segment about to be cleared.
_priv_sweep() {
  PRIV_SEGMENT=$((PRIV_SEGMENT + 1))
  _priv_check - "${PRIV_WATCH[@]}"
  if [ -n "$PRIV_BAD" ]; then
    _fail "priv_watch: call-log segment $PRIV_SEGMENT has a ${PRIV_WATCH[*]} call outside the privilege prefix" \
      "${PRIV_BAD#$'\n'}"
  elif [ "$PRIV_TOTAL" -gt 0 ]; then
    _pass
  fi
}

# t_reset_calls (replaces lib.sh's): sweep first when a watch is set; the reset itself is unchanged.
t_reset_calls() {
  [ "${#PRIV_WATCH[@]}" -eq 0 ] || [ "$PRIV_PAUSED" -eq 1 ] || _priv_sweep
  : > "$CALL_LOG"
}

priv_watch_exempt() {
  [ -n "${2:-}" ] || { echo "stub-lib: priv_watch_exempt needs a reason" >&2; exit 2; }
  PRIV_EXEMPT="$1"
}

priv_watch_off() {
  [ -n "${1:-}" ] || { echo "stub-lib: priv_watch_off needs a reason" >&2; exit 2; }
  [ "${#PRIV_WATCH[@]}" -eq 0 ] || [ "$PRIV_PAUSED" -eq 1 ] || _priv_sweep
  PRIV_PAUSED=1
}

priv_watch_on() {
  [ "${#PRIV_WATCH[@]}" -gt 0 ] || { echo "stub-lib: priv_watch_on needs a priv_watch list" >&2; exit 2; }
  : > "$CALL_LOG"
  PRIV_PAUSED=0
}

priv_watch_finish() {
  local c
  if [ "${#PRIV_WATCH[@]}" -eq 0 ]; then
    _fail "priv_watch_finish: no priv_watch list was set"
    return 0
  fi
  [ "$PRIV_PAUSED" -eq 1 ] || _priv_sweep
  for c in "${PRIV_WATCH[@]}"; do
    if [ "${PRIV_SEEN[$c]:-0}" -gt 0 ]; then
      _pass
    else
      _fail "priv_watch: $c never ran through the privilege prefix in this file" \
        "stale watch list, or the sudo path is no longer exercised"
    fi
  done
}
