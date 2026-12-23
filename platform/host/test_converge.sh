#!/usr/bin/env bash
# Tests for converge.sh and lib/hosts.sh with stub installers and scratch git repos: no network, no host.
# One stub script is copied under every installer name; its behaviour comes from env knobs named after the component
# (K = the component upper-cased, - as _): V_RC_K (verify rc before an install, default 0), REV_RC_K (verify rc after an
# install, default 0), V_OUT_K (verify output, printf %b), V_SLEEP_K=1 (verify hangs), I_RC_K (install rc), I_SLEEP_K=1
# (install hangs). deploy-user and claude-access installs refuse with rc 2 unless given a readable --pubkey-file.
# SC1091: lib.sh is sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh.
# SC2016: the stub body is single-quoted on purpose (it expands when the stub runs).
# shellcheck disable=SC1091,SC2016,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
script="$here/converge.sh"
real_git="$(command -v git)"

t_init
t_stub ssh 0

HD="$T_TMP/installers"
STATE="$T_TMP/state"
CWD_LOG="$T_TMP/cwd.log"
mkdir -p "$HD"

cat > "$HD/stub.sh" <<'STUB'
#!/usr/bin/env bash
b="$(basename "$0")"
case "$b" in
  write-access-env.sh) c=access-env ;;
  *) c="${b#install-}"; c="${c%.sh}" ;;
esac
k="$(printf '%s' "$c" | tr 'a-z-' 'A-Z_')"
printf '%s %s\n' "$b" "$*" >> "$CALL_LOG"
if [ "$c" = access-env ]; then printf '%s\n' "$PWD" >> "$CWD_LOG"; fi
getv() { local n="$1$k"; printf '%s' "${!n-}"; }
if [ "$1" = verify ] || [ "$1" = --check ]; then
  [ -z "$(getv V_SLEEP_)" ] || exec sleep 30
  if [ -e "$STATE/$c.installed" ]; then rc="$(getv REV_RC_)"; else rc="$(getv V_RC_)"; fi
  rc="${rc:-0}"
  n="V_OUT_$k"
  if [ -n "${!n+x}" ]; then
    printf '%b' "${!n}"
  elif [ "$rc" -eq 1 ]; then
    printf 'PASS: earlier check\nFAIL: %s is stale\nFAIL: second problem\n' "$c"
  fi
  exit "$rc"
fi
if [ "$1" = install ]; then
  case "$c" in
    deploy-user | claude-access)
      pk=""
      prev=""
      for a in "$@"; do [ "$prev" != --pubkey-file ] || pk="$a"; prev="$a"; done
      [ -n "$pk" ] || { echo "install needs --pubkey-file" >&2; exit 2; }
      [ -r "$pk" ] || { echo "unreadable key $pk" >&2; exit 2; }
      ;;
  esac
  [ -z "$(getv I_SLEEP_)" ] || exec sleep 30
  echo "installing $c"
  irc="$(getv I_RC_)"
  irc="${irc:-0}"
  if [ "$irc" -ne 0 ]; then echo "installer error text for $c" >&2; exit "$irc"; fi
  touch "$STATE/$c.installed"
  exit 0
fi
echo "unexpected verb: $*" >&2
exit 99
STUB
chmod +x "$HD/stub.sh"
for f in install-deploy-user.sh install-claude-access.sh write-access-env.sh install-ingress.sh install-data.sh install-backup.sh \
  install-jobs.sh install-status.sh install-admin.sh install-test-instance.sh; do
  cp "$HD/stub.sh" "$HD/$f"
done

COMPS="deploy-user claude-access access-env ingress data backup jobs status admin test-instance"
HF="$T_TMP/hosts.txt"
{
  echo "# test hosts"
  echo
  echo "h1 $COMPS"
  echo "h2 jobs data"
  echo "h3 test-instance"
  for c in $COMPS; do echo "c-$c $c"; done
} > "$HF"

