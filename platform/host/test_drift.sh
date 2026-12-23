#!/usr/bin/env bash
# Tests for drift.sh with stub installers and scratch git repos: no network, no host.
# One stub script is copied under every installer name; its behaviour comes from env knobs named after the component
# (K = the component upper-cased, - as _): V_RC_K (verify rc, default 0), V_OUT_K (stdout, printf %b), V_ERR_K (stderr,
# printf %b), V_SLEEP_K=1 (verify hangs). Any verb other than verify / --check exits 99 and is logged.
# SC1091: lib.sh is sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh.
# SC2016: the stub body is single-quoted on purpose (it expands when the stub runs).
# shellcheck disable=SC1091,SC2016,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
script="$here/drift.sh"
real_git="$(command -v git)"

t_init
t_stub ssh 0

HD="$T_TMP/installers"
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
  rc="$(getv V_RC_)"
  rc="${rc:-0}"
  n="V_OUT_$k"
  e="V_ERR_$k"
  if [ -n "${!n+x}" ]; then
    printf '%b' "${!n}"
  elif [ "$rc" -eq 1 ] && [ "$c" != access-env ]; then
    printf 'PASS: earlier check\nFAIL: %s is stale\nFAIL: second problem\n' "$c"
  fi
  if [ -n "${!e+x}" ]; then
    printf '%b' "${!e}" >&2
  elif [ "$c" = access-env ] && [ "$rc" -ne 0 ]; then
    printf 'write-access-env: first problem for %s\nsecond stderr line\n' "$c" >&2
  fi
  exit "$rc"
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
} > "$HF"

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
commit_in() {
  printf '%s\n' "$2" > "$1/platform/$2"
  "$real_git" -C "$1" add -A
  "$real_git" -C "$1" -c user.name=t -c user.email=t@example.test commit -q -m "$2"
}
scratch_repo "$T_TMP/ok"
REPO="$T_TMP/ok/repo"

RUN_CWD="$T_TMP"
elapsed=0
# run_d <env assignments...> -- <drift args...>
run_d() {
  local envs=()
  while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do envs+=("$1"); shift; done
  shift
  t_reset_calls
  : > "$CWD_LOG"
  local start=$SECONDS
  run_cmd bash -c 'cd "$1" && shift && exec "$@"' _ "$RUN_CWD" \
    env -u HOST_VERIFY_TIMEOUT -u HOST_INSTALL_TIMEOUT -u HOST_FETCH_TIMEOUT \
    PLATFORM_HOST_DIR="$HD" HOSTS_FILE="$HF" CONVERGE_REPO="$REPO" CWD_LOG="$CWD_LOG" \
    ${envs[@]+"${envs[@]}"} bash "$script" "$@" </dev/null
  elapsed=$((SECONDS - start))
}
calls() { cat "$CALL_LOG"; }
count_lines() { grep -c -- "$1" <<<"$out"; }
no_install_verb() { # label
  if grep -q -E ' (install|run-now|init-repo|restore-only|up|down) ' <<<"$(calls) "; then _fail "$1" "a non-verify verb was called"; else _pass; fi
}

# ---- all pass ----
run_d -- h1
expect_rc "all pass: exit 0" 0
expect_eq "all pass: ten PASS lines" "$(count_lines ' PASS$')" "10"
expect_out_has "all pass: names host and component" "h1 jobs PASS"
expect_eq "all pass: ten verify calls" "$(calls | wc -l | tr -d ' ')" "10"
no_install_verb "all pass: no install verb"

# ---- one fail, first failing line only ----
run_d V_RC_JOBS=1 -- h1
expect_rc "one fail: exit 1" 1
expect_out_has "one fail: FAIL row carries the first FAIL line" "h1 jobs FAIL (FAIL: jobs is stale)"
expect_out_lacks "one fail: no PASS line of the installer" "earlier check"
expect_out_lacks "one fail: no second FAIL line" "second problem"
expect_eq "one fail: nine PASS lines" "$(count_lines ' PASS$')" "9"
no_install_verb "one fail: no install verb"

