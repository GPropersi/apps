#!/usr/bin/env bash
# Mocked tests for platform-notifs-key.sh (no docker, no network). The key directory and lock directory are real temp
# directories, the lock is the real flock, and a stand-in secrets root holds a sentinel file that must stay byte-identical.
# Every key and credential below is a fake fixture string.
# SC2016: stub bodies are single-quoted on purpose. SC2034: rc is read by expect_rc from lib.sh.
# shellcheck disable=SC1091,SC2154,SC2016,SC2034
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
script="$here/platform-notifs-key.sh"
REAL_CHMOD="$(command -v chmod)"
REAL_MV="$(command -v mv)"
export REAL_MV

t_init
KDIR="$T_TMP/notifs"
LOCKS="$T_TMP/locks"
SECRETS="$T_TMP/secrets"
LOGGER_LOG="$T_TMP/logger.log"
export LOGGER_LOG

KEY1='dak_ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ'
KEY2='dak_QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ'
CID1='fake-client-id'
CSEC1='fake-client-secret-0123456789abcdef'
BASE1='https://example.test'

if command -v flock >/dev/null 2>&1; then _pass; else _fail "flock is available for the lock test"; fi

{
  printf '#!/usr/bin/env bash\n'
  printf 'printf "%%s\\n" "$*" >> "$LOGGER_LOG"\n'
  printf 'exit 0\n'
} > "$STUB_BIN/logger"
"$REAL_CHMOD" +x "$STUB_BIN/logger"

fresh() {
  rm -rf "$KDIR" "$LOCKS" "$SECRETS"
  mkdir -p "$KDIR" "$LOCKS" "$SECRETS/someapp"
  "$REAL_CHMOD" 2750 "$KDIR"
  "$REAL_CHMOD" 1777 "$LOCKS"
  printf 'sentinel-secret' > "$SECRETS/someapp/notifs-key"
  : > "$LOGGER_LOG"
  export PLATFORM_NOTIFS_DIR="$KDIR"
  export PLATFORM_NOTIFS_LOCK_DIR="$LOCKS"
  export PLATFORM_NOTIFS_LOCK_WAIT=5
  export PLATFORM_NOTIFS_STDIN_TIMEOUT=5
}

# pk <key> <cid> <csec> <base>: run with those four lines on stdin.
pk() {
  rc=0
  out="$(printf '%s\n' "$@" | bash "$script" 2>&1)" || rc=$?
}
kf() { cat "$KDIR/$1" 2>/dev/null; }
snap() { find "$KDIR" -type f -exec sh -c 'for f; do printf "%s\n" "$f"; cat "$f"; done' sh {} + | sort; }
count_named() { find "$1" -maxdepth 1 -name "$2" | wc -l; }

# ---- happy path ----
fresh
pk "$KEY1" "$CID1" "$CSEC1" "$BASE1"
expect_rc "a valid write exits 0" 0
expect_eq "stdout carries only the sha256 of the key" "$(printf '%s' "$out" | grep -v '^[0-9T:Z-]* platform-notifs-key ' | tail -n 1)" "$(printf '%s' "$KEY1" | sha256sum | cut -d' ' -f1)"
out_stdout="$(printf '%s\n' "$KEY1" "$CID1" "$CSEC1" "$BASE1" | bash "$script" 2>/dev/null)"
expect_eq "stdout alone is exactly the hash" "$out_stdout" "$(printf '%s' "$KEY1" | sha256sum | cut -d' ' -f1)"
expect_out_lacks "the output has no key" "$KEY1"
expect_out_lacks "the output has no client secret" "$CSEC1"
expect_eq "notifs-key content" "$(kf notifs-key)" "$KEY1"
expect_eq "notifs-access-client-id content" "$(kf notifs-access-client-id)" "$CID1"
expect_eq "notifs-access-client-secret content" "$(kf notifs-access-client-secret)" "$CSEC1"
expect_eq "notifs-base-url content" "$(kf notifs-base-url)" "$BASE1"
for f in notifs-key notifs-access-client-id notifs-access-client-secret notifs-base-url; do
  expect_eq "$f mode is 640" "$(/usr/bin/stat -c '%a' "$KDIR/$f")" "640"