# A scratch origin and clone with a platform/ directory; scratch_repo <dir> leaves HEAD equal to origin/main.
scratch_repo() {
  local d="$1"
  rm -rf "$d"
  mkdir -p "$d"
  "$real_git" init -q --bare -b main "$d/origin.git"
  "$real_git" clone -q "$d/origin.git" "$d/repo" 2>/dev/null
  mkdir -p "$d/repo/platform"
  printf 'x\n' > "$d/repo/platform/x"
  "$real_git" -C "$d/repo" add -A
  "$real_git" -C "$d/repo" -c user.name=t -c user.email=t@example.test commit -q -m base
  "$real_git" -C "$d/repo" push -q origin HEAD:main
  "$real_git" -C "$d/repo" branch -q --set-upstream-to=origin/main 2>/dev/null || true
}
commit_in() { # <clone> <file>: one commit
  printf '%s\n' "$2" > "$1/platform/$2"
  "$real_git" -C "$1" add -A
  "$real_git" -C "$1" -c user.name=t -c user.email=t@example.test commit -q -m "$2"
}
scratch_repo "$T_TMP/ok"
REPO="$T_TMP/ok/repo"
REPO_ABS="$(cd "$REPO" && pwd)"

ANSWER=""
RUN_CWD="$T_TMP"
elapsed=0
# run_c <env assignments...> -- <converge args...>: converge against the stubs, stdin = $ANSWER.
run_c() {
  local envs=()
  while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do envs+=("$1"); shift; done
  shift
  t_reset_calls
  rm -rf "$STATE"
  mkdir -p "$STATE"
  : > "$CWD_LOG"
  local start=$SECONDS
  run_cmd bash -c 'cd "$1" && shift && exec "$@"' _ "$RUN_CWD" \
    env -u CONVERGE_ASSUME_TTY -u HOST_VERIFY_TIMEOUT -u HOST_INSTALL_TIMEOUT -u HOST_FETCH_TIMEOUT \
    PLATFORM_HOST_DIR="$HD" HOSTS_FILE="$HF" CONVERGE_REPO="$REPO" STATE="$STATE" CWD_LOG="$CWD_LOG" \
    ${envs[@]+"${envs[@]}"} bash "$script" "$@" <<<"$ANSWER"
  elapsed=$((SECONDS - start))
}
calls() { cat "$CALL_LOG"; }
line_of() { grep -n -m1 -F -- "$1" <<<"$out" | cut -d: -f1; }
before() { # label first second: both present and first comes earlier in $out
  local a b
  a="$(line_of "$2")"
  b="$(line_of "$3")"
  if [ -n "$a" ] && [ -n "$b" ] && [ "$a" -le "$b" ]; then _pass; else _fail "$1" "order: '$2' (line ${a:-none}) then '$3' (line ${b:-none})"; fi
}

ALL_VERIFY="install-deploy-user.sh verify --host h1
install-claude-access.sh verify --host h1
write-access-env.sh --check --host h1
install-ingress.sh verify --host h1
install-data.sh verify --host h1
install-backup.sh verify --host h1
install-jobs.sh verify --host h1
install-status.sh verify --host h1
install-admin.sh verify --host h1
install-test-instance.sh verify --host h1"

# ---- the real hosts file and the table ----
run_cmd env -u HOST_VERIFY_TIMEOUT bash -c '. "$1/lib/hosts.sh"; hosts_parse "$1/hosts.txt" && printf "%s\n" "${HOSTS_ENTRY[homepi1]}"' _ "$here"
expect_rc "the tracked hosts.txt parses" 0
expect_eq "the tracked hosts.txt seeds homepi1 with all ten components" "$out" "deploy-user claude-access access-env ingress data backup jobs status admin test-instance"
run_cmd env -u HOST_VERIFY_TIMEOUT bash -c '. "$1/lib/hosts.sh"; hosts_components | tr "\n" " "' _ "$here"
expect_eq "the component table is in dependency order" "$out" "deploy-user claude-access access-env ingress data backup jobs status admin test-instance "

