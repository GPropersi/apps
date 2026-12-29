#!/usr/bin/env bash
# The local acceptance harness entry point (dev machine only; CI never runs it).
#
#   accept-run.sh --app <app> [--scenario <name> | --trivial]    run the app's scenarios, then its controls
#   accept-run.sh --app <app> up-only                            bring the stack up once, then tear it down
#   accept-run.sh verb <name> [args]                             one verb against a running stack (used by interp.py)
#
# A run resolves and checks the pinned hub, starts the hub (harness-up) and the app's local stack once, then for every scenario
# file empties the app's tables (manifest reset_tables), seeds the scenario's identities and runs interp.py; the hub stack is
# kept between files. Teardown removes everything the run created by label. Per file it logs `scenario=<name> result=<pass|
# mismatch:<id>|error> dur=Ns` (`control=<name> ... want=mismatch:<id>` for a control) and the last line is
# `accept summary: scenarios=<p>/<n> controls=<p>/<m> hub_sha=<sha> app_image=<tag> log=<path>`. Exit 0 only when every scenario
# passed and every control stopped at its declared expectation; 1 otherwise; 2 when the stack could not come up.
# Output of a real run belongs in a file:
#   platform/accept/accept-run.sh --app birthdays --trivial > "$scratch/accept.txt" 2>&1
# The first `phase=<name> end rc=N` line with N != 0 names the broken step. The full log is also written to
# ${ACCEPT_LOG_DIR:-${TMPDIR:-/tmp}}/accept-<app>-<UTC ts>.log.
# shellcheck disable=SC1091,SC2034 # SC2034: ACCEPT_FINAL_LINE is read by accept_final_line in the sourced lib; SC1091: the sourced files may be linted in another xargs batch, where shellcheck cannot follow them
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=accept-lib.sh
. "$here/accept-lib.sh"
# shellcheck source=accept-up.sh
. "$here/accept-up.sh"
# shellcheck source=accept-verbs.sh
. "$here/accept-verbs.sh"
# shellcheck source=accept-scenarios.sh
. "$here/accept-scenarios.sh"

usage() {
  echo "usage: accept-run.sh --app <app> [--scenario <name> | --trivial] | --app <app> up-only | verb <name> [args]" >&2
  exit 2
}

if [ "${1:-}" = verb ]; then
  shift
  verb_rc=0
  accept_verb_main "$@" || verb_rc=$?
  exit "$verb_rc"
fi

app=""
mode=""
scenario=""
trivial=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --app)
      [ "$#" -ge 2 ] || usage
      app="$2"
      shift 2
      ;;
    --scenario)
      [ "$#" -ge 2 ] || usage
      scenario="$2"
      shift 2
      ;;
    --trivial)
      trivial=1
      shift
      ;;
    up-only)
      mode="$1"
      shift
      ;;
    *) usage ;;
  esac
done
[[ "$app" =~ ^[a-z][a-z0-9-]{1,30}$ ]] || usage
[ -z "$scenario" ] || [[ "$scenario" =~ ^[a-z][a-z0-9-]{0,31}$ ]] || usage
{ [ -z "$scenario" ] || [ "$trivial" = 0 ]; } || usage
{ [ "$mode" != up-only ] || { [ -z "$scenario" ] && [ "$trivial" = 0 ]; }; } || usage

yml="$ACCEPT_APPS_ROOT/apps/$app/app.yaml"
[ -f "$yml" ] || { echo "accept-run: apps/$app/app.yaml not found" >&2; exit 2; }
notifs_id="$(accept_yaml_top "$yml" notifs_id)"
[[ "$notifs_id" =~ ^[a-z0-9][a-z0-9_]{0,57}$ ]] || { echo "accept-run: apps/$app/app.yaml has no usable notifs_id" >&2; exit 2; }

logdir="${ACCEPT_LOG_DIR:-${TMPDIR:-/tmp}}"
mkdir -p -- "$logdir" || { echo "accept-run: cannot create the log dir $logdir" >&2; exit 2; }
ACCEPT_LOG_FILE="$logdir/accept-$app-$(date -u +%Y%m%dT%H%M%SZ).log"
(umask 077 && : >"$ACCEPT_LOG_FILE") || { echo "accept-run: cannot create the log file $ACCEPT_LOG_FILE" >&2; exit 2; }
export ACCEPT_LOG_FILE

accept_init
accept_install_traps
accept_resolve_hub_repo
accept_check_pin
accept_hub_up "apps_$notifs_id"
accept_up "$app"
if [ "$mode" = up-only ]; then
  accept_log "up-only done; tearing down"
  exit 0
fi
accept_save_verb_env

args=()
[ -z "$scenario" ] || args+=(--scenario "$scenario")
[ "$trivial" = 0 ] || args+=(--trivial)
run_rc=0
accept_run_all "$app" "${args[@]+"${args[@]}"}" || run_rc=$?
ACCEPT_FINAL_LINE="$(accept_summary_line)"
[ "$run_rc" -eq 0 ] || exit 1
exit 0
