#!/usr/bin/env bash
# install-test-instance.sh: install and check the host side of the test instance (run yourself, not Claude).
#
# Installs the root-only lifecycle script and its reaper timer:
#   /opt/platform/test-instance/test-instance.sh              root:root 0755 (up | down | status | reap; run over ssh with sudo
#                                                             by `make host-test`, and by the reaper timer)
#   /etc/systemd/system/platform-test-reap.service and .timer root:root 0644 (the timer runs `test-instance.sh reap` every
#                                                             5 minutes), then daemon-reload and `enable --now` of the timer
#   /var/lib/platform/test-instance                           root:root 0755 (the state directory; the script keeps `state` and
#                                                             `sink/` in it and the installer never writes them)
#   /etc/platform/test-users                                  root:root 0644, the synthetic test-user roster (alice, bob, carol),
#                                                             created when absent, never rewritten, refused when unsafe
#   the pinned curl caller image (CURL_IMAGE) is pulled by digest when the host lacks it
# The script is deliberately NOT reachable through `platform` or `platform-login`: a leaked CI credential can never create or
# destroy a test instance. The installer writes no secret and starts no container.
#
# The payloads below (BEGIN-PAYLOAD/END-PAYLOAD) are embedded because the host has no checkout: `platform/lint/embed-payloads.sh`
# regenerates them from the tracked sources (`make embed`), and `make lint` fails if they differ. This installer does NOT join
# the deploy gate (no stamp file is written): the test instance is a leaf tool no deploy depends on, so a stale install is
# caught by `verify`.
#
# Usage: install-test-instance.sh [install|status|verify] [--host ALIAS]
#   install   places the script and the unit files, creates the state directory, reloads systemd when a unit changed and
#             enables the timer. Idempotent: a second run with unchanged inputs prints only "already:" lines.
#   status    report every check (PASS/FAIL/WARN), exit 0
#   verify    the same checks, exit 1 on any FAIL. Read-only.
#   --host    stream this script over one `ssh <alias> bash -s` call (BatchMode, no tty; passwordless sudo needed).
#
# Exit: 0 ok | 1 failed check, wrong state or unusable input | 2 usage error. ssh failures pass through ssh's status.
#
# Test overrides (env, honoured only with INSTALL_TEST_INSTANCE_TESTING=1; otherwise dropped with a warning naming them, never
# their values): INSTALL_TEST_INSTANCE_ROOT (path prefix for every host path), INSTALL_TEST_INSTANCE_SUDO (the privilege
# prefix), INSTALL_TEST_INSTANCE_OWNER (owner:group of every placed file and directory, default root:root; a test as a normal
# user sets its own). INSTALL_TEST_INSTANCE_SOURCE_ONLY=1 makes the script define its functions and return (the tests source it).
set -euo pipefail

export LC_ALL=C
# systemctl lives in /usr/sbin, which a non-root ssh user's PATH lacks
export PATH="$PATH:/usr/sbin:/sbin"

if [ "${INSTALL_TEST_INSTANCE_TESTING:-}" != "1" ]; then
  dropped=""
  for v in $(compgen -v INSTALL_TEST_INSTANCE_); do
    unset "$v"
    dropped="$dropped $v"
  done
  if [ -n "$dropped" ]; then echo "WARN: ignoring test overrides without INSTALL_TEST_INSTANCE_TESTING=1:$dropped" >&2; fi
  unset dropped v
fi

# shellcheck disable=SC2034 # maintained by make embed; this installer writes no stamp file (see the header)
readonly INSTALLER_STAMP=e9bf83cc4c81b323
readonly TIMER_UNIT="platform-test-reap.timer"
readonly SERVICE_UNIT="platform-test-reap.service"
# The pinned caller image for `test-call` (the same literal as install-ingress.sh; a test keeps them in lockstep).
readonly CURL_IMAGE="docker.io/curlimages/curl:8.23.0@sha256:11e64e28c5f58c8d93ee95fcf22ac055f48b0bc440e0ce7d8013bbb5ad6aa8ac"
readonly PULL_TIMEOUT=300
ROOT="${INSTALL_TEST_INSTANCE_ROOT:-}"
OWNER="${INSTALL_TEST_INSTANCE_OWNER:-root:root}"
INSTALL_DIR="$ROOT/opt/platform/test-instance"
STATE_DIR="$ROOT/var/lib/platform/test-instance"
UNIT_DIR="$ROOT/etc/systemd/system"
SCRIPT_DEST="$INSTALL_DIR/test-instance.sh"
CONF_DIR="$ROOT/etc/platform"
ROSTER="$CONF_DIR/test-users"

if [ -n "${INSTALL_TEST_INSTANCE_SUDO+set}" ]; then
  read -r -a SUDO <<<"$INSTALL_TEST_INSTANCE_SUDO"
elif [ "$EUID" -eq 0 ]; then
  SUDO=()
else
  SUDO=(sudo -n)
fi

FAILURES=0
CHANGED=0
UNITS_CHANGED=0
PLACED=0
TMP=""

info() { printf '%s\n' "$1"; }
err() { printf '%s\n' "$1" >&2; }
pass() { printf 'PASS: %s\n' "$1"; }
warn() { printf 'WARN: %s\n' "$1"; }
fail() { printf 'FAIL: %s\n' "$1"; FAILURES=$((FAILURES + 1)); }
die() { err "install-test-instance: $1"; exit "${2:-1}"; }

# shellcheck disable=SC2329,SC2317 # invoked through the EXIT trap
cleanup() {
  [ -z "$TMP" ] || rm -rf "$TMP"
  return 0
}
trap cleanup EXIT

# priv <cmd...>: run with privilege; stdin is never forwarded (this script may itself be read from stdin).
priv() { "${SUDO[@]+"${SUDO[@]}"}" "$@" </dev/null; }
sc() { priv systemctl "$@"; }

require_privilege() {
  priv true || die "no usable privilege (sudo -n failed). Over --host the account needs passwordless sudo; otherwise copy this script to the host and run it there directly"
}

# ---- embedded payloads (regenerated by platform/lint/embed-payloads.sh; do not edit between the markers) ----