# ---- the timeout defaults are pinned ----
run_cmd env -u HOST_VERIFY_TIMEOUT -u HOST_INSTALL_TIMEOUT -u HOST_FETCH_TIMEOUT bash -c '. "$1/lib/hosts.sh"; echo "$HOST_VERIFY_TIMEOUT $HOST_INSTALL_TIMEOUT $HOST_FETCH_TIMEOUT"' _ "$here"
expect_eq "defaults: verify 900, install 2400, fetch 60" "$out" "900 2400 60"
run_cmd env -u HOST_VERIFY_TIMEOUT bash -c '. "$1/lib/hosts.sh"; [ "$HOST_VERIFY_TIMEOUT" -ge 870 ] && echo ok' _ "$here"
expect_eq "defaults: verify is at least the 870 s access-env worst case" "$out" "ok"

# ---- all current: zero installs ----
run_c -- h1
expect_rc "all verify rc 0: exit 0" 0
expect_eq "all verify rc 0: only the ten verifies, in table order, no install" "$(calls)" "$ALL_VERIFY"
expect_out_has "all verify rc 0: says already" "already: jobs"

# ---- the order is fixed whatever the file says; access-env before ingress ----
run_c -- h2
expect_eq "jobs data in the file still runs data before jobs" "$(calls)" "install-data.sh verify --host h2
install-jobs.sh verify --host h2"
run_c -- h1
before "access-env runs before ingress" "already: claude-access" "already: ingress"

# ---- one stale component: install then re-verify, later components after it ----
run_c V_RC_JOBS=1 -- h1
expect_rc "one stale component: exit 0" 0
expect_eq "one stale component: verify, install, re-verify, then the rest" "$(calls)" "install-deploy-user.sh verify --host h1
install-claude-access.sh verify --host h1
write-access-env.sh --check --host h1
install-ingress.sh verify --host h1
install-data.sh verify --host h1
install-backup.sh verify --host h1
install-jobs.sh verify --host h1
install-jobs.sh install --host h1
install-jobs.sh verify --host h1
install-status.sh verify --host h1
install-admin.sh verify --host h1
install-test-instance.sh verify --host h1"

# ---- failures stop converge, no later call ----
run_c V_RC_JOBS=1 I_RC_JOBS=1 -- h1
expect_rc "install failure: exit 1" 1
expect_out_has "install failure: the installer's stderr text is shown" "installer error text for jobs"
expect_out_lacks "install failure: jobs is not reported installed" "installed: jobs"
expect_out_has "install failure: names the by-hand make target" 'make host-jobs HOST=h1 ARGS="install"'
expect_eq "install failure: the log ends at the failed install" "$(calls | tail -n 1)" "install-jobs.sh install --host h1"
run_c V_RC_JOBS=1 REV_RC_JOBS=1 -- h1
expect_rc "re-verify failure: exit 1" 1
expect_eq "re-verify failure: the log ends at the second verify" "$(calls | tail -n 2)" "install-jobs.sh install --host h1
install-jobs.sh verify --host h1"
expect_out_has "re-verify failure: names the by-hand make target" 'make host-jobs HOST=h1 ARGS="install"'

# ---- any other rc stops with no install ----
for vrc in 2 255 124 3; do
  run_c V_RC_BACKUP=$vrc -- h1
  expect_rc "verify rc $vrc: exit 1" 1
  expect_out_has "verify rc $vrc: names the component and the rc" "backup verify on h1 exited rc $vrc"
  expect_calls_lacks "verify rc $vrc: no install" "install-backup.sh install"
  expect_eq "verify rc $vrc: nothing after it ran" "$(calls | tail -n 1)" "install-backup.sh verify --host h1"
