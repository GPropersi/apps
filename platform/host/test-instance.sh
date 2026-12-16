#!/bin/bash -p
# test-instance.sh: provision, tear down and reap the ONE throwaway test instance (`<app>-test`) on the app host.
# Installed by install-test-instance.sh to /opt/platform/test-instance/test-instance.sh (root:root 0755) and run as root:
# over ssh with sudo by `make host-test`, and by the platform-test-reap.timer (`reap`, no ssh). It is not reachable
# through `platform` or `platform-login`, so a leaked CI credential can never create or destroy a test instance.
#
# Usage: test-instance.sh up <app> --image <id> --sink-image <id> --ref <ref>   (stdin: the app's tracked app.yaml)
#        test-instance.sh down [--app <app>]
#        test-instance.sh status
#        test-instance.sh job-run <app> <job> [--at <instant>]
#        test-instance.sh reap
# Exit: 0 ok | 1 refused or failed (the reason or the failed phase is named) | 2 usage error
#
# Host state (root:root 0755): /var/lib/platform/test-instance/{state,sink/}.
#   state: root 0600, one key=value per line: app= (the BASE name), phase=starting|up, started=<epoch>, image=<app image
#   id>, sink_image=<sink image id>, ref=<sha or sha-dirty>. It is the capacity and reaper record: its absence means no
#   instance. Every write is a temp file plus an atomic rename, so a lock-free reader never sees a torn file.
#   sink/: owned by the sink uid, holds <app>-test.tsv, the recording notifs sink's record.
# One shared classifier (read_state) decides absent | ok | garbled for every reader. Garbled is exactly: a missing key, an
# unknown phase, a non-numeric started=, an image=/sink_image= that is not ^sha256:[0-9a-f]{64}$, a ref= that is not
# ^[0-9a-f]{7,40}(-dirty)?$, or an app= that is not a valid base name (APP_RE, at most 26 characters, not ending -test). A
# garbled state is never trusted for teardown targets: reap, plain down and up refuse it with a named reason and
# `run down --app <app>` and change nothing; only `down --app <app>` clears it. `status` reports it (exit 1).
#
# up: collects every problem before any change (names, image ids, the images themselves, app.yaml, the registry entry,
#   host files, the network), then decides capacity (the same app is replaced by a full down that keeps the images this up
#   was given; another app's live or starting instance refuses), writes state with phase=starting, runs
#   new-db.sh <app>-test --test-instance, purges stale <app>-test:* Redis keys, writes the four FAKE notifs files, writes the
#   derived registry entry (no schedule, no alerts), starts the recording sink and waits for /healthz, starts the app with
#   deploy.sh's run flags plus PLATFORM_TEST_INSTANCE=1 and a random ACCESS_AUD, waits for it, and only then sets phase=up.
#   A failure after the state write leaves phase=starting and a log line naming the failed phase.
# down: containers by label (ownership-guarded), the registry dir, rm-db.sh <app>-test --confirm <app>-test --stop (the only
#   form it is ever called in), the two images recorded in state (non-forced; one still in use is skipped), the sink record,
#   and last the state. A second down prints "already: no test instance".
# job-run: refuses garbled state (down --app <app>), anything but a phase=up instance of <app> whose app container runs, an
#   undeclared job (read from the instance's registry entry), a malformed --at and a queue at LLEN >= 1000. Otherwise it
#   LPUSHes {"v":1,"id":<ULID>,"job":..,"payload":null,"enqueued_at":<now Z>[,"now":<--at as UTC Z>]} onto <app>-test:jobs:queue
#   as the instance's own Redis user and prints "queued: <id>". The key is always built from the validated base name.
# reap: a no-op without state; runs down when now - started >= 7200, whatever the valid phase. It waits for the lock with a
#   bounded wait and skips (logged) when the wait expires, so it never tears down a state a running up is replacing.
# status: lock-free. Prints app, phase, ref, age and remaining TTL, and "a verb holds the lock" when a non-blocking probe of
#   the verb lock fails.
# A flock on /run/lock/platform-test-instance.lock serialises every verb except status; the nested down (the replace-down in
# up, the reap-triggered down) runs inside the holder and never takes the lock again.
#
# Logging: a timestamped line per phase start and end (rc and duration) on stderr and through `logger -t platform`; error
# text from external commands is logged; the state that decided a branch is logged. Every external call runs under `timeout`.
#
# Env overrides (tests only, honoured only with TI_TESTING=1; otherwise unset with a warning naming them, never their
# values): TI_STATE_DIR, TI_LOCK_FILE, TI_SECRETS_ROOT, TI_JOB_SECRETS_ROOT, TI_REGISTRY_ROOT, TI_NEW_DB, TI_RM_DB,
# TI_VALIDATOR, TI_ACCESS_ENV, TI_CONNECTION_ENV, TI_ENV_UID, TI_AS_DEPLOY (default "runuser -u deploy --"), TI_DEPLOY_USER
# (default deploy), TI_ROOT_OWNER (default root:root), TI_SINK_OWNER (default 65532:65532), TI_NETWORK, TI_ARCH (default
# linux/arm64), TI_NOW (epoch), TI_EXEC_TIMEOUT, TI_NEWDB_TIMEOUT, TI_LOCK_WAIT, TI_REAP_LOCK_WAIT, TI_HEALTH_WAIT,
# TI_NOPATH_WAIT, TI_POLL, TI_REDIS_CONTAINER, TI_REDIS_CTR_ADMIN_FILE, TI_SOURCE_ONLY=1 (define the
# functions and return, for the live test).
set -euo pipefail

if [ "${BASH_VERSINFO[0]}" -lt 5 ] || { [ "${BASH_VERSINFO[0]}" -eq 5 ] && [ "${BASH_VERSINFO[1]}" -lt 1 ]; }; then
  echo "test-instance: needs bash >= 5.1" >&2
  exit 1
fi

export LC_ALL=C

if [ "${TI_TESTING:-}" != "1" ]; then
  dropped=""
  for v in $(compgen -v TI_); do
    unset "$v"
    dropped="$dropped $v"
  done
  if [ -n "$dropped" ]; then echo "WARN: ignoring test overrides without TI_TESTING=1:$dropped" >&2; fi
  unset dropped v
  export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
fi

readonly APP_RE='^[a-z][a-z0-9-]{1,30}$'
readonly APP_MAX=26
readonly ID_RE='^sha256:[0-9a-f]{64}$'
readonly REF_RE='^[0-9a-f]{7,40}(-dirty)?$'
readonly HOST_RE='^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
readonly TEAM_RE='^[a-z0-9-]+\.cloudflareaccess\.com$'
readonly AUD_RE='^[0-9a-f]{64}$'
readonly TTL=7200
readonly YAML_MAX=16384
readonly SINK_NAME="platform-test-sink"
readonly SINK_PORT=8080
readonly SINK_MEM="32m"

STATE_DIR="${TI_STATE_DIR:-/var/lib/platform/test-instance}"
STATE="$STATE_DIR/state"
SINK_DIR="$STATE_DIR/sink"
LOCK_FILE="${TI_LOCK_FILE:-/run/lock/platform-test-instance.lock}"
SECRETS_ROOT="${TI_SECRETS_ROOT:-/var/lib/platform/secrets}"
JOB_SECRETS_ROOT="${TI_JOB_SECRETS_ROOT:-/var/lib/platform/job-secrets}"
REGISTRY_ROOT="${TI_REGISTRY_ROOT:-/var/lib/platform/registry}"
NEW_DB="${TI_NEW_DB:-/opt/platform/data/new-db.sh}"
RM_DB="${TI_RM_DB:-/opt/platform/data/rm-db.sh}"
VALIDATOR="${TI_VALIDATOR:-/opt/platform/deploy/registry/validate-app-yaml.sh}"
ACCESS_ENV="${TI_ACCESS_ENV:-/etc/platform/access.env}"
CONNECTION_ENV="${TI_CONNECTION_ENV:-/opt/platform/data/connection.env}"
ENV_UID="${TI_ENV_UID:-0}"
AS_DEPLOY="${TI_AS_DEPLOY-runuser -u deploy --}"
DEPLOY_USER="${TI_DEPLOY_USER:-deploy}"
ROOT_OWNER="${TI_ROOT_OWNER:-root:root}"
SINK_OWNER="${TI_SINK_OWNER:-65532:65532}"
NETWORK="${TI_NETWORK:-platform}"
WANT_ARCH="${TI_ARCH:-linux/arm64}"
EXEC_TIMEOUT="${TI_EXEC_TIMEOUT:-30}"
NEWDB_TIMEOUT="${TI_NEWDB_TIMEOUT:-300}"
LOCK_WAIT="${TI_LOCK_WAIT:-120}"
REAP_LOCK_WAIT="${TI_REAP_LOCK_WAIT:-120}"
HEALTH_WAIT="${TI_HEALTH_WAIT:-60}"
NOPATH_WAIT="${TI_NOPATH_WAIT:-10}"
POLL="${TI_POLL:-1}"
REDIS="${TI_REDIS_CONTAINER:-platform-data-redis}"
REDIS_CTR_ADMIN_FILE="${TI_REDIS_CTR_ADMIN_FILE:-/etc/platform/redis-admin.password}"