# BEGIN-PAYLOAD platform/host/test-instance.sh
payload_test_instance_sh() {
  cat <<'PLATFORM_PAYLOAD_EOF'
#!/bin/bash -p
# test-instance.sh: provision, tear down and reap the ONE throwaway test instance (`<app>-test`) on the app host.
# Installed by install-test-instance.sh to /opt/platform/test-instance/test-instance.sh (root:root 0755) and run as root:
# over ssh with sudo by `make host-test`, and by the platform-test-reap.timer (`reap`, no ssh). It is not reachable
# through `platform` or `platform-login`, so a leaked CI credential can never create or destroy a test instance.
#
# Usage: test-instance.sh up <app> --image <id> --sink-image <id> --access-image <id> --ref <ref>   (stdin: app.yaml)
#        test-instance.sh down [--app <app>]
#        test-instance.sh status
#        test-instance.sh job-run <app> <job> [--at <instant>]
#        test-instance.sh put-call <app> <name>   (stdin: the body fixture; stored as calls/<name>.json for a phase=up <app>)
#        test-instance.sh call <app> <METHOD> <path> <user> [<fixture>]   (mints a 2-minute token for a roster user and makes ONE
#          request to <app>-test from a hardened curl container; stdout: "HTTP <code>" then the body; refusals and failures are
#          one stderr line, `refused: ...` or `call failed: ...`)
#        test-instance.sh reap
# Exit: 0 ok | 1 refused or failed (the reason or the failed phase is named) | 2 usage error
#
# Host state (root:root 0755): /var/lib/platform/test-instance/{state,sink/}.
#   state: root 0600, one key=value per line: app= (the BASE name), phase=starting|up, started=<epoch>, image=<app image
#   id>, sink_image=<sink image id>, access_image=<fake Access issuer image id>, ref=<sha or sha-dirty>. It is the capacity and reaper record: its absence means no
#   instance. Every write is a temp file plus an atomic rename, so a lock-free reader never sees a torn file.
#   sink/: owned by the sink uid, holds <app>-test.tsv, the recording notifs sink's record.
#   access/ (root 0700: signing key, team, aud, port), access-sidecar/ (sidecar uid, TLS key and JWKS), access-ca/ (ca.pem) and
#   calls/ (body fixtures): created by up for the fake Access issuer sidecar (platform-test-access) and removed by every teardown.
#   The app trusts only that issuer (ACCESS_TEAM_DOMAIN=<ti-hex>.cloudflareaccess.com, a random ACCESS_AUD, SSL_CERT_FILE=ca.pem).
# One shared classifier (read_state) decides absent | ok | garbled for every reader. Garbled is exactly: a missing key, an
# unknown phase, a non-numeric started=, an image=/sink_image=/access_image= that is not ^sha256:[0-9a-f]{64}$, a ref= that is not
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
# TI_NOPATH_WAIT, TI_POLL, TI_ROSTER, TI_CALL_LOCK_WAIT, TI_INSPECT_TIMEOUT, TI_MINT_TIMEOUT, TI_CALLER_TIMEOUT, TI_REDIS_CONTAINER, TI_REDIS_CTR_ADMIN_FILE, TI_SOURCE_ONLY=1 (define the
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
readonly ACCESS_NAME="platform-test-access"
readonly ACCESS_PORT=443
readonly ACCESS_MEM="16m"
readonly CA_MOUNT="/run/platform/ca/ca.pem"
readonly FIXTURE_RE='^[a-z][a-z0-9-]{0,31}$'
readonly FIXTURE_MAX=4096
readonly FIXTURE_COUNT_MAX=64
readonly CURL_IMAGE="docker.io/curlimages/curl:8.23.0@sha256:11e64e28c5f58c8d93ee95fcf22ac055f48b0bc440e0ce7d8013bbb5ad6aa8ac"
readonly METHOD_RE='^(GET|POST|PUT|PATCH|DELETE)$'
readonly PATH_RE='^/[A-Za-z0-9._~/-]{0,99}$'
readonly PATH_DOT_RE='/\.(/|$)'
readonly USER_RE='^[a-z][a-z0-9-]{0,15}$'
readonly PORT_RE='^[1-9][0-9]{0,4}$'
readonly JWS_RE='^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'
readonly ROSTER_MAX=4096
readonly KEY_MAX=16384
readonly CALL_CAP=65793

STATE_DIR="${TI_STATE_DIR:-/var/lib/platform/test-instance}"
STATE="$STATE_DIR/state"
SINK_DIR="$STATE_DIR/sink"
ACCESS_DIR="$STATE_DIR/access"
ACCESS_SIDECAR_DIR="$STATE_DIR/access-sidecar"
ACCESS_CA_DIR="$STATE_DIR/access-ca"
CALLS_DIR="$STATE_DIR/calls"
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
ROSTER_FILE="${TI_ROSTER:-/etc/platform/test-users}"
CALL_LOCK_WAIT="${TI_CALL_LOCK_WAIT:-10}"
INSPECT_TIMEOUT="${TI_INSPECT_TIMEOUT:-10}"
MINT_TIMEOUT="${TI_MINT_TIMEOUT:-15}"
CALLER_TIMEOUT="${TI_CALLER_TIMEOUT:-30}"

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
ACCESS_IMAGE=""
FAKE_TEAM=""
FAKE_AUD=""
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
S_ACCESS_IMAGE=""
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

CALL_MODE=0
CLEANUP_NOTE=""
call_app=""
call_user=""
ROSTER_USERS=()
CALL_METHOD=""
CALL_FIXTURE=""
CALL_MS=0

log() {
  # The call verb keeps stderr to its one refusal or failure line, so its log lines go to the logger only.
  [ "$CALL_MODE" -eq 1 ] || printf '%s test-instance %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2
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
# A signal ends the run through the EXIT trap too, so the staging dir (and the key copy in it) never outlives an interrupted up.
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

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
  S_ACCESS_IMAGE=""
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
        app | phase | started | image | sink_image | access_image | ref) ;;
        *) [ -n "$junk" ] || junk="unknown key $(safe "$key")" ;;
      esac
      kv[$key]="$val"
    elif [ -n "$line" ]; then
      [ -n "$junk" ] || junk="a line that is not key=value"
    fi
  done <"$STATE" || { S_REASON="the state file cannot be read"; return 0; }
  [ -z "${kv[app]+set}" ] || S_RAWAPP="$(safe "${kv[app]}")"
  if [ -n "$junk" ]; then S_REASON="$junk"; return 0; fi
  for key in app phase started image sink_image access_image ref; do
    if [ -z "${kv[$key]+set}" ]; then S_REASON="missing key $key"; return 0; fi
  done
  case "${kv[phase]}" in starting | up) ;; *) S_REASON="unknown phase '$(safe "${kv[phase]}")'"; return 0 ;; esac
  [[ "${kv[started]}" =~ ^(0|[1-9][0-9]{0,11})$ ]] || { S_REASON="started= is not an epoch number"; return 0; }
  [[ "${kv[image]}" =~ $ID_RE ]] || { S_REASON="image= is not a full sha256 image id"; return 0; }
  [[ "${kv[sink_image]}" =~ $ID_RE ]] || { S_REASON="sink_image= is not a full sha256 image id"; return 0; }
  [[ "${kv[access_image]}" =~ $ID_RE ]] || { S_REASON="access_image= is not a full sha256 image id"; return 0; }
  [[ "${kv[ref]}" =~ $REF_RE ]] || { S_REASON="ref= is malformed"; return 0; }
  p="$(base_name_problem "${kv[app]}")"
  if [ -n "$p" ]; then S_REASON="app= is not a valid base name ($p)"; return 0; fi
  S_STATUS="ok"
  S_APP="${kv[app]}"
  S_PHASE="${kv[phase]}"
  S_STARTED="${kv[started]}"
  S_IMAGE="${kv[image]}"
  S_SINK_IMAGE="${kv[sink_image]}"
  S_ACCESS_IMAGE="${kv[access_image]}"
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
    printf 'app=%s\nphase=%s\nstarted=%s\nimage=%s\nsink_image=%s\naccess_image=%s\nref=%s\n' "$APP" "$1" "$STARTED" "$IMAGE" "$SINK_IMAGE" "$ACCESS_IMAGE" "$REF" >"$tmp"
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
  if [ "$id" = "$3" ] || [ "$id" = "$4" ] || [ "$id" = "${5:-}" ]; then
    log "image $label kept (the new up uses it)"
    info "kept: $label image"
    return 0
  fi
  try_phase "image-rm-$label" docker rmi -- "$id"
  if [ "$PHASE_RC" -eq 0 ]; then info "removed: $label image"; else log "image $label not removed (in use or already gone); skipped"; fi
}

# rm_access_dirs: removes the four access/fixture dirs (the sidecar dir is read-only, so it is made writable first).
rm_access_dirs() {
  local d
  for d in "$ACCESS_DIR" "$ACCESS_SIDECAR_DIR" "$ACCESS_CA_DIR" "$CALLS_DIR"; do
    if [ -d "$d" ] && [ ! -L "$d" ]; then chmod -R u+rwX -- "$d" 2>/dev/null || true; fi
    rm -rf -- "$d" || return 1
  done
}

