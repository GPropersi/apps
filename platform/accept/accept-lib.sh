#!/usr/bin/env bash
# Sourced by the local acceptance harness (never executed). Orchestrator skeleton: the hub pin, the hub bring-up through a
# detached worktree of the sibling notifications-hub clone, contract parsing and a teardown that always runs.
#
# Entry points: accept_init, accept_install_traps, accept_resolve_hub_repo, accept_check_pin, accept_hub_up,
# accept_parse_hub <file> <expected app_id>, accept_record <kind> <name>, accept_teardown.
#
# Test seams (all optional): ACCEPT_TESTING, ACCEPT_POLL (0.5 s), ACCEPT_SETTLE_DEADLINE (120 s, logged),
# ACCEPT_HUB_REPO, ACCEPT_PIN_FILE, ACCEPT_STATE_DIR, ACCEPT_KEEP_STATE=1, ACCEPT_HUB_UP_TIMEOUT (900 s),
# ACCEPT_EXEC_TIMEOUT (60 s per removal call), ACCEPT_DOWN_TIMEOUT (15 s for the hub's harness-down in teardown, inside
# run.sh's 20 s grace), ACCEPT_ID_OVERRIDE (a fixed run id, honoured only when ACCEPT_TESTING=1).
#
# accept_die exits the shell it runs in: call accept_init, accept_check_pin, accept_resolve_hub_repo and accept_parse_hub
# directly, never inside $(...) or ( ), or the rc 2 exit is lost. accept_install_traps replaces any EXIT trap of the caller.
#
# Every container, network, volume and image of a run carries the name prefix "$ACCEPT_ID-" and the label
# platform.accept=$ACCEPT_ID; teardown removes by label, never from memory.
# shellcheck disable=SC2034 # the knobs are read by the scripts that source this file

ACCEPT_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ACCEPT_TESTING="${ACCEPT_TESTING:-0}"
ACCEPT_POLL="${ACCEPT_POLL:-0.5}"
ACCEPT_SETTLE_DEADLINE="${ACCEPT_SETTLE_DEADLINE:-120}"
ACCEPT_PIN_FILE="${ACCEPT_PIN_FILE:-$ACCEPT_LIB_DIR/HUB_SHA}"
ACCEPT_HUB_UP_TIMEOUT="${ACCEPT_HUB_UP_TIMEOUT:-900}"
ACCEPT_EXEC_TIMEOUT="${ACCEPT_EXEC_TIMEOUT:-60}"
ACCEPT_DOWN_TIMEOUT="${ACCEPT_DOWN_TIMEOUT:-15}"
ACCEPT_TD_FAIL=0
ACCEPT_ID=""
ACCEPT_STATE=""
ACCEPT_HUB_REPO_RESOLVED=""
ACCEPT_HUB_SHA=""
ACCEPT_RC=0
ACCEPT_TORN_DOWN=0
ACCEPT_CHILD=""

# The 11 keys of the hub's contract block, in the hub's order.
ACCEPT_HUB_KEYS=(project hub_url hub_url_internal hub_network ntfy_url sink_discord_base sink_webhook_base recorder_url ca_pem_path app_id dak_key)

# accept_log <message>: one timestamped line on stderr and, when ACCEPT_LOG_FILE is set, appended to that file (a failed append is
# ignored: the log must never fail a run).
accept_log() {
  local line
  line="$(date -u +%Y-%m-%dT%H:%M:%SZ) accept $*"
  printf '%s\n' "$line" >&2
  [ -z "${ACCEPT_LOG_FILE:-}" ] || printf '%s\n' "$line" >>"$ACCEPT_LOG_FILE" 2>/dev/null || true
  return 0
}

# accept_final_line: the last line of a run, printed after teardown (set ACCEPT_FINAL_LINE), to stderr and the log file.
accept_final_line() {
  [ -n "${ACCEPT_FINAL_LINE:-}" ] || return 0
  printf '%s\n' "$ACCEPT_FINAL_LINE" >&2
  [ -z "${ACCEPT_LOG_FILE:-}" ] || printf '%s\n' "$ACCEPT_FINAL_LINE" >>"$ACCEPT_LOG_FILE" 2>/dev/null || true
  return 0
}

