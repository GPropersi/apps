#!/usr/bin/env bash
# Tests for the live-host make targets (host-*): each must exit non-zero with a usage message when HOST is unset,
# before any script or ssh runs. ssh is stubbed on PATH and its call log is asserted empty, so nothing touches a host.
# Targets are discovered from the Makefile, so a new host-* target is covered automatically.
# SC1091: lib.sh is sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh.
# SC2016: the make recipe text is matched literally, so it is single-quoted on purpose.
# shellcheck disable=SC1091,SC2016,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
root="$(cd "$here/../.." && pwd)"
# Scratch `make test*` runs use ENVU (from lib.sh), so they start without the outer runner, hostq and knob variables.

t_init
t_stub ssh 0
t_stub sudo 0

targets=$(grep -oE '^host-[A-Za-z0-9_-]+:' "$root/Makefile" | tr -d ':')
n=$(printf '%s\n' "$targets" | grep -c .)
expect_eq "at least the six known live-host targets exist" "$([ "$n" -ge 6 ] && echo yes || echo no)" "yes"

for tgt in $targets; do
  t_reset_calls
  run_cmd env -u HOST -u ARGS make -s -C "$root" "$tgt"
  if [ "$rc" -ne 0 ]; then _pass; else _fail "$tgt without HOST exits non-zero" "rc=0"; fi
  expect_out_has "$tgt without HOST prints usage" "usage: make $tgt HOST="
  expect_eq "$tgt without HOST made no ssh or sudo call" "$(t_calls)" ""

  t_reset_calls
  run_cmd env -u ARGS HOST= make -s -C "$root" "$tgt"
  if [ "$rc" -ne 0 ]; then _pass; else _fail "$tgt with empty HOST exits non-zero" "rc=0"; fi
  expect_out_has "$tgt with empty HOST prints usage" "usage: make $tgt HOST="
  expect_eq "$tgt with empty HOST made no ssh or sudo call" "$(t_calls)" ""
done

# Dry runs with HOST set: the printed recipe must hand ARGS (or the default mode) and --host to the right script.
# make -n prints the recipe lines without running them, so nothing reaches ssh or a host.
dry_case() {
  local label="$1" tgt="$2" script_name="$3"
  shift 3
  t_reset_calls
  run_cmd env -u ARGS "$@" make -n -s -C "$root" "$tgt" HOST=alias
  expect_rc "dry run: $label" 0
  expect_out_has "dry run runs the right script: $label" "platform/host/$script_name"
  expect_out_has "dry run passes --host with the alias: $label" '--host "$HOST"'
  expect_eq "dry run made no ssh or sudo call: $label" "$(t_calls)" ""
}
dry_case "test instance" host-test host-test.sh
dry_case "deploy-user, ARGS unset" host-deploy-user install-deploy-user.sh
dry_case "claude-access, ARGS unset" host-claude-access install-claude-access.sh
dry_case "deploy-user with ARGS" host-deploy-user install-deploy-user.sh ARGS='install --pubkey-file k'
dry_case "claude-access with ARGS" host-claude-access install-claude-access.sh ARGS='install --pubkey-file k'
dry_case "verify-egress with ARGS" host-verify-egress verify-egress.sh ARGS='--probe'
dry_case "verify-ingress with ARGS" host-verify-ingress verify-ingress.sh ARGS='--domain example.test'
dry_case "ingress, ARGS unset" host-ingress install-ingress.sh
dry_case "ingress with ARGS" host-ingress install-ingress.sh ARGS='verify --live --hold'
dry_case "access-env, ARGS unset" host-access-env write-access-env.sh
dry_case "access-env with ARGS" host-access-env write-access-env.sh ARGS='--check'
dry_case "access-user with ARGS" host-access-user access-user.sh ARGS='ls'
dry_case "data, ARGS unset" host-data install-data.sh
dry_case "data with ARGS" host-data install-data.sh ARGS='verify'
dry_case "jobs, ARGS unset" host-jobs install-jobs.sh
dry_case "jobs with ARGS" host-jobs install-jobs.sh ARGS='verify'
dry_case "status, ARGS unset" host-status install-status.sh
dry_case "status with ARGS" host-status install-status.sh ARGS='verify'
dry_case "admin, ARGS unset" host-admin install-admin.sh
dry_case "admin with ARGS" host-admin install-admin.sh ARGS='install'
dry_case "backup, ARGS unset" host-backup install-backup.sh
dry_case "backup with ARGS" host-backup install-backup.sh ARGS='verify'
# make -n leaves the shell expansion of ARGS unexpanded, so the real recipes run here against stub scripts in a
# scratch tree that record their argv; nothing reaches ssh or a host.
stub_tree="$T_TMP/stub-tree"
rm -rf "$stub_tree"
mkdir -p "$stub_tree/platform/host"
cp -- "$root/Makefile" "$stub_tree/Makefile"
for stub in install-deploy-user.sh install-claude-access.sh install-ingress.sh install-data.sh install-jobs.sh install-status.sh install-admin.sh install-backup.sh verify-egress.sh verify-ingress.sh write-access-env.sh; do
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" > "$STUB_ARGV"\n' > "$stub_tree/platform/host/$stub"
  chmod +x "$stub_tree/platform/host/$stub"