done
for vrc in 2 255 124 3; do
  run_c V_RC_ACCESS_ENV=$vrc V_OUT_ACCESS_ENV='write-access-env: some text\n' -- c-access-env
  if [ "$vrc" -eq 2 ]; then
    expect_rc "access-env rc 2 is SKIPPED, not a stop" 0
  else
    expect_rc "access-env rc $vrc: exit 1" 1
    expect_out_has "access-env rc $vrc: names the rc" "access-env verify on c-access-env exited rc $vrc"
    expect_out_lacks "access-env rc $vrc: does not suggest make host-access-env" "make host-access-env"
  fi
done
run_c V_RC_ACCESS_ENV=1 -- h1
expect_rc "access-env rc 1: stops" 1
expect_out_has "access-env rc 1: names make host-access-env" "make host-access-env HOST=h1"
expect_calls_lacks "access-env rc 1: nothing runs after it" "install-ingress.sh"
run_c V_RC_ACCESS_ENV=2 V_OUT_ACCESS_ENV='2026-01-01T00:00:00Z write-access-env: a timestamped log line\nwrite-access-env: no usable values ZQXD1\n' -- h1
expect_rc "access-env rc 2: converge continues" 0
expect_out_has "access-env rc 2: SKIPPED carries the script's own error line" "SKIPPED: access-env (write-access-env: no usable values ZQXD1; run make host-access-env to check)"
expect_out_lacks "access-env rc 2: the timestamped log line is not used" "a timestamped log line"
expect_calls_has "access-env rc 2: later components still run" "install-ingress.sh verify --host h1"
expect_calls_lacks "access-env never installs" "write-access-env.sh install"
run_c V_RC_ACCESS_ENV=2 V_OUT_ACCESS_ENV='no prefix line\n' -- c-access-env
expect_rc "access-env rc 2 without a write-access-env: line: still SKIPPED" 0
expect_out_has "access-env rc 2 without that line: falls back to the first line" "SKIPPED: access-env (no prefix line; run make host-access-env to check)"

# ---- first failing check before every install ----
for c in jobs backup status admin test-instance; do
  run_c V_RC_"$(printf '%s' "$c" | tr 'a-z-' 'A-Z_')"=1 -- "c-$c"
  expect_rc "first failing check ($c): exit 0" 0
  expect_out_has "first failing check ($c): the first FAIL: line is shown" "first failing check: FAIL: $c is stale"
  expect_out_lacks "first failing check ($c): only the first FAIL: line" "FAIL: second problem"
  before "first failing check ($c): comes before the install" "first failing check: FAIL: $c is stale" "installing $c"
done
printf 'k\n' > "$T_TMP/key.pub"
for c in deploy-user claude-access; do
  run_c V_RC_"$(printf '%s' "$c" | tr 'a-z-' 'A-Z_')"=1 -- --pubkey-file "$T_TMP/key.pub" "c-$c"
  expect_rc "first failing check ($c): exit 0" 0
  before "first failing check ($c): comes before the install" "first failing check: FAIL: $c is stale" "installing $c"
done
run_c V_RC_JOBS=1 V_OUT_JOBS='note line\nsecond line\n' -- c-jobs
expect_out_has "no FAIL: line: the first non-empty line is shown" "first failing check: note line"
run_c V_RC_JOBS=1 V_OUT_JOBS='\n\nfirst nonblank\n' -- c-jobs
expect_out_has "no FAIL: line: leading blank lines are skipped" "first failing check: first nonblank"