# accept_mktemp: a temp file under the state dir (removed by teardown) when it exists, else a plain mktemp.
accept_mktemp() {
  if [ -n "$ACCEPT_STATE" ] && [ -d "$ACCEPT_STATE" ]; then
    mktemp "$ACCEPT_STATE/tmp.XXXXXX"
  else
    mktemp
  fi
}

# accept_mask: stdin to stdout with secrets masked: any dak_ value, any signing_secret value (JSON, escaped JSON or key=value) and the
# secret tail of a fake-sink webhook URL (/api/webhooks/<id>/<token>, /hook/<token>).
accept_mask() {
  sed -E \
    -e 's/dak_[A-Za-z0-9_-]+/dak_***/g' \
    -e 's/(signing_secret[^A-Za-z0-9]{0,8})[A-Za-z0-9_+\/=.-]+/\1***/g' \
    -e 's#(/api/webhooks/|/hook/)[A-Za-z0-9/_-]+#\1***#g'
}

# accept_log_tail <file>: logs the last 50 lines of a file with secrets masked (accept_mask).
accept_log_tail() {
  local line
  [ -s "$1" ] || return 0
  while IFS= read -r line; do
    accept_log "$(basename "$1"): $line"
  done < <(tail -n 50 "$1" | accept_mask)
}

# accept_phase <name> <secs> <cmd...>: runs the command under timeout with start/end lines (rc, duration, error text);
# sets PHASE_RC and returns 0 so the caller decides what a failure means. Output of the command goes to PHASE_LOG when set.
accept_phase() {
  local name="$1" secs="$2" start errf
  shift 2
  PHASE_RC=0
  accept_log "phase=$name start"
  start=$SECONDS
  errf="$(accept_mktemp)"
  # Background + wait, so a trapped signal runs at once instead of after the command; teardown kills ACCEPT_CHILD.
  timeout -k 5 "$secs" "$@" >"${PHASE_LOG:-/dev/null}" 2>"$errf" <"${PHASE_IN:-/dev/null}" &
  ACCEPT_CHILD=$!
  wait "$ACCEPT_CHILD" || PHASE_RC=$?
  ACCEPT_CHILD=""
  if [ "$PHASE_RC" -eq 0 ]; then
    accept_log "phase=$name end rc=0 dur=$((SECONDS - start))s"
  elif [ "$PHASE_RC" -eq 124 ]; then
    accept_log "phase=$name end rc=124 dur=$((SECONDS - start))s err=timed out after ${secs}s"
  else
    accept_log "phase=$name end rc=$PHASE_RC dur=$((SECONDS - start))s err=$(tail -c 20000 "$errf" | tr -c '[:print:]' ' ' | accept_mask | tail -c 2000)"
  fi
  rm -f -- "$errf"
  return 0
}

# accept_die <message>: log and exit 2 (the EXIT trap tears down).
accept_die() {
  accept_log "error: $*"
  exit 2
}

# accept_rand <tr charset> <n> <var>: sets <var> to n random characters of the charset (e.g. 'A-Za-z0-9', 'a-f0-9', '0-9') in the
# current shell (never call inside $(...): the die would be lost).
accept_rand() {
  local s
  s="$(LC_ALL=C tr -dc "$1" </dev/urandom | head -c "$2" || true)"
  [ "${#s}" -eq "$2" ] || accept_die "cannot generate random characters"
  printf -v "$3" '%s' "$s"
}

# accept_derive_fn <file> <name>: defines the shell function <name> from <file> (test-instance.sh) by extracting its text (never re-typed).
accept_derive_fn() {
  local fns
  fns="$(accept_mktemp)"
  awk -v fn="$2" '$0 == fn "() {" {p=1} p{print} p&&/^\}$/{exit}' "$1" >"$fns"
  [ -s "$fns" ] || accept_die "cannot extract $2 from $1"
  # shellcheck disable=SC1090
  . "$fns"
  rm -f -- "$fns"
  declare -F "$2" >/dev/null || accept_die "$2 was not defined by $1"
}

