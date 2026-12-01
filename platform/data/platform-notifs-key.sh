#!/bin/bash -p
# platform-notifs-key.sh: store the platform's own 4irl-notifs key set (identity apps_platform, shared by the status
# alerter, the jobs runner and the nightly backup) in the platform key directory. Installed by install-data.sh to
# /opt/platform/data/platform-notifs-key.sh (root:root 0755) and run by the `platform platform-notifs-key` dispatcher
# verb as the deploy user. Mirrors notifs-key.sh but has no app argument and no registry check.
#
# Usage: platform-notifs-key.sh      (no arguments; stdin: 4 lines - key, access client id, access client secret, base URL)
# Exit: 0 written | 1 refused or failed | 2 usage error. A refusal writes nothing and leaves an existing key set untouched.
# A failure during the final rename phase names the failing file and may leave new credentials beside the old key (the key
# is renamed last); the next successful run converges.
#
# Files, in the key directory (/var/lib/platform/notifs, deploy:64324 2750, made by install-data.sh; mode 0640 via umask
# 027, group inherited from the setgid directory, so no chgrp or chmod runs): notifs-key, notifs-access-client-id,
# notifs-access-client-secret, notifs-base-url. Every file is written to a temp file in the same directory first and then
# renamed; the key is renamed last, so a reader that sees a new key always finds the matching credentials in place.
# This helper never touches /var/lib/platform/secrets/<app>/.
#
# Refuses (non-zero, nothing written): any argument, a key not matching ^dak_[A-Za-z0-9_-]{43}$, a base URL that is not
# https://, an empty or whitespace-bearing client id or secret, a missing or symlinked key directory, a stdin that is not
# exactly 4 lines or does not arrive within the timeout.
#
# Output: only sha256(key) on stdout. The key and the client credentials never appear in an argv, a log line or an error.
#
# Logging: a timestamped line per phase start and end (rc and duration) on stderr and through `logger -t platform`.
#
# Env overrides (tests only; the dispatcher runs this script with a scrubbed environment):
# PLATFORM_NOTIFS_DIR (default /var/lib/platform/notifs), PLATFORM_NOTIFS_LOCK_DIR (default /var/lib/platform/locks),
# PLATFORM_NOTIFS_LOCK_WAIT (seconds, default 30), PLATFORM_NOTIFS_STDIN_TIMEOUT (seconds per stdin line, default 10).
set -euo pipefail

export LC_ALL=C

readonly KEY_RE='^dak_[A-Za-z0-9_-]{43}$'
readonly CRED_RE='^[^[:space:]]{1,512}$'
readonly URL_RE='^https://[^[:space:]]{1,500}$'
KEY_DIR="${PLATFORM_NOTIFS_DIR:-/var/lib/platform/notifs}"
LOCK_DIR="${PLATFORM_NOTIFS_LOCK_DIR:-/var/lib/platform/locks}"
LOCK_WAIT="${PLATFORM_NOTIFS_LOCK_WAIT:-30}"
STDIN_TIMEOUT="${PLATFORM_NOTIFS_STDIN_TIMEOUT:-10}"

LOCKFD=""
START=$SECONDS
TMPFILES=()

err() { printf '%s\n' "$1" >&2; }

log() {
  printf '%s platform-notifs-key %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2
  logger -t platform -- "platform-notifs-key $*" 2>/dev/null || true
}

# die <message>: a refusal; nothing was written (or, after the rename phase started, the failed step is named).
die() {
  err "platform-notifs-key: $1"
  log "refused: $1 dur=$((SECONDS - START))s"
  exit 1
}

# shellcheck disable=SC2329,SC2317 # invoked through the EXIT trap
cleanup() {
  local f
  for f in "${TMPFILES[@]}"; do rm -f -- "$f"; done
  return 0
}
trap cleanup EXIT

# read_input: the 4 stdin lines into KEY, CID, CSEC, BASE. Each read is bounded by STDIN_TIMEOUT; a fifth line refuses.
read_input() {
  local extra
  log "phase=stdin start timeout=${STDIN_TIMEOUT}s"
  IFS= read -r -t "$STDIN_TIMEOUT" KEY || die "stdin did not deliver the key line (missing or timed out)"
  IFS= read -r -t "$STDIN_TIMEOUT" CID || die "stdin did not deliver the access client id line"
  IFS= read -r -t "$STDIN_TIMEOUT" CSEC || die "stdin did not deliver the access client secret line"
  IFS= read -r -t "$STDIN_TIMEOUT" BASE || die "stdin did not deliver the base URL line"
  extra=""
  if IFS= read -r -t 1 extra; then
    die "stdin carries more than 4 lines"
  elif [ -n "$extra" ]; then
    die "stdin carries more than 4 lines (unterminated fifth line)"
  fi
  log "phase=stdin end rc=0"
}