# Same snippet as new-db.sh and rm-db.sh (a test compares the copies): the admin password is read inside the container and
# handed to redis-cli through REDISCLI_AUTH, never in an argv.
# shellcheck disable=SC2016 # expanded by the shell inside the container
readonly REDIS_ADMIN_SNIPPET='f="$1"; shift; pw="$(cat "$f"; printf x)"; pw="${pw%x}"; nl="$(printf "\nx")"; nl="${nl%x}"; case "$pw" in *"$nl") pw="${pw%"$nl"}" ;; esac; REDISCLI_AUTH="$pw" exec redis-cli --user admin --no-auth-warning "$@"'
# One SCAN page per call: deletes the keys of one prefix; prints the next cursor, then the page's key count (same as rm-db.sh).
# shellcheck disable=SC2016
readonly SCAN_SCRIPT="local r=redis.call('SCAN',ARGV[1],'MATCH',ARGV[2],'COUNT',1000) local n=0 for _,k in ipairs(r[2]) do if ARGV[3]=='del' then redis.call('DEL',k) end n=n+1 end return {r[1],n}"

# up's inputs
APP=""
INST=""
IMAGE=""
SINK_IMAGE=""
REF=""
STARTED=""
# the recorded state (read_state)
S_STATUS="absent"
S_REASON=""
S_RAWAPP=""
S_APP=""
S_PHASE=""
S_STARTED=""
S_IMAGE=""
S_SINK_IMAGE=""
S_REF=""
# app.yaml facts
MEMCAP=""
PORT=""
HEALTH_PATH=""
VOL_NAMES=()
VOL_PATHS=()
ACC_TEAM=""
REAL_AUD=""
PG_HOST=""
PG_PORT=""
RD_HOST=""
RD_PORT=""
# plumbing
TMPD=""
STATE_TMP=""
ERRF=""
LOCKFD=""
LOCK_HELD=0
PHASE_OUT=""
PHASE_RC=0
PROBLEMS=()
DEPLOY_RUN=()

err() { printf '%s\n' "$1" >&2; }
info() { printf '%s\n' "$1"; }

log() {
  printf '%s test-instance %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2
  logger -t platform -- "test-instance $*" 2>/dev/null || true
}

# safe <text>: the text with anything outside a conservative set replaced, capped at 64 characters (a recorded value is
# never trusted when it is printed).
safe() {
  local s="${1//[^A-Za-z0-9._-]/?}"
  printf '%s' "${s:0:64}"
}

now() { printf '%s' "${TI_NOW:-$(date +%s)}"; }

# fail <phase> <message>: a failure naming the phase; exit 1.
fail() {
  log "phase=$1 end rc=1 FAILED $2"
  err "test-instance: phase '$1' failed: $2"
  exit 1
}

# refuse <message>: a refusal before any change; exit 1.
refuse() {
  log "refused: $1"
  err "test-instance: refused: $1"
  exit 1
}

# shellcheck disable=SC2329,SC2317 # invoked through the EXIT trap
cleanup() {
  [ -z "$ERRF" ] || rm -f -- "$ERRF"
  [ -z "$STATE_TMP" ] || rm -f -- "$STATE_TMP"
  [ -z "$TMPD" ] || rm -rf -- "$TMPD"
  return 0
}
trap cleanup EXIT

# ---- external calls ----

# try_phase_t <secs> <name> <stdin text> <cmd...>: runs the command under timeout with the text on stdin, logs start and end
# (rc and duration, the error text on failure), sets PHASE_OUT (stdout) and PHASE_RC. Never exits.
try_phase_t() {
  local secs="$1" name="$2" input="$3" start errtext
  shift 3
  PHASE_RC=0
  log "phase=$name start"
  start=$SECONDS
  : >"$ERRF"
  PHASE_OUT="$(timeout "$secs" "$@" 2>"$ERRF" <<<"$input")" || PHASE_RC=$?
  if [ "$PHASE_RC" -eq 0 ]; then
    log "phase=$name end rc=0 dur=$((SECONDS - start))s"
  elif [ "$PHASE_RC" -eq 124 ]; then
    log "phase=$name end rc=124 dur=$((SECONDS - start))s FAILED timed out after ${secs}s"
  else
    errtext="$(head -c 2000 "$ERRF" | tr -c '[:print:]' ' ')"
    log "phase=$name end rc=$PHASE_RC dur=$((SECONDS - start))s FAILED err=${errtext:-none}"
  fi
  return 0
}

try_phase() { # <name> <cmd...>
  local name="$1"
  shift
  try_phase_t "$EXEC_TIMEOUT" "$name" "" "$@"
}

# phase_t <secs> <name> <stdin text> <cmd...>: as try_phase_t, but a failure exits 1 naming the phase.
phase_t() {
  try_phase_t "$@"
  [ "$PHASE_RC" -eq 0 ] || fail "$2" "rc $PHASE_RC (see the log line above)"
}

phase() { # <name> <cmd...>
  local name="$1"
  shift
  phase_t "$EXEC_TIMEOUT" "$name" "" "$@"
}

redis_admin() { # <phase name> <command text>
  phase_t "$EXEC_TIMEOUT" "$1" "$2" docker exec -i "$REDIS" sh -c "$REDIS_ADMIN_SNIPPET" sh "$REDIS_CTR_ADMIN_FILE"
}

# ---- name rules ----

# base_name_problem <name>: prints the reason a name cannot be a base app name; nothing when it can.
base_name_problem() {
  local n="$1"
  if ! [[ "$n" =~ $APP_RE ]]; then printf 'the app name must match %s' "$APP_RE"; return 0; fi
  if [ "${#n}" -gt "$APP_MAX" ]; then printf 'the app name is over %s characters' "$APP_MAX"; return 0; fi
  case "$n" in *-test) printf 'the app name already ends in -test' ;; *) ;; esac
}

# ---- state ----