# accept_init: picks the run id, creates the 0700 state dir and the resources file before anything else is created.
accept_init() {
  local rand id base
  if [ "$ACCEPT_TESTING" = 1 ] && [ -n "${ACCEPT_ID_OVERRIDE:-}" ]; then
    id="$ACCEPT_ID_OVERRIDE"
  else
    rand="$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
    [ -n "$rand" ] || accept_die "cannot read random bytes for the run id"
    id="accept-$$-$rand"
  fi
  # ACCEPT_ID stays empty until the state dir is ours, so teardown never acts on a bad or colliding id.
  case "$id" in
    *[!a-z0-9_-]* | "" | [-_]*) accept_die "bad run id '$id'" ;;
  esac
  [ "${#id}" -le 41 ] || accept_die "run id '$id' is longer than 41 characters"
  base="${ACCEPT_STATE_DIR:-${TMPDIR:-/tmp}}"
  mkdir -p -- "$base" || accept_die "cannot create state parent $base"
  base="$(cd "$base" && pwd -P)" || accept_die "cannot resolve state parent $base"
  mkdir -m 0700 -- "$base/$id" || accept_die "cannot create state dir $base/$id (run id collision?)"
  ACCEPT_STATE="$base/$id"
  ACCEPT_ID="$id"
  : >"$ACCEPT_STATE/resources"
  accept_log "run id=$ACCEPT_ID state=$ACCEPT_STATE settle_deadline=${ACCEPT_SETTLE_DEADLINE}s poll=${ACCEPT_POLL}s"
}

# accept_record <kind> <name>: appends to the resources file BEFORE the resource is created.
accept_record() {
  [ -n "$ACCEPT_STATE" ] || accept_die "accept_record called before accept_init"
  printf '%s %s\n' "$1" "$2" >>"$ACCEPT_STATE/resources"
}

# accept_install_traps: EXIT runs teardown; a signal just exits (once) with the conventional code.
accept_install_traps() {
  trap 'accept_teardown' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
}

# accept_resolve_hub_repo: ACCEPT_HUB_REPO, else <git common dir>/../../4irl-notifs (the sibling of the primary clone).
accept_resolve_hub_repo() {
  local common top
  if [ -n "${ACCEPT_HUB_REPO:-}" ]; then
    ACCEPT_HUB_REPO_RESOLVED="$ACCEPT_HUB_REPO"
  else
    common="$(git -C "$ACCEPT_LIB_DIR" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" ||
      accept_die "cannot find the git common dir from $ACCEPT_LIB_DIR; set ACCEPT_HUB_REPO"
    top="$(cd "$common/../.." 2>/dev/null && pwd)" || accept_die "cannot resolve the sibling of $common; set ACCEPT_HUB_REPO"
    ACCEPT_HUB_REPO_RESOLVED="$top/4irl-notifs"
  fi
  [ -d "$ACCEPT_HUB_REPO_RESOLVED" ] || accept_die "hub repo $ACCEPT_HUB_REPO_RESOLVED not found; clone the notifications hub next to this repo or set ACCEPT_HUB_REPO"
}

# accept_check_pin: reads the pin and checks the commit, its harness-up target and scripts/harness.mjs (rc 2 on a problem).
accept_check_pin() {
  local sha mk
  [ -f "$ACCEPT_PIN_FILE" ] || accept_die "pin file $ACCEPT_PIN_FILE is missing"
  sha="$(tr -d ' \t\r\n' <"$ACCEPT_PIN_FILE")"
  printf '%s' "$sha" | grep -Eq '^[0-9a-f]{40}$' || accept_die "pin file $ACCEPT_PIN_FILE does not hold a 40-hex sha"
  ACCEPT_HUB_SHA="$sha"
  timeout "$ACCEPT_EXEC_TIMEOUT" git -C "$ACCEPT_HUB_REPO_RESOLVED" cat-file -e "$sha^{commit}" 2>/dev/null ||
    accept_die "hub commit $sha is not in $ACCEPT_HUB_REPO_RESOLVED; fast-forward that clone's main (git fetch, then merge --ff-only)"
  mk="$(timeout "$ACCEPT_EXEC_TIMEOUT" git -C "$ACCEPT_HUB_REPO_RESOLVED" show "$sha:Makefile" 2>/dev/null)" ||
    accept_die "cannot read the Makefile of hub commit $sha in $ACCEPT_HUB_REPO_RESOLVED"
  grep -q '^harness-up:' <<<"$mk" ||
    accept_die "hub commit $sha in $ACCEPT_HUB_REPO_RESOLVED has no harness-up target in its Makefile"
  timeout "$ACCEPT_EXEC_TIMEOUT" git -C "$ACCEPT_HUB_REPO_RESOLVED" cat-file -e "$sha:scripts/harness.mjs" 2>/dev/null ||
    accept_die "hub commit $sha in $ACCEPT_HUB_REPO_RESOLVED has no scripts/harness.mjs"
  accept_log "pin ok sha=$sha repo=$ACCEPT_HUB_REPO_RESOLVED"
}

