#!/usr/bin/env bash
# Tests for access-user.sh with ssh, docker, timeout and sudo stubs: no network, no host, no docker. The ssh stub numbers
# its calls, saves each call's argv (one element per line) to $T_TMP/argv-N and, for calls without -t, its stdin to
# $T_TMP/stdin-N. The remote command strings are then replayed locally with `sh -c` against a temp dir, so the pinned
# strings are proven to run, to keep the tool's exit code and to leave nothing behind.
# SC1091: lib.sh is sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh.
# SC2016: the stub bodies and pinned remote strings are single-quoted on purpose.
# SC2034: the replay sets rc for the expect_* helpers from lib.sh.
# shellcheck disable=SC1091,SC2016,SC2034,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
script="$here/access-user.sh"

t_init

Q="'"
D=/var/lib/platform/access-user-bin
OP="$(id -un)"
WORDS="add user@example.test"
ALLWORDS="$WORDS --operator=$OP"
SHA="$(printf 'FAKEBINARY\n' | sha256sum | cut -d ' ' -f 1)"
# pins: set the three pinned remote strings for the run that just happened (its run id is the local temp dir's name,
# which the docker stub recorded).
pins() {
  RID="$(basename "$(cat "$T_TMP/docker-dest")")"
  RD="$D/$RID"
  PIN_STREAM="sudo -n sh -c ${Q}umask 077 && mkdir -p $D && chmod 0700 $D && mkdir $RD && cat > $RD/access-user && chmod 0700 $RD/access-user${Q}"
  PIN_RUN_BODY="d=$RD; echo \"$SHA  \$d/access-user\" | sha256sum -c --status - || { echo \"access-user: sha256 mismatch on the host, not running the binary\" >&2; rm -rf \"\$d\"; exit 126; }; \"\$d/access-user\" \"\$@\"; rc=\$?; rm -rf \"\$d\"; exit \$rc"
  PIN_CLEAN="sudo -n sh -c ${Q}rm -rf $RD${Q}"
  PIN_RUN="sudo -n sh -c ${Q}${PIN_RUN_BODY}${Q} access-user $ALLWORDS"
}

