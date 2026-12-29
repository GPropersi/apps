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
for stub in install-deploy-user.sh install-claude-access.sh install-ingress.sh install-data.sh install-jobs.sh install-status.sh install-admin.sh install-backup.sh verify-egress.sh verify-ingress.sh write-access-env.sh converge.sh drift.sh; do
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
# host-converge: CONFIRM and PUBKEY_FILE map to flags only when set; the alias is the last word
conv_run() { # [VAR=value...]
  rm -f "$stub_argv"
  run_cmd env -u ARGS -u CONFIRM -u PUBKEY_FILE STUB_ARGV="$stub_argv" "$@" make -s -C "$stub_tree" host-converge HOST=alias
}
conv_run
expect_rc "stub run: converge, CONFIRM and PUBKEY_FILE unset" 0
expect_eq "converge: no flags when CONFIRM and PUBKEY_FILE are unset" "$(cat "$stub_argv")" "alias"
for cv in data ingress data,ingress; do
  conv_run CONFIRM="$cv"
  expect_rc "stub run: converge, CONFIRM=$cv" 0
  expect_eq "converge: CONFIRM=$cv is forwarded as --confirm" "$(cat "$stub_argv")" "--confirm $cv alias"
done
conv_run PUBKEY_FILE=k
expect_eq "converge: PUBKEY_FILE is forwarded as --pubkey-file" "$(cat "$stub_argv")" "--pubkey-file k alias"
conv_run CONFIRM=data PUBKEY_FILE=k
expect_eq "converge: argv is converge.sh [--confirm L] [--pubkey-file P] alias" "$(cat "$stub_argv")" "--confirm data --pubkey-file k alias"
for cv in all data,jobs "data ingress" x; do
  conv_run CONFIRM="$cv"
  expect_rc "converge: CONFIRM='$cv' is a usage error" 2
  expect_out_has "converge: CONFIRM='$cv' prints usage" "usage: make host-converge HOST="
  expect_eq "converge: CONFIRM='$cv' runs no script" "$([ -e "$stub_argv" ] && echo ran || echo none)" "none"
done
# host-drift: the alias (or all) is the only argument
rm -f "$stub_argv"
run_cmd env -u ARGS STUB_ARGV="$stub_argv" make -s -C "$stub_tree" host-drift HOST=alias
expect_rc "stub run: drift, alias" 0
expect_eq "drift: forwards the alias" "$(cat "$stub_argv")" "alias"
rm -f "$stub_argv"
run_cmd env -u ARGS STUB_ARGV="$stub_argv" make -s -C "$stub_tree" host-drift HOST=all
expect_rc "stub run: drift, all" 0
expect_eq "drift: forwards all" "$(cat "$stub_argv")" "all"
run_cmd env -u HOST make -s -C "$root" host-drift
expect_out_has "drift without HOST prints the usage line" "usage: make host-drift HOST="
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

run_cmd env ARGS='put-call birthdays settings-restore' make -s -C "$stub_tree" host-test HOST=alias
expect_rc "host-test put-call is not an ARGS verb (usage error)" 2
expect_eq "host-test put-call makes no ssh call" "$(t_calls)" ""

# host-test up: a scratch git tree holds the real host-test.sh and fixture checker plus the three real birthdays fixtures;
# docker, ssh and the installer are stubbed (own PATH dir) so the exact ssh sequence can be asserted.
up_tree="$T_TMP/up-tree"
up_bin="$T_TMP/up-bin"
rm -rf "$up_tree" "$up_bin"
mkdir -p "$up_bin" "$up_tree/platform/host" "$up_tree/platform/lint" "$up_tree/platform/testinstance/sink" \
  "$up_tree/platform/testinstance/fakeaccess" "$up_tree/apps/birthdays/testdata/calls"