# ---- the by-hand make target comes from the table, per component ----
declare -A want_target=(
  [deploy-user]='make host-deploy-user HOST=c-deploy-user ARGS="install --pubkey-file PATH"'
  [claude-access]='make host-claude-access HOST=c-claude-access ARGS="install --pubkey-file PATH"'
  [ingress]='make host-ingress HOST=c-ingress ARGS="install"'
  [data]='make host-data HOST=c-data ARGS="install"'
  [backup]='make host-backup HOST=c-backup ARGS="install"'
  [jobs]='make host-jobs HOST=c-jobs ARGS="install"'
  [status]='make host-status HOST=c-status ARGS="install"'
  [admin]='make host-admin HOST=c-admin ARGS="install"'
  [test-instance]='make host-test HOST=c-test-instance ARGS="install"'
)
for c in deploy-user claude-access ingress data backup jobs status admin test-instance; do
  k="$(printf '%s' "$c" | tr 'a-z-' 'A-Z_')"
  run_c V_RC_"$k"=1 I_RC_"$k"=1 -- --confirm data,ingress --pubkey-file "$T_TMP/key.pub" "c-$c"
  expect_rc "install failure ($c): exit 1" 1
  expect_out_has "install failure ($c): names exactly its table target" "${want_target[$c]}"
  expect_out_has "install failure ($c): the installer's own output is shown" "installer error text for $c"
  run_c V_RC_"$k"=1 REV_RC_"$k"=1 -- --confirm data,ingress --pubkey-file "$T_TMP/key.pub" "c-$c"
  expect_rc "re-verify failure ($c): exit 1" 1
  expect_out_has "re-verify failure ($c): names exactly its table target" "${want_target[$c]}"
done
expect_out_lacks "no component is told to run host-test-instance" "host-test-instance"
run_c V_RC_ADMIN=1 I_RC_ADMIN=1 -- c-admin
expect_out_has "admin install failure: shows the installer output" "installer error text for admin"
expect_out_has "admin install failure: names the make target" 'make host-admin HOST=c-admin ARGS="install"'

# ---- usage errors: exit 2 and no installer or ssh call ----
mkhosts() { printf '%s\n' "$@" > "$T_TMP/bad-hosts.txt"; }
mkhosts "bad1 jobs nosuchcomp"
run_c HOSTS_FILE="$T_TMP/bad-hosts.txt" -- bad1
expect_rc "an unknown component exits 2" 2
expect_out_has "an unknown component is named" "unknown component 'nosuchcomp'"
expect_eq "an unknown component: no call" "$(calls)" ""
mkhosts "dup jobs" "dup data"
run_c HOSTS_FILE="$T_TMP/bad-hosts.txt" -- dup
expect_rc "a duplicate alias exits 2" 2
expect_out_has "a duplicate alias is named" "duplicate alias 'dup'"
expect_eq "a duplicate alias: no call" "$(calls)" ""
mkhosts "all jobs"
run_c HOSTS_FILE="$T_TMP/bad-hosts.txt" -- all
expect_rc "the reserved alias all exits 2" 2
expect_out_has "the reserved alias is named" "reserved"
expect_eq "the reserved alias: no call" "$(calls)" ""
mkhosts "Bad_Alias jobs"
run_c HOSTS_FILE="$T_TMP/bad-hosts.txt" -- Bad_Alias
expect_rc "an alias outside the pattern exits 2" 2
expect_out_has "a bad alias is named" "bad alias 'Bad_Alias'"
run_c -- nosuchhost
expect_rc "an alias not in the file exits 2" 2
expect_out_has "an unknown alias says it is not in the file" "is not in"
expect_eq "an unknown alias: no call" "$(calls)" ""
run_c -- --confirm jobs h1
expect_rc "a bad --confirm value exits 2" 2
expect_out_has "a bad --confirm says what it takes" "--confirm takes"
expect_eq "a bad --confirm value: no call" "$(calls)" ""
run_c -- --confirm "" h1
expect_rc "an empty --confirm value exits 2" 2
run_c -- --confirm data,jobs h1
expect_rc "--confirm with a bad member exits 2" 2
run_c -- --pubkey-file "$T_TMP/nope.pub" h1
expect_rc "an unreadable --pubkey-file exits 2" 2
expect_out_has "an unreadable key is named" "not a readable file"
expect_eq "an unreadable --pubkey-file: no call" "$(calls)" ""
run_c --
expect_rc "no alias exits 2" 2
expect_out_has "no alias prints usage" "usage: converge.sh"
expect_eq "no alias: no call" "$(calls)" ""
run_c -- h1 h2
expect_rc "two aliases exit 2" 2
expect_out_has "two aliases print usage" "usage: converge.sh"
expect_eq "two aliases: no call" "$(calls)" ""
mkhosts "empty1"
run_c HOSTS_FILE="$T_TMP/bad-hosts.txt" -- empty1
expect_rc "an alias with no components exits 2" 2
expect_out_has "an alias with no components is named" "no components"
run_c -- --confirm ingress,data h1
expect_rc "--confirm ingress,data is refused like the Makefile does" 2
expect_eq "usage errors made no installer call" "$(calls)" ""