# accept_hub_fields <file>: strict JSON (python3 -I, no NaN/Infinity, no duplicate keys) of the hub's contract block. Prints
# one `<key>=<value>` line per contract key; on any problem prints one message naming the field to stderr and returns 1.
accept_hub_fields() {
  timeout "$ACCEPT_EXEC_TIMEOUT" python3 -I - "$1" "${ACCEPT_HUB_KEYS[*]}" <<'PY'
import json
import sys


# refuse and pairs (strict JSON) are copied in accept-verbs.sh, interp.py and platform/lint/check-accept-manifest.sh; change all four together.
def refuse(token):
    raise ValueError("non-finite number " + token)


def pairs(items):
    seen = {}
    for key, value in items:
        if key in seen:
            raise ValueError("duplicate key " + key)
        seen[key] = value
    return seen


def main():
    path, keys = sys.argv[1], sys.argv[2].split()
    try:
        with open(path, "rb") as handle:
            doc = json.loads(handle.read().decode("utf-8"), parse_constant=refuse, object_pairs_hook=pairs)
    except (OSError, ValueError) as err:
        print("hub output is not valid JSON: " + str(err)[:200])
        return 1
    if not isinstance(doc, dict):
        print("hub output is not a JSON object")
        return 1
    lines = []
    for key in keys:
        if key not in doc:
            print("hub output field '%s' is missing" % key)
            return 1
        value = doc[key]
        if not isinstance(value, str):
            print("hub output field '%s' is not a string" % key)
            return 1
        if value == "":
            print("hub output field '%s' is empty" % key)
            return 1
        if any(ord(ch) < 32 or ord(ch) == 127 for ch in value):
            print("hub output field '%s' has a control character" % key)
            return 1
        lines.append("%s=%s" % (key, value))
    print("\n".join(lines))
    return 0


sys.exit(main())
PY
}

# accept_parse_hub <file> <expected app_id>: validates the 11-key contract block; rc 2 naming the field. Sets HUB_<KEY>.
accept_parse_hub() {
  local file="$1" want_app="$2" k var fields line
  [ -s "$file" ] || accept_die "hub output $file is missing or empty"
  fields="$(accept_hub_fields "$file" 2>&1)" || accept_die "$fields"
  while IFS= read -r line; do
    k="${line%%=*}"
    var="HUB_$(printf '%s' "$k" | tr '[:lower:]' '[:upper:]')"
    printf -v "$var" '%s' "${line#*=}"
  done <<<"$fields"
  [ "$HUB_APP_ID" = "$want_app" ] || accept_die "hub output field 'app_id' is '$HUB_APP_ID', want '$want_app'"
  [ "$HUB_PROJECT" = "$ACCEPT_ID" ] || accept_die "hub output field 'project' is '$HUB_PROJECT', want '$ACCEPT_ID'"
  for k in hub_url recorder_url ntfy_url; do
    var="HUB_$(printf '%s' "$k" | tr '[:lower:]' '[:upper:]')"
    printf '%s' "${!var}" | grep -Eq '^http://127\.0\.0\.1:[0-9]+$' || accept_die "hub output field '$k' is not http://127.0.0.1:<port>"
  done
  printf '%s' "$HUB_HUB_NETWORK" | grep -Eq '^[a-z0-9][a-z0-9_.-]*$' || accept_die "hub output field 'hub_network' is not a docker network name"
  printf '%s' "$HUB_HUB_URL_INTERNAL" | grep -Eq '^http://[a-z0-9._-]+(:[0-9]+)?$' || accept_die "hub output field 'hub_url_internal' is not http://<host>[:<port>]"
}

