#!/usr/bin/env bash
# drift.sh: read-only report of which installer-delivered components of one host (or every host in hosts.txt) are stale.
#
# Usage: drift.sh <alias>|all
#   <alias>  an ssh alias listed in hosts.txt (HOSTS_FILE overrides the file: tests only); `all` checks every host in it
#
# Runs only the verify column of lib/hosts.sh (never an install verb), each call under HOST_VERIFY_TIMEOUT, and prints one
# line per component: `<alias> <component> <status>`.
#   PASS                verify rc 0
#   FAIL (<line>)       verify rc 1; <line> is the first `FAIL:` line of its stdout (access-env: its first
#                       `write-access-env: ` stderr line)
#   ERROR rc=<n> (...)  any other rc (2 usage, 255 ssh or lookup failure, 124 timeout)
#   SKIPPED (<reason>)  access-env rc 2 only (no usable operator values): shown, not counted as drift
# After the first rc 255 or 124 for a host, its remaining components print ERROR rc=<n> without being called.
# A checkout that is not equal to origin/main, or is dirty under platform/, prints `WARN:` on stderr and still runs.
# The access-env check reads the repo's GitHub variables through gh, so drift cds to the repo root first.
#
# Test seams: PLATFORM_HOST_DIR, CONVERGE_REPO, HOSTS_FILE and the HOST_*_TIMEOUT variables of lib/hosts.sh.
#
# Exit: 0 no FAIL or ERROR (SKIPPED and WARN never count) | 1 any FAIL or ERROR | 2 usage error
set -uo pipefail

self_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/hosts.sh disable=SC1091
. "$self_dir/lib/hosts.sh"

log() { printf '%s drift: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >&2; }
usage() { echo "usage: drift.sh <alias>|all" >&2; exit 2; }
die2() { echo "drift: $1" >&2; exit 2; }

ALIAS=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help) sed -n '2,/^set -/{/^set -/!p;}' "${BASH_SOURCE[0]}"; exit 0 ;;
    -*) usage ;;
    *) [ -z "$ALIAS" ] || usage; ALIAS="$1"; shift ;;
  esac
done
[ -n "$ALIAS" ] || usage
[ "$ALIAS" = all ] || [[ "$ALIAS" =~ $HOSTS_ALIAS_RE ]] || die2 "bad alias '$ALIAS'"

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
if [ "$ALIAS" = all ]; then
  [ "${#HOSTS_ENTRY[@]}" -gt 0 ] || die2 "no hosts listed in $HOSTS_FILE"
  mapfile -t aliases < <(printf '%s\n' "${!HOSTS_ENTRY[@]}" | sort)
  [ "${#aliases[@]}" -gt 0 ] && [ -n "${aliases[0]}" ] || die2 "no hosts listed in $HOSTS_FILE"
else
  [ -n "${HOSTS_ENTRY[$ALIAS]+x}" ] || die2 "alias '$ALIAS' is not in $HOSTS_FILE (add it first)"
  aliases=("$ALIAS")
fi

cd "$REPO" || die2 "cannot cd to $REPO"

OUT="$(mktemp)"
ERR="$(mktemp)"
trap 'rm -f "$OUT" "$ERR"' EXIT

state="$(hosts_checkout_state "$REPO")"
if [ "$state" != current ]; then
  echo "WARN: the checkout is $state (HEAD should equal origin/main with platform/ clean); verifies compare the host against this checkout's installers" >&2
fi

bad=0
for host in "${aliases[@]}"; do
  mapfile -t comps < <(hosts_for "$host")
  broken=""
  for comp in "${comps[@]}"; do
    if [ -n "$broken" ]; then
      echo "$host $comp ERROR rc=$broken"
      bad=1
      continue
    fi
    read -r -a vspec <<<"$(hosts_field "$comp" 2)"
    log "$host $comp verify: start"
    start=$SECONDS
    rc=0
    timeout -k 5 "$HOST_VERIFY_TIMEOUT" "$HOSTDIR/${vspec[0]}" "${vspec[@]:1}" --host "$host" </dev/null >"$OUT" 2>"$ERR" || rc=$?
    log "$host $comp verify: end rc=$rc $((SECONDS - start))s"
    if [ "$comp" = access-env ]; then
      why="$(grep -m1 '^write-access-env: ' "$ERR")"
    else
      why="$(grep -m1 '^FAIL:' "$OUT")"
    fi
    # An error row with no FAIL: line (ssh failure, usage error, timeout) falls back to the first stderr line, so the
    # cause is not lost.
    if [ -z "$why" ] && [ "$rc" -ne 0 ] && [ "$rc" -ne 1 ]; then
      why="$(grep -m1 '[^[:space:]]' "$ERR")"
    fi
    case "$rc" in
      0) echo "$host $comp PASS" ;;
      1) echo "$host $comp FAIL${why:+ ($why)}"; bad=1 ;;
      2)
        if [ "$comp" = access-env ]; then
          echo "$host $comp SKIPPED (${why:-no reason given})"
        else
          echo "$host $comp ERROR rc=2${why:+ ($why)}"; bad=1
        fi ;;
      *)
        echo "$host $comp ERROR rc=$rc${why:+ ($why)}"; bad=1
        case "$rc" in 255 | 124 | 137) broken="$rc" ;; esac ;;
    esac
  done
done

[ "$bad" -eq 0 ] || exit 1
exit 0
