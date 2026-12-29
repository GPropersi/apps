#!/usr/bin/env bash
# Sourced by accept-run.sh (never executed), after accept-lib.sh, accept-up.sh and accept-verbs.sh. Runs an app's scenarios and
# controls on the running stack through interp.py, resets the app's data between them, and offers the `verb` subcommand that
# interp.py uses to drive the stack from separate processes.
#
# Entry points: accept_save_verb_env, accept_verb_main <verb> [args], accept_reset_app <testdata dir>,
# accept_run_file <scenario|control> <name> <want id>, accept_run_all <app> [--scenario <name>] [--trivial].
#
# Test seams (optional): ACCEPT_SCENARIO_TIMEOUT (1500 s per interp call), and for interp.py ACCEPT_VERB_CMD (honoured only when
# ACCEPT_TESTING=1) which replaces `accept-run.sh verb`.
# shellcheck disable=SC2034,SC2154,SC1091,SC1090,SC2153 # HUB_* and ACCEPT_* come from the files sourced before this one

ACCEPT_SCENARIO_TIMEOUT="${ACCEPT_SCENARIO_TIMEOUT:-1500}"
ACCEPT_INTERP="$ACCEPT_LIB_DIR/interp.py"
ACCEPT_TESTDATA=""
ACCEPT_P_SCEN=0
ACCEPT_N_SCEN=0
ACCEPT_P_CTRL=0
ACCEPT_N_CTRL=0
ACCEPT_CUR_FILE=""

# The values the verb processes need from the running stack (accept_up and the parsed hub block).
ACCEPT_VERB_VARS=(ACCEPT_APP ACCEPT_INST ACCEPT_NET ACCEPT_PG ACCEPT_REDIS ACCEPT_RUNNER ACCEPT_TEAM ACCEPT_AUD ACCEPT_CURL_IMAGE ACCEPT_APP_PORT
  HUB_HUB_URL HUB_DAK_KEY HUB_APP_ID HUB_SINK_DISCORD_BASE HUB_SINK_WEBHOOK_BASE HUB_RECORDER_URL HUB_NTFY_URL)

# accept_save_verb_env: writes the stack values to $ACCEPT_STATE/verb.env (0600, inside the 0700 state dir; the file holds the
# hub key, so it is removed with the state dir and never logged).
accept_save_verb_env() {
  local v f="$ACCEPT_STATE/verb.env"
  (
    umask 077
    : >"$f"
    for v in "${ACCEPT_VERB_VARS[@]}"; do printf '%s=%q\n' "$v" "${!v}" >>"$f"; done
  ) || accept_die "cannot write $f"
}