validate_input() {
  [[ "$KEY" =~ $KEY_RE ]] || die "the key is not a dak_ key (want $KEY_RE)"
  [[ "$CID" =~ $CRED_RE ]] || die "the access client id is empty or malformed"
  [[ "$CSEC" =~ $CRED_RE ]] || die "the access client secret is empty or malformed"
  [[ "$BASE" =~ $URL_RE ]] || die "the base URL must start with https://"
}

take_lock() {
  local lock old
  [ -d "$LOCK_DIR" ] && [ ! -L "$LOCK_DIR" ] || die "the lock directory $LOCK_DIR is missing or not a directory: run \`make host-data HOST=<alias> ARGS=install\`"
  lock="$LOCK_DIR/platform-notifs.lock"
  [ ! -L "$lock" ] || die "the lock path $lock is a symlink"
  old="$(umask)"
  umask 077
  { exec {LOCKFD}>>"$lock"; } 2>/dev/null || { umask "$old"; die "cannot open the lock file $lock"; }
  umask "$old"
  log "phase=lock start wait=${LOCK_WAIT}s"
  if ! flock -w "$LOCK_WAIT" "$LOCKFD"; then
    die "another platform-notifs-key run holds the lock after ${LOCK_WAIT}s"
  fi
  log "phase=lock end rc=0"
}

# stage <name> <value>: a temp file in the key directory (umask 027 gives 0640), named by name and pid.
stage() {
  local name="$1" value="$2" tmp
  tmp="$KEY_DIR/.tmp.$name.$$"
  TMPFILES+=("$tmp")
  (
    umask 027
    set -C
    printf '%s' "$value" >"$tmp"
  ) || die "cannot write a temp file in $KEY_DIR"
}

# place <name>: atomic rename of the staged temp file over the secret.
place() {
  mv -f -- "$KEY_DIR/.tmp.$1.$$" "$KEY_DIR/$1" || die "cannot move $1 into place in $KEY_DIR (rename phase failed; new credentials may sit beside the old key, rerun to converge)"
}

write_files() {
  local n
  log "phase=write start"
  [ -d "$KEY_DIR" ] && [ ! -L "$KEY_DIR" ] || die "the key directory $KEY_DIR is missing or a symlink: run \`make host-data HOST=<alias> ARGS=install\`"
  for n in notifs-key notifs-access-client-id notifs-access-client-secret notifs-base-url; do
    [ ! -L "$KEY_DIR/$n" ] || die "secret path $KEY_DIR/$n is a symlink"
    [ ! -e "$KEY_DIR/$n" ] || [ -f "$KEY_DIR/$n" ] || die "secret path $KEY_DIR/$n is not a regular file"
  done
  stage notifs-key "$KEY"
  stage notifs-access-client-id "$CID"
  stage notifs-access-client-secret "$CSEC"
  stage notifs-base-url "$BASE"
  # The key last: a reader that sees the new key finds the matching credentials already in place.
  place notifs-access-client-id
  place notifs-access-client-secret
  place notifs-base-url
  place notifs-key
  log "phase=write end rc=0"
}

main() {
  [ "$#" -eq 0 ] || { err "usage: platform-notifs-key.sh (no arguments)"; exit 2; }
  [[ "$LOCK_WAIT" =~ ^[0-9]+$ ]] || { err "platform-notifs-key: PLATFORM_NOTIFS_LOCK_WAIT must be a whole number of seconds"; exit 2; }
  [[ "$STDIN_TIMEOUT" =~ ^[1-9][0-9]*$ ]] || { err "platform-notifs-key: PLATFORM_NOTIFS_STDIN_TIMEOUT must be a positive whole number of seconds"; exit 2; }
  log "start"
  read_input
  validate_input
  take_lock
  write_files
  log "end rc=0 dur=$((SECONDS - START))s"
  printf '%s\n' "$(printf '%s' "$KEY" | sha256sum | cut -d' ' -f1)"
}

main "$@"
