#!/usr/bin/env bash
# Test of platform/host/install-test-instance.sh against a temp root: placement, modes, idempotence, drift detection in
# verify, refusal of a symlinked path, the dropped overrides and the unit contents. systemctl and ssh are stubs.
# shellcheck disable=SC1091,SC2015,SC2034
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"

INSTALLER="$here/install-test-instance.sh"
t_init

ROOTD="$T_TMP/root"
ME="$(id -un):$(id -gn)"
mkdir -p "$ROOTD"
SYSD_STATE="$T_TMP/timer-state"

# systemctl stub: daemon-reload and enable --now are logged; is-enabled/is-active answer from a state file.
cat >"$STUB_BIN/systemctl" <<'EOF'
#!/usr/bin/env bash
printf 'systemctl' >>"$CALL_LOG"
for a in "$@"; do printf ' %s' "$a" >>"$CALL_LOG"; done
printf '\n' >>"$CALL_LOG"
case "$1" in
  enable) : >"$T_TMP/timer-state" ;;
  is-enabled) if [ -e "$T_TMP/timer-state" ]; then echo enabled; exit 0; fi; echo disabled; exit 1 ;;
  is-active) if [ -e "$T_TMP/timer-state" ]; then echo active; exit 0; fi; echo inactive; exit 3 ;;
esac
exit 0
EOF
chmod +x "$STUB_BIN/systemctl"
t_stub ssh 0
for t in docker flock timeout logger; do command -v "$t" >/dev/null 2>&1 || t_stub "$t" 0; done
export T_TMP

inst() {
  env INSTALL_TEST_INSTANCE_TESTING=1 "INSTALL_TEST_INSTANCE_ROOT=$ROOTD" INSTALL_TEST_INSTANCE_SUDO= \
    "INSTALL_TEST_INSTANCE_OWNER=$ME" bash "$INSTALLER" "$@"
}

S="$ROOTD/opt/platform/test-instance/test-instance.sh"
SVC="$ROOTD/etc/systemd/system/platform-test-reap.service"
TMR="$ROOTD/etc/systemd/system/platform-test-reap.timer"

run_cmd inst install
expect_rc "install succeeds" 0
expect_file "the script is placed" "$S"
expect_file "the service unit is placed" "$SVC"
expect_file "the timer unit is placed" "$TMR"
expect_eq "the script is the tracked source" "$(cmp -s "$S" "$here/test-instance.sh" && echo same)" "same"
expect_eq "the service is the tracked source" "$(cmp -s "$SVC" "$here/platform-test-reap.service" && echo same)" "same"
expect_eq "the timer is the tracked source" "$(cmp -s "$TMR" "$here/platform-test-reap.timer" && echo same)" "same"
expect_eq "the script is 0755" "$(stat -c %a "$S")" "755"
expect_eq "the units are 0644" "$(stat -c %a "$SVC")" "644"
expect_eq "the state directory is 0755" "$(stat -c %a "$ROOTD/var/lib/platform/test-instance")" "755"
expect_calls_has "systemd is reloaded" "systemctl daemon-reload"
expect_calls_has "the timer is enabled now" "systemctl enable --now platform-test-reap.timer"
expect_out_has "install reports installed" "install-test-instance: installed"

t_reset_calls
run_cmd inst install
expect_rc "a second install succeeds" 0
expect_out_has "a second install is already installed" "already installed"
expect_out_lacks "a second install changes nothing" "changed:"
expect_calls_lacks "a second install does not reload systemd" "daemon-reload"
expect_calls_lacks "a second install does not re-enable the timer" "enable --now"

run_cmd inst verify
expect_rc "verify passes after install" 0
expect_out_has "verify says all checks passed" "all checks passed"
expect_out_has "verify reports the sudoers env_reset check" "sudoers keeps env_reset"

# a sudoers policy that grants SETENV (or drops env_reset) fails verify, naming the file but not its content
mkdir -p "$ROOTD/etc/sudoers.d"
printf 'deploy ALL=(root) NOPASSWD:SETENV: /opt/platform/test-instance/test-instance.sh\n' >"$ROOTD/etc/sudoers.d/weak"
run_cmd inst verify
expect_rc "verify fails when sudoers grants SETENV" 1
expect_out_has "verify names the weak sudoers file" "etc/sudoers.d/weak"
expect_out_lacks "verify does not print the sudoers content" "NOPASSWD"
printf 'Defaults !env_reset\n' >"$ROOTD/etc/sudoers.d/weak"
run_cmd inst verify
expect_rc "verify fails when sudoers drops env_reset" 1
rm -f "$ROOTD/etc/sudoers.d/weak"
run_cmd inst verify
expect_rc "verify passes again once the weak sudoers file is gone" 0

# drift: a changed script, a loosened mode
printf '# drift\n' >>"$S"
run_cmd inst verify
expect_rc "verify fails on a drifted script" 1
expect_out_has "verify names the drifted script" "differs from this installer's copy"
run_cmd inst status
expect_rc "status reports drift but exits 0" 0
expect_out_has "status shows the failure" "FAIL:"
run_cmd inst install
expect_rc "install repairs the drift" 0
expect_out_has "install reports the repaired file" "changed: $S"
chmod 775 "$S"
run_cmd inst verify
expect_rc "verify fails on a loosened mode" 1
run_cmd inst install
expect_eq "install restores the mode" "$(stat -c %a "$S")" "755"