# accept_verb_main <verb> [args]: one verb in its own process, against the run named by ACCEPT_VERB_DIR (the state parent dir)
# and ACCEPT_VERB_ID (the run id), which accept_interp exports to interp.py. Stdout is the verb's answer (see interp.py); a
# harness problem is accept_die (rc 2).
accept_verb_main() {
  local verb="${1:-}" dir="${ACCEPT_VERB_DIR:-}" id="${ACCEPT_VERB_ID:-}" path
  [ "$#" -gt 0 ] && shift
  [[ "$id" =~ ^[a-z0-9][a-z0-9_-]{0,40}$ ]] || accept_die "verb: ACCEPT_ID is missing or malformed"
  [ -n "$dir" ] && [ -d "$dir/$id" ] || accept_die "verb: no run state dir $dir/$id"
  ACCEPT_ID="$id"
  ACCEPT_STATE="$(cd "$dir/$id" && pwd -P)" || accept_die "verb: cannot resolve the state dir"
  [ -f "$ACCEPT_STATE/verb.env" ] || accept_die "verb: the stack is not up (no verb.env)"
  . "$ACCEPT_STATE/verb.env" || accept_die "verb: cannot read verb.env"
  case "$verb" in
    call)
      [ "$#" -ge 3 ] && [ "$#" -le 4 ] || accept_die "verb call: usage: <email> <method> <path> [body file]"
      accept_call_raw "$@"
      printf 'HTTP %s\n' "$ACCEPT_CALL_CODE"
      cat -- "$ACCEPT_CALL_BODY"
      ;;
    uid)
      [ "$#" -eq 1 ] || accept_die "verb uid: usage: <email>"
      accept_check_email "$1"
      [ -f "$(accept_uid_file "$1")" ] || accept_seed_identity "$1"
      accept_uid_of "$1"
      printf '%s\n' "$ACCEPT_UID"
      ;;
    ntfy_setup)
      [ "$#" -eq 2 ] || accept_die "verb ntfy_setup: usage: <email> <identity>"
      accept_ntfy_setup "$@"
      ;;
    destination)
      [ "$#" -eq 4 ] || accept_die "verb destination: usage: <email> <kind> <label> <save>"
      accept_seed_destination "$@"
      printf 'local=%s\nhub=%s\n' "$ACCEPT_DEST_LOCAL" "$ACCEPT_DEST_HUB"
      ;;
    run_job)
      [ "$#" -ge 2 ] && [ "$#" -le 3 ] || accept_die "verb run_job: usage: <job> <instant> [--ignore-scheduled]"
      accept_run_job "$@"
      ;;
    runs)
      [ "$#" -eq 1 ] || accept_die "verb runs: usage: <job>"
      accept_runs "$1"
      ;;
    deliveries)
      [ "$#" -eq 1 ] || accept_die "verb deliveries: usage: <key>"
      accept_deliveries "$1"
      ;;
    records)
      [ "$#" -eq 1 ] || accept_die "verb records: usage: <saved destination>"
      [[ "$1" =~ ^[a-z][a-z0-9_]{0,31}$ ]] || accept_die "verb records: bad destination name"
      [ -f "$ACCEPT_STATE/dest/$1" ] || accept_die "verb records: no destination '$1' was saved"
      path="$(sed -n 4p "$ACCEPT_STATE/dest/$1")"
      accept_records "$path"
      ;;
    scenario_start)
      [ "$#" -eq 1 ] || accept_die "verb scenario_start: usage: <name>"
      accept_scenario_start "$1"
      ;;
    *) accept_die "unknown verb '$verb'" ;;
  esac
}

# accept_interp <phase> <out file> <args...>: python3 -I interp.py under the scenario timeout; sets PHASE_RC.
accept_interp() {
  local name="$1" out="$2"
  shift 2
  PHASE_LOG="$out" accept_phase "$name" "$ACCEPT_SCENARIO_TIMEOUT" env "ACCEPT_VERB_DIR=$(dirname "$ACCEPT_STATE")" "ACCEPT_VERB_ID=$ACCEPT_ID" \
    "ACCEPT_LOG_FILE=${ACCEPT_LOG_FILE:-}" python3 -I "$ACCEPT_INTERP" "$@"
}

# accept_reset_app <testdata dir>: empties the app's tables named by manifest.reset_tables with one DELETE FROM per entry, in list
# order, in one transaction on one psql call (never TRUNCATE, never an identity reset). No entry, no call; a bad entry is rc 2
# before any SQL is built.
accept_reset_app() {
  local out
  local -a stmts=()
  out="$(accept_mktemp)"
  accept_interp reset-sql "$out" reset-sql --testdata "$1"
  [ "$PHASE_RC" -eq 0 ] || { rm -f -- "$out"; accept_die "the app-data reset list is not usable (rc=$PHASE_RC)"; }
  mapfile -t stmts <"$out"
  rm -f -- "$out"
  [ "${#stmts[@]}" -gt 0 ] || { accept_log "reset: no reset_tables, nothing to empty"; return 0; }
  accept_pg reset-data "${ACCEPT_APP//-/_}" "${stmts[@]}"
}