# ---- verify rc 2 and rc 124 are ERROR ----
run_d V_RC_STATUS=2 -- h1
expect_rc "verify rc 2: exit 1" 1
expect_out_has "verify rc 2: ERROR rc=2" "h1 status ERROR rc=2"
expect_out_lacks "verify rc 2: not a FAIL row" "h1 status FAIL"
run_d V_RC_BACKUP=124 -- h1
expect_rc "verify rc 124: exit 1" 1
expect_out_has "verify rc 124: ERROR rc=124" "h1 backup ERROR rc=124"

# ---- access-env ----
run_d V_RC_ACCESS_ENV=2 -- h1
expect_rc "access-env rc 2 alone: exit 0" 0
expect_out_has "access-env rc 2: SKIPPED with the first write-access-env line" "h1 access-env SKIPPED (write-access-env: first problem for access-env)"
expect_out_lacks "access-env rc 2: only the first line" "second stderr line"
run_d V_RC_ACCESS_ENV=1 -- h1
expect_rc "access-env rc 1: exit 1" 1
expect_out_has "access-env rc 1 is FAIL" "h1 access-env FAIL (write-access-env: first problem for access-env)"
run_d V_RC_ACCESS_ENV=255 -- h1
expect_rc "access-env rc 255: exit 1" 1
expect_out_has "access-env rc 255 is ERROR rc=255" "h1 access-env ERROR rc=255"
for c in ingress data backup jobs status admin test-instance; do
  expect_out_has "access-env 255 short-circuits $c" "h1 $c ERROR rc=255"
done
expect_eq "access-env 255: no further stub calls for the host" "$(calls | wc -l | tr -d ' ')" "3"

# ---- short-circuit on 255 and 124, second host still checked ----
for src in 255 124 137; do
  run_d V_RC_DEPLOY_USER=$src -- all
  expect_rc "short-circuit $src: exit 1" 1
  expect_out_has "short-circuit $src: first component" "h1 deploy-user ERROR rc=$src"
  expect_out_has "short-circuit $src: last component of the host" "h1 test-instance ERROR rc=$src"
  expect_eq "short-circuit $src: h1 got one call" "$(calls | grep -c -- '--host h1')" "1"
  expect_out_has "short-circuit $src: the second host is fully checked (data)" "h2 data PASS"
  expect_out_has "short-circuit $src: the second host is fully checked (jobs)" "h2 jobs PASS"
done

# ---- all across two aliases ----
run_d -- all
expect_rc "all: exit 0" 0
expect_out_has "all: h1 reported" "h1 admin PASS"
expect_out_has "all: h2 reported" "h2 data PASS"
expect_eq "all: twelve verify calls" "$(calls | wc -l | tr -d ' ')" "12"
run_d -- h2
expect_rc "single alias: exit 0" 0
expect_eq "single alias: only that host is called" "$(calls | grep -c -- '--host h1')" "0"
expect_eq "single alias: its two verifies ran" "$(calls | grep -c -- '--host h2')" "2"
run_d V_RC_JOBS=3 -- h1
expect_rc "other rc: exit 1" 1
expect_out_has "other rc: ERROR rc=3" "h1 jobs ERROR rc=3"
expect_out_has "other rc: no short-circuit" "h1 status PASS"
run_d V_RC_JOBS=1 V_OUT_JOBS='' -- h1
expect_out_has "FAIL with no stdout is a bare FAIL" "h1 jobs FAIL"
run_d V_RC_JOBS=255 V_ERR_JOBS='ssh: connect refused\n' -- h1
expect_out_has "an ssh error keeps its stderr reason" "h1 jobs ERROR rc=255 (ssh: connect refused)"
run_d V_RC_ACCESS_ENV=2 V_RC_JOBS=1 -- h1
expect_rc "SKIPPED beside a FAIL still exits 1" 1
printf '# only comments\n' > "$T_TMP/empty-hosts.txt"
run_d HOSTS_FILE="$T_TMP/empty-hosts.txt" -- all
expect_rc "all with an empty hosts file is a usage-class error" 2
run_d -- nope
expect_rc "unknown alias: usage-class error" 2
run_d --
expect_rc "no argument: usage error" 2
mkhosts() { printf '%s\n' "$@" > "$T_TMP/bad-hosts.txt"; }
mkhosts "bad1 jobs nosuchcomp"
run_d HOSTS_FILE="$T_TMP/bad-hosts.txt" -- bad1
expect_rc "an unknown component exits 2" 2
expect_out_has "an unknown component is named" "unknown component 'nosuchcomp'"
expect_eq "an unknown component: no call" "$(calls)" ""
mkhosts "dup jobs" "dup data"
run_d HOSTS_FILE="$T_TMP/bad-hosts.txt" -- dup
expect_rc "a duplicate alias exits 2" 2
expect_out_has "a duplicate alias is named" "duplicate alias 'dup'"
expect_eq "a duplicate alias: no call" "$(calls)" ""
mkhosts "all jobs"
run_d HOSTS_FILE="$T_TMP/bad-hosts.txt" -- all
expect_rc "the reserved alias all exits 2" 2
expect_out_has "the reserved alias is named" "reserved"
expect_eq "the reserved alias: no call" "$(calls)" ""
mkhosts "Bad_Alias jobs"
run_d HOSTS_FILE="$T_TMP/bad-hosts.txt" -- Bad_Alias
expect_rc "an alias outside the pattern exits 2" 2
expect_out_has "a bad alias is named" "bad alias 'Bad_Alias'"
expect_eq "a bad alias: no call" "$(calls)" ""
run_d -- Bad_Alias
expect_rc "a bad alias argument exits 2" 2
expect_out_has "a bad alias argument is named" "bad alias 'Bad_Alias'"
expect_eq "a bad alias argument: no call" "$(calls)" ""