# teardown <base> <app image|""> <sink image|""> <access image|""> <keep app image|""> <keep sink image|""> <keep access
# image|"">: the full down for one base name.
teardown() {
  local inst="$1-test"
  log "teardown start instance=$inst"
  [ -f "$RM_DB" ] || fail teardown "rm-db.sh is missing ($RM_DB): run \`make host-data HOST=<alias> ARGS=install\`"
  if [ "${#DEPLOY_RUN[@]}" -eq 0 ] && [ -n "$AS_DEPLOY" ]; then read -r -a DEPLOY_RUN <<<"$AS_DEPLOY"; fi
  remove_labelled "$inst" "app-$inst" "app-$inst-old"
  remove_labelled "$SINK_NAME" "$SINK_NAME"
  remove_labelled "$ACCESS_NAME" "$ACCESS_NAME"
  rm_access_dirs || fail teardown "cannot remove the access and fixture dirs under $STATE_DIR"
  info "removed: access and fixture dirs"
  phase registry-rm "${DEPLOY_RUN[@]+"${DEPLOY_RUN[@]}"}" rm -rf -- "$REGISTRY_ROOT/$inst"
  info "removed: $REGISTRY_ROOT/$inst"
  # rm-db.sh is only ever called with the -test name (base_name_problem guarantees the base never ends -test).
  phase_t "$NEWDB_TIMEOUT" rm-db "" "$RM_DB" "$inst" --confirm "$inst" --stop
  info "removed: database, Redis user and keys, volumes and secrets of $inst"
  remove_image "$2" app "$5" "$6" "$7"
  remove_image "$3" sink "$5" "$6" "$7"
  remove_image "$4" access "$5" "$6" "$7"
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
      teardown "$want" "" "" "" "" "" ""
      ;;
    ok)
      if [ -n "$want" ] && [ "$want" != "$S_APP" ]; then
        refuse "the recorded test instance is ${S_APP}-test, not ${want}-test; nothing was changed"
      fi
      teardown "$S_APP" "$S_IMAGE" "$S_SINK_IMAGE" "$S_ACCESS_IMAGE" "" "" ""
      ;;
    garbled)
      [ -n "$want" ] || refuse_garbled
      teardown "$want" "" "" "" "" "" ""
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
  teardown "$S_APP" "$S_IMAGE" "$S_SINK_IMAGE" "$S_ACCESS_IMAGE" "" "" ""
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
  local label d
  for label in "$INST" "$SINK_NAME" "$ACCESS_NAME"; do
    try_phase "ctr-leftover-$label" docker ps -a --filter "label=platform.app=$label" --format '{{.Names}}'
    if [ "$PHASE_RC" -ne 0 ]; then prob "cannot list containers labelled platform.app=$label"
    elif [ -n "$PHASE_OUT" ]; then prob "a container labelled platform.app=$label exists with no state: run down --app $APP"; fi
  done
  for d in "$ACCESS_DIR" "$ACCESS_SIDECAR_DIR" "$ACCESS_CA_DIR" "$CALLS_DIR"; do
    if [ -e "$d" ] || [ -L "$d" ]; then
      prob "leftover test-instance files ($(basename "$d")); an admin must run down --app $APP"
      break
    fi
  done
}

rand_alnum() { # <n>
  local s
  s="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c "$1" || true)"
  [ "${#s}" -eq "$1" ] || fail secrets "cannot generate random credentials"
  printf '%s' "$s"
}

rand_hex() { # <n>
  local s
  s="$(LC_ALL=C tr -dc 'a-f0-9' </dev/urandom | head -c "$1" || true)"
  [ "${#s}" -eq "$1" ] || fail secrets "cannot generate a random hex string"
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

# place_file <src> <dest> <mode> <owner:group>: stage in the destination dir (same filesystem, so the final rename is atomic),
# then rename into place; the source must be a regular file, never a symlink. Returns 1 on any failure.
place_file() {
  local tmp
  { [ -f "$1" ] && [ ! -L "$1" ]; } || return 1
  tmp="$(mktemp "${2%/*}/.tmp.${2##*/}.XXXXXX")" || return 1
  cat -- "$1" >"$tmp" || { rm -f -- "$tmp"; return 1; }
  chmod "$3" -- "$tmp" || { rm -f -- "$tmp"; return 1; }
  chown -h "$4" -- "$tmp" || { rm -f -- "$tmp"; return 1; }
  mv -f -T -- "$tmp" "$2" || { rm -f -- "$tmp"; return 1; }
  return 0
}

# access_place: creates the four dirs and places the init output, the team, the audience tag and the port. Returns 1 on any
# failure (the caller removes whatever was placed).
access_place() {
  local gen="$TMPD/access-init" f
  mkdir -m 0700 -- "$ACCESS_DIR" "$ACCESS_SIDECAR_DIR" "$ACCESS_CA_DIR" "$CALLS_DIR" || return 1
  chown "$ROOT_OWNER" -- "$ACCESS_DIR" "$ACCESS_CA_DIR" "$CALLS_DIR" || return 1
  chown "$SINK_OWNER" -- "$ACCESS_SIDECAR_DIR" || return 1
  chmod 0755 -- "$ACCESS_CA_DIR" "$CALLS_DIR" || return 1
  printf '%s\n' "$FAKE_TEAM" >"$gen/team" || return 1
  printf '%s\n' "$FAKE_AUD" >"$gen/aud" || return 1
  printf '%s\n' "$PORT" >"$gen/port" || return 1
  for f in jwt-key.pem team aud port; do
    place_file "$gen/$f" "$ACCESS_DIR/$f" 0600 "$ROOT_OWNER" || return 1
  done
  for f in tls.pem tls-key.pem jwks.json; do
    place_file "$gen/$f" "$ACCESS_SIDECAR_DIR/$f" 0400 "$SINK_OWNER" || return 1
  done
  place_file "$gen/ca.pem" "$ACCESS_CA_DIR/ca.pem" 0644 "$ROOT_OWNER" || return 1
  chmod 0500 -- "$ACCESS_SIDECAR_DIR" || return 1
}

# setup_access: a fresh fake Access team and audience, the keys and certificates from a one-shot hardened `init`, and the
# placed files. The signing key stays in $ACCESS_DIR and is mounted into no long-running container.
setup_access() {
  local gen="$TMPD/access-init"
  FAKE_TEAM="ti-$(rand_hex 12).cloudflareaccess.com"
  FAKE_AUD="$(rand_hex 64)"
  [[ "$FAKE_TEAM" =~ $TEAM_RE ]] || fail access-init "the generated team is malformed"
  [ "$FAKE_TEAM" != "$ACC_TEAM" ] || fail access-init "the generated team equals the real one"
  [ "$FAKE_AUD" != "$REAL_AUD" ] || fail access-init "the generated ACCESS_AUD equals the real one"
  mkdir -m 0700 -- "$gen" || fail access-init "cannot create $gen"
  chown "$SINK_OWNER" -- "$gen" || fail access-init "cannot chown $gen"
  phase access-init docker run --rm --pull never --network none --cap-drop ALL --security-opt no-new-privileges:true --read-only \
    --user 65532:65532 --memory 32m --memory-swap 32m --pids-limit 16 -v "$gen:/out" "$ACCESS_IMAGE" init -team "$FAKE_TEAM" -out /out
  log "phase=access-place start"
  # The init output is read by root only after the staging dir is root-owned, so nothing the init container left behind can be
  # swapped (a symlink, say) between the check and the copy.
  chown -R "$ROOT_OWNER" -- "$gen" || fail access-place "cannot take ownership of $gen"
  if ! access_place; then
    rm_access_dirs || true
    fail access-place "cannot place the access files"
  fi
  log "phase=access-place end rc=0"
}

start_access() {
  local deadline ip code
  phase access-run docker run -d --name "$ACCESS_NAME" --label "platform.app=$ACCESS_NAME" --network "$NETWORK" --network-alias "$FAKE_TEAM" \
    --cap-drop ALL --security-opt no-new-privileges:true --read-only --user 65532:65532 --memory "$ACCESS_MEM" --memory-swap "$ACCESS_MEM" --pids-limit 32 \
    --restart no --sysctl "net.ipv4.ip_unprivileged_port_start=$ACCESS_PORT" -v "$ACCESS_SIDECAR_DIR:/access:ro" \
    "$ACCESS_IMAGE" serve -dir /access -addr ":$ACCESS_PORT"
  deadline=$((SECONDS + HEALTH_WAIT))
  while :; do
    try_phase access-health docker inspect --format '{{.State.Status}}' "$ACCESS_NAME"
    if [ "$PHASE_RC" -ne 0 ] || [ "$PHASE_OUT" != running ]; then
      try_phase access-health-logs docker logs --tail 20 "$ACCESS_NAME"
      log "phase=access-health container log: $(head -c 1500 "$ERRF" | tr -c '[:print:]' ' ')$(printf '%s' "$PHASE_OUT" | head -c 1500 | tr -c '[:print:]' ' ')"
      fail access-health "the container $ACCESS_NAME is not running"
    fi
    try_phase access-health docker inspect --format "{{(index .NetworkSettings.Networks \"$NETWORK\").IPAddress}}" "$ACCESS_NAME"
    ip=""
    [ "$PHASE_RC" -ne 0 ] || ip="$PHASE_OUT"
    if [[ "$ip" =~ ^[0-9.]+$ ]]; then
      try_phase_t 10 access-health "" curl -g -s -o /dev/null -w '%{http_code}' --max-time 5 --cacert "$ACCESS_CA_DIR/ca.pem" \
        --resolve "$FAKE_TEAM:$ACCESS_PORT:$ip" "https://$FAKE_TEAM/cdn-cgi/access/certs"
      code="$PHASE_OUT"
      if [ "$PHASE_RC" -eq 0 ] && [ "$code" = "200" ]; then return 0; fi
      log "phase=access-health probe certs -> ${code:-no reply}"
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      try_phase access-health-logs docker logs --tail 20 "$ACCESS_NAME"
      log "phase=access-health container log: $(head -c 1500 "$ERRF" | tr -c '[:print:]' ' ')$(printf '%s' "$PHASE_OUT" | head -c 1500 | tr -c '[:print:]' ' ')"
      fail access-health "no 200 from https://$FAKE_TEAM/cdn-cgi/access/certs within ${HEALTH_WAIT}s"
    fi
    sleep "$POLL"
  done
}

start_app() {
  local i vol
  local -a vols=()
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
    -v "$ACCESS_CA_DIR/ca.pem:$CA_MOUNT:ro" -e "SSL_CERT_FILE=$CA_MOUNT" \
    -e "DB_HOST=$PG_HOST" -e "DB_PORT=$PG_PORT" -e "DB_NAME=${INST//-/_}" -e "DB_USER=${INST//-/_}" \
    -e "DB_PASSWORD_FILE=/run/platform/secrets/db-password" \
    -e "REDIS_HOST=$RD_HOST" -e "REDIS_PORT=$RD_PORT" -e "REDIS_USER=$INST" \
    -e "REDIS_PASSWORD_FILE=/run/platform/secrets/redis-password" -e "REDIS_KEY_PREFIX=$INST:" \
    -e "JOBS_SECRET_FILE=/run/platform/job-secrets/jobs-secret" \
    -e "ACCESS_TEAM_DOMAIN=$FAKE_TEAM" -e "ACCESS_AUD=$FAKE_AUD" -e "PLATFORM_TEST_INSTANCE=1" \
    "$IMAGE"
  wait_container "app-$INST" "$PORT" "$HEALTH_PATH" app-health
}

cmd_up() {
  local p
  [ "$#" -ge 1 ] || { err "usage: test-instance.sh up <app> --image <id> --sink-image <id> --access-image <id> --ref <ref>"; exit 2; }
  APP="$1"
  shift
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --image) [ "$#" -ge 2 ] || { err "up: --image needs a value"; exit 2; }; IMAGE="$2"; shift 2 ;;
      --sink-image) [ "$#" -ge 2 ] || { err "up: --sink-image needs a value"; exit 2; }; SINK_IMAGE="$2"; shift 2 ;;
      --access-image) [ "$#" -ge 2 ] || { err "up: --access-image needs a value"; exit 2; }; ACCESS_IMAGE="$2"; shift 2 ;;
      --ref) [ "$#" -ge 2 ] || { err "up: --ref needs a value"; exit 2; }; REF="$2"; shift 2 ;;
      *) err "usage: test-instance.sh up <app> --image <id> --sink-image <id> --access-image <id> --ref <ref>"; exit 2 ;;
    esac
  done
  [ -n "$IMAGE" ] && [ -n "$SINK_IMAGE" ] && [ -n "$ACCESS_IMAGE" ] && [ -n "$REF" ] || { err "usage: test-instance.sh up <app> --image <id> --sink-image <id> --access-image <id> --ref <ref>"; exit 2; }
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
  [[ "$ACCESS_IMAGE" =~ $ID_RE ]] || prob "--access-image '$(safe "$ACCESS_IMAGE")' is not a full sha256 image id"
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
    if [[ "$ACCESS_IMAGE" =~ $ID_RE ]]; then check_image access "$ACCESS_IMAGE" "$ACCESS_PORT/tcp"; fi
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
    teardown "$S_APP" "$S_IMAGE" "$S_SINK_IMAGE" "$S_ACCESS_IMAGE" "$IMAGE" "$SINK_IMAGE" "$ACCESS_IMAGE"
  fi

  # 3. state first (so a failed up is bounded by the same TTL and counted by the capacity rule), then the resources
  STARTED="$(now)"
  write_state starting
  phase_t "$NEWDB_TIMEOUT" new-db "" "$NEW_DB" "$INST" --test-instance
  purge_redis_keys
  write_notifs_files
  write_registry
  start_sink
  setup_access
  start_access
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