done
expect_eq "exactly four files, no temp file left" "$(find "$KDIR" -mindepth 1 | wc -l | tr -d ' ')" "4"
expect_eq "the lock file is in the lock dir" "$(count_named "$LOCKS" 'platform-notifs.lock')" "1"
if grep -qF -e "$KEY1" -e "$CSEC1" -e "$CID1" "$LOGGER_LOG"; then _fail "the log carries no key or credential"; else _pass; fi
if grep -q 'phase=write end rc=0' "$LOGGER_LOG" && grep -q 'end rc=0 dur=' "$LOGGER_LOG"; then _pass; else _fail "the log has phase and end lines with rc and duration" "$(cat "$LOGGER_LOG")"; fi
expect_eq "the sentinel in the stand-in secrets root is untouched" "$(cat "$SECRETS/someapp/notifs-key")" "sentinel-secret"
expect_eq "the stand-in secrets root gained no file" "$(find "$SECRETS" -type f | wc -l | tr -d ' ')" "1"

# rotation replaces the set
pk "$KEY2" "$CID1" "$CSEC1" "$BASE1"
expect_rc "rotation exits 0" 0
expect_eq "the key rotated" "$(kf notifs-key)" "$KEY2"

# ---- the rename phase: key last; a failed rename leaves the old key ----
{
  printf '#!/usr/bin/env bash\n'
  printf 'printf "%%s\\n" "$(basename "${@: -1}")" >> "$MV_LOG"\n'
  printf 'exec "$REAL_MV" "$@"\n'
} > "$STUB_BIN/mv"
"$REAL_CHMOD" +x "$STUB_BIN/mv"
MV_LOG="$T_TMP/mv-calls"
export MV_LOG
fresh
: > "$MV_LOG"
pk "$KEY1" "$CID1" "$CSEC1" "$BASE1"
expect_rc "an ordered run exits 0" 0
expect_eq "notifs-key is renamed last" "$(tail -n 1 "$MV_LOG")" "notifs-key"
expect_eq "all four files were renamed" "$(wc -l < "$MV_LOG" | tr -d ' ')" "4"

{
  printf '#!/usr/bin/env bash\n'
  printf 'case "${@: -1}" in */notifs-base-url) exit 1 ;; esac\n'
  printf 'exec "$REAL_MV" "$@"\n'
} > "$STUB_BIN/mv"
fresh
printf '%s' "$KEY1" > "$KDIR/notifs-key"
pk "$KEY2" "$CID1" "$CSEC1" "$BASE1"
expect_rc "a failed rename exits 1" 1
expect_out_has "the failed rename names the file" "notifs-base-url"
expect_eq "the old key is still in place (key renamed last)" "$(kf notifs-key)" "$KEY1"
expect_eq "no key file without its siblings is left as a new key" "$(count_named "$KDIR" '.tmp*')" "0"
rm -f "$STUB_BIN/mv"

# ---- refusals leave an existing key set byte-identical ----
fresh
pk "$KEY2" "$CID1" "$CSEC1" "$BASE1"
before="$(snap)"
refuse() { # <label> <key> <cid> <csec> <base>
  local label="$1"
  shift
  pk "$@"
  expect_rc "$label: refused" 1
  expect_eq "$label: existing files untouched" "$(snap)" "$before"
}
refuse "key without dak_ prefix" 'abc_ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ' "$CID1" "$CSEC1" "$BASE1"
refuse "key too short" 'dak_short' "$CID1" "$CSEC1" "$BASE1"
refuse "key too long" "${KEY1}X" "$CID1" "$CSEC1" "$BASE1"
refuse "key with a bad character" 'dak_ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZAA!' "$CID1" "$CSEC1" "$BASE1"
refuse "empty key" '' "$CID1" "$CSEC1" "$BASE1"
refuse "http base url" "$KEY1" "$CID1" "$CSEC1" 'http://example.test'
refuse "empty client id" "$KEY1" '' "$CSEC1" "$BASE1"
refuse "empty client secret" "$KEY1" "$CID1" '' "$BASE1"
refuse "client id with a space" "$KEY1" 'a b' "$CSEC1" "$BASE1"
expect_out_lacks "a refusal never prints the key" "$KEY1"