# ---- --pubkey-file reaches only the deploy-user and claude-access installs ----
allstale=()
for c in deploy-user claude-access ingress data backup jobs status admin test-instance; do
  allstale+=("V_RC_$(printf '%s' "$c" | tr 'a-z-' 'A-Z_')=1")
done
run_c "${allstale[@]}" -- --confirm data,ingress --pubkey-file "$T_TMP/key.pub" h1
expect_rc "everything stale with consent and a key: exit 0" 0
expect_eq "--pubkey-file appears on exactly two lines" "$(grep -c -- '--pubkey-file' "$CALL_LOG")" "2"
expect_eq "--pubkey-file is on the deploy-user and claude-access installs only" "$(grep -- '--pubkey-file' "$CALL_LOG" | cut -d' ' -f1-2 | tr '\n' ' ')" "install-deploy-user.sh install install-claude-access.sh install "
expect_eq "no verify line carries --pubkey-file" "$(grep -c -- 'verify.*--pubkey-file' "$CALL_LOG")" "0"
run_c V_RC_DEPLOY_USER=1 -- h1
expect_rc "without --pubkey-file the deploy-user install refuses and converge stops" 1
expect_out_has "the refusal message is shown" "install needs --pubkey-file"
expect_eq "nothing runs after the refused install" "$(calls | tail -n 1)" "install-deploy-user.sh install --host h1"

# ---- only verify and install verbs ----
run_c "${allstale[@]}" -- --confirm data,ingress --pubkey-file "$T_TMP/key.pub" h1
expect_eq "only verify and install verbs reach an installer" "$(calls | grep -c -v -E ' (verify|install|--check) ')" "0"
expect_calls_lacks "never --force" "--force"
expect_calls_lacks "never init-repo" "init-repo"
expect_calls_lacks "never run-now" "run-now"
expect_calls_lacks "never restore-only" "restore-only"

# ---- consent for data and ingress ----
for c in data ingress; do
  k="$(printf '%s' "$c" | tr 'a-z-' 'A-Z_')"
  run_c V_RC_"$k"=1 -- "c-$c"
  expect_rc "off a TTY, $c without --confirm: refused, exit 1" 1
  expect_out_has "off a TTY, $c: the refusal names --confirm and the first failing check" "refusing to change $c on c-$c without --confirm $c (first failing check: FAIL: $c is stale)"
  expect_calls_lacks "off a TTY, $c: no install" "install-$c.sh install"
  run_c V_RC_"$k"=1 -- --confirm "$c" "c-$c"
  expect_rc "off a TTY, $c with --confirm $c: installed" 0
  expect_calls_has "off a TTY, $c with --confirm: install ran" "install-$c.sh install --host c-$c"
  run_c V_RC_"$k"=1 -- --confirm data,ingress "c-$c"
  expect_rc "off a TTY, $c with --confirm data,ingress: installed" 0