done
stub_argv="$T_TMP/stub-argv.txt"
stub_run() { # target [ARGS value; omit to leave ARGS unset]
  rm -f "$stub_argv"
  if [ "$#" -ge 2 ]; then
    run_cmd env STUB_ARGV="$stub_argv" ARGS="$2" make -s -C "$stub_tree" "$1" HOST=alias
  else
    run_cmd env -u ARGS STUB_ARGV="$stub_argv" make -s -C "$stub_tree" "$1" HOST=alias
  fi
}
stub_run host-deploy-user
expect_rc "stub run: deploy-user, ARGS unset" 0
expect_eq "ARGS unset: the default mode is status" "$(cat "$stub_argv")" "status --host alias"
stub_run host-claude-access
expect_eq "ARGS unset: claude-access defaults to status" "$(cat "$stub_argv")" "status --host alias"
stub_run host-deploy-user 'install --pubkey-file k'
expect_rc "stub run: deploy-user, ARGS set" 0
expect_eq "ARGS set: deploy-user receives ARGS then --host" "$(cat "$stub_argv")" "install --pubkey-file k --host alias"
stub_run host-claude-access 'install --pubkey-file k'
expect_eq "ARGS set: claude-access receives ARGS then --host" "$(cat "$stub_argv")" "install --pubkey-file k --host alias"
stub_run host-ingress
expect_rc "stub run: ingress, ARGS unset" 0
expect_eq "ARGS unset: ingress defaults to status" "$(cat "$stub_argv")" "status --host alias"
stub_run host-ingress 'verify --live --hold'
expect_eq "ARGS set: ingress receives ARGS then --host" "$(cat "$stub_argv")" "verify --live --hold --host alias"
stub_run host-access-env
expect_rc "stub run: access-env, ARGS unset" 0
expect_eq "ARGS unset: access-env gets only --host" "$(cat "$stub_argv")" "--host alias"
stub_run host-access-env '--force'
expect_eq "ARGS set: access-env receives ARGS then --host" "$(cat "$stub_argv")" "--force --host alias"
stub_run host-data
expect_rc "stub run: data, ARGS unset" 0
expect_eq "ARGS unset: data defaults to status" "$(cat "$stub_argv")" "status --host alias"
stub_run host-data 'install'
expect_eq "ARGS set: data receives ARGS then --host" "$(cat "$stub_argv")" "install --host alias"
stub_run host-jobs
expect_rc "stub run: jobs, ARGS unset" 0
expect_eq "ARGS unset: jobs defaults to status" "$(cat "$stub_argv")" "status --host alias"
stub_run host-jobs 'install'
expect_eq "ARGS set: jobs receives ARGS then --host" "$(cat "$stub_argv")" "install --host alias"
stub_run host-status
expect_rc "stub run: status, ARGS unset" 0
expect_eq "ARGS unset: status defaults to status" "$(cat "$stub_argv")" "status --host alias"
stub_run host-status 'install'
expect_eq "ARGS set: status receives ARGS then --host" "$(cat "$stub_argv")" "install --host alias"
stub_run host-admin
expect_rc "stub run: admin, ARGS unset" 0
expect_eq "ARGS unset: admin defaults to status" "$(cat "$stub_argv")" "status --host alias"
stub_run host-admin 'install'
expect_eq "ARGS set: admin receives ARGS then --host" "$(cat "$stub_argv")" "install --host alias"
stub_run host-backup
expect_rc "stub run: backup, ARGS unset" 0
expect_eq "ARGS unset: backup defaults to status" "$(cat "$stub_argv")" "status --host alias"
stub_run host-backup 'run-now'
expect_eq "ARGS set: backup receives ARGS then --host" "$(cat "$stub_argv")" "run-now --host alias"
stub_run host-verify-egress '--probe'
expect_eq "ARGS reaches verify-egress" "$(cat "$stub_argv")" "--probe --host alias"
stub_run host-verify-egress
expect_eq "ARGS unset: verify-egress gets only --host" "$(cat "$stub_argv")" "--host alias"
stub_run host-verify-ingress '--domain example.test'
expect_eq "ARGS set: verify-ingress receives ARGS then --host" "$(cat "$stub_argv")" "--domain example.test --host alias"
stub_run host-verify-ingress
expect_eq "ARGS unset: verify-ingress gets only --host (no domain default)" "$(cat "$stub_argv")" "--host alias"