# read_state: the shared classifier. Sets S_STATUS (absent | ok | garbled), S_REASON (garbled only), S_RAWAPP (the printable
# app= value when one is present) and the S_* fields (ok only). Never calls docker, redis or rm-db.
read_state() {
  local line key val p junk=""
  local -A kv=()
  S_STATUS="absent"
  S_REASON=""
  S_RAWAPP=""
  S_APP=""
  S_PHASE=""
  S_STARTED=""
  S_IMAGE=""
  S_SINK_IMAGE=""
  S_REF=""
  if [ -L "$STATE" ]; then
    S_STATUS="garbled"
    S_REASON="the state path is a symlink"
    return 0
  fi
  [ -e "$STATE" ] || return 0
  if [ ! -f "$STATE" ]; then
    S_STATUS="garbled"
    S_REASON="the state path is not a regular file"
    return 0
  fi
  S_STATUS="garbled"
  while IFS= read -r line || [ -n "$line" ]; do
    if [[ "$line" =~ ^([a-z_]+)=(.*)$ ]]; then
      key="${BASH_REMATCH[1]}"
      val="${BASH_REMATCH[2]}"
      if [ -n "${kv[$key]+set}" ]; then
        S_REASON="duplicate key $key"
        [ -z "${kv[app]+set}" ] || S_RAWAPP="$(safe "${kv[app]}")"
        return 0
      fi
      case "$key" in
        app | phase | started | image | sink_image | ref) ;;
        *) [ -n "$junk" ] || junk="unknown key $(safe "$key")" ;;
      esac
      kv[$key]="$val"
    elif [ -n "$line" ]; then
      [ -n "$junk" ] || junk="a line that is not key=value"
    fi
  done <"$STATE" || { S_REASON="the state file cannot be read"; return 0; }
  [ -z "${kv[app]+set}" ] || S_RAWAPP="$(safe "${kv[app]}")"
  if [ -n "$junk" ]; then S_REASON="$junk"; return 0; fi
  for key in app phase started image sink_image ref; do
    if [ -z "${kv[$key]+set}" ]; then S_REASON="missing key $key"; return 0; fi
  done
  case "${kv[phase]}" in starting | up) ;; *) S_REASON="unknown phase '$(safe "${kv[phase]}")'"; return 0 ;; esac
  [[ "${kv[started]}" =~ ^(0|[1-9][0-9]{0,11})$ ]] || { S_REASON="started= is not an epoch number"; return 0; }
  [[ "${kv[image]}" =~ $ID_RE ]] || { S_REASON="image= is not a full sha256 image id"; return 0; }
  [[ "${kv[sink_image]}" =~ $ID_RE ]] || { S_REASON="sink_image= is not a full sha256 image id"; return 0; }
  [[ "${kv[ref]}" =~ $REF_RE ]] || { S_REASON="ref= is malformed"; return 0; }
  p="$(base_name_problem "${kv[app]}")"
  if [ -n "$p" ]; then S_REASON="app= is not a valid base name ($p)"; return 0; fi
  S_STATUS="ok"
  S_APP="${kv[app]}"
  S_PHASE="${kv[phase]}"
  S_STARTED="${kv[started]}"
  S_IMAGE="${kv[image]}"
  S_SINK_IMAGE="${kv[sink_image]}"
  S_REF="${kv[ref]}"
}

# refuse_garbled: the named refusal every verb but status and down --app gives; nothing is changed.
refuse_garbled() { # [<known app>]: up passes the app it was given, which is the better suggestion when valid
  local app
  app="$(recovery_app "${1:-}" "$S_RAWAPP")"
  log "state decided: garbled ($S_REASON) app=${S_RAWAPP:-none}"
  err "test-instance: refused: garbled state ($S_REASON)${S_RAWAPP:+ app=$S_RAWAPP}; run: down --app ${app}"
  exit 1
}

# recovery_app <preferred> <fallback>: the first of the two that is a valid base name, else the literal placeholder <app>, so
# the printed `down --app ...` is always accepted by the argument check.
recovery_app() {
  local c
  for c in "$1" "$2"; do
    if [ -n "$c" ] && [ -z "$(base_name_problem "$c")" ]; then printf '%s' "$c"; return 0; fi
  done
  printf '<app>'
}

ensure_dir() { # <dir> <mode> <owner:group>
  [ -d "$1" ] || mkdir -p -- "$1" || fail state "cannot create $1"
  chmod "$2" -- "$1" || fail state "cannot chmod $1"
  chown "$3" -- "$1" || fail state "cannot chown $1 to $3"
}

# write_state <phase>: the whole record, temp file plus atomic rename (a lock-free reader never sees a partial file).
write_state() {
  local tmp="$STATE_DIR/.state.$$"
  ensure_dir "$STATE_DIR" 755 "$ROOT_OWNER"
  STATE_TMP="$tmp"
  rm -f -- "$STATE_DIR"/.state.*
  (
    umask 077
    printf 'app=%s\nphase=%s\nstarted=%s\nimage=%s\nsink_image=%s\nref=%s\n' "$APP" "$1" "$STARTED" "$IMAGE" "$SINK_IMAGE" "$REF" >"$tmp"
  ) || fail state "cannot write the state file"
  mv -f -- "$tmp" "$STATE" || fail state "cannot move the state file into place"
  log "state written phase=$1 app=$APP started=$STARTED"
}

# ---- lock ----

lock_path_check() {
  local uid
  [ -e "$LOCK_FILE" ] || [ -L "$LOCK_FILE" ] || return 0
  [ ! -L "$LOCK_FILE" ] || refuse "the lock path $LOCK_FILE is a symlink; nothing was changed"
  [ -f "$LOCK_FILE" ] || refuse "the lock path $LOCK_FILE is not a regular file; nothing was changed"
  uid="$(stat -c %u -- "$LOCK_FILE" 2>/dev/null)" || refuse "the lock path $LOCK_FILE cannot be examined; nothing was changed"
  [ "$uid" = "$ENV_UID" ] || refuse "the lock path $LOCK_FILE is not owned by uid $ENV_UID; nothing was changed"
}

take_lock() { # <wait seconds> [skip]: with "skip" a timeout returns 1 instead of failing
  local wait="$1"
  [ "$LOCK_HELD" -eq 0 ] || return 0
  # /run/lock is world-writable: a lock path someone else pre-created (or a symlink) could hold the lock forever or redirect
  # the create, so it is refused with a named reason before it is opened.
  lock_path_check
  (umask 077 && : >>"$LOCK_FILE") 2>/dev/null || true
  lock_path_check
  exec {LOCKFD}>>"$LOCK_FILE" || fail lock "cannot open $LOCK_FILE"
  log "phase=lock start wait=${wait}s"
  if ! flock -w "$wait" "$LOCKFD"; then
    log "phase=lock end rc=1 FAILED another verb holds $LOCK_FILE"
    [ "${2:-}" != "skip" ] || return 1
    err "test-instance: phase 'lock' failed: another verb holds the lock after ${wait}s; nothing was changed"
    exit 1
  fi
  LOCK_HELD=1
  log "phase=lock end rc=0"
}

# ---- teardown ----

# remove_labelled <label value> <allowed name...>: removes every container carrying platform.app=<label>; one whose name or
# label is not what this tool created is refused (never removed).
remove_labelled() {
  local label="$1" name found allowed ok
  local -a names=()
  shift
  phase "ctr-list-$label" docker ps -a --filter "label=platform.app=$label" --format '{{.Names}}'
  found="$PHASE_OUT"
  # Pass 1 validates every container (name and label); pass 2 removes. A guard failure therefore never leaves a partial teardown.
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    ok=0
    for allowed in "$@"; do [ "$name" != "$allowed" ] || ok=1; done
    [ "$ok" -eq 1 ] || fail "ctr-guard" "container '$(safe "$name")' carries platform.app=$label but is not a test-instance container; refusing to remove it"
    # shellcheck disable=SC2016 # a Go template
    phase "ctr-label-$label" docker inspect --format '{{index .Config.Labels "platform.app"}}' "$name"
    [ "$PHASE_OUT" = "$label" ] || fail "ctr-guard" "container '$(safe "$name")' does not carry platform.app=$label; refusing to remove it"
    names+=("$name")
  done <<<"$found"
  for name in "${names[@]+"${names[@]}"}"; do
    phase "ctr-rm-$label" docker rm -f -v -- "$name"
    info "removed: container $name"
  done
}

# remove_image <id> <keep id> <keep id>: non-forced; an image still in use is logged and skipped, never an error.
remove_image() {
  local id="$1" label="$2"
  [ -n "$id" ] || return 0
  if [ "$id" = "$3" ] || [ "$id" = "$4" ]; then
    log "image $label kept (the new up uses it)"
    info "kept: $label image"
    return 0
  fi
  try_phase "image-rm-$label" docker rmi -- "$id"
  if [ "$PHASE_RC" -eq 0 ]; then info "removed: $label image"; else log "image $label not removed (in use or already gone); skipped"; fi
}