# ---- cwd: the access-env check runs in the repo root ----
RUN_CWD="$T_TMP/ok"
run_d -- h1
RUN_CWD="$T_TMP"
expect_eq "access-env runs in the repo root" "$(cat "$CWD_LOG")" "$(cd "$REPO" && pwd)"

# ---- pre-flight WARN cases still run and exit 0 ----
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
  run_d -- h1
  expect_rc "pre-flight: $scenario still runs and exits 0" 0
  expect_out_has "pre-flight: $scenario prints WARN naming the state" "WARN: the checkout is $scenario"
  expect_eq "pre-flight: $scenario runs all ten verifies" "$(calls | wc -l | tr -d ' ')" "10"
done
scratch_repo "$T_TMP/pf-nofetch"
REPO="$T_TMP/pf-nofetch/repo"
rm -rf "$T_TMP/pf-nofetch/origin.git"
run_d -- h1
expect_rc "pre-flight: a failed fetch still runs and exits 0" 0
expect_out_has "pre-flight: fetch-failed WARN" "WARN: the checkout is fetch-failed"
REPO="$T_TMP/ok/repo"
run_d -- h1
expect_out_lacks "a current checkout prints no WARN" "WARN:"

# ---- timeouts are enforced (a dropped wrapper fails on rc and elapsed time) ----
run_d HOST_VERIFY_TIMEOUT=1 V_SLEEP_JOBS=1 -- h1
expect_rc "a hanging verify: exit 1" 1
expect_out_has "a hanging verify is ERROR rc=124" "h1 jobs ERROR rc=124"
expect_out_has "a hanging verify short-circuits the rest" "h1 status ERROR rc=124"
if [ "$elapsed" -lt 15 ]; then _pass; else _fail "a hanging verify ends within a few seconds" "took ${elapsed}s"; fi
shim="$T_TMP/gitshim"
mkdir -p "$shim"
printf '#!/bin/sh\ncase " $* " in *" fetch "*) exec sleep 30 ;; esac\nexec %s "$@"\n' "$real_git" > "$shim/git"
chmod +x "$shim/git"
run_d PATH="$shim:$PATH" HOST_FETCH_TIMEOUT=1 -- h1
expect_rc "a hung fetch still runs and exits 0" 0
expect_out_has "a hung fetch prints WARN fetch-failed" "WARN: the checkout is fetch-failed"
if [ "$elapsed" -lt 15 ]; then _pass; else _fail "a hung fetch ends within a few seconds" "took ${elapsed}s"; fi

t_finish