# host-app-ls: ssh is stubbed (argv logged, output and rc from env), app-ls.sh is a stub that records that it ran
# and the live file it was handed. The exact ssh argv is asserted.
mkdir -p "$stub_tree/platform/registry"
printf '#!/usr/bin/env bash\nprintf "ran %%s\\n" "$*" >> "$APP_LS_LOG"\ncat "$2" >> "$APP_LS_LOG"\nexit "${APP_LS_RC:-0}"\n' > "$stub_tree/platform/registry/app-ls.sh"
chmod +x "$stub_tree/platform/registry/app-ls.sh"
printf '#!/usr/bin/env bash\nprintf "ssh" >> "$CALL_LOG"\nfor a in "$@"; do printf " %%s" "$a" >> "$CALL_LOG"; done\nprintf "\\n" >> "$CALL_LOG"\nprintf "%%s" "${SSH_STUB_OUT-}"\nif [ "${SSH_STUB_RC:-0}" -ne 0 ]; then echo "remote platform ls refused ZQXD1" >&2; fi\nexit "${SSH_STUB_RC:-0}"\n' > "$STUB_BIN/ssh"
chmod +x "$STUB_BIN/ssh"
app_ls_log="$T_TMP/app-ls.log"
host_app_ls() { # ssh-rc ssh-stdout [app-ls-rc]
  : > "$app_ls_log"
  t_reset_calls
  run_cmd env APP_LS_LOG="$app_ls_log" SSH_STUB_RC="$1" SSH_STUB_OUT="$2" APP_LS_RC="${3:-0}" make -s -C "$stub_tree" host-app-ls HOST=alias
}
host_app_ls 0 $'myapp\trunning\thealthy\n'
expect_rc "host-app-ls with a working ssh" 0
expect_eq "host-app-ls invokes exactly ssh <alias> sudo -n /usr/local/bin/platform ls" "$(t_calls)" "ssh alias sudo -n /usr/local/bin/platform ls"
expect_out_has_text "$(cat "$app_ls_log")" $'myapp\trunning\thealthy' "host-app-ls hands the remote output to app-ls.sh --live-from"
expect_out_has_text "$(cat "$app_ls_log")" "--live-from" "host-app-ls calls app-ls.sh with --live-from"
host_app_ls 0 ""
expect_rc "host-app-ls with empty live output and rc 0 is accepted" 0
expect_out_has_text "$(cat "$app_ls_log")" "ran --live-from" "an empty live file still reaches app-ls.sh"
host_app_ls 255 "partial"
if [ "$rc" -ne 0 ]; then _pass; else _fail "host-app-ls with a failing ssh exits non-zero" "rc=0"; fi
expect_out_has "a failing ssh shows the remote error" "ZQXD1"
expect_out_has "a failing ssh says no table was printed" "no table printed"
expect_eq "a failing ssh never reaches app-ls.sh" "$(cat "$app_ls_log")" ""
host_app_ls 0 "x" 1
if [ "$rc" -ne 0 ]; then _pass; else _fail "host-app-ls propagates a non-zero app-ls.sh" "rc=0"; fi
# app-ls ignores HOST: it never calls ssh.
t_reset_calls
run_cmd env HOST=alias make -s -C "$root" app-ls
expect_rc "make app-ls offline" 0
expect_eq "app-ls with HOST set makes no ssh call" "$(t_calls)" ""
t_stub ssh 0

