#!/usr/bin/env bash
# converge.sh: bring every installer-delivered component of one host up to date, in dependency order.
#
# Usage: converge.sh [--confirm <list>] [--pubkey-file PATH] <alias>
#   <alias>        an ssh alias listed in hosts.txt (HOSTS_FILE overrides the file: tests only)
#   --confirm      comma-separated, from `data,ingress`: components whose install may run off a TTY (both restart or
#                  replace a stack that other things depend on; on a TTY converge asks instead)
#   --pubkey-file  passed to the install of deploy-user and claude-access only (their installers always need it)
#
# For each component of the host, in the table order of lib/hosts.sh: run its read-only verify (--host <alias>); rc 0
# prints `already: <component>`; rc 1 means stale, so install, then verify again; any other rc (2 usage, 255 ssh, 124
# timeout) stops with exit 1 and no install. access-env is check-only (its write needs operator values): rc 1 stops naming
# `make host-access-env`, rc 2 prints SKIPPED and goes on. The first failing check line of each stale verify is printed
# and logged before its install. A failing install or re-verify stops with the installer's output and the by-hand make
# target. Never runs init-repo, run-now, restore-only, --force or a host-test lifecycle verb.
#
# Refuses (exit 1) unless HEAD equals origin/main after a timeout-bounded fetch and platform/ is clean: a behind or dirty
# checkout would install older code over a newer host, an ahead one unmerged code that the stamp gate rejects against
# main's installers. To install branch code before merge use `make host-jobs` or `make host-deploy-user`.
#
# Test seams: PLATFORM_HOST_DIR (where the installers are; default this script's directory), CONVERGE_REPO (the git
# checkout; default this script's repo), HOSTS_FILE, CONVERGE_ASSUME_TTY=1 (take the TTY branch, reading stdin), and the
# HOST_*_TIMEOUT variables of lib/hosts.sh.
#
# Exit: 0 every component current (or made so) | 1 refused or stopped | 2 usage error
set -uo pipefail

self_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/hosts.sh disable=SC1091
. "$self_dir/lib/hosts.sh"

log() { printf '%s converge: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >&2; }
usage() { echo "usage: converge.sh [--confirm <data|ingress|data,ingress>] [--pubkey-file PATH] <alias>" >&2; exit 2; }
die2() { echo "converge: $1" >&2; exit 2; }

CONFIRM=""
CONFIRM_SET=0
PUBKEY=""
ALIAS=""
while [ $# -gt 0 ]; do
  case "$1" in
    --confirm) [ $# -ge 2 ] || usage; CONFIRM="$2"; CONFIRM_SET=1; shift 2 ;;
    --pubkey-file) [ $# -ge 2 ] || usage; PUBKEY="$2"; shift 2 ;;
    -h | --help) sed -n '2,/^set -/{/^set -/!p;}' "${BASH_SOURCE[0]}"; exit 0 ;;
    -*) usage ;;
    *) [ -z "$ALIAS" ] || usage; ALIAS="$1"; shift ;;
  esac
done
[ -n "$ALIAS" ] || usage
[[ "$ALIAS" =~ $HOSTS_ALIAS_RE ]] || die2 "bad alias '$ALIAS'"

if [ "$CONFIRM_SET" -eq 1 ]; then
  case "$CONFIRM" in data | ingress | data,ingress) ;; *) die2 "--confirm takes data, ingress or data,ingress (got '$CONFIRM')" ;; esac
fi
if [ -n "$PUBKEY" ]; then
  [ -f "$PUBKEY" ] && [ -r "$PUBKEY" ] || die2 "--pubkey-file '$PUBKEY' is not a readable file"
  PUBKEY="$(cd "$(dirname "$PUBKEY")" && pwd)/$(basename "$PUBKEY")"
fi

HOSTDIR="${PLATFORM_HOST_DIR:-$self_dir}"
[ -d "$HOSTDIR" ] || die2 "PLATFORM_HOST_DIR '$HOSTDIR' is not a directory"
HOSTDIR="$(cd "$HOSTDIR" && pwd)"
HOSTS_FILE="${HOSTS_FILE:-$self_dir/hosts.txt}"
[ -r "$HOSTS_FILE" ] || die2 "cannot read hosts file $HOSTS_FILE"
HOSTS_FILE="$(cd "$(dirname "$HOSTS_FILE")" && pwd)/$(basename "$HOSTS_FILE")"
REPO="${CONVERGE_REPO:-$(git -C "$self_dir" rev-parse --show-toplevel 2>/dev/null)}"
[ -n "$REPO" ] && [ -d "$REPO" ] || die2 "cannot find the repo checkout (set CONVERGE_REPO)"
REPO="$(cd "$REPO" && pwd)"

hosts_parse "$HOSTS_FILE" || exit 2
[ -n "${HOSTS_ENTRY[$ALIAS]+x}" ] || die2 "alias '$ALIAS' is not in $HOSTS_FILE (add it first)"

# From here the work does not depend on where the operator ran it (the access-env check's gh reads the repo of the cwd).
cd "$REPO" || die2 "cannot cd to $REPO"

STEP_OUT="$(mktemp)"
trap 'rm -f "$STEP_OUT"' EXIT
STEP_RC=0

