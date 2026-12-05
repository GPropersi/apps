#!/usr/bin/env bash
# access-user.sh: run the `access-user` tool (platform/access) as root on an app host, on your own terminal. It builds
# the static binary locally with docker for the host's processor type, streams it to the host, runs it under
# `sudo -n` with your TTY (so the tool's confirmation prompt reaches you), and always removes it from the host.
#
# Run it from the dev box (`make host-access-user HOST=<alias> ARGS="ls"`). It is not a CI step.
#
# ARGS (exported environment variable) holds the tool's arguments, e.g. `ls`, `add user@example.test`, `--check`.
# It must be non-empty and every word must match ^[A-Za-z0-9@._+-]+$; anything else is refused with exit 2 before any
# ssh or docker call, because the words are re-parsed by the remote shell.
#
# What it does (each call is wrapped in a timestamped phase line with its rc and duration):
#   a. asks the host for `uname -m` (aarch64 -> arm64, x86_64 -> amd64; anything else is refused before building);
#   b. docker build --target cli-export for that architecture into a local temp dir (removed on every exit path);
#   c. streams the binary to its own per-run dir under /var/lib/platform/access-user-bin (root-only 0700; /run is
#      typically noexec); the run id is the local temp dir's random name, so concurrent runs never share a path;
#   d. runs it with `timeout --foreground 900 ssh -t ... sudo -n` after the host verifies the binary's sha256 (computed
#      locally; a mismatch exits 126 without running it), passing the local login as `--operator=<login>`; the exit
#      code of the tool becomes this script's;
#   e. removes the per-run dir (the run command does it, and an EXIT trap repeats it best effort).
#
# Usage: access-user.sh --host ALIAS      (arguments come from the ARGS environment variable)
#
# Exit: the tool's own code when it ran (0 success or no-op, 1 --check found a problem, 2 usage, 3 refused or stale,
#       4 error or busy with the group unchanged, 5 write state unknown or not audited) | 2 usage error, refused ARGS,
#       or unsupported architecture | 1 the local build or the stream failed.
#   Delivery failures are NOT the tool's result: 124 (timeout), 126/127 (sudo or the shell could not run the binary)
#   and 255 (ssh failure). 129/130/143 mean the tool was killed by a signal at the prompt, before any write. An rc 1
#   from --check always comes with printed FAIL lines; rc 1 with none means a delivery problem. A TERM or HUP sent to
#   this script alone is acted on when the current ssh or docker child returns (bash defers traps); a Ctrl-C at the
#   terminal reaches the child at once.
set -uo pipefail

export LC_ALL=C

readonly ARGS_RE='^[A-Za-z0-9@._+-]+$'
readonly UNAME_TIMEOUT=30
readonly BUILD_TIMEOUT=600
readonly STREAM_TIMEOUT=120
readonly RUN_TIMEOUT=900
readonly CLEAN_TIMEOUT=30
readonly REMOTE_PARENT=/var/lib/platform/access-user-bin
readonly RUN_ID_RE='^[A-Za-z0-9.]+$'
readonly OPERATOR_RE='^[A-Za-z0-9._-]{1,32}$'
# Remote commands: each is ONE ssh argv string, parsed once by the remote shell. No single quote may appear inside the
# outer sh -c '...' pair. The $ in them expand on the host, not here. The per-run dir RD (REMOTE_PARENT/<run id>) and the
# binary's sha256 are filled in by build_remote once the build is done; REMOTE_CLEAN is set (and armed) before the stream.
REMOTE_STREAM=""
REMOTE_RUN_HEAD=""
REMOTE_CLEAN=""

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST=""
TMPD=""
REMOTE_ARMED=0