# host-restore: ssh is stubbed and its exact argv asserted; ARGS words reach restore.sh as separate arguments, and
# nothing else (no streamed script, no env file) is involved.
t_reset_calls
run_cmd env -u ARGS make -s -C "$stub_tree" host-restore HOST=alias
expect_eq "host-restore with ARGS unset passes no arguments to restore.sh" "$(t_calls)" "ssh -o BatchMode=yes -- alias sudo -n /opt/platform/backup/restore.sh"
t_reset_calls
run_cmd env ARGS='list' make -s -C "$stub_tree" host-restore HOST=alias
expect_eq "host-restore list argv" "$(t_calls)" "ssh -o BatchMode=yes -- alias sudo -n /opt/platform/backup/restore.sh list"
t_reset_calls
run_cmd env ARGS='app myapp --into myapp_restored' make -s -C "$stub_tree" host-restore HOST=alias
expect_eq "host-restore app argv" "$(t_calls)" "ssh -o BatchMode=yes -- alias sudo -n /opt/platform/backup/restore.sh app myapp --into myapp_restored"

# host-app-rm: the same shape as host-restore (ssh stubbed, exact argv asserted), pointing at rm-db.sh
t_reset_calls
run_cmd env -u HOST -u ARGS make -s -C "$stub_tree" host-app-rm
expect_rc "host-app-rm without HOST is a usage error" 2
expect_eq "host-app-rm without HOST makes no ssh call" "$(t_calls)" ""
t_reset_calls
run_cmd env ARGS='myapp --confirm myapp --stop' make -s -C "$stub_tree" host-app-rm HOST=alias
expect_eq "host-app-rm argv" "$(t_calls)" "ssh -o BatchMode=yes -- alias sudo -n /opt/platform/data/rm-db.sh myapp --confirm myapp --stop"

# host-test: the real host-test.sh runs in the stub tree against the stub ssh; ARGS words reach the host script as separate
# arguments in exactly one ssh call, and nothing runs without HOST.
cp -- "$root/platform/host/host-test.sh" "$stub_tree/platform/host/host-test.sh"
t_reset_calls
run_cmd env -u HOST ARGS='status' make -s -C "$stub_tree" host-test
expect_rc "host-test without HOST is a usage error" 2
expect_out_has "host-test without HOST prints the usage line" "usage: make host-test HOST="
expect_eq "host-test without HOST makes no ssh call" "$(t_calls)" ""
t_reset_calls
run_cmd env ARGS='job-run birthdays reminder-scan --at 2026-12-15T07:00:00-08:00' make -s -C "$stub_tree" host-test HOST=alias
expect_rc "host-test job-run passes through" 0
expect_eq "host-test job-run argv" "$(t_calls)" "ssh -o BatchMode=yes -- alias sudo -n /opt/platform/test-instance/test-instance.sh job-run birthdays reminder-scan --at 2026-12-15T07:00:00-08:00"
t_reset_calls
run_cmd env ARGS='down' make -s -C "$stub_tree" host-test HOST=alias
expect_eq "host-test down is one ssh call with no install first" "$(t_calls)" "ssh -o BatchMode=yes -- alias sudo -n /opt/platform/test-instance/test-instance.sh down"
t_reset_calls
run_cmd env ARGS='status' make -s -C "$stub_tree" host-test HOST=alias
expect_eq "host-test status argv" "$(t_calls)" "ssh -o BatchMode=yes -- alias sudo -n /opt/platform/test-instance/test-instance.sh status"
t_reset_calls
run_cmd env -u ARGS make -s -C "$stub_tree" host-test HOST=alias
expect_rc "host-test with no ARGS is a usage error" 2
expect_eq "host-test with no ARGS makes no ssh call" "$(t_calls)" ""