# run_step <label> <timeout> <capture|stream> <cmd...>: one external call under an outer timeout, with a timestamped start
# and its rc and duration. Output lands in $STEP_OUT (stream: also on stdout as it is produced); rc in $STEP_RC.
run_step() {
  local label="$1" tmo="$2" mode="$3" start rc=0
  shift 3
  log "$label: start"
  start=$SECONDS
  if [ "$mode" = stream ]; then
    timeout -k 5 "$tmo" "$@" </dev/null 2>&1 | tee "$STEP_OUT"
    rc="${PIPESTATUS[0]}"
  else
    timeout -k 5 "$tmo" "$@" </dev/null >"$STEP_OUT" 2>&1 || rc=$?
  fi
  log "$label: end rc=$rc $((SECONDS - start))s"
  STEP_RC="$rc"
}

stop() { log "STOP: $*"; exit 1; }

# first_failing: the first FAIL: line of $STEP_OUT, else its first non-empty line.
first_failing() {
  local l
  l="$(grep -m1 '^FAIL:' "$STEP_OUT")"
  [ -n "$l" ] || l="$(grep -m1 '[^[:space:]]' "$STEP_OUT")"
  printf '%s\n' "$l"
}

# need_consent <component> <first-failing-line>: data and ingress only.
need_consent() {
  local c="$1" why="$2" q ans=""
  case "$c" in data | ingress) ;; *) return 0 ;; esac
  if [ -t 0 ] || [ "${CONVERGE_ASSUME_TTY:-}" = 1 ]; then
    if [ "$c" = data ]; then q="Install the shared data stack on $ALIAS? [y/N] "
    else q="Install the ingress stack on $ALIAS? This briefly interrupts every app. [y/N] "; fi
    printf '%s' "$q" >&2
    read -r ans || ans=""
    case "$ans" in y | Y) return 0 ;; esac
    stop "$c install declined on $ALIAS"
  fi
  case ",$CONFIRM," in *",$c,"*) return 0 ;; esac
  stop "refusing to change $c on $ALIAS without --confirm $c (first failing check: $why)"
}

start_all=$SECONDS
log "git pre-flight: start (repo $REPO)"
state="$(hosts_checkout_state "$REPO")"
log "git pre-flight: end state=$state $((SECONDS - start_all))s"
[ "$state" = current ] || stop "refusing to converge $ALIAS: the checkout is $state (HEAD must equal origin/main and platform/ must be clean; for branch code use make host-jobs or make host-deploy-user)"

mapfile -t comps < <(hosts_for "$ALIAS")
for comp in "${comps[@]}"; do
  read -r -a vspec <<<"$(hosts_field "$comp" 2)"
  ispec_raw="$(hosts_field "$comp" 3)"
  target="$(hosts_make_target "$comp" "$ALIAS")"

  run_step "$comp verify" "$HOST_VERIFY_TIMEOUT" capture "$HOSTDIR/${vspec[0]}" "${vspec[@]:1}" --host "$ALIAS"
  vrc="$STEP_RC"

  if [ "$comp" = access-env ]; then
    case "$vrc" in
      0) echo "already: $comp" ;;
      1) stop "access-env on $ALIAS is missing or differs from the operator values; run $target" ;;
      2)
        why="$(grep -m1 '^write-access-env: ' "$STEP_OUT")"
        [ -n "$why" ] || why="$(first_failing)"
        [ -n "$why" ] || why="no reason given"
        echo "SKIPPED: access-env ($why; run make host-access-env to check)" ;;
      *) cat "$STEP_OUT"; stop "$comp verify on $ALIAS exited rc $vrc (not treated as stale); no install ran" ;;
    esac
    continue
  fi

  case "$vrc" in
    0) echo "already: $comp"; continue ;;
    1) ;;
    *) cat "$STEP_OUT"; stop "$comp verify on $ALIAS exited rc $vrc (not treated as stale); no install ran" ;;
  esac

  why="$(first_failing)"
  log "first failing check: $why"
  need_consent "$comp" "$why"

  read -r -a ispec <<<"$ispec_raw"
  extra=()
  case "$comp" in deploy-user | claude-access) [ -z "$PUBKEY" ] || extra=(--pubkey-file "$PUBKEY") ;; esac
  run_step "$comp install" "$HOST_INSTALL_TIMEOUT" stream "$HOSTDIR/${ispec[0]}" "${ispec[@]:1}" ${extra[@]+"${extra[@]}"} --host "$ALIAS"
  [ "$STEP_RC" -eq 0 ] || stop "$comp install on $ALIAS failed (rc $STEP_RC); the installer's output is above; fix it, or run $target by hand"

  run_step "$comp re-verify" "$HOST_VERIFY_TIMEOUT" capture "$HOSTDIR/${vspec[0]}" "${vspec[@]:1}" --host "$ALIAS"
  if [ "$STEP_RC" -ne 0 ]; then
    cat "$STEP_OUT"
    stop "$comp on $ALIAS still fails verify after its install (rc $STEP_RC); run $target by hand"
  fi
  echo "installed: $comp"
done

log "done: $ALIAS is current"