# teardown <base> <app image|""> <sink image|""> <keep app image|""> <keep sink image|"">: the full down for one base name.
teardown() {
  local inst="$1-test"
  log "teardown start instance=$inst"
  [ -f "$RM_DB" ] || fail teardown "rm-db.sh is missing ($RM_DB): run \`make host-data HOST=<alias> ARGS=install\`"
  if [ "${#DEPLOY_RUN[@]}" -eq 0 ] && [ -n "$AS_DEPLOY" ]; then read -r -a DEPLOY_RUN <<<"$AS_DEPLOY"; fi
  remove_labelled "$inst" "app-$inst" "app-$inst-old"
  remove_labelled "$SINK_NAME" "$SINK_NAME"
  phase registry-rm "${DEPLOY_RUN[@]+"${DEPLOY_RUN[@]}"}" rm -rf -- "$REGISTRY_ROOT/$inst"
  info "removed: $REGISTRY_ROOT/$inst"
  # rm-db.sh is only ever called with the -test name (base_name_problem guarantees the base never ends -test).
  phase_t "$NEWDB_TIMEOUT" rm-db "" "$RM_DB" "$inst" --confirm "$inst" --stop
  info "removed: database, Redis user and keys, volumes and secrets of $inst"
  remove_image "$2" app "$4" "$5"
  remove_image "$3" sink "$4" "$5"
  rm -f -- "$SINK_DIR/$inst.tsv"
  rm -f -- "$STATE"
  log "teardown end instance=$inst"
  info "down: $inst removed"
}

# ---- down ----

cmd_down() {
  local want="" p
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --app)
        [ "$#" -ge 2 ] || { err "usage: test-instance.sh down [--app <app>]"; exit 2; }
        want="$2"
        shift 2
        ;;
      *) err "usage: test-instance.sh down [--app <app>]"; exit 2 ;;
    esac
  done
  if [ -n "$want" ]; then
    p="$(base_name_problem "$want")"
    [ -z "$p" ] || refuse "--app '$(safe "$want")': $p"
  fi
  take_lock "$LOCK_WAIT"
  read_state
  log "state decided: $S_STATUS${S_REASON:+ ($S_REASON)} app=${S_APP:-${S_RAWAPP:-none}} phase=${S_PHASE:-none}"
  case "$S_STATUS" in
    absent)
      if [ -z "$want" ]; then info "already: no test instance"; return 0; fi
      teardown "$want" "" "" "" ""
      ;;
    ok)
      if [ -n "$want" ] && [ "$want" != "$S_APP" ]; then
        refuse "the recorded test instance is ${S_APP}-test, not ${want}-test; nothing was changed"
      fi
      teardown "$S_APP" "$S_IMAGE" "$S_SINK_IMAGE" "" ""
      ;;
    garbled)
      [ -n "$want" ] || refuse_garbled
      teardown "$want" "" "" "" ""
      ;;
    *) refuse "unknown state classification '$S_STATUS'" ;;
  esac
}

# ---- reap ----

cmd_reap() {
  local age
  if ! take_lock "$REAP_LOCK_WAIT" skip; then
    log "reap skipped: the lock was not free within ${REAP_LOCK_WAIT}s (a verb is running)"
    info "reap: skipped, a verb holds the lock"
    return 0
  fi
  read_state
  case "$S_STATUS" in
    absent) log "reap: no state, nothing to do"; return 0 ;;
    garbled)
      log "reap skipped: garbled state ($S_REASON) app=${S_RAWAPP:-none}; recovery is: down --app <app>"
      err "test-instance: reap skipped: garbled state ($S_REASON)${S_RAWAPP:+ app=$S_RAWAPP}; run: down --app $(recovery_app "" "$S_RAWAPP")"
      return 0
      ;;
    ok) ;;
    *) log "reap skipped: unknown state classification"; return 0 ;;
  esac
  age=$(($(now) - 10#$S_STARTED))
  log "reap: instance=${S_APP}-test phase=$S_PHASE age=${age}s ttl=${TTL}s"
  # A started= in the future (a negative age) is never trusted: it counts as expired.
  if [ "$age" -ge 0 ] && [ "$age" -lt "$TTL" ]; then return 0; fi
  info "reap: ${S_APP}-test is ${age}s old (limit ${TTL}s); tearing it down"
  teardown "$S_APP" "$S_IMAGE" "$S_SINK_IMAGE" "" ""
}

# ---- status ----

cmd_status() {
  local age left probe=0
  read_state
  case "$S_STATUS" in
    absent) info "no test instance"; return 0 ;;
    garbled)
      info "garbled state: $S_REASON"
      [ -z "$S_RAWAPP" ] || info "app=$S_RAWAPP"
      info "run: down --app $(recovery_app "" "$S_RAWAPP")"
      return 1
      ;;
    *) ;;
  esac
  age=$(($(now) - 10#$S_STARTED))
  left=$((TTL - age))
  # A future started= (negative age) is expired: the reaper tears it down.
  if [ "$age" -lt 0 ] || [ "$left" -lt 0 ]; then left=0; fi
  info "test instance: ${S_APP}-test"
  info "app: $S_APP"
  info "phase: $S_PHASE"
  info "ref: $S_REF"
  info "age: ${age}s"
  info "ttl remaining: ${left}s"
  # A non-blocking probe of the verb lock (never waits, never creates the lock file): a held lock means the state above may
  # be about to change.
  if [ -e "$LOCK_FILE" ] && exec {probe}<"$LOCK_FILE" 2>/dev/null; then
    if ! flock -n "$probe"; then info "a verb holds the lock (the state above may be about to change)"; fi
    exec {probe}<&-
  fi
  return 0
}

# ---- up ----

prob() { PROBLEMS+=("$1"); }

# derive_yaml <name>: the instance's registry entry from the tracked app.yaml: name and owner replaced, schedule and catch_up
# stripped from every job, hostname, access, notifs, notifs_id, display_name and previous_names dropped (with their blocks),
# comments dropped. Names, timeouts, port, memory_cap, health_path and volumes are kept as they are.
derive_yaml() {
  awk -v name="$1" '
    BEGIN { skip = 0; injobs = 0; dash = 0 }
    /^[ ]*$/ { next }
    /^[ ]*#/ { next }
    {
      if (match($0, /^[A-Za-z0-9_.-]+:/)) {
        key = substr($0, 1, RLENGTH - 1)
        skip = 0
        injobs = (key == "jobs")
        dash = 0
        if (key == "name") { print "name: " name; next }
        if (key == "owner") { print "owner: platform"; next }
        if (key ~ /^(hostname|access|notifs|notifs_id|display_name|previous_names)$/) { skip = 1; next }
        print
        next
      }
      if (skip) next
      line = $0
      if (injobs) {
        if (line ~ /^  - (schedule|catch_up):/) { dash = 1; next }
        if (line ~ /^    (schedule|catch_up):/) next
        if (line ~ /^  - /) dash = 0
        if (dash && line ~ /^    [A-Za-z]/) { sub(/^    /, "  - ", line); dash = 0 }
      }
      print line
    }
  '
}

# env_value <key> <file>: the value of KEY=VALUE (last wins), parsed, never sourced.
env_value() {
  local line v=""
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in "$1="*) v="${line#"$1="}" ;; *) ;; esac
  done <"$2"
  printf '%s' "$v"
}

# host_file_why <file>: prints why a root-owned host settings file is unusable; nothing when it is fine.
host_file_why() {
  local f="$1" meta uid mode
  if [ -L "$f" ]; then printf 'is a symlink'; return 0; fi
  if [ ! -f "$f" ] || [ ! -r "$f" ]; then printf 'is missing or not a readable regular file'; return 0; fi
  meta="$(stat -c '%u %a' -- "$f" 2>/dev/null)" || { printf 'cannot be examined'; return 0; }
  uid="${meta% *}"
  mode="${meta#* }"
  if [ "$uid" != "$ENV_UID" ]; then printf 'is not owned by root'; return 0; fi
  [[ "$mode" =~ ^[0-7]{3,4}$ ]] || { printf 'has an unreadable mode'; return 0; }
  if [ $((${mode: -2:1} & 2)) -ne 0 ] || [ $((${mode: -1} & 2)) -ne 0 ]; then printf 'is group or world writable'; fi
}

# docker_inspect <image> <format>: PHASE_OUT; returns 1 when docker fails.
docker_inspect() {
  try_phase "inspect" docker image inspect --format "$2" "$1"
  [ "$PHASE_RC" -eq 0 ]
}