err() { printf 'access-user: %s\n' "$1" >&2; }
log() { printf '%s access-user: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >&2; }

# phase <name> <cmd...>: one external call with a timestamped start, its rc and duration. stdin and stdout are the
# caller's; stderr passes through.
phase() {
  local name="$1" start rc=0
  shift
  start=$SECONDS
  log "$name: start"
  "$@" || rc=$?
  log "$name: end rc=$rc $((SECONDS - start))s"
  return "$rc"
}

# ssh_plain <timeout> <remote command string>: no TTY, BatchMode.
# shellcheck disable=SC2329 # reached through phase
ssh_plain() { local t="$1"; shift; timeout "$t" ssh -o BatchMode=yes -o ConnectTimeout=15 -- "$HOST" "$@"; }

# build_remote <run id> <sha256>: set the three remote command strings for this run's own dir under the root-only parent.
# The stream creates the dir with mkdir (never -p), so a name collision fails instead of sharing it; the run verifies the
# sha256 on the host before executing (exit 126 on a mismatch) and removes the dir. The empty root-only parent stays, so
# concurrent runs never race on creating or removing it.
# shellcheck disable=SC2016
build_remote() {
  local rd="$REMOTE_PARENT/$1"
  REMOTE_STREAM="sudo -n sh -c 'umask 077 && mkdir -p $REMOTE_PARENT && chmod 0700 $REMOTE_PARENT && mkdir $rd && cat > $rd/access-user && chmod 0700 $rd/access-user'"
  REMOTE_RUN_HEAD="sudo -n sh -c 'd=$rd; echo \"$2  \$d/access-user\" | sha256sum -c --status - || { echo \"access-user: sha256 mismatch on the host, not running the binary\" >&2; rm -rf \"\$d\"; exit 126; }; \"\$d/access-user\" \"\$@\"; rc=\$?; rm -rf \"\$d\"; exit \$rc' access-user"
  REMOTE_CLEAN="sudo -n sh -c 'rm -rf $rd'"
}

# shellcheck disable=SC2329 # runs from the EXIT trap
cleanup() {
  trap '' HUP INT TERM # a second signal must not abort the removal
  if [ "$REMOTE_ARMED" -eq 1 ]; then
    REMOTE_ARMED=0
    phase "remove remote binary" ssh_plain "$CLEAN_TIMEOUT" "$REMOTE_CLEAN" </dev/null \
      || err "could not confirm the remote binary was removed from $HOST; check $REMOTE_PARENT"
  fi
  if [ -n "$TMPD" ]; then rm -rf -- "$TMPD"; TMPD=""; fi
}

main() {
  local arch goarch word operator run_id sha rc=0
  local -a words
  while [ $# -gt 0 ]; do
    case "$1" in
      --host) [ $# -ge 2 ] && [ -n "$2" ] || { err "missing value for --host"; return 2; }; HOST="$2"; shift 2 ;;
      -h | --help) sed -n '2,/^set -/{/^set -/!p;}' "${BASH_SOURCE[0]}"; return 0 ;;
      *) err "unknown argument: $1"; return 2 ;;
    esac
  done
  [ -n "$HOST" ] || { err "usage: access-user.sh --host ALIAS (arguments in the ARGS environment variable)"; return 2; }
  case "$HOST" in -*) err "refusing option-looking --host: $HOST"; return 2 ;; esac

  set -f
  # shellcheck disable=SC2206 # intentional split of ARGS with globbing off
  words=(${ARGS:-})
  set +f
  [ "${#words[@]}" -gt 0 ] || { err "refusing: ARGS word not allowed"; return 2; }
  for word in "${words[@]}"; do
    [[ "$word" =~ $ARGS_RE ]] || { err "refusing: ARGS word not allowed"; return 2; }
  done
  # The operator's local login rides along as one validated extra word, so the audit log names who ran the change even
  # when the host's sudo does not set SUDO_USER. ARGS words cannot contain "=", so they cannot forge this word.
  operator="$(id -un)" || { err "could not read the local login"; return 2; }
  [[ "$operator" =~ $OPERATOR_RE ]] || { err "refusing: local login '$operator' is not usable as an audit name"; return 2; }
  words+=("--operator=$operator")

  arch="$(phase "ask $HOST for its architecture" ssh_plain "$UNAME_TIMEOUT" "uname -m" </dev/null)" \
    || { err "could not run uname -m on $HOST (ssh failed); nothing was changed"; return 255; }
  case "$arch" in
    aarch64) goarch=arm64 ;;
    x86_64) goarch=amd64 ;;
    *) err "refusing: unsupported architecture '$arch' on $HOST"; return 2 ;;
  esac

  trap cleanup EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  TMPD="$(mktemp -d)" || { err "could not create a temp dir"; return 1; }

  phase "build access-user for $goarch" timeout "$BUILD_TIMEOUT" docker build --target cli-export \
    --build-arg "GOARCH=$goarch" --output "type=local,dest=$TMPD" "$here/../access" \
    || { err "the docker build failed; nothing was sent to $HOST"; return 1; }
  [ -s "$TMPD/access-user" ] || { err "the build produced no access-user binary; nothing was sent to $HOST"; return 1; }

  run_id="$(basename "$TMPD")"
  [[ "$run_id" =~ $RUN_ID_RE ]] || { err "the temp dir name '$run_id' is not usable as a run id"; return 1; }
  sha="$(sha256sum -- "$TMPD/access-user" | cut -d ' ' -f 1)"
  [[ "$sha" =~ ^[0-9a-f]{64}$ ]] || { err "could not compute the binary's sha256; nothing was sent to $HOST"; return 1; }
  build_remote "$run_id" "$sha"

  REMOTE_ARMED=1
  phase "stream binary to $HOST" ssh_plain "$STREAM_TIMEOUT" "$REMOTE_STREAM" <"$TMPD/access-user" \
    || { err "could not stream the binary to $HOST (rc $?); the remote copy is removed on exit"; return 1; }

  phase "run access-user on $HOST" timeout --foreground "$RUN_TIMEOUT" ssh -t -o ConnectTimeout=15 -- "$HOST" "$REMOTE_RUN_HEAD ${words[*]}" || rc=$?
  return "$rc"
}

main "$@"
rc=$?
exit "$rc"