done
run_c V_RC_DATA=1 -- --confirm ingress c-data
expect_rc "--confirm ingress does not cover data" 1
run_c V_RC_DATA=1 V_OUT_DATA='plain note\n' -- c-data
expect_out_has "off a TTY, no FAIL: line: the refusal shows the first non-empty line" "(first failing check: plain note)"
# on a TTY: y/Y install, anything else declines; the first failing check is printed before the prompt
RUN_TTY=CONVERGE_ASSUME_TTY=1
for ans in y Y; do
  ANSWER="$ans"
  run_c "$RUN_TTY" V_RC_DATA=1 -- c-data
  expect_rc "TTY: '$ans' installs data" 0
  expect_calls_has "TTY: '$ans' ran the install" "install-data.sh install --host c-data"
done
for ans in n N "" yes; do
  ANSWER="$ans"
  run_c "$RUN_TTY" V_RC_DATA=1 -- c-data
  expect_rc "TTY: '$ans' declines data" 1
  expect_calls_lacks "TTY: '$ans' makes no install" "install-data.sh install"
  expect_out_has "TTY: '$ans' names the component" "data install declined"
done
ANSWER="y"
run_c "$RUN_TTY" V_RC_INGRESS=1 -- c-ingress
expect_rc "TTY: y installs ingress" 0
expect_out_has "TTY: the ingress prompt warns about the interruption" "Install the ingress stack on c-ingress? This briefly interrupts every app. [y/N]"
before "TTY: the first failing check is printed before the prompt" "first failing check: FAIL: ingress is stale" "Install the ingress stack"
ANSWER="y"
run_c "$RUN_TTY" V_RC_DATA=1 -- c-data
expect_out_has "TTY: the data prompt" "Install the shared data stack on c-data? [y/N]"
before "TTY: the data first failing check is before the prompt" "first failing check: FAIL: data is stale" "Install the shared data stack"
run_c "$RUN_TTY" V_RC_DATA=1 V_OUT_DATA='plain note\n' -- c-data
before "TTY: with no FAIL: line the first non-empty line is before the prompt" "first failing check: plain note" "Install the shared data stack"
ANSWER=""
run_c CONVERGE_ASSUME_TTY=0 V_RC_DATA=1 -- c-data
expect_rc "CONVERGE_ASSUME_TTY=0 is off-TTY (refused)" 1
expect_out_has "CONVERGE_ASSUME_TTY=0 gives the off-TTY refusal" "without --confirm data"

# ---- logging ----
run_c V_RC_JOBS=1 -- c-jobs
expect_out_has "log: verify start" "jobs verify: start"
expect_out_has "log: verify end with rc and duration" "jobs verify: end rc=1 "
if grep -qE 'jobs verify: end rc=1 [0-9]+s' <<<"$out"; then _pass; else _fail "log: the duration is in whole seconds" "no 'end rc=1 <N>s' line"; fi
expect_out_has "log: install start" "jobs install: start"
expect_out_has "log: install end" "jobs install: end rc=0"
expect_out_has "log: re-verify end" "jobs re-verify: end rc=0"
expect_out_has "log: the git pre-flight is logged" "git pre-flight: end state=current"
expect_out_has "log: lines are timestamped" "Z converge: jobs verify: start"
for c in $COMPS; do
  run_c -- "c-$c"
  expect_out_has "log ($c): a start line" "$c verify: start"
  expect_out_has "log ($c): an end line with rc and duration" "$c verify: end rc=0"
done

# ---- repo root and path resolution ----
RUN_CWD="/"
run_c -- c-access-env
expect_rc "from another directory: exit 0" 0
expect_eq "the access-env check runs in the repo root" "$(cat "$CWD_LOG")" "$REPO_ABS"
RUN_CWD="$T_TMP"
rel_hd="$(basename "$HD")"
run_c V_RC_DEPLOY_USER=1 PLATFORM_HOST_DIR="$rel_hd" -- --pubkey-file key.pub c-deploy-user
expect_rc "a relative PLATFORM_HOST_DIR and --pubkey-file still work" 0
expect_out_has "a relative --pubkey-file reaches the installer as a readable absolute path" "installing deploy-user"
expect_calls_has "the install line carries an absolute key path" "--pubkey-file /"
expect_calls_has "the install line ends in the key's name" "key.pub --host c-deploy-user"