# accept_hub_up<expected app_id>: detached worktree at the pin, harness-up under the run's project name, parse the block.
accept_hub_up() {
  local want_app="$1" wt="$ACCEPT_STATE/hub"
  accept_record worktree "$wt"
  accept_record hubproject "$ACCEPT_ID"
  accept_phase hub-worktree "$ACCEPT_EXEC_TIMEOUT" git -C "$ACCEPT_HUB_REPO_RESOLVED" worktree add --detach "$wt" "$ACCEPT_HUB_SHA"
  [ "$PHASE_RC" -eq 0 ] || accept_die "hub worktree add failed rc=$PHASE_RC"
  PHASE_LOG="$ACCEPT_STATE/hub-up.log" accept_phase hub-up "$ACCEPT_HUB_UP_TIMEOUT" \
    make -C "$wt" harness-up "PROJECT=$ACCEPT_ID" "OUT=$ACCEPT_STATE/hub.json"
  if [ "$PHASE_RC" -ne 0 ]; then
    accept_log_tail "$ACCEPT_STATE/hub-up.log"
    accept_die "hub harness-up failed rc=$PHASE_RC (last output logged above)"
  fi
  accept_parse_hub "$ACCEPT_STATE/hub.json" "$want_app"
}

# accept_sweep <phase> <list cmd...> -- <remove cmd...>: lists ids with the list command (which already filters by the run's
# label), removes each with the remove command plus the id. A failed list or removal is logged and sets ACCEPT_TD_FAIL.
accept_sweep() {
  local name="$1" raw ids id errf lrc=0
  local -a list=() rm_cmd=()
  shift
  while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do list+=("$1"); shift; done
  shift
  rm_cmd=("$@")
  errf="$(accept_mktemp)"
  raw="$(timeout -k 5 "$ACCEPT_EXEC_TIMEOUT" "${list[@]}" 2>"$errf")" || lrc=$?
  if [ "$lrc" -ne 0 ]; then
    accept_log "phase=$name list FAILED rc=$lrc err=$(head -c 2000 "$errf" | tr -c '[:print:]' ' ' | accept_mask)"
    rm -f -- "$errf"
    ACCEPT_TD_FAIL=1
    return 0
  fi
  rm -f -- "$errf"
  ids="$(sort -u <<<"$raw")"
  for id in $ids; do
    accept_phase "$name" "$ACCEPT_EXEC_TIMEOUT" "${rm_cmd[@]}" "$id"
    [ "$PHASE_RC" -eq 0 ] || ACCEPT_TD_FAIL=1
  done
}

# accept_remove_state: removes the state dir. Containers run as uid 65532 and may leave subdirectories in the 0777 scratch
# dirs that the host user cannot delete; then a throwaway container as that uid empties them (mounting only those dirs, since
# the state dir itself is 0700) and the removal is retried. Returns 1 when the state dir is still there.
accept_remove_state() {
  local img d
  local -a mounts=()
  img="$(cat "$ACCEPT_STATE/cleanup-image" 2>/dev/null || true)"
  rm -rf -- "$ACCEPT_STATE" 2>/dev/null && return 0
  accept_log "state dir removal needs the container fallback (image=${img:-none})"
  [ -n "$img" ] || return 1
  for d in status jobstate access; do
    [ -d "$ACCEPT_STATE/$d" ] && mounts+=(-v "$ACCEPT_STATE/$d:/d/$d")
  done
  [ "${#mounts[@]}" -gt 0 ] || return 1
  accept_phase state-clean "$ACCEPT_EXEC_TIMEOUT" docker run --rm --label "platform.accept=$ACCEPT_ID" --network none --user 65532:65532 \
    --cap-drop ALL --security-opt no-new-privileges:true --read-only --memory 32m --memory-swap 32m --pids-limit 16 \
    "${mounts[@]}" --entrypoint find "$img" /d -mindepth 2 -delete
  rm -rf -- "$ACCEPT_STATE"
}