# cmd_put_call <app> <name>: stores the request-body fixture on stdin as calls/<name>.json (root 0644) for the live instance of
# <app>. The calls/ dir is created by up and only gets files here. Every check runs before the write, and the write is a
# stage-then-rename inside calls/.
cmd_put_call() {
  local app="${1:-}" name="${2:-}" p size clean n tmp
  [ "$#" -eq 2 ] || { err "usage: test-instance.sh put-call <app> <name>   (body on stdin)"; exit 2; }
  p="$(base_name_problem "$app")"
  [ -z "$p" ] || refuse "app '$(safe "$app")': $p"
  [[ "$name" =~ $FIXTURE_RE ]] || refuse "fixture name '$(safe "$name")' must match $FIXTURE_RE"
  TMPD="$(mktemp -d)"
  head -c "$((FIXTURE_MAX + 1))" >"$TMPD/body" || refuse "cannot read the fixture body from stdin"
  size="$(stat -c %s -- "$TMPD/body")"
  if [ "$size" -lt 1 ] || [ "$size" -gt "$FIXTURE_MAX" ]; then refuse "the fixture body must be 1-$FIXTURE_MAX bytes"; fi
  clean="$(tr -d '\000' <"$TMPD/body" | wc -c)"
  [ "$clean" -eq "$size" ] || refuse "the fixture body contains a NUL byte"
  take_lock "$LOCK_WAIT"
  read_state
  log "state decided: $S_STATUS${S_REASON:+ ($S_REASON)} app=${S_APP:-${S_RAWAPP:-none}} phase=${S_PHASE:-none}"
  [ "$S_STATUS" != "garbled" ] || refuse_garbled "$app"
  if [ "$S_STATUS" != "ok" ] || [ "$S_APP" != "$app" ] || [ "$S_PHASE" != "up" ]; then
    refuse "no live test instance for $app"
  fi
  if [ -L "$CALLS_DIR" ] || [ ! -d "$CALLS_DIR" ]; then refuse "the fixture dir is missing; run: down --app $app, then up"; fi
  if [ ! -e "$CALLS_DIR/$name.json" ]; then
    n="$(find "$CALLS_DIR" -mindepth 1 -maxdepth 1 -name '*.json' | wc -l)"
    if [ "$n" -ge "$FIXTURE_COUNT_MAX" ]; then refuse "the instance already holds $FIXTURE_COUNT_MAX fixtures"; fi
  fi
  tmp="$CALLS_DIR/.put.$$"
  STATE_TMP="$tmp"
  (umask 022 && cp -- "$TMPD/body" "$tmp") || fail put-call "cannot stage the fixture"
  chmod 0644 -- "$tmp" || fail put-call "cannot chmod the staged fixture"
  chown "$ROOT_OWNER" -- "$tmp" || fail put-call "cannot chown the staged fixture"
  mv -f -T -- "$tmp" "$CALLS_DIR/$name.json" || fail put-call "cannot move the fixture into place"
  log "put-call app=$app name=$name bytes=$size"
  info "stored: calls/$name.json"
}