rc=0
out="$(printf '%s\n%s\n%s\n' "$KEY1" "$CID1" "$CSEC1" | PLATFORM_NOTIFS_STDIN_TIMEOUT=1 bash "$script" 2>&1)" || rc=$?
expect_rc "three stdin lines refused" 1
expect_eq "three stdin lines: untouched" "$(snap)" "$before"
rc=0
out="$(printf '%s\n%s\n%s\n%s\nextra\n' "$KEY1" "$CID1" "$CSEC1" "$BASE1" | bash "$script" 2>&1)" || rc=$?
expect_rc "five stdin lines refused" 1
expect_eq "five stdin lines: untouched" "$(snap)" "$before"
rc=0
out="$(printf '%s\n%s\n%s\n%s\nextra' "$KEY1" "$CID1" "$CSEC1" "$BASE1" | bash "$script" 2>&1)" || rc=$?
expect_rc "an unterminated fifth line refused" 1
expect_eq "unterminated fifth line: untouched" "$(snap)" "$before"
rc=0
out="$({ printf '%s\n' "$KEY2"; sleep 4; } | PLATFORM_NOTIFS_STDIN_TIMEOUT=1 bash "$script" 2>&1)" || rc=$?
expect_rc "a stalled stdin times out and fails" 1
expect_out_has "the timeout names the step" "client id"
expect_eq "a stalled stdin: untouched" "$(snap)" "$before"

# any argument is a usage error
rc=0
out="$(printf '%s\n' "$KEY1" "$CID1" "$CSEC1" "$BASE1" | bash "$script" someapp 2>&1)" || rc=$?
expect_rc "an argument is a usage error" 2
expect_eq "an argument: untouched" "$(snap)" "$before"

# ---- directory problems ----
fresh
rm -rf "$KDIR"
pk "$KEY1" "$CID1" "$CSEC1" "$BASE1"
expect_rc "an absent key directory is refused" 1
if [ -e "$KDIR" ]; then _fail "an absent key directory is not created"; else _pass; fi

fresh
rm -rf "$KDIR"
mkdir -p "$T_TMP/elsewhere"
ln -s "$T_TMP/elsewhere" "$KDIR"
pk "$KEY1" "$CID1" "$CSEC1" "$BASE1"
expect_rc "a symlinked key directory is refused" 1
expect_eq "nothing written through the symlink" "$(find "$T_TMP/elsewhere" -mindepth 1 | wc -l | tr -d ' ')" "0"

fresh
echo precious > "$T_TMP/precious"
ln -s "$T_TMP/precious" "$KDIR/notifs-key"
pk "$KEY1" "$CID1" "$CSEC1" "$BASE1"
expect_rc "a symlinked notifs-key is refused" 1
expect_eq "the symlink target is untouched" "$(cat "$T_TMP/precious")" "precious"

# ---- the lock is taken ----
fresh
exec 8>>"$LOCKS/platform-notifs.lock"
flock -n 8
rc=0
out="$(printf '%s\n' "$KEY1" "$CID1" "$CSEC1" "$BASE1" | PLATFORM_NOTIFS_LOCK_WAIT=1 bash "$script" 2>&1)" || rc=$?
expect_rc "a held lock makes it refuse after the wait" 1
expect_out_has "the lock refusal says so" "holds the lock"
expect_eq "locked: nothing written" "$(count_named "$KDIR" 'notifs-*')" "0"
exec 8>&-
pk "$KEY1" "$CID1" "$CSEC1" "$BASE1"
expect_rc "after the lock is released it succeeds" 0

# concurrent runs serialise: both succeed and the final set is one coherent set
fresh
(printf '%s\n' "$KEY1" "$CID1" "$CSEC1" "$BASE1" | bash "$script" >/dev/null 2>&1; echo $? > "$T_TMP/rc1") &
(printf '%s\n' "$KEY2" "$CID1" "$CSEC1" "$BASE1" | bash "$script" >/dev/null 2>&1; echo $? > "$T_TMP/rc2") &
wait
expect_eq "concurrent run 1 exits 0" "$(cat "$T_TMP/rc1")" "0"
expect_eq "concurrent run 2 exits 0" "$(cat "$T_TMP/rc2")" "0"
case "$(kf notifs-key)" in "$KEY1" | "$KEY2") _pass ;; *) _fail "the final key is one of the two written" ;; esac
expect_eq "no temp file after concurrent runs" "$(count_named "$KDIR" '.tmp*')" "0"

# a missing lock dir is refused before any write
fresh
rm -rf "$LOCKS"
pk "$KEY1" "$CID1" "$CSEC1" "$BASE1"
expect_rc "a missing lock directory is refused" 1
expect_eq "no lock dir: nothing written" "$(count_named "$KDIR" 'notifs-*')" "0"

t_finish