# make test on scratch trees: a failing test fails the run, a passing tree passes, an empty tree is an error.
scratch_make() {
  local dir="$1"
  rm -rf "$dir"
  mkdir -p "$dir/platform/test"
  cp -- "$root/Makefile" "$dir/Makefile"
  cp -- "$root/platform/test/run.sh" "$dir/platform/test/run.sh"
}
scratch="$T_TMP/scratch-pass"
scratch_make "$scratch"
printf '#!/usr/bin/env bash\nexit 0\n' > "$scratch/platform/test_ok.sh"
run_cmd "${ENVU[@]}" make -s -C "$scratch" test
expect_rc "make test with only a passing test" 0

scratch="$T_TMP/scratch-mixed"
scratch_make "$scratch"
printf '#!/usr/bin/env bash\nexit 0\n' > "$scratch/platform/test_ok.sh"
printf '#!/usr/bin/env bash\nexit 1\n' > "$scratch/platform/test_bad.sh"
run_cmd "${ENVU[@]}" make -s -C "$scratch" test
# make reports a failed recipe as status 2
expect_rc "make test with one failing test fails" 2
expect_out_has "the failing test was run" "test_bad.sh"
expect_out_has "the passing test was run too" "test_ok.sh"

scratch="$T_TMP/scratch-empty"
scratch_make "$scratch"
run_cmd "${ENVU[@]}" make -s -C "$scratch" test
expect_rc "make test with no tests is an error" 2
expect_out_has "the empty tree names what is missing" "no test_*.sh found"

# An app's tests run too: apps/<name>/test_*.sh is discovered, and make test-app runs only that app's files.
scratch="$T_TMP/scratch-apps"
scratch_make "$scratch"
mkdir -p "$scratch/apps/foo" "$scratch/apps/foo-bar"
printf '#!/usr/bin/env bash\nexit 0\n' > "$scratch/apps/foo/test_a.sh"
printf '#!/usr/bin/env bash\nexit 1\n' > "$scratch/apps/foo-bar/test_b.sh"
run_cmd "${ENVU[@]}" make -s -C "$scratch" test
expect_rc "make test runs app tests and fails on a failing app test" 2
expect_out_has "make test ran apps/foo-bar" "== apps/foo-bar/test_b.sh"
run_cmd "${ENVU[@]}" make -s -C "$scratch" test-app APP=foo
expect_rc "make test-app runs one app" 0
expect_out_has "test-app ran foo's test" "== apps/foo/test_a.sh"
expect_out_lacks "test-app did not run foo-bar's test" "foo-bar"
run_cmd "${ENVU[@]}" make -s -C "$scratch" test-app APP=foo-bar
expect_rc "make test-app fails on a failing app test" 2
expect_out_has "test-app ran foo-bar's failing test" "== apps/foo-bar/test_b.sh"
printf '#!/usr/bin/env bash\nexit 0\n' > "$scratch/apps/foo-bar/test_b.sh"
run_cmd "${ENVU[@]}" make -s -C "$scratch" test
expect_rc "make test passes once every app test passes" 0
run_cmd "${ENVU[@]}" make -s -C "$scratch" test-app APP=foo-bar
expect_rc "make test-app passes once the app test passes" 0
run_cmd "${ENVU[@]}" make -s -C "$scratch" test-app APP=nope
expect_rc "make test-app with an app without tests is an error" 2
run_cmd "${ENVU[@]}" make -s -C "$scratch" test-app APP='../x'
expect_rc "make test-app with an invalid name is an error" 2
run_cmd "${ENVU[@]}" make -s -C "$scratch" test-app
expect_rc "make test-app without APP is an error" 2
run_cmd "${ENVU[@]}" make -s -C "$scratch" test-app APP=$'foo\n../x'
expect_rc "make test-app with a multi-line APP is an error" 2

# The same pass/fail meaning with TEST_JOBS=8.
run_cmd "${ENVU[@]}" env TEST_JOBS=8 make -s -C "$scratch" test
expect_rc "make test passes with TEST_JOBS=8" 0
printf '#!/usr/bin/env bash\nexit 1\n' > "$scratch/apps/foo-bar/test_b.sh"
run_cmd "${ENVU[@]}" env TEST_JOBS=8 make -s -C "$scratch" test
expect_rc "make test fails with TEST_JOBS=8 on a failing app test" 2
run_cmd "${ENVU[@]}" env TEST_JOBS=8 make -s -C "$scratch" test-app APP=foo
expect_rc "make test-app passes with TEST_JOBS=8" 0
expect_out_lacks "test-app with TEST_JOBS=8 did not run foo-bar's test" "foo-bar"