# a symlink is refused before anything changes
rm -f "$S"
ln -s /nonexistent "$S"
run_cmd inst install
expect_rc "install refuses a symlinked script path" 1
expect_out_has "the symlink is named" "is a symlink"
rm -f "$S"

# argument handling
run_cmd inst --bogus
expect_rc "an unknown argument is a usage error" 2
run_cmd inst --host
expect_rc "--host needs a value" 2
run_cmd inst --host -oProxyCommand=x
expect_rc "an option-looking host is refused" 2
t_reset_calls
run_cmd inst --host somehost verify
expect_calls_has "--host streams over ssh" "ssh -o BatchMode=yes -- somehost bash -s -- verify"

# overrides are dropped without the testing flag
out="$(env INSTALL_TEST_INSTANCE_ROOT=/nonexistent-ti-root INSTALL_TEST_INSTANCE_SUDO= bash "$INSTALLER" --help 2>&1)"
rc=$?
expect_out_has "an ignored override is named" "ignoring test overrides without INSTALL_TEST_INSTANCE_TESTING=1"
expect_out_lacks "an ignored override's value is not printed" "nonexistent-ti-root"

# the unit contents
expect_eq "the timer runs every five minutes" "$(grep -c '^OnUnitActiveSec=5min$' "$TMR")" "1"
expect_eq "the service runs the reap verb" "$(grep -c '^ExecStart=/opt/platform/test-instance/test-instance.sh reap$' "$SVC")" "1"
expect_eq "the service runs as root" "$(grep -c '^User=root$' "$SVC")" "1"
run_cmd inst install
expect_rc "install restores the removed script" 0
for line in '\[Unit\]' '\[Timer\]' '\[Install\]' 'OnBootSec=5min' 'AccuracySec=30s' 'Unit=platform-test-reap\.service' 'WantedBy=timers\.target'; do
  expect_eq "the timer has $line" "$(grep -c "^$line\$" "$TMR")" "1"
done
for line in '\[Unit\]' '\[Service\]' 'After=docker\.service' 'Wants=docker\.service' 'Type=oneshot' 'TimeoutStartSec=900' 'Nice=10' \
  'NoNewPrivileges=yes' 'PrivateTmp=yes' 'MemoryHigh=96M' 'MemoryMax=128M'; do
  expect_eq "the service has $line" "$(grep -c "^$line\$" "$SVC")" "1"
done

# a changed unit while the timer is already active: daemon-reload AND a timer restart (enable --now is a no-op then)
printf '# drift\n' >>"$SVC"
t_reset_calls
run_cmd inst install
expect_rc "install repairs a drifted unit" 0
expect_calls_has "a changed unit reloads systemd" "systemctl daemon-reload"
expect_calls_has "a changed unit restarts the active timer" "systemctl restart platform-test-reap.timer"
expect_calls_lacks "an active timer is not re-enabled" "enable --now"
expect_out_has "the restart is reported" "restarted"
t_reset_calls
run_cmd inst install
expect_calls_lacks "an unchanged install does not restart the timer" "restart"

# a drifted unit mode and a drifted state directory mode are caught by verify
chmod 666 "$SVC"
run_cmd inst verify
expect_rc "verify fails on a unit with a loosened mode" 1
run_cmd inst install
chmod 777 "$ROOTD/var/lib/platform/test-instance"
run_cmd inst verify
expect_rc "verify fails on a loosened state directory" 1
run_cmd inst install
run_cmd inst verify
expect_rc "verify passes again after the repair" 0

# the timer disabled or inactive fails verify
rm -f "$SYSD_STATE"
run_cmd inst verify
expect_rc "verify fails when the timer is not enabled and active" 1
run_cmd inst install
run_cmd inst verify
expect_rc "install re-enables the timer" 0

# every guarded path: a symlink or a non-directory changes nothing (nothing created, nothing followed, no systemctl call)
guard_case() { # <label> <relative path to poison> <kind: link|file|dir>
  rm -rf "$ROOTD"
  mkdir -p "$ROOTD/$(dirname "$2")"
  case "$3" in
    link) ln -s /nonexistent-ti-target "$ROOTD/$2" ;;
    file) : >"$ROOTD/$2" ;;
    dir) mkdir "$ROOTD/$2" ;;
  esac
  t_reset_calls
  run_cmd inst install
  expect_rc "$1: install is refused" 1
  expect_out_lacks "$1: nothing is reported changed" "changed:"
  [ ! -e /nonexistent-ti-target ] && _pass || _fail "$1: the symlink target was created"
  expect_calls_lacks "$1: systemd is untouched" "systemctl"
  if [ "$3" = "link" ]; then
    expect_eq "$1: only the poisoned entry exists" "$(find "$ROOTD" -mindepth 1 ! -type d | wc -l)" "1"
  fi
}
guard_case "install dir symlink" opt/platform/test-instance link
guard_case "state dir symlink" var/lib/platform/test-instance link
guard_case "script symlink" opt/platform/test-instance/test-instance.sh link
guard_case "service symlink" etc/systemd/system/platform-test-reap.service link
guard_case "timer symlink" etc/systemd/system/platform-test-reap.timer link
guard_case "install dir is a file" opt/platform/test-instance file
guard_case "state dir is a file" var/lib/platform/test-instance file
guard_case "script is a directory" opt/platform/test-instance/test-instance.sh dir
guard_case "service is a directory" etc/systemd/system/platform-test-reap.service dir
guard_case "timer is a directory" etc/systemd/system/platform-test-reap.timer dir

t_finish