cp -- "$root/platform/host/host-test.sh" "$up_tree/platform/host/host-test.sh"
cp -- "$root/platform/lint/check-call-fixtures.sh" "$up_tree/platform/lint/check-call-fixtures.sh"
printf '#!/usr/bin/env bash\nprintf "install-stub %%s\\n" "$*" >> "$CALL_LOG"\n' > "$up_tree/platform/host/install-test-instance.sh"
chmod +x "$up_tree/platform/host/install-test-instance.sh"
printf 'name: birthdays\n' > "$up_tree/apps/birthdays/app.yaml"
printf 'FROM scratch\n' > "$up_tree/apps/birthdays/Dockerfile"
printf 'FROM scratch\n' > "$up_tree/platform/testinstance/sink/Dockerfile"
printf 'FROM scratch\n' > "$up_tree/platform/testinstance/fakeaccess/Dockerfile"
cp -- "$root"/apps/birthdays/testdata/calls/*.json "$up_tree/apps/birthdays/testdata/calls/"
up_id="sha256:$(printf 'a%.0s' {1..64})"
cat > "$up_bin/docker" <<'EOF'
#!/usr/bin/env bash
printf 'docker' >> "$CALL_LOG"
for a in "$@"; do printf ' %s' "$a" >> "$CALL_LOG"; done
printf '\n' >> "$CALL_LOG"
if [ "$1 $2" = "image inspect" ]; then printf '%s\n' "$UP_ID"; fi
exit 0
EOF
cat > "$up_bin/ssh" <<'EOF'
#!/usr/bin/env bash
printf 'ssh' >> "$CALL_LOG"
for a in "$@"; do printf ' %s' "$a" >> "$CALL_LOG"; done
printf '\n' >> "$CALL_LOG"
case " $* " in
  *" put-call "*) printf 'stdin-sum %s\n' "$(sha256sum | cut -d' ' -f1)" >> "$CALL_LOG" ;;
  *) cat > /dev/null ;;
esac
case " $* " in
  *" image inspect "*) printf '%s\n' "$UP_ID" ;;
  *" put-call "*) if [ -n "${SSH_FAIL_NAME:-}" ] && [[ " $* " == *" $SSH_FAIL_NAME "* ]]; then echo "remote refused" >&2; exit 1; fi ;;
esac
exit 0
EOF
chmod +x "$up_bin/docker" "$up_bin/ssh"
git -C "$up_tree" init -q -b main
git -C "$up_tree" add -A
git -C "$up_tree" -c user.name=t -c user.email=t@example.test commit -q -m base
up_sha="$(git -C "$up_tree" rev-parse HEAD)"
HT="$up_tree/platform/host/host-test.sh"
ssh_pre="ssh -o BatchMode=yes -- alias sudo -n /opt/platform/test-instance/test-instance.sh"
up_run() { run_cmd env PATH="$up_bin:$PATH" UP_ID="$up_id" "$@" bash "$HT" --host alias up birthdays; }

t_reset_calls
up_run
expect_rc "host-test up with the three birthdays fixtures succeeds" 0
expect_eq "up runs the installed up, then one put-call per fixture in name order, and no down" \
  "$(grep -E "test-instance.sh (up|put-call|down)" "$CALL_LOG")" \
  "$ssh_pre up birthdays --image $up_id --sink-image $up_id --access-image $up_id --ref $up_sha
$ssh_pre put-call birthdays date-labelled
$ssh_pre put-call birthdays settings-restore
$ssh_pre put-call birthdays settings-send-hour-15"
want_sums=""
for n in date-labelled settings-restore settings-send-hour-15; do
  want_sums="$want_sums$(printf 'stdin-sum %s\n' "$(sha256sum < "$up_tree/apps/birthdays/testdata/calls/$n.json" | cut -d' ' -f1)")"$'\n'
done
expect_eq "each put-call receives its own fixture body on stdin" "$(grep '^stdin-sum ' "$CALL_LOG")"$'\n' "$want_sums"
expect_eq "the ssh calls are exactly probe, up and three put-calls (no load, no down, no other verb)" "$(grep -c '^ssh ' "$CALL_LOG")" "5"
expect_eq "the installer runs once, before the first build" "$(grep -n -E '^(install-stub|docker build)' "$CALL_LOG" | head -n 1 | sed 's/^[0-9]*://')" "install-stub install --host alias"

# a failing second put-call stops up: non-zero, the fixture is named, no later fixture, no down
t_reset_calls
up_run SSH_FAIL_NAME=settings-restore
if [ "$rc" -ne 0 ]; then _pass; else _fail "a failing put-call makes up exit non-zero" "rc=0"; fi
expect_out_has "the failing fixture is named" "shipping call fixture 'settings-restore' failed"
expect_out_has "the instance is reported still up" "still up"
expect_calls_has "the first fixture was shipped" "put-call birthdays date-labelled"
expect_calls_has "the failing fixture was attempted" "put-call birthdays settings-restore"
expect_calls_lacks "no later fixture is shipped" "put-call birthdays settings-send-hour-15"
expect_calls_lacks "no down runs after a failed put-call" "test-instance.sh down"

# an invalid fixture stops up before any ssh, install or build, naming the file
printf '{"send_hour":' > "$up_tree/apps/birthdays/testdata/calls/settings-restore.json"
t_reset_calls
up_run
expect_rc "an invalid-JSON fixture stops up" 1
expect_out_has "the invalid fixture is named" "settings-restore.json"
expect_eq "no ssh, install or build ran for an invalid fixture" "$(t_calls)" ""
{ printf '{"a":"'; head -c 4100 /dev/zero | tr '\0' 'x'; printf '"}'; } > "$up_tree/apps/birthdays/testdata/calls/settings-restore.json"
up_run
expect_rc "an oversize fixture stops up" 1
expect_out_has "the oversize fixture is named" "settings-restore.json"
expect_eq "no ssh, install or build ran for an oversize fixture" "$(t_calls)" ""
git -C "$up_tree" checkout -q -- apps/birthdays/testdata/calls/settings-restore.json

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
    # A here-string, not a pipe: `grep -q` exits at its first match and a still-writing printf would die of SIGPIPE,
    # which pipefail turns into a false "missing".
    grep -qxF -- "$t" <<< "$help_targets" || printf '%s\n' "$t"
  done < <(grep -oE '(^|`)make [a-z][a-z0-9_-]*' "$file" | sed -E 's/^`?make //' | sort -u)
}
expect_eq "every make target named in templates/README.md is in make help" "$(undocumented_targets "$root/templates/README.md")" ""
printf 'Run `make no-such-target` now.\n' > "$mutant"
expect_eq "a fake make target in a README is reported" "$(undocumented_targets "$mutant")" "no-such-target"
printf 'make no-such-target NAME=x\n' > "$mutant"
expect_eq "a fake make target at a line start is reported" "$(undocumented_targets "$mutant")" "no-such-target"
printf 'Run `make app-templ` and `make lint`.\n' > "$mutant"
expect_eq "real make targets are not reported" "$(undocumented_targets "$mutant")" ""

# make accept: the argument checks refuse before anything starts (a valid call would start the real stack, so only refusals run;
# make -n shows what a valid call hands to accept-run.sh).
accept_refused() {
  run_cmd env -u APP -u SCENARIO -u TRIVIAL "$@" make -s -C "$root" accept
}
accept_refused APP=
expect_rc "make accept without APP is refused" 2
expect_out_has "make accept without APP prints usage" "usage: make accept APP=<name>"
accept_refused APP=Bad_App
expect_rc "make accept with a bad APP is refused" 2
accept_refused APP=birthdays SCENARIO=a TRIVIAL=1
expect_rc "make accept with SCENARIO and TRIVIAL together is refused" 2
accept_refused APP=birthdays TRIVIAL=2
expect_rc "make accept with TRIVIAL=2 is refused" 2
accept_refused APP=birthdays SCENARIO=Bad
expect_rc "make accept with a bad SCENARIO is refused" 2
run_cmd env -u SCENARIO APP=birthdays TRIVIAL=1 make -n -s -C "$root" accept
expect_rc "make -n accept with APP and TRIVIAL=1 works" 0
expect_out_has "a valid accept call hands --trivial to accept-run.sh" 'set -- "$@" --trivial'

t_finish