# check_image <label> <id> <want port>: every image rule; one problem per violation.
# shellcheck disable=SC2016 # Go templates, not shell expansions
check_image() {
  local label="$1" id="$2" want="$3" user uid gid k
  if ! docker_inspect "$id" '{{.Id}}'; then prob "the $label image $id is not present on the host (cannot inspect it)"; return 0; fi
  [ "$PHASE_OUT" = "$id" ] || prob "the $label image id resolves to a different id"
  if docker_inspect "$id" '{{.Os}}/{{.Architecture}}'; then
    [ "$PHASE_OUT" = "$WANT_ARCH" ] || prob "the $label image platform is '$(safe "$PHASE_OUT")', want $WANT_ARCH"
  else prob "cannot read the $label image platform"; fi
  if docker_inspect "$id" '{{.Config.User}}'; then
    user="$PHASE_OUT"
    uid="${user%%:*}"
    if ! [[ "$uid" =~ ^[0-9]{1,9}$ ]]; then prob "the $label image USER '$(safe "$user")' is not a numeric uid"
    elif [ "$((10#$uid))" -eq 0 ]; then prob "the $label image USER is root"
    elif [ "$user" != "$uid" ]; then
      gid="${user#*:}"
      if ! [[ "$gid" =~ ^[0-9]{1,9}$ ]]; then prob "the $label image USER '$(safe "$user")' has a non-numeric gid"
      elif [ "$((10#$gid))" -eq 0 ]; then prob "the $label image USER has gid 0 (root group)"; fi
    fi
  else prob "cannot read the $label image user"; fi
  if docker_inspect "$id" '{{range $k, $v := .Config.Labels}}{{println $k}}{{end}}'; then
    while IFS= read -r k; do
      k="${k,,}"
      case "$k" in traefik.* | platform.*) prob "the $label image carries a reserved label ($(safe "$k"))" ;; *) ;; esac
    done <<<"$PHASE_OUT"
  else prob "cannot read the $label image labels"; fi
  if docker_inspect "$id" '{{range .Config.Env}}{{println .}}{{end}}'; then
    while IFS= read -r k; do
      case "$k" in PLATFORM_TEST_INSTANCE | PLATFORM_TEST_INSTANCE=*) prob "the $label image sets PLATFORM_TEST_INSTANCE" ;; *) ;; esac
    done <<<"$PHASE_OUT"
  else prob "cannot read the $label image environment"; fi
  if docker_inspect "$id" '{{range $p, $v := .Config.ExposedPorts}}{{println $p}}{{end}}'; then
    [ "$PHASE_OUT" = "$want" ] || prob "the $label image must expose exactly $want (it exposes: $(safe "${PHASE_OUT:-nothing}"))"
  else prob "cannot read the $label image exposed ports"; fi
}

# check_yaml: reads stdin's app.yaml (already saved at $TMPD/stdin.yaml), validates it and its derived registry entry with the
# installed validator, and sets MEMCAP, PORT, HEALTH_PATH and the volumes.
check_yaml() {
  local raw="$TMPD/stdin.yaml" lib flat="$TMPD/flat.tsv" size vi=0 vn vp out
  size="$(stat -c %s -- "$raw")"
  if [ "$size" -le 0 ]; then prob "app.yaml is empty or missing on stdin"; return 0; fi
  if [ "$size" -gt "$YAML_MAX" ]; then prob "app.yaml is over $YAML_MAX bytes"; return 0; fi
  if [ ! -r "$VALIDATOR" ] || [ ! -f "$VALIDATOR" ]; then prob "the validator $VALIDATOR is missing: run \`make host-deploy-user HOST=<alias> ARGS=install\`"; return 0; fi
  lib="$(dirname "$VALIDATOR")/../lib/yaml-subset.sh"
  if [ ! -r "$lib" ]; then prob "the yaml reader $lib is missing: run \`make host-deploy-user HOST=<alias> ARGS=install\`"; return 0; fi
  mkdir -p "$TMPD/v-raw/$APP" "$TMPD/v-derived/$APP"
  cp -- "$raw" "$TMPD/v-raw/$APP/app.yaml"
  # The derived entry is validated under the BASE name: the installed validator refuses any name ending -test (reserved for
  # test instances), so the real -test name is applied only when the file is written.
  derive_yaml "$APP" <"$raw" >"$TMPD/v-derived/$APP/app.yaml"
  try_phase "registry-validate" "$VALIDATOR" "$TMPD/v-raw/$APP/app.yaml"
  if [ "$PHASE_RC" -ne 0 ]; then
    out="$(printf '%s' "$PHASE_OUT" | head -c 600 | tr -c '[:print:]' ' ')"
    prob "registry-validate: app.yaml refused: ${out:-validator rc $PHASE_RC}"
    return 0
  fi
  try_phase "registry-validate" "$VALIDATOR" "$TMPD/v-derived/$APP/app.yaml"
  if [ "$PHASE_RC" -ne 0 ]; then
    out="$(printf '%s' "$PHASE_OUT" | head -c 600 | tr -c '[:print:]' ' ')"
    prob "registry-validate: the derived registry entry is refused: ${out:-validator rc $PHASE_RC}"
    return 0
  fi
  # shellcheck disable=SC1090
  . "$lib"
  if ! ys_flatten <"$raw" >"$flat" 2>"$ERRF"; then prob "app.yaml is outside the supported YAML subset"; return 0; fi
  MEMCAP="$(ys_get "$flat" memory_cap)"
  PORT="$(ys_get "$flat" port)"
  HEALTH_PATH="$(ys_get "$flat" health_path)"
  [[ "$MEMCAP" =~ ^[1-9][0-9]{0,2}m$ ]] || prob "memory_cap '$(safe "$MEMCAP")' is not usable"
  [[ "$PORT" =~ ^[1-9][0-9]{0,4}$ ]] || prob "port '$(safe "$PORT")' is not usable"
  if [ -n "$HEALTH_PATH" ] && ! [[ "$HEALTH_PATH" =~ ^/[A-Za-z0-9._~/-]*$ ]]; then prob "health_path '$(safe "$HEALTH_PATH")' must start with / and use plain path characters"; HEALTH_PATH=""; fi
  [ "$(ys_get "$flat" name)" = "$APP" ] || prob "app.yaml name does not match the app '$(safe "$APP")'"
  VOL_NAMES=()
  VOL_PATHS=()
  while ys_has "$flat" "volumes[$vi]/name"; do
    vn="$(ys_get "$flat" "volumes[$vi]/name")"
    vp="$(ys_get "$flat" "volumes[$vi]/path")"
    [[ "$vn" =~ ^[a-z][a-z0-9-]{0,30}$ ]] || prob "volume name '$(safe "$vn")' is not usable"
    [[ "$vp" =~ ^/data(/[a-z0-9._-]+)*$ ]] || prob "volume path '$(safe "$vp")' is not usable"
    VOL_NAMES+=("$vn")
    VOL_PATHS+=("$vp")
    vi=$((vi + 1))
    [ "$vi" -le 4 ] || { prob "more than 4 volumes"; break; }
  done
}