# No live-host target may be offered in a worktree except the four exempt ones (so branch installers can run before merge, and host-test builds the worktree's own branch): the allowed list in CLAUDE.md is help, lint, test, test-changed, test-app, embed, app-ls, app-new, app-sqlc, app-templ, host-app-ls, host-deploy-user, host-jobs, host-test.
exempt="host-app-ls host-deploy-user host-jobs host-test"
allowed=$(grep -E '^- \*\*Worktree allowed targets:\*\*' "$root/CLAUDE.md" || true)
for want in help lint test test-changed test-app embed app-ls app-new app-sqlc app-templ $exempt; do
  case "$allowed" in
    *"$want"*) _pass ;;
    *) _fail "allowed targets line lists $want" "line missing or renamed" ;;
  esac
done
for tgt in $targets; do
  case " $exempt " in
    *" $tgt "*) continue ;;
  esac
  case "$allowed" in
    *"$tgt"*) _fail "$tgt is not a worktree allowed target" "listed in CLAUDE.md" ;;
    *) _pass ;;
  esac
done

# Every host-* target must be documented in a Commands-table row of CLAUDE.md (a table row line containing
# `make <target>`, not merely a longer target name that starts with it).
missing_rows() { # claude-md-file: prints each discovered target that has no row
  local file="$1" t
  for t in $targets; do
    grep -qE "^[[:space:]]*\|.*make ${t}([^A-Za-z0-9_-]|\$)" "$file" || printf '%s\n' "$t"
  done
}
expect_eq "every host-* target has a Commands row in CLAUDE.md" "$(missing_rows "$root/CLAUDE.md")" ""
# Mutation: a copy of CLAUDE.md without the host-verify-ingress row must be caught, and only that target.
mutant="$T_TMP/CLAUDE.mutant.md"
grep -v 'make host-verify-ingress' "$root/CLAUDE.md" > "$mutant" || true
expect_eq "a target missing its Commands row is reported" "$(missing_rows "$mutant")" "host-verify-ingress"
# A row for a longer target name must not satisfy its prefix.
printf '| x | `make host-ingress-x` |\n' > "$mutant"
case "$(missing_rows "$mutant")" in
  *host-ingress*) _pass ;;
  *) _fail "a longer target name does not satisfy a shorter one" "host-ingress was accepted" ;;
esac
# A non-table mention is not a row.
printf 'Run make host-ingress sometimes.\n' > "$mutant"
case "$(missing_rows "$mutant")" in
  *host-ingress*) _pass ;;
  *) _fail "a prose mention does not count as a Commands row" "host-ingress was accepted" ;;
esac

# Every `make <target>` that templates/README.md names (in backticks, in a code block line, or as a line start) must
# exist in `make help`, so the docs never name a target that was renamed or never added.
help_targets=$(make -s -C "$root" help | awk '{print $1}')
undocumented_targets() { # markdown-file: prints each named make target missing from `make help`
  local file="$1" t
  while IFS= read -r t; do
    printf '%s\n' "$help_targets" | grep -qxF -- "$t" || printf '%s\n' "$t"
  done < <(grep -oE '(^|`)make [a-z][a-z0-9_-]*' "$file" | sed -E 's/^`?make //' | sort -u)
}
expect_eq "every make target named in templates/README.md is in make help" "$(undocumented_targets "$root/templates/README.md")" ""
printf 'Run `make no-such-target` now.\n' > "$mutant"
expect_eq "a fake make target in a README is reported" "$(undocumented_targets "$mutant")" "no-such-target"
printf 'make no-such-target NAME=x\n' > "$mutant"
expect_eq "a fake make target at a line start is reported" "$(undocumented_targets "$mutant")" "no-such-target"
printf 'Run `make app-templ` and `make lint`.\n' > "$mutant"
expect_eq "real make targets are not reported" "$(undocumented_targets "$mutant")" ""

t_finish