cat > "$STUB_BIN/ssh" <<'STUB'
#!/usr/bin/env bash
n=$(( $(cat "$T_TMP/n" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$T_TMP/n"
printf 'ssh' >> "$CALL_LOG"
for a in "$@"; do printf ' %s' "$a" >> "$CALL_LOG"; done
printf '\n' >> "$CALL_LOG"
printf '%s\n' "$@" > "$T_TMP/argv-$n"
echo "STUB ssh $n" >&2
tty=0
for a in "$@"; do [ "$a" = "-t" ] && tty=1; done
if [ "$tty" = 0 ]; then cat > "$T_TMP/stdin-$n"; fi
if [ "${SSH_STUB_SLEEP_CALL:-0}" = "$n" ]; then touch "$T_TMP/in-call-$n"; sleep 2; fi
if [ "${SSH_STUB_FAIL_CALL:-0}" = "$n" ]; then echo "ssh stub failure" >&2; exit "${SSH_STUB_FAIL_RC:-255}"; fi
cmd="${!#}"
if [ "$cmd" = "uname -m" ]; then echo "${SSH_STUB_ARCH:-aarch64}"; fi
exit 0
STUB
chmod +x "$STUB_BIN/ssh"

cat > "$STUB_BIN/docker" <<'STUB'
#!/usr/bin/env bash
printf 'docker' >> "$CALL_LOG"
for a in "$@"; do printf ' %s' "$a" >> "$CALL_LOG"; done
printf '\n' >> "$CALL_LOG"
dest=""
for a in "$@"; do case "$a" in type=local,dest=*) dest="${a#type=local,dest=}" ;; esac; done
echo "$dest" > "$T_TMP/docker-dest"
if [ "${DOCKER_STUB_FAIL:-0}" = 1 ]; then echo "docker stub failure" >&2; exit 1; fi
if [ "${DOCKER_STUB_EMPTY:-0}" = 1 ]; then : > "$dest/access-user"; else printf 'FAKEBINARY\n' > "$dest/access-user"; fi
exit 0
STUB
chmod +x "$STUB_BIN/docker"

# timeout passthrough: logs its argv, drops --foreground and the duration, runs the rest.
cat > "$STUB_BIN/timeout" <<'STUB'
#!/usr/bin/env bash
printf 'timeout' >> "$CALL_LOG"
for a in "$@"; do printf ' %s' "$a" >> "$CALL_LOG"; done
printf '\n' >> "$CALL_LOG"
if [ "$1" = "--foreground" ]; then shift; fi
shift
exec "$@"
STUB
chmod +x "$STUB_BIN/timeout"

# sudo shim for the replay: drops -n and runs the rest.
cat > "$STUB_BIN/sudo" <<'STUB'
#!/usr/bin/env bash
if [ "$1" = "-n" ]; then shift; fi
exec "$@"
STUB
chmod +x "$STUB_BIN/sudo"

printf 'TTYDATA\n' > "$T_TMP/tty-in"
# A cwd holding a file named like a glob match, so a `*` word would expand if the script did not turn globbing off.
mkdir -p "$T_TMP/cwd"
: > "$T_TMP/cwd/ok"

reset_case() {
  rm -f "$T_TMP"/argv-* "$T_TMP"/stdin-* "$T_TMP"/in-call-* "$T_TMP/n" "$T_TMP/docker-dest"
  t_reset_calls
}
# run_a <env assignments...> -- <script args...>: the script with the operator's terminal as stdin (a file holding
# TTYDATA, so a leak of it onto a detached call shows up as non-empty saved stdin).
run_a() {
  local envs=()
  while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do envs+=("$1"); shift; done
  shift
  reset_case
  rc=0
  out="$(cd "$T_TMP/cwd" && env -u ARGS -u SSH_STUB_ARCH -u SSH_STUB_FAIL_CALL -u SSH_STUB_FAIL_RC -u SSH_STUB_SLEEP_CALL -u DOCKER_STUB_FAIL -u DOCKER_STUB_EMPTY "${envs[@]}" bash "$script" "$@" 2>&1 <"$T_TMP/tty-in")" || rc=$?
}
argv_cmd() { tail -n 1 "$T_TMP/argv-$1"; }
ssh_count() { grep -c '^ssh ' "$CALL_LOG"; }
tmp_gone() { # label: a build ran (docker recorded its dest dir) and that dir is gone
  local d
  d="$(cat "$T_TMP/docker-dest" 2>/dev/null || true)"
  if [ -z "$d" ]; then _fail "$1" "docker never ran, so there is no temp dir to check"
  elif [ -e "$d" ]; then _fail "$1" "local temp dir still exists: $d"
  else _pass; fi
}

# ---- the full success path: arch mapping, call order, exact strings, timeouts, phase lines ----
run_a SSH_STUB_ARCH=aarch64 ARGS="$WORDS" -- --host alias
expect_rc "success: exits 0" 0
pins
expect_calls_has "aarch64 builds for arm64" "--build-arg GOARCH=arm64"
expect_calls_has "docker builds the cli-export target" "docker build --target cli-export"
expect_eq "success: four ssh calls" "$(ssh_count)" "4"
expect_eq "call 1 is uname -m" "$(argv_cmd 1)" "uname -m"
expect_eq "call 2 (stream) is the pinned string" "$(argv_cmd 2)" "$PIN_STREAM"
expect_eq "call 3 (run) is the pinned string with the validated words" "$(argv_cmd 3)" "$PIN_RUN"
expect_eq "call 4 (cleanup) is the pinned string" "$(argv_cmd 4)" "$PIN_CLEAN"
for i in 1 2 3 4; do
  expect_eq "call $i: the remote command is ONE element after -- and the host" "$(tail -n 3 "$T_TMP/argv-$i" | head -n 2 | tr '\n' ' ')" "-- alias "
  if grep -qF '/run/' "$T_TMP/argv-$i"; then _fail "call $i does not use /run/" "found /run/"; else _pass; fi
done
if grep -qx -- '-t' "$T_TMP/argv-3"; then _pass; else _fail "call 3 has -t" "argv-3 lacks -t"; fi
for i in 1 2 4; do
  if grep -qx -- '-t' "$T_TMP/argv-$i"; then _fail "call $i has no -t" "argv-$i has -t"; else _pass; fi
done
expect_eq "call 2 stdin is the built binary" "$(cat "$T_TMP/stdin-2")" "FAKEBINARY"
expect_eq "the uname call's stdin is detached (empty)" "$(cat "$T_TMP/stdin-1")" ""
expect_eq "the cleanup call's stdin is detached (empty)" "$(cat "$T_TMP/stdin-4")" ""
expect_calls_has "call 3 is wrapped as timeout --foreground 900 ssh -t" "timeout --foreground 900 ssh -t"
expect_eq "only call 3 uses --foreground" "$(grep -c '^timeout --foreground' "$CALL_LOG")" "1"
expect_calls_has "uname is wrapped in timeout 30" "timeout 30 ssh"
expect_calls_has "stream is wrapped in timeout 120" "timeout 120 ssh"
expect_calls_has "the build is wrapped in timeout 600" "timeout 600 docker"
seq="$(printf '%s\n' "$out" | grep -oE 'ask alias for its architecture: start|STUB ssh [0-9]|build access-user for [a-z0-9]+: start|stream binary to alias: start|run access-user on alias: start|remove remote binary: start' | tr '\n' '|')"
expect_eq "each remote call is preceded by its phase line" "$seq" "ask alias for its architecture: start|STUB ssh 1|build access-user for arm64: start|stream binary to alias: start|STUB ssh 2|run access-user on alias: start|STUB ssh 3|remove remote binary: start|STUB ssh 4|"
expect_eq "every phase has an end line with rc= and a duration" "$(printf '%s\n' "$out" | grep -cE ': end rc=[0-9]+ [0-9]+s')" "5"
tmp_gone "success: the local temp dir is gone"

# ---- local sh -c replay of the pinned strings ----
LD="$T_TMP/replay"
LRD="$LD/bin/$RID"
cat > "$T_TMP/fake-tool" <<'STUB'
#!/bin/sh
echo "TOOLARGS: $*"
exit "${FAKE_RC:-0}"
STUB
FAKE_SHA="$(sha256sum "$T_TMP/fake-tool" | cut -d ' ' -f 1)"
# rewrite <string> [sha]: point the pinned dir at the replay dir and, when given, swap the pinned sha for another.
rewrite() { local r="${1//"$D"/"$LD/bin"}"; if [ -n "${2:-}" ]; then r="${r//"$SHA"/"$2"}"; fi; printf '%s' "$r"; }
for want in 0 3 5; do
  rm -rf "$LD"
  mkdir -p "$LRD"
  cp "$T_TMP/fake-tool" "$LRD/access-user"
  chmod 0700 "$LRD/access-user"
  rc=0
  out="$(FAKE_RC=$want sh -c "$(rewrite "$(argv_cmd 3)" "$FAKE_SHA")" 2>&1)" || rc=$?
  expect_rc "replay: the tool's rc $want survives the remote sh -c" "$want"
  expect_out_has "replay (rc $want): the words reach the tool in order" "TOOLARGS: add user@example.test --operator=$OP"
  if [ -e "$LRD" ]; then _fail "replay (rc $want): binary and per-run dir are removed" "still present"; else _pass; fi
done
# a binary that does not match the pinned sha is never run, the per-run dir is removed, and rc 126 is reported
rm -rf "$LD"
mkdir -p "$LRD"
cp "$T_TMP/fake-tool" "$LRD/access-user"
chmod 0700 "$LRD/access-user"
rc=0
out="$(FAKE_RC=0 sh -c "$(rewrite "$(argv_cmd 3)")" 2>&1)" || rc=$?
expect_rc "replay: a sha256 mismatch exits 126" 126
expect_out_has "replay: a sha256 mismatch says so" "sha256 mismatch on the host"
if printf '%s' "$out" | grep -q TOOLARGS; then _fail "replay: a sha256 mismatch never runs the binary" "the tool ran"; else _pass; fi
if [ -e "$LRD" ]; then _fail "replay: a sha256 mismatch removes the per-run dir" "still present"; else _pass; fi
# the stream command and the pinned sha are for the same bytes the run verifies
rm -rf "$LD"
mkdir -p "$LD"
rc=0
out="$(sh -c "$(rewrite "$(argv_cmd 2)")" <"$T_TMP/stdin-2" 2>&1)" || rc=$?
expect_rc "replay stream: succeeds" 0
expect_eq "replay stream: the content is exact" "$(cat "$LRD/access-user")" "FAKEBINARY"
expect_eq "replay stream: the content matches the pinned sha" "$(sha256sum "$LRD/access-user" | cut -d ' ' -f 1)" "$SHA"
expect_eq "replay stream: the file mode is 0700" "$(stat -c %a "$LRD/access-user")" "700"
expect_eq "replay stream: the per-run dir mode is 0700" "$(stat -c %a "$LRD")" "700"
expect_eq "replay stream: the parent dir mode is 0700" "$(stat -c %a "$LD/bin")" "700"
rc=0
out="$(sh -c "$(rewrite "$(argv_cmd 4)")" 2>&1)" || rc=$?
expect_rc "replay cleanup with the binary present: rc 0" 0
if [ -e "$LRD" ]; then _fail "replay cleanup: the per-run dir is removed" "still present"; else _pass; fi
# a second run never reuses the first run's dir: the stream's mkdir (no -p) fails on a name collision
mkdir -p "$LRD"
rc=0
out="$(sh -c "$(rewrite "$(argv_cmd 2)")" <"$T_TMP/stdin-2" 2>&1)" && rc=0 || rc=$?
if [ "$rc" -ne 0 ]; then _pass; else _fail "replay stream: a colliding per-run dir is refused" "rc 0"; fi
rm -rf "$LRD"
# a different run gets a different run id
reset_case
run_a ARGS="ls" -- --host alias
RID1="$RID"
pins
RID2="$RID"
if [ "$RID1" != "$RID2" ]; then _pass; else _fail "two runs use different per-run dirs" "both $RID1"; fi
rm -rf "$LD"
mkdir -p "$LD"
out="$(sh -c "$(rewrite "$(argv_cmd 4)")" 2>&1)" && rc=0 || rc=$?
expect_rc "replay cleanup after the dir is already gone: rc 0" 0
expect_eq "replay cleanup after the dir is already gone: no stderr noise" "$out" ""

# ---- architecture mapping and refusal ----
run_a SSH_STUB_ARCH=x86_64 ARGS="ls" -- --host alias
expect_rc "x86_64: exits 0" 0
expect_calls_has "x86_64 builds for amd64" "--build-arg GOARCH=amd64"
tmp_gone "x86_64: the local temp dir is gone"
run_a SSH_STUB_ARCH=mips ARGS="ls" -- --host alias
expect_rc "an unsupported architecture refuses with exit 2" 2
expect_calls_lacks "an unsupported architecture makes no docker call" "docker"
expect_eq "an unsupported architecture makes only the uname call" "$(ssh_count)" "1"

# ---- ARGS validation: refused before any ssh or docker call ----
for bad in 'ls; rm' 'a$(x)' 'a`b`' 'a|b' 'a&b' '*' "a'b" 'a"b' '' '   ' 'a>b' 'a\b'; do
  run_a ARGS="$bad" -- --host alias
  expect_rc "ARGS '$bad' is refused with exit 2" 2
  expect_out_has "ARGS '$bad': says the word is not allowed" "refusing: ARGS word not allowed"
  expect_eq "ARGS '$bad': no ssh or docker call was made" "$(cat "$CALL_LOG")" ""
done
run_a -- --host alias
expect_rc "unset ARGS is refused with exit 2" 2
expect_eq "unset ARGS: no call was made" "$(cat "$CALL_LOG")" ""

# ---- HOST validation ----
run_a ARGS="ls" -- --host -oProxyCommand=x
expect_rc "an option-looking HOST is refused" 2
expect_eq "an option-looking HOST: no call was made" "$(cat "$CALL_LOG")" ""
run_a ARGS="ls" --
expect_rc "a missing --host is a usage error" 2

# ---- failure paths always clean up the remote binary ----
run_a ARGS="$WORDS" SSH_STUB_FAIL_CALL=2 -- --host alias
expect_rc "the stream failing fails the run" 1
expect_eq "the stream failing: the cleanup ssh still ran (uname, stream, cleanup)" "$(ssh_count)" "3"
pins
expect_eq "the stream failing: the third call is the cleanup" "$(argv_cmd 3)" "$PIN_CLEAN"
tmp_gone "the stream failing: the local temp dir is gone"
run_a ARGS="$WORDS" SSH_STUB_FAIL_CALL=3 SSH_STUB_FAIL_RC=7 -- --host alias
expect_rc "the run failing: the rc propagates" 7
pins
expect_eq "the run failing: the cleanup still ran as the fourth call" "$(argv_cmd 4)" "$PIN_CLEAN"
tmp_gone "the run failing: the local temp dir is gone"
run_a ARGS="$WORDS" SSH_STUB_FAIL_CALL=4 -- --host alias
expect_rc "a failing cleanup call leaves the tool's rc (0) alone" 0
expect_out_has "a failing cleanup call warns" "could not confirm the remote binary was removed"
run_a ARGS="$WORDS" DOCKER_STUB_EMPTY=1 -- --host alias
expect_rc "an empty build output fails the run" 1
expect_eq "an empty build output: no stream or cleanup call (only uname)" "$(ssh_count)" "1"
tmp_gone "an empty build output: the local temp dir is gone"

# ---- signals: TERM and HUP sent to the script while the run call is in flight (the stub sleeps 2 s) still clean up ----
# (INT is not sent: a background job of a non-interactive shell starts with INT ignored, which cannot be trapped.)
for sig in TERM HUP; do
  reset_case
  ( cd "$T_TMP/cwd" && exec env -u ARGS ARGS="$WORDS" SSH_STUB_SLEEP_CALL=3 bash "$script" --host alias >"$T_TMP/sig-out" 2>&1 <"$T_TMP/tty-in" ) &
  pid=$!
  for _ in $(seq 1 100); do [ -e "$T_TMP/in-call-3" ] && break; sleep 0.1; done
  kill -"$sig" "$pid"
  rc=0
  wait "$pid" || rc=$?
  out="$(cat "$T_TMP/sig-out")"
  if [ "$sig" = TERM ]; then expect_rc "$sig during the run: rc 143" 143; else expect_rc "$sig during the run: rc 129" 129; fi
  expect_eq "$sig during the run: the cleanup ssh ran as the fourth call" "$(ssh_count)" "4"
  pins
  expect_eq "$sig during the run: the fourth call is the cleanup" "$(argv_cmd 4)" "$PIN_CLEAN"
  tmp_gone "$sig during the run: the local temp dir is gone"
done

# ---- the ssh option flags ----
run_a ARGS="$WORDS" -- --host alias
for i in 1 2 4; do
  expect_eq "call $i: BatchMode and ConnectTimeout come first, then --" "$(head -n 5 "$T_TMP/argv-$i" | tr '\n' ' ')" "-o BatchMode=yes -o ConnectTimeout=15 -- "
done
expect_eq "call 3: -t, ConnectTimeout, then --" "$(head -n 4 "$T_TMP/argv-3" | tr '\n' ' ')" "-t -o ConnectTimeout=15 -- "
run_a ARGS="$WORDS" DOCKER_STUB_FAIL=1 -- --host alias
expect_rc "a docker failure fails the run" 1
expect_eq "a docker failure: no stream or cleanup call (only uname)" "$(ssh_count)" "1"
tmp_gone "a docker failure: the local temp dir is gone"
run_a ARGS="$WORDS" SSH_STUB_FAIL_CALL=1 -- --host alias
expect_rc "an unreachable host (uname fails) is a delivery failure" 255
expect_calls_lacks "an unreachable host: no docker call" "docker"

# ---- a refused local login never reaches ssh or docker ----
run_a ARGS="ls" -- --host alias
expect_eq "the operator word is the last word of the run command" "$(argv_cmd 3 | awk '{print $NF}')" "--operator=$OP"
run_a ARGS="ls --operator=evil" -- --host alias
expect_rc "an ARGS word cannot carry an operator (the = is refused)" 2
expect_eq "an ARGS operator word: no call was made" "$(cat "$CALL_LOG")" ""

# ---- the tool's own exit codes pass through ----
for want in 3 5; do
  run_a ARGS="$WORDS" SSH_STUB_FAIL_CALL=3 SSH_STUB_FAIL_RC=$want -- --host alias
  expect_rc "the tool's rc $want is the script's rc" "$want"
done

t_finish