check_host() {
  local why aud
  why="$(host_file_why "$ACCESS_ENV")"
  if [ -n "$why" ]; then
    prob "the access env file $ACCESS_ENV $why: run make host-access-env HOST=<alias>"
  else
    ACC_TEAM="$(env_value ACCESS_TEAM_DOMAIN "$ACCESS_ENV")"
    aud="$(env_value ACCESS_AUD "$ACCESS_ENV")"
    [[ "$ACC_TEAM" =~ $TEAM_RE ]] || prob "ACCESS_TEAM_DOMAIN in $ACCESS_ENV is missing or malformed"
    [[ "$aud" =~ $AUD_RE ]] || prob "ACCESS_AUD in $ACCESS_ENV is missing or malformed"
    REAL_AUD="$aud"
  fi
  if [ ! -f "$CONNECTION_ENV" ] || [ ! -r "$CONNECTION_ENV" ]; then
    prob "the connection file $CONNECTION_ENV is missing: run \`make host-data HOST=<alias> ARGS=install\`"
  else
    PG_HOST="$(env_value PLATFORM_PG_HOST "$CONNECTION_ENV")"
    PG_PORT="$(env_value PLATFORM_PG_PORT "$CONNECTION_ENV")"
    RD_HOST="$(env_value PLATFORM_REDIS_HOST "$CONNECTION_ENV")"
    RD_PORT="$(env_value PLATFORM_REDIS_PORT "$CONNECTION_ENV")"
    { [[ "$PG_HOST" =~ $HOST_RE ]] && [[ "$RD_HOST" =~ $HOST_RE ]]; } || prob "$CONNECTION_ENV has no valid PLATFORM_PG_HOST / PLATFORM_REDIS_HOST"
    { [[ "$PG_PORT" =~ ^[1-9][0-9]{0,4}$ ]] && [[ "$RD_PORT" =~ ^[1-9][0-9]{0,4}$ ]]; } || prob "$CONNECTION_ENV has no valid PLATFORM_PG_PORT / PLATFORM_REDIS_PORT"
  fi
  [ -x "$NEW_DB" ] || prob "new-db.sh is missing or not executable ($NEW_DB): run \`make host-data HOST=<alias> ARGS=install\`"
  [ -x "$RM_DB" ] || prob "rm-db.sh is missing or not executable ($RM_DB): run \`make host-data HOST=<alias> ARGS=install\`"
  for d in "$SECRETS_ROOT" "$JOB_SECRETS_ROOT" "$REGISTRY_ROOT"; do
    { [ -d "$d" ] && [ ! -L "$d" ]; } || prob "the directory $d is missing or not a directory: run the host installers (host-data, host-jobs)"
  done
  try_phase "network" docker network inspect "$NETWORK"
  [ "$PHASE_RC" -eq 0 ] || prob "the docker network '$NETWORK' does not exist"
}

# check_leftovers: with no state, an instance container left behind blocks up (down --app <app> clears it).
check_leftovers() {
  local label
  for label in "$INST" "$SINK_NAME"; do
    try_phase "ctr-leftover-$label" docker ps -a --filter "label=platform.app=$label" --format '{{.Names}}'
    if [ "$PHASE_RC" -ne 0 ]; then prob "cannot list containers labelled platform.app=$label"
    elif [ -n "$PHASE_OUT" ]; then prob "a container labelled platform.app=$label exists with no state: run down --app $APP"; fi
  done
}

rand_alnum() { # <n>
  local s
  s="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c "$1" || true)"
  [ "${#s}" -eq "$1" ] || fail secrets "cannot generate random credentials"
  printf '%s' "$s"
}

rand_hex64() {
  local s
  s="$(LC_ALL=C tr -dc 'a-f0-9' </dev/urandom | head -c 64 || true)"
  [ "${#s}" -eq 64 ] || fail secrets "cannot generate a random audience tag"
  printf '%s' "$s"
}