# ---- call: one request to the live instance as a roster user ----

# call_refuse <stderr text> <log reason> [<rc> [<err excerpt>]]: one call-refused line to the logger only, `refused: <text>` on
# stderr, exit 1.
call_refuse() {
  local line="call-refused app=$call_app user=$call_user reason=$2"
  [ -z "${3:-}" ] || line="$line rc=$3"
  [ -z "${4:-}" ] || line="$line err=$4"
  log "$line$CLEANUP_NOTE"
  printf 'refused: %s\n' "$1" >&2
  exit 1
}

# call_arg_refuse <text>: an argument-validation refusal (not logged by call; the wrapper and the helper log rejects).
call_arg_refuse() {
  printf 'refused: %s\n' "$1" >&2
  exit 1
}

# call_owner_ok <path>: not a symlink, owned by root (ENV_UID and the root group), no group or world write bit.
call_owner_ok() {
  local meta u g m want_gid
  [ ! -L "$1" ] || return 1
  [ -e "$1" ] || return 1
  meta="$(stat -c '%u %g %a' -- "$1" 2>/dev/null)" || return 1
  read -r u g m <<<"$meta"
  want_gid="${ROOT_OWNER#*:}"
  [[ "$want_gid" =~ ^[0-9]+$ ]] || want_gid=0
  [ "$u" = "$ENV_UID" ] || return 1
  [ "$g" = "$want_gid" ] || return 1
  [[ "$m" =~ ^[0-7]{3,4}$ ]] || return 1
  m="${m: -3}"
  [ $((${m:1:1} & 2)) -eq 0 ] && [ $((${m:2:1} & 2)) -eq 0 ]
}

# call_excerpt: the first 2000 printable bytes of $ERRF with JWS-shaped tokens, PEM armour and base64 lines redacted.
call_excerpt() {
  # Control bytes are dropped first (newlines kept) so none can split a secret and defeat a pattern; then PEM armour, whole
  # base64 lines, long base64 runs and JWS-shaped tokens are redacted; only then is the text cut to 2000 bytes.
  head -c 65536 "$ERRF" 2>/dev/null | tr -cd '\040-\176\n' | sed -E -e 's/^-----.*$/<redacted>/' -e 's/^[A-Za-z0-9+\/=]{8,}$/<redacted>/' \
    -e 's/[A-Za-z0-9+\/=]{40,}/<redacted>/g' -e 's/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/<redacted>/g' | tr -d '\n' | head -c 2000
}

# call_roster: fills ROSTER_USERS from the roster; returns 1 (fail closed) on anything that is not a clean root-owned file in a
# clean root-owned dir, or any line that is not blank, a comment or a valid user.
call_roster() {
  local dir="${ROSTER_FILE%/*}" line size
  ROSTER_USERS=()
  [ -d "$dir" ] && [ ! -L "$dir" ] && call_owner_ok "$dir" || return 1
  [ -f "$ROSTER_FILE" ] && call_owner_ok "$ROSTER_FILE" || return 1
  size="$(stat -c %s -- "$ROSTER_FILE" 2>/dev/null)" || return 1
  [ "$size" -le "$ROSTER_MAX" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in '' | '#'*) continue ;; *) ;; esac
    [[ "$line" =~ $USER_RE ]] || return 1
    ROSTER_USERS+=("$line")
  done <"$ROSTER_FILE"
  return 0
}

# call_fixtures: prints the sorted names of the usable fixtures, space separated (no trailing space).
call_fixtures() {
  local f n size out="" count=0
  if [ ! -d "$CALLS_DIR" ] || ! call_owner_ok "$CALLS_DIR"; then return 0; fi
  shopt -s nullglob
  for f in "$CALLS_DIR"/*.json; do
    n="${f##*/}"
    n="${n%.json}"
    [[ "$n" =~ $FIXTURE_RE ]] || continue
    if [ ! -f "$f" ] || ! call_owner_ok "$f"; then continue; fi
    size="$(stat -c %s -- "$f" 2>/dev/null || echo 0)"
    if [ "$size" -lt 1 ] || [ "$size" -gt "$FIXTURE_MAX" ]; then continue; fi
    count=$((count + 1))
    [ "$count" -le "$FIXTURE_COUNT_MAX" ] || break
    out="$out${out:+ }$n"
  done
  shopt -u nullglob
  printf '%s' "$out"
}

# call_cleanup_leftovers: removes any container still labelled platform.test-call=1 (the verb lock means at most this call's).
# A failure is only noted for the verb's log line.
call_cleanup_leftovers() {
  local ids="" rc=0
  local -a idv=()
  ids="$(timeout "$EXEC_TIMEOUT" docker ps -aq --filter label=platform.test-call=1 2>"$ERRF")" || rc=$?
  if [ "$rc" -ne 0 ]; then
    CLEANUP_NOTE=" cleanup_rc=$rc"
    return 0
  fi
  read -r -a idv <<<"$(tr '\n' ' ' <<<"$ids")" || true
  [ "${#idv[@]}" -gt 0 ] || return 0
  rc=0
  timeout "$EXEC_TIMEOUT" docker rm -f "${idv[@]}" >/dev/null 2>"$ERRF" || rc=$?
  [ "$rc" -eq 0 ] || CLEANUP_NOTE=" cleanup_rc=$rc"
  return 0
}

# call_rc: the exit code a step wrote to $TMPD/rc (1 when the step never got to write it).
call_rc() {
  cat -- "$TMPD/rc" 2>/dev/null || echo 1
}