# accept_run_file <scenario|control> <name> <want id>: reset, seed the identities, run the interpreter; logs one result line and
# counts the file. A scenario passes on rc 0; a control passes only on rc 3 with the mismatch id equal to <want id>.
accept_run_file() {
  local kind="$1" name="$2" want="$3" testdata="$ACCEPT_TESTDATA" out start result="error" ok=0 line scen id ident email emails
  start=$SECONDS
  ACCEPT_CUR_FILE="$kind $name" # read by accept_teardown when a harness error ends the run inside this file
  accept_reset_app "$testdata"
  emails="$(accept_mktemp)"
  accept_interp "emails-$name" "$emails" emails --testdata "$testdata" --scenario "$name" --run-id "$ACCEPT_ID"
  [ "$PHASE_RC" -eq 0 ] || { rm -f -- "$emails"; accept_die "cannot list the identities of $name (rc=$PHASE_RC)"; }
  while read -r ident email; do
    [ -n "$email" ] || continue
    accept_seed_identity "$email"
  done <"$emails"
  rm -f -- "$emails"
  out="$(accept_mktemp)"
  accept_interp "scenario-$name" "$out" run --testdata "$testdata" --scenario "$name" --run-id "$ACCEPT_ID"
  case "$PHASE_RC" in
    0)
      result=pass
      if [ "$kind" = control ]; then
        result=error
        accept_log "control $name met every expectation; it must stop at mismatch:$want"
      fi
      ;;
    3)
      line="$(grep -m1 '^EXPECTATION-MISMATCH: ' "$out" | head -c 600)"
      accept_log "$(printf '%s' "$line" | tr -c '[:print:]' ' ' | accept_mask)"
      read -r _ scen id _ <<<"$line"
      id="${id%:}"
      if [ -n "$scen" ] && [ "$scen" = "$name" ] && [[ "$id" =~ ^[a-z][a-z0-9-]{0,47}$ ]]; then result="mismatch:$id"; fi
      ;;
  esac
  rm -f -- "$out"
  ACCEPT_CUR_FILE=""
  if [ "$kind" = scenario ]; then
    ACCEPT_N_SCEN=$((ACCEPT_N_SCEN + 1))
    [ "$result" != pass ] || { ok=1; ACCEPT_P_SCEN=$((ACCEPT_P_SCEN + 1)); }
    accept_log "scenario=$name result=$result dur=$((SECONDS - start))s"
  else
    ACCEPT_N_CTRL=$((ACCEPT_N_CTRL + 1))
    [ "$result" != "mismatch:$want" ] || { ok=1; ACCEPT_P_CTRL=$((ACCEPT_P_CTRL + 1)); }
    accept_log "control=$name result=$result want=mismatch:$want dur=$((SECONDS - start))s"
  fi
  return $((1 - ok))
}

# accept_summary_line: the last line of a run.
accept_summary_line() {
  printf 'accept summary: scenarios=%s/%s controls=%s/%s hub_sha=%s app_image=%s log=%s' "$ACCEPT_P_SCEN" "$ACCEPT_N_SCEN" \
    "$ACCEPT_P_CTRL" "$ACCEPT_N_CTRL" "${ACCEPT_HUB_SHA:-none}" "$ACCEPT_ID-app" "${ACCEPT_LOG_FILE:-none}"
}

# accept_run_all <app> [--scenario <name>] [--trivial]: every scenario then every control of the app; prints nothing, sets the
# counters and returns 0 only when everything passed (2 on a bad manifest).
accept_run_all() {
  local app="$1" list kind name want failed=0
  shift
  ACCEPT_TESTDATA="$ACCEPT_APPS_ROOT/apps/$app/testdata/accept"
  [ -f "$ACCEPT_TESTDATA/manifest.json" ] || accept_die "apps/$app/testdata/accept/manifest.json not found"
  list="$(accept_mktemp)"
  accept_interp list "$list" list --testdata "$ACCEPT_TESTDATA" "$@"
  [ "$PHASE_RC" -eq 0 ] || { rm -f -- "$list"; accept_die "cannot list the scenarios of $app (rc=$PHASE_RC)"; }
  [ -s "$list" ] || { rm -f -- "$list"; accept_die "apps/$app/testdata/accept holds no scenario to run"; }
  while read -r kind name want; do
    [ -n "$name" ] || continue
    accept_run_file "$kind" "$name" "$want" || failed=1
  done <"$list"
  rm -f -- "$list"
  return "$failed"
}