# write_fake_file <path> <value>: mode 0440, mktemp (O_EXCL) temp file in the target dir then rename, owned by deploy (user only; the group comes
# from the setgid secrets dir). Never a copy of a real notifs file.
write_fake_file() {
  local dest="$1" tmp gid
  # Staged in the root-owned $TMPD (never in the deploy-writable target dir), so deploy cannot swap the temp file for a
  # symlink between create, write and chown; only the final rename touches the target dir.
  tmp="$(mktemp "$TMPD/.tmp.${1##*/}.XXXXXX")" || fail notifs-files "cannot create a temp file for $dest"
  printf '%s' "$2" >"$tmp" || fail notifs-files "cannot write $tmp"
  chmod 440 -- "$tmp" || fail notifs-files "cannot chmod $tmp"
  # The staged file does not inherit the target dir's setgid group, so set it explicitly from the dir.
  gid="$(stat -c %g -- "${dest%/*}")" || fail notifs-files "cannot read the group of ${dest%/*}"
  chown -h "$DEPLOY_USER:$gid" -- "$tmp" || fail notifs-files "cannot chown $tmp to $DEPLOY_USER"
  mv -f -T -- "$tmp" "$dest" || fail notifs-files "cannot move the file into place at $dest"
}

# write_notifs_files: the four FAKE notifs files, so the app's notifs client talks to the recording sink.
write_notifs_files() {
  local dir="$SECRETS_ROOT/$INST" nkey ncid ncsec
  [ -d "$dir" ] && [ ! -L "$dir" ] || fail notifs-files "the secrets dir $dir does not exist after new-db"
  log "phase=notifs-files start"
  # Each random value is assigned first with an explicit || fail: a failing command substitution in an argument position
  # would not abort the shell and would write an empty secret.
  nkey="$(rand_alnum 43)" || fail notifs-files "cannot generate the notifs key"
  ncid="$(rand_alnum 32)" || fail notifs-files "cannot generate the notifs client id"
  ncsec="$(rand_alnum 40)" || fail notifs-files "cannot generate the notifs client secret"
  write_fake_file "$dir/notifs-key" "dak_$nkey"
  write_fake_file "$dir/notifs-access-client-id" "$ncid"
  write_fake_file "$dir/notifs-access-client-secret" "$ncsec"
  write_fake_file "$dir/notifs-base-url" "http://$SINK_NAME:$SINK_PORT"
  log "phase=notifs-files end rc=0"
}

# purge_redis_keys: every <inst>:* key by admin SCAN plus DEL, before anything starts.
purge_redis_keys() {
  local cursor="0" n total=0 guard=0
  while :; do
    redis_admin "redis-purge" "EVAL \"$SCAN_SCRIPT\" 0 $cursor $INST:* del"
    cursor="$(sed -n '1p' <<<"$PHASE_OUT")"
    n="$(sed -n '2p' <<<"$PHASE_OUT")"
    [[ "$cursor" =~ ^[0-9]+$ ]] && [[ "$n" =~ ^[0-9]+$ ]] || fail redis-purge "Redis did not return a cursor and a count"
    total=$((total + n))
    [ "$cursor" != "0" ] || break
    guard=$((guard + 1))
    [ "$guard" -lt 100000 ] || fail redis-purge "the Redis scan did not finish"
  done
  log "redis-purge removed $total stale key(s) matching $INST:*"
}

write_registry() {
  local dir="$REGISTRY_ROOT/$INST" tmp
  log "phase=registry start"
  # The registry root is deploy-writable: a symlink or non-directory at the instance path is refused, never followed.
  [ ! -L "$dir" ] || fail registry "$dir is a symlink; refusing to write through it"
  if [ -e "$dir" ] && [ ! -d "$dir" ]; then fail registry "$dir exists and is not a directory"; fi
  [ -d "$dir" ] || (umask 022 && mkdir -- "$dir") || fail registry "cannot create $dir"
  # Everything is written and chowned in the root-owned $TMPD first; the dir is handed to deploy only after the entry is
  # in place, so root never writes inside a directory deploy already controls.
  tmp="$(mktemp "$TMPD/.app.yaml.XXXXXX")" || fail registry "cannot create a temp file for the registry entry"
  derive_yaml "$INST" <"$TMPD/stdin.yaml" >"$tmp" || fail registry "cannot write the registry entry"
  chmod 644 -- "$tmp" || fail registry "cannot chmod the registry entry"
  chown -h "$DEPLOY_USER" -- "$tmp" || fail registry "cannot chown the registry entry to $DEPLOY_USER"
  mv -f -T -- "$tmp" "$dir/app.yaml" || fail registry "cannot move the registry entry into place"
  chown -h "$DEPLOY_USER" -- "$dir" || fail registry "cannot chown $dir to $DEPLOY_USER"
  log "phase=registry end rc=0"
}

# wait_container <name> <port|""> <path|""> <phase>: running, and (with a path) answering 2xx within the bound; without a
# path the container must simply stay running for NOPATH_WAIT seconds. A failure names the phase, with the container log tail.
wait_container() {
  local name="$1" port="$2" hpath="$3" ph="$4" i ip code deadline
  tail_logs() { try_phase "$ph-logs" docker logs --tail 20 "$name"; log "phase=$ph container log: $(head -c 1500 "$ERRF" | tr -c '[:print:]' ' ')$(printf '%s' "$PHASE_OUT" | head -c 1500 | tr -c '[:print:]' ' ')"; }
  if [ -z "$hpath" ]; then
    for ((i = 0; i < NOPATH_WAIT; i++)); do
      try_phase "$ph" docker inspect --format '{{.State.Status}}' "$name"
      if [ "$PHASE_RC" -ne 0 ] || [ "$PHASE_OUT" != running ]; then tail_logs; fail "$ph" "the container $name is not running"; fi
      sleep "$POLL"
    done
    return 0
  fi
  deadline=$((SECONDS + HEALTH_WAIT))
  while :; do
    try_phase "$ph" docker inspect --format '{{.State.Status}}' "$name"
    if [ "$PHASE_RC" -ne 0 ] || [ "$PHASE_OUT" != running ]; then tail_logs; fail "$ph" "the container $name is not running"; fi
    try_phase "$ph" docker inspect --format "{{(index .NetworkSettings.Networks \"$NETWORK\").IPAddress}}" "$name"
    ip=""
    [ "$PHASE_RC" -ne 0 ] || ip="$PHASE_OUT"
    if [[ "$ip" =~ ^[0-9.]+$ ]]; then
      try_phase_t 10 "$ph" "" curl -g -s -o /dev/null -w '%{http_code}' --max-time 5 "http://$ip:$port$hpath"
      code="$PHASE_OUT"
      if [ "$PHASE_RC" -eq 0 ] && [[ "$code" =~ ^2[0-9][0-9]$ ]]; then return 0; fi
      log "phase=$ph probe $hpath -> ${code:-no reply}"
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then tail_logs; fail "$ph" "no 2xx from $hpath within ${HEALTH_WAIT}s"; fi
    sleep "$POLL"
  done
}

start_sink() {
  local rec="/records/$INST.tsv"
  ensure_dir "$SINK_DIR" 755 "$SINK_OWNER"
  rm -f -- "$SINK_DIR/$INST.tsv"
  phase sink-run docker run -d --name "$SINK_NAME" --label "platform.app=$SINK_NAME" --network "$NETWORK" --network-alias "$SINK_NAME" \
    --cap-drop ALL --security-opt no-new-privileges:true --read-only --memory "$SINK_MEM" --memory-swap "$SINK_MEM" --pids-limit 64 \
    --restart no -e "SINK_RECORD=$rec" -v "$SINK_DIR:/records" "$SINK_IMAGE"
  wait_container "$SINK_NAME" "$SINK_PORT" /healthz sink-health
}

start_app() {
  local aud i vol
  local -a vols=()
  aud="$(rand_hex64)" || fail app-run "cannot generate a random audience tag"
  [ "$aud" != "$REAL_AUD" ] || fail app-run "the generated ACCESS_AUD equals the real one"
  for i in "${!VOL_NAMES[@]}"; do
    vol="app_${INST}_${VOL_NAMES[$i]}"
    phase volume-create docker volume create --label "platform.app=$INST" --label "platform.volume=${VOL_NAMES[$i]}" "$vol"
    vols+=(-v "$vol:${VOL_PATHS[$i]}")
  done
  # deploy.sh swap()'s flags, with --restart no (a reboot ends the throwaway copy) and no APP_HOSTNAME / PLATFORM_DOMAIN (no
  # ingress, so no URL is meaningful), plus the test marker and a random ACCESS_AUD no real Access token can match.
  phase app-run docker run -d --name "app-$INST" --label "platform.app=$INST" --network "$NETWORK" --network-alias "$INST" \
    --group-add 64323 --group-add 64324 --cap-drop ALL --security-opt no-new-privileges:true --read-only --tmpfs /tmp \
    --memory "$MEMCAP" --memory-swap "$MEMCAP" --pids-limit 256 --restart no \
    -v "$SECRETS_ROOT/$INST:/run/platform/secrets:ro" -v "$JOB_SECRETS_ROOT/$INST:/run/platform/job-secrets:ro" \
    "${vols[@]+"${vols[@]}"}" \
    -e "DB_HOST=$PG_HOST" -e "DB_PORT=$PG_PORT" -e "DB_NAME=${INST//-/_}" -e "DB_USER=${INST//-/_}" \
    -e "DB_PASSWORD_FILE=/run/platform/secrets/db-password" \
    -e "REDIS_HOST=$RD_HOST" -e "REDIS_PORT=$RD_PORT" -e "REDIS_USER=$INST" \
    -e "REDIS_PASSWORD_FILE=/run/platform/secrets/redis-password" -e "REDIS_KEY_PREFIX=$INST:" \
    -e "JOBS_SECRET_FILE=/run/platform/job-secrets/jobs-secret" \
    -e "ACCESS_TEAM_DOMAIN=$ACC_TEAM" -e "ACCESS_AUD=$aud" -e "PLATFORM_TEST_INSTANCE=1" \
    "$IMAGE"
  wait_container "app-$INST" "$PORT" "$HEALTH_PATH" app-health
}

cmd_up() {
  local p
  [ "$#" -ge 1 ] || { err "usage: test-instance.sh up <app> --image <id> --sink-image <id> --ref <ref>"; exit 2; }
  APP="$1"
  shift
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --image) [ "$#" -ge 2 ] || { err "up: --image needs a value"; exit 2; }; IMAGE="$2"; shift 2 ;;
      --sink-image) [ "$#" -ge 2 ] || { err "up: --sink-image needs a value"; exit 2; }; SINK_IMAGE="$2"; shift 2 ;;
      --ref) [ "$#" -ge 2 ] || { err "up: --ref needs a value"; exit 2; }; REF="$2"; shift 2 ;;
      *) err "usage: test-instance.sh up <app> --image <id> --sink-image <id> --ref <ref>"; exit 2 ;;
    esac
  done
  [ -n "$IMAGE" ] && [ -n "$SINK_IMAGE" ] && [ -n "$REF" ] || { err "usage: test-instance.sh up <app> --image <id> --sink-image <id> --ref <ref>"; exit 2; }
  TMPD="$(mktemp -d)"
  head -c $((YAML_MAX + 1)) >"$TMPD/stdin.yaml" || true
  take_lock "$LOCK_WAIT"
  # A garbled state refuses any up (any app, a same-app replace included) before anything else runs: no docker call.
  read_state
  log "state decided: $S_STATUS${S_REASON:+ ($S_REASON)} app=${S_APP:-${S_RAWAPP:-none}} phase=${S_PHASE:-none}"
  [ "$S_STATUS" != "garbled" ] || refuse_garbled "$APP"

  # 1. every problem, before any change
  p="$(base_name_problem "$APP")"
  [ -z "$p" ] || prob "app name '$(safe "$APP")': $p"
  [[ "$IMAGE" =~ $ID_RE ]] || prob "--image '$(safe "$IMAGE")' is not a full sha256 image id"
  [[ "$SINK_IMAGE" =~ $ID_RE ]] || prob "--sink-image '$(safe "$SINK_IMAGE")' is not a full sha256 image id"
  [[ "$REF" =~ $REF_RE ]] || prob "--ref '$(safe "$REF")' is not a git sha (or sha-dirty)"
  if [ -z "$p" ]; then
    INST="$APP-test"
    check_yaml
    check_host
    if [ "$S_STATUS" = "absent" ]; then check_leftovers; fi
  fi
  # The image checks are read-only inspects, so they run despite other problems (every problem is listed in one refusal) as
  # long as the id and the port they depend on are usable.
  if [ -n "$INST" ]; then
    if [[ "$IMAGE" =~ $ID_RE ]] && [[ "$PORT" =~ ^[1-9][0-9]{0,4}$ ]]; then check_image app "$IMAGE" "$PORT/tcp"; fi
    if [[ "$SINK_IMAGE" =~ $ID_RE ]]; then check_image sink "$SINK_IMAGE" "$SINK_PORT/tcp"; fi
  fi
  if [ "${#PROBLEMS[@]}" -gt 0 ]; then
    for p in "${PROBLEMS[@]}"; do err "test-instance: problem: $p"; done
    log "refused: ${#PROBLEMS[@]} problem(s); nothing was changed"
    err "test-instance: refused: ${#PROBLEMS[@]} problem(s); nothing was changed"
    exit 1
  fi

  # 2. capacity: the same app is replaced, another app's instance (live or still starting) refuses
  if [ "$S_STATUS" = "ok" ]; then
    if [ "$S_APP" != "$APP" ]; then refuse "${S_APP}-test is live (down first)"; fi
    log "replacing the live ${S_APP}-test (phase=$S_PHASE): full down, keeping the images of this up"
    teardown "$S_APP" "$S_IMAGE" "$S_SINK_IMAGE" "$IMAGE" "$SINK_IMAGE"
  fi

  # 3. state first (so a failed up is bounded by the same TTL and counted by the capacity rule), then the resources
  STARTED="$(now)"
  write_state starting
  phase_t "$NEWDB_TIMEOUT" new-db "" "$NEW_DB" "$INST" --test-instance
  purge_redis_keys
  write_notifs_files
  write_registry
  start_sink
  start_app
  write_state up
  info "up: $INST is running (ref $REF); it has no ingress and is reaped after ${TTL}s"
}

# ---- job-run ----

readonly AT_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?(Z|[+-][0-9]{2}:[0-9]{2})$'
readonly JOB_RE='^[a-z][a-z0-9_-]{0,62}$'
readonly QUEUE_MAX=1000
readonly ULID_ALPHABET="0123456789ABCDEFGHJKMNPQRSTVWXYZ"

# new_ulid: a 26-character ULID (10 characters of millisecond time, 16 random), Crockford base32.
new_ulid() {
  local ms t="" i rnd
  ms=$((10#$(now) * 1000 + 10#$(date +%3N)))
  for ((i = 0; i < 10; i++)); do
    t="${ULID_ALPHABET:$((ms % 32)):1}$t"
    ms=$((ms / 32))
  done
  rnd="$(LC_ALL=C tr -dc "$ULID_ALPHABET" </dev/urandom | head -c 16 || true)"
  [ "${#rnd}" -eq 16 ] || fail ulid "cannot generate a random id"
  printf '%s%s' "$t" "$rnd"
}

# registry_has_job <job>: whether the instance's registry entry (the derived app.yaml) declares the job.
registry_has_job() {
  local lib flat="$TMPD/reg-flat.tsv" i=0
  lib="$(dirname "$VALIDATOR")/../lib/yaml-subset.sh"
  [ -r "$lib" ] || fail job-run "the yaml reader $lib is missing: run \`make host-deploy-user HOST=<alias> ARGS=install\`"
  [ -f "$REGISTRY_ROOT/$INST/app.yaml" ] && [ ! -L "$REGISTRY_ROOT/$INST/app.yaml" ] || refuse "the registry entry of $INST is missing"
  # shellcheck disable=SC1090
  . "$lib"
  ys_flatten <"$REGISTRY_ROOT/$INST/app.yaml" >"$flat" 2>"$ERRF" || fail job-run "the registry entry of $INST is outside the supported YAML subset"
  while ys_has "$flat" "jobs[$i]/name"; do
    [ "$(ys_get "$flat" "jobs[$i]/name")" != "$1" ] || return 0
    i=$((i + 1))
    [ "$i" -le 200 ] || break
  done
  return 1
}

# redis_instance <phase> <args...>: one redis-cli command as the instance's own Redis user; the password goes through
# REDISCLI_AUTH (forwarded by name with docker exec -e, never an argv value).
redis_instance() {
  local ph="$1" pw
  shift
  pw="$(cat -- "$SECRETS_ROOT/$INST/redis-password" 2>/dev/null)" || fail "$ph" "cannot read the redis password of $INST"
  [ -n "$pw" ] || fail "$ph" "the redis password of $INST is empty"
  REDISCLI_AUTH="$pw" phase_t "$EXEC_TIMEOUT" "$ph" "" docker exec -i -e REDISCLI_AUTH "$REDIS" redis-cli --user "$INST" --no-auth-warning "$@"
}

cmd_job_run() {
  local app="${1:-}" job="${2:-}" at="" at_z="" p len key id env stat
  [ "$#" -ge 2 ] || { err "usage: test-instance.sh job-run <app> <job> [--at <instant>]"; exit 2; }
  shift 2
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --at) [ "$#" -ge 2 ] || { err "job-run: --at needs a value"; exit 2; }; at="$2"; shift 2 ;;
      *) err "usage: test-instance.sh job-run <app> <job> [--at <instant>]"; exit 2 ;;
    esac
  done
  p="$(base_name_problem "$app")"
  [ -z "$p" ] || refuse "app '$(safe "$app")': $p"
  [[ "$job" =~ $JOB_RE ]] || refuse "job '$(safe "$job")' is not a valid job name"
  if [ -n "$at" ]; then
    [[ "$at" =~ $AT_RE ]] || refuse "--at '$(safe "$at")' is not an RFC3339 instant (YYYY-MM-DDTHH:MM[:SS]Z or with an offset)"
    at_z="$(date -u -d "$at" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)" || refuse "--at '$(safe "$at")' is not a real date and time"
  fi
  TMPD="$(mktemp -d)"
  take_lock "$LOCK_WAIT"
  read_state
  log "state decided: $S_STATUS${S_REASON:+ ($S_REASON)} app=${S_APP:-${S_RAWAPP:-none}} phase=${S_PHASE:-none}"
  [ "$S_STATUS" != "garbled" ] || refuse_garbled "$app"
  if [ "$S_STATUS" != "ok" ] || [ "$S_APP" != "$app" ] || [ "$S_PHASE" != "up" ]; then
    refuse "no live test instance for $app"
  fi
  INST="$app-test"
  try_phase "ctr-state" docker inspect --format '{{.State.Status}}' "app-$INST"
  if [ "$PHASE_RC" -ne 0 ] || [ "$PHASE_OUT" != "running" ]; then refuse "no live test instance for $app"; fi
  registry_has_job "$job" || refuse "job '$job' is not declared by $INST"
  key="$INST:jobs:queue"
  redis_instance job-run-llen LLEN "$key"
  len="$PHASE_OUT"
  [[ "$len" =~ ^[0-9]+$ ]] || fail job-run-llen "Redis did not return a queue length"
  if [ "$((10#$len))" -ge "$QUEUE_MAX" ]; then refuse "the queue $key already holds $len jobs (limit $QUEUE_MAX); nothing was queued"; fi
  id="$(new_ulid)"
  env="{\"v\":1,\"id\":\"$id\",\"job\":\"$job\",\"payload\":null,\"enqueued_at\":\"$(date -u -d "@$(now)" +%Y-%m-%dT%H:%M:%SZ)\""
  if [ -n "$at_z" ]; then env="$env,\"now\":\"$at_z\""; fi
  env="$env}"
  redis_instance job-run-lpush LPUSH "$key" "$env"
  stat="$PHASE_OUT"
  [[ "$stat" =~ ^[0-9]+$ ]] || fail job-run-lpush "Redis did not confirm the push"
  info "queued: $id"
}

usage() {
  err "usage: test-instance.sh up <app> --image <id> --sink-image <id> --ref <ref> | down [--app <app>] | status | job-run <app> <job> [--at <instant>] | reap"
  exit 2
}

main() {
  local verb="${1:-}"
  [ "$#" -ge 1 ] || usage
  shift
  [[ "$EXEC_TIMEOUT" =~ ^[0-9]+$ ]] || { err "test-instance: TI_EXEC_TIMEOUT must be a whole number of seconds"; exit 2; }
  ERRF="$(mktemp)"
  case "$verb" in
    up) cmd_up "$@" ;;
    down) cmd_down "$@" ;;
    job-run) cmd_job_run "$@" ;;
    reap)
      [ "$#" -eq 0 ] || usage
      cmd_reap
      ;;
    status)
      [ "$#" -eq 0 ] || usage
      cmd_status
      ;;
    *) usage ;;
  esac
}

# The live test sources this file for its functions (TI_SOURCE_ONLY=1, with TI_TESTING=1).
# shellcheck disable=SC2317 # the exit is the fallback when the file is executed, not sourced
if [ "${TI_SOURCE_ONLY:-}" = "1" ]; then return 0 2>/dev/null || exit 0; fi
main "$@"