# accept_teardown: the EXIT trap body. Idempotent; removes everything the run created, by label, never from memory.
accept_teardown() {
  local rc=$? wt label i
  [ "$ACCEPT_TORN_DOWN" -eq 0 ] || return 0
  ACCEPT_TORN_DOWN=1
  # A second signal must not abort the removals; EXIT stays cleared so this body cannot run twice.
  trap - EXIT
  trap '' INT TERM HUP
  [ -n "$ACCEPT_ID" ] && [ -n "$ACCEPT_STATE" ] || return 0
  ACCEPT_TD_FAIL=0
  label="label=platform.accept=$ACCEPT_ID"
  accept_log "teardown start id=$ACCEPT_ID rc=$rc"
  if [ -n "$ACCEPT_CHILD" ]; then
    accept_log "stopping the interrupted child pid=$ACCEPT_CHILD"
    kill -TERM "$ACCEPT_CHILD" 2>/dev/null || true
    for i in $(seq 1 30); do
      kill -0 "$ACCEPT_CHILD" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$ACCEPT_CHILD" 2>/dev/null; then
      accept_log "child pid=$ACCEPT_CHILD ignored TERM, sending KILL"
      kill -KILL "$ACCEPT_CHILD" 2>/dev/null || true
    fi
    wait "$ACCEPT_CHILD" 2>/dev/null || true
    ACCEPT_CHILD=""
  fi
  accept_sweep rm-container docker ps -aq --filter "$label" -- docker rm -f -v
  accept_sweep rm-volume docker volume ls -q --filter "$label" -- docker volume rm -f
  accept_sweep rm-network docker network ls -q --filter "$label" -- docker network rm
  accept_sweep rm-image docker images -q --filter "$label" -- docker rmi -f
  wt="$ACCEPT_STATE/hub"
  if [ -d "$wt" ]; then
    accept_phase hub-down "$ACCEPT_DOWN_TIMEOUT" make -C "$wt" harness-down "PROJECT=$ACCEPT_ID"
    [ "$PHASE_RC" -eq 0 ] || ACCEPT_TD_FAIL=1
  fi
  if [ -n "$ACCEPT_HUB_REPO_RESOLVED" ] && grep -q '^worktree ' "$ACCEPT_STATE/resources" 2>/dev/null; then
    if [ -d "$wt" ]; then
      accept_phase hub-worktree-rm "$ACCEPT_EXEC_TIMEOUT" git -C "$ACCEPT_HUB_REPO_RESOLVED" worktree remove --force "$wt"
      [ "$PHASE_RC" -eq 0 ] || ACCEPT_TD_FAIL=1
    fi
    accept_phase hub-worktree-prune "$ACCEPT_EXEC_TIMEOUT" git -C "$ACCEPT_HUB_REPO_RESOLVED" worktree prune
    [ "$PHASE_RC" -eq 0 ] || ACCEPT_TD_FAIL=1
  fi
  if [ "${ACCEPT_KEEP_STATE:-0}" = 1 ]; then
    accept_log "keeping state dir $ACCEPT_STATE"
  else
    accept_remove_state || ACCEPT_TD_FAIL=1
  fi
  accept_log "teardown end failed=$ACCEPT_TD_FAIL"
  if [ "$ACCEPT_TD_FAIL" -ne 0 ] && [ "$rc" -eq 0 ]; then rc=2; fi
  # A harness error in the middle of a run still ends with the summary of what ran (the file that died counts as an error).
  if [ -z "${ACCEPT_FINAL_LINE:-}" ] && declare -F accept_summary_line >/dev/null; then
    if [ -n "${ACCEPT_CUR_FILE:-}" ]; then
      accept_log "${ACCEPT_CUR_FILE%% *}=${ACCEPT_CUR_FILE#* } result=error (harness error, the run stopped here)"
      case "$ACCEPT_CUR_FILE" in
        scenario\ *) ACCEPT_N_SCEN=$((ACCEPT_N_SCEN + 1)) ;;
        *) ACCEPT_N_CTRL=$((ACCEPT_N_CTRL + 1)) ;;
      esac
    fi
    if [ $((ACCEPT_N_SCEN + ACCEPT_N_CTRL)) -gt 0 ]; then ACCEPT_FINAL_LINE="$(accept_summary_line)"; fi
  fi
  accept_final_line
  exit "$rc"
}