cmd_call() {
  local app="${1:-}" method="${2:-}" path="${3:-}" user="${4:-}" fixture="${5:-}" p inst port team aud known u listed=0
  local fxfile="" jwt="" irc=0 mrc=0 crc=0 excerpt="" cap size last code body_len ms start fxsize
  local -a args=()
  [ "$#" -eq 4 ] || [ "$#" -eq 5 ] || { err "usage: test-instance.sh call <app> <METHOD> <path> <user> [<fixture>]"; exit 2; }
  CALL_MODE=1
  call_app="$app"
  call_user="$user"
  # 1. every argument again (the helper validated them, this is the root-side check)
  p="$(base_name_problem "$app")"
  [ -z "$p" ] || call_arg_refuse "bad app"
  [[ "$method" =~ $METHOD_RE ]] || call_arg_refuse "bad method"
  [[ "$path" =~ $PATH_RE ]] || call_arg_refuse "bad path"
  case "$path" in *..* | *//* | /_[Jj][Oo][Bb][Ss]*) call_arg_refuse "bad path" ;; *) ;; esac
  [[ ! "$path" =~ $PATH_DOT_RE ]] || call_arg_refuse "bad path"
  [[ "$user" =~ $USER_RE ]] || call_arg_refuse "bad user"
  if [ "$#" -eq 5 ]; then
    [[ "$fixture" =~ $FIXTURE_RE ]] || call_arg_refuse "bad fixture"
    [ "$method" != "GET" ] || call_arg_refuse "bad body"
  fi
  inst="$app-test"
  TMPD="$(mktemp -d)"
  take_lock "$CALL_LOCK_WAIT" skip || call_refuse "busy" "busy"
  # 2. state
  read_state
  if [ "$S_STATUS" = "garbled" ]; then
    call_refuse "garbled state ($(printf '%s' "$S_REASON" | tr -c '[:print:]' ' ')); run: down --app $app" "garbled state"
  fi
  if [ "$S_STATUS" != "ok" ] || [ "$S_APP" != "$app" ] || [ "$S_PHASE" != "up" ]; then
    call_refuse "no live test instance for $app" "no live test instance"
  fi
  # 3. roster and fixture
  call_roster || call_refuse "bad roster" "bad roster"
  for u in "${ROSTER_USERS[@]+"${ROSTER_USERS[@]}"}"; do
    [ "$u" != "$user" ] || listed=1
  done
  if [ "$listed" -ne 1 ]; then
    known="$(printf '%s\n' "${ROSTER_USERS[@]+"${ROSTER_USERS[@]}"}" | LC_ALL=C sort -u | tr '\n' ' ')"
    known="${known% }"
    call_refuse "no such test user; known:${known:+ $known}" "no such test user"
  fi
  if [ -n "$fixture" ]; then
    fxfile="$CALLS_DIR/$fixture.json"
    fxsize=0
    if [ -d "$CALLS_DIR" ] && call_owner_ok "$CALLS_DIR" && [ -f "$fxfile" ] && call_owner_ok "$fxfile"; then
      fxsize="$(stat -c %s -- "$fxfile" 2>/dev/null || echo 0)"
    fi
    if [ "$fxsize" -lt 1 ] || [ "$fxsize" -gt "$FIXTURE_MAX" ]; then
      known="$(call_fixtures)"
      call_refuse "no such fixture; known:${known:+ $known}" "no such fixture"
    fi
  fi
  # 4. access files (pure reads, no docker)
  if ! { call_owner_ok "$ACCESS_DIR" && [ -d "$ACCESS_DIR" ]; }; then call_refuse "bad access state" "bad access state"; fi
  if [ -f "$ACCESS_DIR/port" ] && call_owner_ok "$ACCESS_DIR/port"; then
    port="$(head -c 16 -- "$ACCESS_DIR/port" 2>/dev/null || true)"
  else
    port=""
  fi
  if ! [[ "$port" =~ $PORT_RE ]] || [ "$((10#$port))" -gt 65535 ]; then call_refuse "bad port" "bad port"; fi
  team=""
  aud=""
  if [ -f "$ACCESS_DIR/team" ] && call_owner_ok "$ACCESS_DIR/team"; then team="$(head -c 256 -- "$ACCESS_DIR/team" 2>/dev/null || true)"; fi
  if [ -f "$ACCESS_DIR/aud" ] && call_owner_ok "$ACCESS_DIR/aud"; then aud="$(head -c 256 -- "$ACCESS_DIR/aud" 2>/dev/null || true)"; fi
  [[ "$team" =~ $TEAM_RE ]] || call_refuse "bad access state" "bad access state"
  [[ "$aud" =~ $AUD_RE ]] || call_refuse "bad access state" "bad access state"
  if ! { [ -f "$ACCESS_DIR/jwt-key.pem" ] && call_owner_ok "$ACCESS_DIR/jwt-key.pem"; }; then call_refuse "bad access state" "bad access state"; fi
  size="$(stat -c %s -- "$ACCESS_DIR/jwt-key.pem" 2>/dev/null || echo 0)"
  if [ "$size" -lt 1 ] || [ "$size" -gt "$KEY_MAX" ]; then call_refuse "bad access state" "bad access state"; fi
  # 5. the instance must be running before any token is minted
  jwt="$({ rc=0; timeout "$INSPECT_TIMEOUT" docker inspect --format '{{.State.Status}}' "app-$inst" 2>"$ERRF" || rc=$?; echo "$rc" >"$TMPD/rc"; } | head -c 64 || true)"
  irc="$(call_rc)"
  excerpt=""
  [ "$irc" -eq 0 ] || excerpt="$(call_excerpt || true)"
  if [ "$irc" -eq 124 ]; then call_refuse "inspect timed out" "inspect timed out" "$irc" "$excerpt"; fi
  if [ "$irc" -ne 0 ]; then call_refuse "no live test instance for $app" "no live test instance" "$irc" "$excerpt"; fi
  [ "$jwt" = "running" ] || call_refuse "no live test instance for $app" "no live test instance"
  # 6. mint (the token lives in a shell variable only, never in a file)
  jwt="$({ rc=0; timeout "$MINT_TIMEOUT" docker run --rm -i --pull never --network none --label platform.test-call=1 --read-only --cap-drop ALL \
    --security-opt no-new-privileges:true --user 65532:65532 --memory 32m --memory-swap 32m --pids-limit 16 "$S_ACCESS_IMAGE" mint \
    -team "$team" -aud "$aud" -email "$user@example.test" -ttl 120 <"$ACCESS_DIR/jwt-key.pem" 2>"$ERRF" || rc=$?; echo "$rc" >"$TMPD/rc"; } \
    | head -c 4097 || true)"
  mrc="$(call_rc)"
  excerpt=""
  [ "$mrc" -eq 0 ] || excerpt="$(call_excerpt || true)"
  if [ "$mrc" -eq 124 ]; then
    call_cleanup_leftovers
    call_refuse "mint timed out" "mint timed out" "$mrc" "$excerpt"
  fi
  if [ "$mrc" -ne 0 ] || [ "${#jwt}" -gt 4096 ] || ! [[ "$jwt" =~ $JWS_RE ]]; then
    call_refuse "mint failed" "mint failed" "$mrc" "$excerpt"
  fi
  # 7. the call: the token reaches curl on stdin only, through a process-substitution pipe (never a file, on any bash version)
  args=(docker run --rm -i --pull never --network "$NETWORK" --label platform.test-call=1 --read-only --cap-drop ALL
    --security-opt no-new-privileges:true --user 65532:65532 --memory 32m --memory-swap 32m --pids-limit 16)
  [ -z "$fixture" ] || args+=(-v "$fxfile:/body.json:ro")
  args+=("$CURL_IMAGE" -sS --proto "=http" --max-time 20 --max-filesize 65536 -o - -w '\nHTTP %{http_code}\n' -X "$method" -H @-)
  [ "$method" = "GET" ] || args+=(-H 'Content-Type: application/json')
  [ -z "$fixture" ] || args+=(--data-binary @/body.json)
  args+=(-- "http://$inst:$port$path")
  cap="$TMPD/capture"
  start="$EPOCHREALTIME"
  { rc=0; timeout "$CALLER_TIMEOUT" "${args[@]}" 2>"$ERRF" < <(printf '%s\n' "Cf-Access-Jwt-Assertion: $jwt") || rc=$?; echo "$rc" >"$TMPD/rc"; } \
    | head -c "$CALL_CAP" >"$cap" || true
  crc="$(call_rc)"
  jwt=""
  ms=$(((10#${EPOCHREALTIME//[.,]/} - 10#${start//[.,]/}) / 1000))
  CALL_METHOD="$method"
  CALL_FIXTURE="${fixture:-none}"
  CALL_MS="$ms"
  size="$(stat -c %s -- "$cap" 2>/dev/null || echo 0)"
  excerpt=""
  [ "$crc" -eq 0 ] || excerpt="$(call_excerpt || true)"
  if [ "$crc" -eq 124 ] || [ "$size" -ge "$CALL_CAP" ]; then call_cleanup_leftovers; fi
  # 8. output
  if [ "$size" -ge "$CALL_CAP" ]; then
    call_finish_fail "response too large" "$crc" "$excerpt"
  fi
  if [ "$crc" -ne 0 ]; then
    case "$crc" in
      28) call_finish_fail "timeout" "$crc" "$excerpt" ;;
      7) call_finish_fail "app not reachable" "$crc" "$excerpt" ;;
      6) call_finish_fail "no such app container" "$crc" "$excerpt" ;;
      63) call_finish_fail "response too large" "$crc" "$excerpt" ;;
      *) call_finish_fail "rc=$crc" "$crc" "$excerpt" ;;
    esac
  fi
  last=""
  [ "$size" -eq 0 ] || last="$(tail -n 1 -- "$cap")"
  if ! [[ "$last" =~ ^HTTP\ [0-9]{3}$ ]] || [ "$last" = "HTTP 000" ]; then
    call_finish_fail "no status line" "0" ""
  fi
  code="${last#HTTP }"
  body_len=$((size - ${#last} - 2))
  [ "$body_len" -ge 0 ] || body_len=0
  log "call app=$app method=$method user=$user fixture=${fixture:-none} status=$code bytes=$body_len rc=0 dur_ms=$ms$CLEANUP_NOTE"
  printf 'HTTP %s\n' "$code"
  head -c "$body_len" -- "$cap"
}

# call_finish_fail <phrase> <rc> <err excerpt>: logs the verb's one line (status=000 bytes=0), prints the fixed phrase, exit 1.
call_finish_fail() {
  local line
  line="call app=$call_app method=$CALL_METHOD user=$call_user fixture=$CALL_FIXTURE status=000 bytes=0 rc=$2 dur_ms=$CALL_MS"
  [ -z "$3" ] || line="$line err=$3"
  log "$line$CLEANUP_NOTE"
  printf 'call failed: %s\n' "$1" >&2
  exit 1
}

usage() {
  err "usage: test-instance.sh up <app> --image <id> --sink-image <id> --access-image <id> --ref <ref> | down [--app <app>] | status | job-run <app> <job> [--at <instant>] | put-call <app> <name> | call <app> <METHOD> <path> <user> [<fixture>] | reap"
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
    put-call) cmd_put_call "$@" ;;
    call) cmd_call "$@" ;;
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
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/host/test-instance.sh

# BEGIN-PAYLOAD platform/host/platform-test-reap.service
payload_platform_test_reap_service() {
  cat <<'PLATFORM_PAYLOAD_EOF'
[Unit]
Description=Platform test instance reaper (removes the test instance once it is over its time limit)
After=docker.service
Wants=docker.service

[Service]
Type=oneshot
User=root
ExecStart=/opt/platform/test-instance/test-instance.sh reap
# TimeoutStartSec must exceed the worst-case teardown budget of test-instance.sh: reap lock wait 120s + two container
# removals 2x30s + registry 30s + rm-db 300s + two image removals 2x30s + inspects, about 600-700s. A longer TI_* default
# must raise this too.
TimeoutStartSec=900
Nice=10
NoNewPrivileges=yes
PrivateTmp=yes
MemoryHigh=96M
MemoryMax=128M
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/host/platform-test-reap.service

# BEGIN-PAYLOAD platform/host/platform-test-reap.timer
payload_platform_test_reap_timer() {
  cat <<'PLATFORM_PAYLOAD_EOF'
[Unit]
Description=Platform test instance reaper timer (every 5 minutes)

[Timer]
OnBootSec=5min
OnUnitActiveSec=5min
AccuracySec=30s
Unit=platform-test-reap.service

[Install]
WantedBy=timers.target
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/host/platform-test-reap.timer

# ---- file helpers ----

# file_meta <path>: "<owner:group> <octal mode>" (names or ids as stat prints them with %U:%G).
file_meta() { priv stat -c '%U:%G %a' -- "$1"; }

# want_meta <mode>: the expected file_meta string for the configured owner.
want_meta() { printf '%s %s' "$OWNER" "$1"; }

# chk_path_kind <label> <path>: a symlink or a non-directory at a directory path fails closed.
chk_path_kind() {
  if priv test -L "$2"; then
    echo "$1 is a symlink: $2 (refusing to follow it)"
  elif priv test -e "$2" && ! priv test -d "$2"; then
    echo "$1 is not a directory: $2"
  fi
}

# chk_file_kind <path>: a symlink or a non-regular file at a file path fails closed.
chk_file_kind() {
  if priv test -L "$1"; then
    echo "file is a symlink: $1 (refusing to follow it)"
  elif priv test -e "$1" && ! priv test -f "$1"; then
    echo "file is not a regular file: $1"
  fi
}

# place_file <src> <dest> <mode>: copy, own as $OWNER, chmod, then atomic rename. Reports already/changed and sets PLACED=1
# when the destination changed (PLACED=0 otherwise).
place_file() {
  local src="$1" dest="$2" mode="$3"
  PLACED=0
  if priv test -f "$dest" && ! priv test -L "$dest" && priv cmp -s "$src" "$dest" && [ "$(file_meta "$dest")" = "$(want_meta "$mode")" ]; then
    info "already: $dest"
    return 0
  fi
  # install replaces a pre-planted $dest.new instead of following it, and sets owner and mode in one step.
  priv install -m "$mode" -o "${OWNER%%:*}" -g "${OWNER##*:}" -- "$src" "$dest.new"
  priv mv -f -T -- "$dest.new" "$dest"
  info "changed: $dest"
  CHANGED=1
  PLACED=1
}

# ensure_dir <dir> <mode>: create when absent, then correct owner and mode of the directory itself only.
ensure_dir() {
  local dir="$1" mode="$2" meta created=0 parent
  if ! priv test -d "$dir"; then
    parent="$(dirname "$dir")"
    priv test -d "$parent" || priv install -d -m 0755 -o "${OWNER%%:*}" -g "${OWNER##*:}" "$parent"
    priv install -d -m 0755 -o "${OWNER%%:*}" -g "${OWNER##*:}" "$dir"
    created=1
  fi
  meta="$(file_meta "$dir")" || meta="unreadable"
  if [ "$meta" = "$(want_meta "$mode")" ]; then
    if [ "$created" -eq 1 ]; then info "changed: $dir/"; CHANGED=1; else info "already: $dir/"; fi
    return 0
  fi
  priv chown "$OWNER" "$dir"
  priv chmod "$mode" "$dir"
  if [ "$created" -eq 1 ]; then info "changed: $dir/ (created as $OWNER $mode)"; else info "changed: $dir/ (was '$meta', now '$(want_meta "$mode")')"; fi
  CHANGED=1
}

# ---- checks: each chk_* prints one line per problem (never a file's content) and always returns 0 ----

chk_paths() {
  local p
  chk_path_kind "install directory" "$INSTALL_DIR"
  chk_path_kind "state directory" "$STATE_DIR"
  for p in "$SCRIPT_DEST" "$UNIT_DIR/$SERVICE_UNIT" "$UNIT_DIR/$TIMER_UNIT"; do
    chk_file_kind "$p"
  done
  chk_roster
}

# chk_roster: an existing roster must be a root-owned regular non-symlink file without group or world write; its content is
# never judged here (a bad roster makes every call refuse), and an absent one is fine (install creates it).
chk_roster() {
  local meta own mode
  chk_path_kind "config directory" "$CONF_DIR"
  if priv test -L "$ROSTER"; then
    echo "the test-user roster is a symlink: $ROSTER (refusing to follow it)"
    return 0
  fi
  priv test -e "$ROSTER" || return 0
  if ! priv test -f "$ROSTER"; then
    echo "the test-user roster is not a regular file: $ROSTER"
    return 0
  fi
  meta="$(file_meta "$ROSTER")" || meta="unreadable"
  own="${meta%%:*}"
  mode="${meta##* }"
  if [ "$own" != "${OWNER%%:*}" ]; then
    echo "the test-user roster is not owned by ${OWNER%%:*}: $ROSTER"
  elif ! [[ "$mode" =~ ^[0-7]{3,4}$ ]]; then
    echo "the test-user roster has an unreadable mode: $ROSTER"
  elif [ $((${mode: -2:1} & 2)) -ne 0 ] || [ $((${mode: -1} & 2)) -ne 0 ]; then
    echo "the test-user roster is group or world writable: $ROSTER"
  fi
}

chk_tools() {
  local t
  for t in docker flock timeout logger systemctl; do
    command -v "$t" >/dev/null 2>&1 || echo "required tool missing: $t"
  done
}

# ensure_roster: creates the roster with alice, bob and carol when absent; an existing one (already checked safe) is never
# rewritten.
ensure_roster() {
  if priv test -e "$ROSTER"; then
    info "already: $ROSTER"
    return 0
  fi
  printf 'alice\nbob\ncarol\n' >"$TMP/test-users"
  priv test -d "$CONF_DIR" || priv install -d -m 0755 -o "${OWNER%%:*}" -g "${OWNER##*:}" "$CONF_DIR"
  priv install -m 0644 -o "${OWNER%%:*}" -g "${OWNER##*:}" -- "$TMP/test-users" "$ROSTER.new"
  priv mv -f -T -- "$ROSTER.new" "$ROSTER"
  info "changed: $ROSTER"
  CHANGED=1
}

# ensure_curl_image: the pinned caller image is present, else pulled by digest under a timeout.
ensure_curl_image() {
  local rc=0
  if priv docker image inspect --format '{{.Id}}' "$CURL_IMAGE" >/dev/null 2>&1; then
    info "already: $CURL_IMAGE"
    return 0
  fi
  priv timeout "$PULL_TIMEOUT" docker pull "$CURL_IMAGE" >/dev/null || rc=$?
  [ "$rc" -eq 0 ] || die "cannot pull the caller image $CURL_IMAGE (rc $rc)"
  info "changed: $CURL_IMAGE"
  CHANGED=1
}

# ---- install ----

do_install() {
  local problems
  require_privilege
  problems="$(chk_paths; chk_tools)"
  if [ -n "$problems" ]; then
    err "install-test-instance: refusing to install, problems found (nothing was changed):"
    printf '%s\n' "$problems" | sed 's/^/  - /' >&2
    exit 1
  fi
  TMP="$(mktemp -d)"
  payload_test_instance_sh >"$TMP/test-instance.sh"
  payload_platform_test_reap_service >"$TMP/$SERVICE_UNIT"
  payload_platform_test_reap_timer >"$TMP/$TIMER_UNIT"

  ensure_dir "$INSTALL_DIR" 755
  ensure_dir "$STATE_DIR" 755
  place_file "$TMP/test-instance.sh" "$SCRIPT_DEST" 755
  ensure_dir "$UNIT_DIR" 755
  place_file "$TMP/$SERVICE_UNIT" "$UNIT_DIR/$SERVICE_UNIT" 644
  [ "$PLACED" -eq 0 ] || UNITS_CHANGED=1
  place_file "$TMP/$TIMER_UNIT" "$UNIT_DIR/$TIMER_UNIT" 644
  [ "$PLACED" -eq 0 ] || UNITS_CHANGED=1
  ensure_roster
  ensure_curl_image

  if [ "$UNITS_CHANGED" -eq 1 ]; then
    sc daemon-reload
    info "changed: systemd reloaded"
  fi
  if [ "$(sc is-enabled "$TIMER_UNIT" 2>/dev/null || true)" = "enabled" ] && [ "$(sc is-active "$TIMER_UNIT" 2>/dev/null || true)" = "active" ]; then
    if [ "$UNITS_CHANGED" -eq 1 ]; then
      # enable --now is a no-op on an active timer, so a changed OnUnitActiveSec would not apply until the next restart.
      sc restart "$TIMER_UNIT"
      info "changed: $TIMER_UNIT restarted (its unit changed)"
    else
      info "already: $TIMER_UNIT enabled and active"
    fi
  else
    sc enable --now "$TIMER_UNIT"
    info "changed: $TIMER_UNIT enabled and active"
    CHANGED=1
  fi
  if [ "$CHANGED" -eq 0 ]; then info "install-test-instance: already installed"; else info "install-test-instance: installed"; fi
}

# ---- status / verify ----

# chk_placed <label> <dest> <payload fn> <mode>
chk_placed() {
  local label="$1" dest="$2" fn="$3" mode="$4" meta
  if ! priv test -f "$dest" || priv test -L "$dest"; then fail "$label is missing: $dest"; return 0; fi
  "$fn" >"$TMP/cmp.payload"
  if ! priv cmp -s "$TMP/cmp.payload" "$dest"; then fail "$label differs from this installer's copy: $dest (run install)"; return 0; fi
  meta="$(file_meta "$dest")" || meta="unreadable"
  if [ "$meta" = "$(want_meta "$mode")" ]; then pass "$label is installed ($meta)"; else fail "$label has '$meta', want '$(want_meta "$mode")'"; fi
}

# chk_sudoers: test-instance.sh is a root script whose TI_* test overrides are gated only by an environment variable
# (TI_TESTING=1), and new-db.sh and the helper scripts read other env overrides. That is safe only while sudo scrubs the
# environment: the sudoers policy must keep env_reset and must never grant SETENV, !env_reset or an env_keep of those
# names. Verify reports the files that break this (never their content).
chk_sudoers() {
  local bad
  bad="$(priv grep -rlE '(^|[[:space:],:])SETENV([[:space:],:]|$)|!env_reset|env_keep[^#]*(TI_|NEW_DB_|INSTALL_)' "$ROOT/etc/sudoers" "$ROOT/etc/sudoers.d" 2>/dev/null || true)"
  if [ -n "$bad" ]; then
    while IFS= read -r line; do fail "sudoers weakens env_reset (SETENV, !env_reset or env_keep of TI_/NEW_DB_/INSTALL_): $line"; done <<<"$bad"
  else
    pass "sudoers keeps env_reset (no SETENV, !env_reset or env_keep of the test overrides)"
  fi
}

do_report() {
  local mode="$1" problems line meta
  require_privilege
  TMP="$(mktemp -d)"
  problems="$(chk_paths; chk_tools)"
  if [ -n "$problems" ]; then
    while IFS= read -r line; do fail "$line"; done <<<"$problems"
  fi
  chk_placed "test-instance.sh" "$SCRIPT_DEST" payload_test_instance_sh 755
  chk_placed "reaper service unit" "$UNIT_DIR/$SERVICE_UNIT" payload_platform_test_reap_service 644
  chk_placed "reaper timer unit" "$UNIT_DIR/$TIMER_UNIT" payload_platform_test_reap_timer 644
  if priv test -d "$STATE_DIR"; then
    meta="$(file_meta "$STATE_DIR")" || meta="unreadable"
    if [ "$meta" = "$(want_meta 755)" ]; then pass "state directory is $meta"; else fail "state directory has '$meta', want '$(want_meta 755)'"; fi
  else
    fail "state directory is missing: $STATE_DIR"
  fi
  if [ "$(sc is-enabled "$TIMER_UNIT" 2>/dev/null || true)" = "enabled" ]; then pass "$TIMER_UNIT is enabled"; else fail "$TIMER_UNIT is not enabled"; fi
  if [ "$(sc is-active "$TIMER_UNIT" 2>/dev/null || true)" = "active" ]; then pass "$TIMER_UNIT is active"; else fail "$TIMER_UNIT is not active"; fi
  if priv test -f "$ROSTER" && ! priv test -L "$ROSTER"; then pass "the test-user roster exists"; else fail "the test-user roster is missing: $ROSTER (run install)"; fi
  if priv docker image inspect --format '{{.Id}}' "$CURL_IMAGE" >/dev/null 2>&1; then pass "the caller image is present"; else fail "the caller image is missing: $CURL_IMAGE (run install)"; fi
  chk_sudoers
  if priv test -f "$STATE_DIR/state"; then warn "a test instance is recorded: run \`make host-test HOST=<alias> ARGS=status\`"; fi
  if [ "$mode" = "verify" ] && [ "$FAILURES" -gt 0 ]; then
    err "install-test-instance: $FAILURES check(s) failed"
    exit 1
  fi
  if [ "$FAILURES" -gt 0 ]; then printf 'install-test-instance: %s check(s) failed\n' "$FAILURES"; else printf 'install-test-instance: all checks passed\n'; fi
}

# ---- main ----

main() {
  local cmd="install" host=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      install | status | verify) cmd="$1"; shift ;;
      --host) { [ "$#" -ge 2 ] && [ -n "$2" ]; } || die "missing value for --host" 2; host="$2"; shift 2 ;;
      -h | --help) awk 'NR == 1 { next } /^#/ { print; next } { exit }' "${BASH_SOURCE[0]}"; exit 0 ;;
      *) die "unknown argument: $1" 2 ;;
    esac
  done
  case "$host" in -*) die "refusing option-looking --host: $host" 2 ;; esac

  if [ -n "$host" ]; then
    exec ssh -o BatchMode=yes -- "$host" "bash -s -- $cmd" < "${BASH_SOURCE[0]}"
  fi

  case "$cmd" in
    install) do_install ;;
    status | verify) do_report "$cmd" ;;
  esac
}

# The tests source this file for its functions (INSTALL_TEST_INSTANCE_SOURCE_ONLY=1).
# shellcheck disable=SC2317 # the exit is the fallback when the file is executed, not sourced
if [ -n "${INSTALL_TEST_INSTANCE_SOURCE_ONLY:-}" ]; then return 0 2>/dev/null || exit 0; fi
main "$@"
exit 0