# ---- git pre-flight ----
for scenario in behind ahead diverged dirty; do
  scratch_repo "$T_TMP/pf-$scenario"
  REPO="$T_TMP/pf-$scenario/repo"
  case "$scenario" in
    behind | diverged)
      "$real_git" clone -q "$T_TMP/pf-$scenario/origin.git" "$T_TMP/pf-$scenario/other" 2>/dev/null
      commit_in "$T_TMP/pf-$scenario/other" remote-change
      "$real_git" -C "$T_TMP/pf-$scenario/other" push -q origin HEAD:main
      ;;
  esac
  case "$scenario" in
    ahead | diverged) commit_in "$REPO" local-change ;;
    dirty) printf 'edit\n' >> "$REPO/platform/x" ;;
  esac
  run_c -- h1
  expect_rc "pre-flight: $scenario refuses" 1
  expect_out_has "pre-flight: $scenario is named" "the checkout is $scenario"
  expect_eq "pre-flight: $scenario makes no installer call" "$(calls)" ""
done
scratch_repo "$T_TMP/pf-untracked"
REPO="$T_TMP/pf-untracked/repo"
printf 'new\n' > "$REPO/platform/untracked.txt"
run_c -- h1
expect_rc "pre-flight: an untracked file under platform/ is dirty" 1
scratch_repo "$T_TMP/pf-outside"
REPO="$T_TMP/pf-outside/repo"
printf 'new\n' > "$REPO/outside.txt"
run_c -- h1
expect_rc "pre-flight: a change outside platform/ does not block" 0
scratch_repo "$T_TMP/pf-nofetch"
REPO="$T_TMP/pf-nofetch/repo"
rm -rf "$T_TMP/pf-nofetch/origin.git"
run_c -- h1
expect_rc "pre-flight: a failing fetch refuses" 1
expect_out_has "pre-flight: fetch-failed is named" "the checkout is fetch-failed"
expect_eq "pre-flight: fetch-failed makes no installer call" "$(calls)" ""
REPO="$T_TMP/ok/repo"

# ---- timeouts are enforced (a dropped wrapper fails on rc and elapsed time) ----
run_c HOST_VERIFY_TIMEOUT=1 V_SLEEP_JOBS=1 -- h1
expect_rc "a hanging verify stops converge" 1
expect_out_has "a hanging verify is rc 124 and names the component" "jobs verify on h1 exited rc 124"
expect_calls_lacks "a hanging verify triggers no install" "install-jobs.sh install"
if [ "$elapsed" -lt 15 ]; then _pass; else _fail "a hanging verify ends within a few seconds" "took ${elapsed}s"; fi
run_c HOST_INSTALL_TIMEOUT=1 V_RC_JOBS=1 I_SLEEP_JOBS=1 -- h1
expect_rc "a hanging install stops converge" 1
expect_out_has "a hanging install is rc 124 and names the component" "jobs install on h1 failed (rc 124)"
if [ "$elapsed" -lt 15 ]; then _pass; else _fail "a hanging install ends within a few seconds" "took ${elapsed}s"; fi
shim="$T_TMP/gitshim"
mkdir -p "$shim"
printf '#!/bin/sh\ncase " $* " in *" fetch "*) exec sleep 30 ;; esac\nexec %s "$@"\n' "$real_git" > "$shim/git"
chmod +x "$shim/git"
run_c PATH="$shim:$PATH" HOST_FETCH_TIMEOUT=1 -- h1
expect_rc "a hung fetch refuses" 1
expect_out_has "a hung fetch is fetch-failed" "the checkout is fetch-failed"
expect_eq "a hung fetch makes no installer call" "$(calls)" ""
if [ "$elapsed" -lt 15 ]; then _pass; else _fail "a hung fetch ends within a few seconds" "took ${elapsed}s"; fi

t_finish
