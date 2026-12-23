#!/usr/bin/env bash
# Stub tests for install-deploy-user.sh. Every file the installer writes lands under INSTALL_DEPLOY_ROOT, the
# privilege prefix is a logging fakesudo, and useradd/usermod/passwd/getent/id/sshd/systemctl/chown/stat/ssh are
# stateful stubs. "Root-owned" is asserted through the logged chown calls (the stat stub reports root:root unless a
# test overrides it); modes are real. No address literals: the hygiene check flags them.
# SC2016: payloads are single-quoted on purpose. SC1091: lib.sh is sourced by relative path.
# shellcheck disable=SC1091,SC2016
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
script="$here/install-deploy-user.sh"

t_init
STATE="$T_TMP/state"
export STATE

# ---- stubs ----

# mkstub / mkstub_bash <name>: body from stdin under /bin/sh / bash; the stub first logs "<name> <argv...>" to the call log.
# shellcheck source=stub-lib.sh
. "$here/stub-lib.sh"
priv_watch chown systemctl useradd usermod passwd sshd

# fakesudo: `test` runs as the shell builtin (the installer's many `priv test -e/-f/-d/-L/-s` probes), sparing an exec.
mkstub fakesudo <<'EOF'
case "${1:-}" in test) shift; test "$@"; exit ;; esac
exec "$@"
EOF

mkstub chown <<'EOF'
exit 0
EOF

# nosudo: a privilege prefix that always refuses (like `sudo -n` without NOPASSWD).
mkstub nosudo <<'EOF'
exit 1
EOF

mkstub logger <<'EOF'
exit 0
EOF

mkstub systemctl <<'EOF'
[ -f "$STATE/systemctl_fail" ] && exit 1
exit 0
EOF

mkstub getent <<'EOF'
case "$1 ${2:-}" in
  "group docker") [ -f "$STATE/no_docker_group" ] && exit 2; echo "docker:x:999:"; exit 0 ;;
  "passwd deploy")
    [ -f "$STATE/user_shell" ] || exit 2
    echo "deploy:x:1001:1001:platform deploy:/home/deploy:$(cat "$STATE/user_shell")"; exit 0 ;;
esac
exit 2
EOF

mkstub id <<'EOF'
if [ "$1" = "-nG" ] && [ "$2" = "deploy" ]; then cat "$STATE/user_groups"; exit 0; fi
if [ "$1" = "-u" ] && [ "$2" = "deploy" ]; then cat "$STATE/user_uid" 2>/dev/null || echo 1001; exit 0; fi
echo "admin"; exit 0
EOF

mkstub_bash useradd <<'EOF'
while [ $# -gt 0 ]; do
  case "$1" in
    --shell) echo "$2" > "$STATE/user_shell"; shift 2 ;;
    --groups) echo "deploy ${2//,/ }" > "$STATE/user_groups"; shift 2 ;;
    *) shift ;;
  esac
done
echo 0 > "$STATE/user_locked"
EOF

mkstub_bash usermod <<'EOF'
while [ $# -gt 0 ]; do
  case "$1" in
    --shell) echo "$2" > "$STATE/user_shell"; shift 2 ;;
    -aG) echo "$(cat "$STATE/user_groups") ${2//,/ }" > "$STATE/user_groups"; shift 2 ;;
    *) shift ;;
  esac
done
EOF

mkstub passwd <<'EOF'
case "$1" in
  -l) echo 1 > "$STATE/user_locked" ;;
  -S) if [ "$(cat "$STATE/user_locked")" = "1" ]; then echo "deploy L 2026-10-18 0 99999 7 -1"; else echo "deploy P 2026-10-18 0 99999 7 -1"; fi ;;
esac
exit 0
EOF

# stat: real mode, owner root:root unless the test lists an override line "<path> <owner:group>" in $STATE/stat_override.
mkstub_bash stat <<'EOF'
path="${@: -1}"
mode="$(/usr/bin/stat -c '%a' -- "$path")" || exit 1
og="root:root"
# the one directory the installer hands to deploy
[ "$path" != "$INSTALL_DEPLOY_ROOT/var/lib/platform/deploy" ] || og="deploy:deploy"
if [ -f "$STATE/stat_override" ]; then
  line="$(grep -F -- "$path " "$STATE/stat_override" | head -n1 || true)"
  [ -z "$line" ] || og="${line##* }"
fi
echo "$og $mode"
EOF

# sshd: -t exits $STATE/sshd_t_rc (default 0); -T prints a sorted-irrelevant effective config derived from the real
# drop-in under INSTALL_DEPLOY_ROOT. "leak" makes the administrator's config differ once the drop-in exists.
mkstub_bash sshd <<'EOF'
dropin="$INSTALL_DEPLOY_ROOT/etc/ssh/sshd_config.d/20-deploy.conf"
if [ "$1" = "-t" ]; then exit "$(cat "$STATE/sshd_t_rc" 2>/dev/null || echo 0)"; fi
user=""
for a in "$@"; do case "$a" in user=*) user="${a#user=}"; user="${user%%,*}" ;; esac; done
declare -A cfg=([authorizedkeysfile]=".ssh/authorized_keys" [permittty]=yes [allowtcpforwarding]=yes
  [allowagentforwarding]=yes [x11forwarding]=yes [permittunnel]=no [permituserrc]=yes
  [allowstreamlocalforwarding]=yes [gatewayports]=yes [permituserenvironment]=no
  [passwordauthentication]=yes [kbdinteractiveauthentication]=yes [authenticationmethods]=any [authorizedkeyscommand]=/bin/keys)
if [ -f "$dropin" ] && [ "$user" = "deploy" ]; then
  in=0
  while IFS= read -r line; do
    case "$line" in
      "Match User deploy") in=1 ;;
      "    "*) if [ "$in" -eq 1 ]; then set -- $line; k="$(echo "$1" | tr A-Z a-z)"; cfg[$k]="$2"; fi ;;
    esac
  done < "$dropin"
  # "global_override": an earlier global setting wins over the Match block (sshd is first-value-wins).
  if [ -f "$STATE/global_override" ]; then cfg[allowtcpforwarding]=yes; fi
  # PermitUserEnvironment is global-only (not allowed in a Match block): "env_yes" simulates a global yes.
  if [ -f "$STATE/env_yes" ]; then cfg[permituserenvironment]=yes; fi
fi
if [ -f "$dropin" ] && [ "$user" != "deploy" ] && [ -f "$STATE/leak" ]; then cfg[permittty]=no; fi
if [ -f "$STATE/leak_key" ] && [ "$user" != "deploy" ] && [ -f "$dropin" ]; then cfg[authorizedkeysfile]="/etc/ssh/authorized_keys.d/deploy"; fi
for k in "${!cfg[@]}"; do echo "$k ${cfg[$k]}"; done
EOF

# ssh: keeps the streamed script so a test can compare it to the installer.
mkstub ssh <<'EOF'
cat > "$STATE/ssh_stdin"
exit 0
EOF

# ---- fixtures ----

KEY='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGFrZUtleUJ5dGVzRm9yVGVzdFVzZU9ubHkxMjM= deploy-test@laptop'
INSTALLED_DISPATCHER=/usr/local/bin/platform
INSTALLED_WRAPPER=/usr/local/bin/platform-login
KEYFILE_PATH=/etc/ssh/authorized_keys.d/deploy
DROPIN_PATH=/etc/ssh/sshd_config.d/20-deploy.conf

# fresh: a clean root and clean state for the next scenario.
fresh() {
  rm -rf "$T_TMP/root" "$STATE"
  mkdir -p "$T_TMP/root" "$STATE"
  INSTALL_DEPLOY_ROOT="$T_TMP/root"
  export INSTALL_DEPLOY_ROOT
  INSTALL_DEPLOY_SUDO=fakesudo
  export INSTALL_DEPLOY_SUDO
  t_reset_calls
  rm -f "$T_TMP/key.pub"
  printf '%s\n' "$KEY" > "$T_TMP/key.pub"
}

# inst <args...>: run the installer as the administrator account "admin".
inst() { run_cmd bash "$script" "$@" --admin-user admin; }

root() { printf '%s%s' "$T_TMP/root" "$1"; }

# nothing_written: no mutating call and no file under the root.
nothing_written() {
  local label="$1"
  if grep -qE '^(fakesudo|sudo) ' "$CALL_LOG"; then _fail "$label: privileged call made" "$(cat "$CALL_LOG")"; else _pass; fi
  expect_eq "$label: no files under the root" "$(find "$T_TMP/root" -mindepth 1 | wc -l)" "0"
  expect_calls_lacks "$label: no useradd" "useradd"
}

# non_readonly_priv_calls: logged fakesudo verbs outside the read-only allowlist (empty for a no-op run).
non_readonly_priv_calls() { grep '^fakesudo ' "$CALL_LOG" | grep -vE '^fakesudo (true|sshd -T|stat|cat|getent|id|passwd -S)( |$)' || true; }

# tree_snapshot: names, modes, sizes, mtimes and checksums of everything under the root.
tree_snapshot() {
  find "$T_TMP/root" -mindepth 1 -exec /usr/bin/stat -c '%n %a %s %Y' {} + | sort
  find "$T_TMP/root" -type f -exec cksum {} + | sort
}

# expect_calls_match <label> <ERE>: a call-log line matches.
expect_calls_match() {
  if grep -qE -- "$2" "$CALL_LOG"; then _pass; else _fail "$1" "call log has no line matching: $2"; fi
}

# no_strays <label>: no leftover .new/.bak/.backup file anywhere under the root.
no_strays() {
  expect_eq "$1: no stray .new/.bak files" "$(find "$T_TMP/root" \( -name '*.new' -o -name '*.bak' -o -name '*.backup' \) | wc -l)" "0"
}

# ---- 1. fresh install ----
fresh
inst install --pubkey-file "$T_TMP/key.pub"
expect_rc "fresh install succeeds" 0
expect_out_has "fresh install reports done" "install-deploy-user: done"
if cmp -s "$here/platform.sh" "$(root $INSTALLED_DISPATCHER)"; then _pass; else _fail "installed dispatcher bytes equal the tracked source"; fi
if cmp -s "$here/login-shell.sh" "$(root $INSTALLED_WRAPPER)"; then _pass; else _fail "installed wrapper bytes equal the tracked source"; fi
expect_eq "dispatcher mode" "$(/usr/bin/stat -c %a "$(root $INSTALLED_DISPATCHER)")" "755"
expect_eq "wrapper mode" "$(/usr/bin/stat -c %a "$(root $INSTALLED_WRAPPER)")" "755"
expect_eq "key file mode" "$(/usr/bin/stat -c %a "$(root $KEYFILE_PATH)")" "644"
expect_eq "keys dir mode" "$(/usr/bin/stat -c %a "$(dirname "$(root $KEYFILE_PATH)")")" "755"
expect_eq "drop-in mode" "$(/usr/bin/stat -c %a "$(root $DROPIN_PATH)")" "644"
for p in "$INSTALLED_DISPATCHER" "$INSTALLED_WRAPPER" "$KEYFILE_PATH" "$DROPIN_PATH"; do
  expect_calls_has "chown root:root for $p" "chown root:root $(root "$p").new"
  # the owner is set on the temp file, before the rename: never on the live path, never after the mv
  c_line="$(grep -nF -m1 -- "chown root:root $(root "$p").new" "$CALL_LOG" | cut -d: -f1)"
  m_line="$(grep -nF -m1 -- "mv -f -- $(root "$p").new $(root "$p")" "$CALL_LOG" | cut -d: -f1)"
  if [ -n "$c_line" ] && [ -n "$m_line" ] && [ "$c_line" -lt "$m_line" ]; then _pass; else _fail "chown precedes mv for $p" "chown line '$c_line', mv line '$m_line'"; fi
  expect_eq "no chown aimed at the live path $p" "$(grep -cxF "chown root:root $(root "$p")" "$CALL_LOG")" "0"
done
expect_calls_has "keys directory chown root:root" "chown root:root $(dirname "$(root $KEYFILE_PATH)")"
expect_eq "key line is exactly restrict,command + key" "$(cat "$(root $KEYFILE_PATH)")" "restrict,command=\"/usr/local/bin/platform\" $KEY"
expect_eq "no from= unless given" "$(grep -c 'from=' "$(root $KEYFILE_PATH)")" "0"
expect_calls_has "useradd shell is the wrapper" "--shell /usr/local/bin/platform-login"
expect_calls_match "useradd groups are exactly docker (rejects docker,sudo)" '^useradd .*--groups docker( |$)'
expect_calls_has "useradd creates an ordinary home" "--create-home"
expect_calls_lacks "no group list with sudo anywhere" ",sudo"
expect_eq "deploy ends up in docker and only docker" "$(cat "$STATE/user_groups")" "deploy docker"
# the drop-in sorts after 10-hardening.conf, so an operator's earlier file cannot be shadowed by name
expect_eq "drop-in file name" "$(basename "$DROPIN_PATH")" "20-deploy.conf"
if [[ "$(basename "$DROPIN_PATH")" > "10-hardening.conf" ]]; then _pass; else _fail "drop-in sorts after 10-hardening.conf"; fi
expect_calls_has "the installer writes the drop-in at that path" "$(root "$DROPIN_PATH").new"
expect_calls_has "password locked" "passwd -l deploy"

# drop-in: exactly the intended directive set, one Match block that ends at the file end.
expected_dropin="$T_TMP/expected-dropin"
cat > "$expected_dropin" <<'EOF'
# Managed by platform/host/install-deploy-user.sh. Do not edit by hand; re-run the installer.
# The Match block ends at this file's end, so it cannot swallow later directives or other drop-ins.
Match User deploy
    AuthorizedKeysFile /etc/ssh/authorized_keys.d/deploy
    PermitTTY no
    AllowTcpForwarding no
    AllowAgentForwarding no
    AllowStreamLocalForwarding no
    X11Forwarding no
    PermitTunnel no
    GatewayPorts no
    PermitUserRC no
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    AuthenticationMethods publickey
    AuthorizedKeysCommand none
EOF
if cmp -s "$expected_dropin" "$(root $DROPIN_PATH)"; then _pass; else _fail "drop-in is exactly the intended directive set" "$(diff "$expected_dropin" "$(root $DROPIN_PATH)")"; fi
expect_eq "exactly one Match line" "$(grep -c '^Match' "$(root $DROPIN_PATH)")" "1"
expect_eq "nothing after the Match block but indented directives" "$(sed -n '/^Match/,$p' "$(root $DROPIN_PATH)" | tail -n +2 | grep -vc '^    ')" "0"
expect_eq "no global directive follows Match" "$(sed -n '/^Match/,$p' "$(root $DROPIN_PATH)" | grep -c '^[A-Za-z]')" "1"
# global-only directives are invalid inside Match (sshd -t rejects them): none may appear in the drop-in (Step 8 bug).
expect_eq "drop-in holds no global-only directive" "$(grep -ciE '^[[:space:]]*(PermitUserEnvironment|UsePAM|Port|ListenAddress|HostKey)([[:space:]]|$)' "$(root $DROPIN_PATH)")" "0"

# sshd -t runs before the reload.
t_lines="$(grep -n -E '^(fakesudo )?sshd -t|^sshd -t' "$CALL_LOG" | head -n1 | cut -d: -f1)"
r_lines="$(grep -n -E 'systemctl reload' "$CALL_LOG" | head -n1 | cut -d: -f1)"
if [ -n "$t_lines" ] && [ -n "$r_lines" ] && [ "$t_lines" -lt "$r_lines" ]; then _pass; else _fail "sshd -t precedes reload" "sshd -t line '$t_lines', reload line '$r_lines'"; fi

# ---- 2. idempotent second run ----
t_reset_calls
tree_before="$(tree_snapshot)"
inst install --pubkey-file "$T_TMP/key.pub"
expect_rc "second install succeeds" 0
expect_out_has "second run reports already" "already:"
expect_out_lacks "second run changes nothing" "changed:"
expect_eq "second run leaves the whole root tree identical" "$(tree_snapshot)" "$tree_before"
expect_eq "second run makes only read-only privileged calls" "$(non_readonly_priv_calls)" ""
expect_calls_has "the read-only allowlist is not vacuous (privilege probe ran)" "fakesudo true"
no_strays "second run"
expect_calls_lacks "second run does not reload sshd" "reload"
expect_calls_lacks "second run does not run sshd -t" "sshd -t"

# ---- 2b. installer stamp ----
STAMP_PATH=/opt/platform/stamps/deploy-user
STAMP_VALUE="$(sed -n 's/^readonly INSTALLER_STAMP=//p' "$script")"
fresh
inst install --pubkey-file "$T_TMP/key.pub"
expect_rc "stamp: fresh install succeeds" 0
expect_eq "stamp file holds the installer stamp and a newline" "$(od -An -c "$(root $STAMP_PATH)" | tr -d ' \n')" "$(printf '%s\n' "$STAMP_VALUE" | od -An -c | tr -d ' \n')"
if [[ "$STAMP_VALUE" =~ ^[0-9a-f]{16}$ ]]; then _pass; else _fail "the installer carries a 16-hex stamp" "$STAMP_VALUE"; fi
expect_eq "stamp file mode" "$(/usr/bin/stat -c %a "$(root $STAMP_PATH)")" "644"
expect_eq "stamps dir mode" "$(/usr/bin/stat -c %a "$(dirname "$(root $STAMP_PATH)")")" "755"
expect_calls_has "stamp is chowned root:root before the rename" "chown root:root $(root $STAMP_PATH).new"
expect_calls_has "stamps directory chown root:root" "chown root:root $(dirname "$(root $STAMP_PATH)")"
# the stamp is written after every other placed file: its mv is the last mv in the call log
last_mv="$(grep -n '^fakesudo mv -f' "$CALL_LOG" | tail -n1 | cut -d: -f2-)"
expect_eq "the stamp is the last file placed" "$last_mv" "fakesudo mv -f -- $(root $STAMP_PATH).new $(root $STAMP_PATH)"
no_strays "stamp install"
# second install: already, nothing changes
t_reset_calls
tree_before="$(tree_snapshot)"
inst install --pubkey-file "$T_TMP/key.pub"
expect_out_has "stamp: second install reports already" "already: $(root $STAMP_PATH)"
expect_out_lacks "stamp: second install changes nothing" "changed:"
expect_eq "stamp: second install leaves the tree identical" "$(tree_snapshot)" "$tree_before"
# every payload matches but the stamp is missing: the no-op path still writes it
rm -f "$(root $STAMP_PATH)"
inst install --pubkey-file "$T_TMP/key.pub"
expect_rc "stamp: install with only the stamp missing succeeds" 0
expect_out_has "stamp: the missing stamp is written" "changed: $(root $STAMP_PATH)"
expect_eq "stamp: rewritten stamp content" "$(cat "$(root $STAMP_PATH)")" "$STAMP_VALUE"
# a stamp with different content is replaced
printf 'ffffffffffffffff\n' > "$(root $STAMP_PATH)"
inst install --pubkey-file "$T_TMP/key.pub"
expect_out_has "stamp: a different stamp is replaced" "changed: $(root $STAMP_PATH)"
expect_eq "stamp: replaced stamp content" "$(cat "$(root $STAMP_PATH)")" "$STAMP_VALUE"
# verify: passes when it matches, FAILs for a wrong or missing stamp
inst verify
expect_rc "stamp: verify passes with a matching stamp" 0
printf 'ffffffffffffffff\n' > "$(root $STAMP_PATH)"
inst verify
expect_rc "stamp: verify fails for a wrong stamp" 1
expect_out_has "stamp: verify names the wrong stamp" "stamp $(root $STAMP_PATH) differs from this installer (run install)"
rm -f "$(root $STAMP_PATH)"
inst verify
expect_rc "stamp: verify fails for a missing stamp" 1
expect_out_has "stamp: verify names the missing stamp" "stamp $(root $STAMP_PATH) differs from this installer (run install)"
# byte-exact: an extra trailing blank line, a missing final newline and a symlinked stamp all FAIL
printf '%s\n\n' "$STAMP_VALUE" > "$(root $STAMP_PATH)"
chmod 644 "$(root $STAMP_PATH)"
inst verify
expect_rc "stamp: verify fails for an extra trailing blank line" 1
printf '%s' "$STAMP_VALUE" > "$(root $STAMP_PATH)"
inst verify
expect_rc "stamp: verify fails for a missing final newline" 1
rm -f "$(root $STAMP_PATH)"
printf '%s\n' "$STAMP_VALUE" > "$(root $STAMP_PATH).real"
ln -s "$(root $STAMP_PATH).real" "$(root $STAMP_PATH)"
inst verify
expect_rc "stamp: verify fails for a symlinked stamp" 1
rm -f "$(root $STAMP_PATH)" "$(root $STAMP_PATH).real"
# a failed install (sshd -t) leaves the previous stamp untouched
fresh
mkdir -p "$(dirname "$(root $STAMP_PATH)")"
printf 'ffffffffffffffff\n' > "$(root $STAMP_PATH)"
echo 1 > "$STATE/sshd_t_rc"
inst install --pubkey-file "$T_TMP/key.pub"
expect_rc "stamp: failed install exits non-zero" 1
expect_eq "stamp: a failed install leaves the old stamp" "$(cat "$(root $STAMP_PATH)")" "ffffffffffffffff"
fresh
echo 1 > "$STATE/sshd_t_rc"
inst install --pubkey-file "$T_TMP/key.pub"
if [ -e "$(root $STAMP_PATH)" ]; then _fail "a failed first install writes no stamp"; else _pass; fi

# ---- 3. from= goes first, in its defined position ----
fresh
inst install --pubkey-file "$T_TMP/key.pub" --from "10.*,!bad.example"
expect_rc "from= accepted" 0
expect_eq "from= prefix position" "$(cat "$(root $KEYFILE_PATH)")" "from=\"10.*,!bad.example\",restrict,command=\"/usr/local/bin/platform\" $KEY"
# verify accepts the from="...", form (the optional prefix branch of the key-line check)
inst verify
expect_rc "verify passes after a --from install" 0
expect_out_lacks "verify has no FAIL after a --from install" "FAIL"

# ---- 4. sshd -t failure: restore, no reload, non-zero ----
fresh
echo 1 > "$STATE/sshd_t_rc"
inst install --pubkey-file "$T_TMP/key.pub"
expect_rc "sshd -t failure exits non-zero" 1
expect_calls_lacks "no reload after sshd -t failure" "reload"
if [ -e "$(root $DROPIN_PATH)" ]; then _fail "new drop-in removed after sshd -t failure"; else _pass; fi
expect_eq "sshd_config.d holds no file after the failed first install" "$(find "$(dirname "$(root $DROPIN_PATH)")" -type f | wc -l)" "0"
no_strays "sshd -t failure"

fresh
mkdir -p "$(dirname "$(root $DROPIN_PATH)")"
printf '%s\n' '# previous drop-in' > "$(root $DROPIN_PATH)"
echo 1 > "$STATE/sshd_t_rc"
inst install --pubkey-file "$T_TMP/key.pub"
expect_rc "sshd -t failure with a prior drop-in exits non-zero" 1
expect_calls_lacks "no reload after sshd -t failure with a prior drop-in" "reload"
expect_eq "previous drop-in content restored" "$(cat "$(root $DROPIN_PATH)")" "# previous drop-in"
expect_eq "only the previous drop-in remains" "$(find "$(dirname "$(root $DROPIN_PATH)")" -type f)" "$(root $DROPIN_PATH)"
no_strays "sshd -t failure with a prior drop-in"

# The administrator's effective config changing is treated the same way.
fresh
touch "$STATE/leak"
inst install --pubkey-file "$T_TMP/key.pub"
expect_rc "changed administrator config exits non-zero" 1
expect_calls_lacks "no reload when the administrator config changed" "reload"
if [ -e "$(root $DROPIN_PATH)" ]; then _fail "drop-in removed when the administrator config changed"; else _pass; fi
no_strays "administrator config changed"

# A global setting that wins over the Match block (sshd is first-value-wins) is caught before the reload.
fresh
touch "$STATE/global_override"
inst install --pubkey-file "$T_TMP/key.pub"
expect_rc "global override of a restricted directive exits non-zero" 1
expect_out_has "global override names the unmet directive" "allowtcpforwarding no"
expect_calls_lacks "no reload when a global setting overrides the drop-in" "reload"
if [ -e "$(root $DROPIN_PATH)" ]; then _fail "drop-in removed when a global setting overrides it"; else _pass; fi
no_strays "global override"

fresh
mkdir -p "$(dirname "$(root $DROPIN_PATH)")"
printf '%s\n' '# previous drop-in' > "$(root $DROPIN_PATH)"
touch "$STATE/global_override"
inst install --pubkey-file "$T_TMP/key.pub"
expect_rc "global override with a prior drop-in exits non-zero" 1
expect_eq "previous drop-in restored after a global override" "$(cat "$(root $DROPIN_PATH)")" "# previous drop-in"
no_strays "global override with a prior drop-in"

# A failing reload is a failure too (not silently ignored). Both reload attempts run; the intended drop-in stays in
# place (valid, but not active) and the message says to reload by hand.
fresh
touch "$STATE/systemctl_fail"
inst install --pubkey-file "$T_TMP/key.pub"
expect_rc "failing reload exits non-zero" 1
expect_calls_has "reload tried as ssh" "systemctl reload ssh"
expect_calls_has "reload retried as sshd" "systemctl reload sshd"
expect_out_has "reload failure tells the operator what to do" "reload sshd by hand"
if cmp -s "$expected_dropin" "$(root $DROPIN_PATH)"; then _pass; else _fail "the validated drop-in stays in place after a reload failure"; fi
no_strays "reload failure"

# ---- 5. key and from= input: exit 2, nothing written ----
bad_key_case() {
  local label="$1" content="$2"
  fresh
  printf '%b' "$content" > "$T_TMP/bad.pub"
  inst install --pubkey-file "$T_TMP/bad.pub"
  expect_rc "bad key: $label" 2
  nothing_written "bad key: $label"
  # the remote side receives the same payload through --key and must reject it too (printf -v keeps trailing newlines)
  local value
  printf -v value '%b' "$content"
  fresh
  inst install --key "$value"
  expect_rc "bad key via --key: $label" 2
  nothing_written "bad key via --key: $label"
}
bad_key_case "multi-line" "$KEY\n$KEY\n"
bad_key_case "trailing blank line" "$KEY\n\n"
bad_key_case "option prefix" "command=\"/bin/sh\" $KEY\n"
bad_key_case "restrict prefix" "restrict $KEY\n"
bad_key_case "quote in comment" "$KEY\"x\n"
bad_key_case "single quote in comment" "$KEY'x\n"
bad_key_case "backslash in comment" "$KEY\\\\x\n"
bad_key_case "carriage return" "$KEY\r\n"
bad_key_case "empty file" ""
bad_key_case "blank line only" "\n"
bad_key_case "unknown key type" "ssh-dss AAAAB3NzaC1kc3M= x\n"
bad_key_case "not base64" "ssh-ed25519 not*base64 x\n"
bad_key_case "missing base64" "ssh-ed25519\n"
bad_key_case "semicolon comment" "$KEY;id\n"
bad_key_case "private key header" "-----BEGIN OPENSSH PRIV""ATE KEY-----\n"
bad_key_case "four padding characters" "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGFrZQ==== x\n"

# Accepted key shapes: every supported type, padded and unpadded base64, with and without a comment.
good_key_case() {
  local label="$1" value="$2"
  fresh
  printf '%s\n' "$value" > "$T_TMP/good.pub"
  inst install --pubkey-file "$T_TMP/good.pub"
  expect_rc "accepted key: $label" 0
  expect_eq "accepted key is written verbatim: $label" "$(cat "$(root $KEYFILE_PATH)")" "restrict,command=\"/usr/local/bin/platform\" $value"
  fresh
  inst install --key "$value"
  expect_rc "accepted key via --key: $label" 0
  inst verify
  expect_rc "verify accepts the key line: $label" 0
}
good_key_case "ssh-rsa padded with comment" "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQC7 user@host"
good_key_case "ssh-rsa unpadded no comment" "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQC7"
good_key_case "ecdsa nistp256" "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTY= c"
good_key_case "ecdsa nistp384" "ecdsa-sha2-nistp384 AAAAE2VjZHNhLXNoYTItbmlzdHAzODQ="
good_key_case "ecdsa nistp521" "ecdsa-sha2-nistp521 AAAAE2VjZHNhLXNoYTItbmlzdHA1MjE== c"
good_key_case "sk-ssh-ed25519" "sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29t c"
good_key_case "sk-ecdsa" "sk-ecdsa-sha2-nistp256@openssh.com AAAAInNrLWVjZHNhLXNoYTItbmlzdHAyNTZAb3BlbnNzaC5jb20="

# Accepted from= values include the CIDR/IPv6-ish punctuation / ? and :
for from_ok in 'lan.example/24' 'host?.example' 'fe80::1' 'a.example,!b.example'; do
  fresh
  inst install --pubkey-file "$T_TMP/key.pub" --from "$from_ok"
  expect_rc "accepted from=: $from_ok" 0
  inst verify
  expect_rc "verify accepts from=: $from_ok" 0
done

fresh
inst install --pubkey-file "$T_TMP/does-not-exist.pub"
expect_rc "missing key file" 2
nothing_written "missing key file"

if [ "$(/usr/bin/id -u)" -ne 0 ]; then
  fresh
  chmod 000 "$T_TMP/key.pub"
  inst install --pubkey-file "$T_TMP/key.pub"
  expect_rc "unreadable key file" 2
  nothing_written "unreadable key file"
fi

from_case() {
  local label="$1" value="$2"
  fresh
  inst install --pubkey-file "$T_TMP/key.pub" --from "$value"
  expect_rc "bad from=: $label" 2
  nothing_written "bad from=: $label"
  # the remote side re-validates --from on the same path
  fresh
  inst install --key "$KEY" --from "$value"
  expect_rc "bad from= via --key: $label" 2
  nothing_written "bad from= via --key: $label"
  # and the client refuses it before any ssh call
  fresh
  run_cmd bash "$script" install --host pi-test --pubkey-file "$T_TMP/key.pub" --from "$value"
  expect_rc "bad from= under --host: $label" 2
  expect_calls_lacks "ssh not called for bad from=: $label" "ssh "
}
from_case "double quote" 'a"b'
from_case "single quote" "a'b"
from_case "space" 'a b'
from_case "semicolon" 'a;b'
from_case "newline" $'a\nb'
from_case "backslash" 'a\b'
from_case "dollar" '$x'
from_case "backtick" '`x`'
from_case "command option" 'a",command="/bin/sh'
from_case "empty" ''

fresh
inst install
expect_rc "install without a key" 2
nothing_written "install without a key"

fresh
inst install --key "command=\"/bin/sh\" $KEY"
expect_rc "remote-side --key re-validates an option prefix" 2
nothing_written "remote-side --key option prefix"

fresh
inst install --key "$KEY" --pubkey-file "$T_TMP/key.pub"
expect_rc "--key and --pubkey-file together" 2

# --admin-user is interpolated into `sshd -T -C user=...,host=...`: only a plain account name is accepted.
admin_case() {
  local label="$1" value="$2"
  fresh
  run_cmd bash "$script" install --pubkey-file "$T_TMP/key.pub" --admin-user "$value"
  expect_rc "bad --admin-user: $label" 2
  nothing_written "bad --admin-user: $label"
  run_cmd bash "$script" install --host pi-test --pubkey-file "$T_TMP/key.pub" --admin-user "$value"
  expect_rc "bad --admin-user under --host: $label" 2
  expect_calls_lacks "ssh not called for a bad --admin-user: $label" "ssh "
}
admin_case "criteria injection" 'x,addr=h'
admin_case "uppercase" 'Admin'
admin_case "leading digit" '1abc'
admin_case "space" 'a b'
admin_case "too long" 'abcdefghijklmnopqrstuvwxyzabcdefg'

# Privileged calls impossible (sudo -n without NOPASSWD): a clear early failure, nothing written.
fresh
INSTALL_DEPLOY_SUDO=nosudo
export INSTALL_DEPLOY_SUDO
inst install --pubkey-file "$T_TMP/key.pub"
expect_rc "install without usable privilege exits 1" 1
expect_out_has "privilege failure names NOPASSWD and the direct-run alternative" "passwordless sudo"
expect_eq "no file under the root without privilege" "$(find "$T_TMP/root" -mindepth 1 | wc -l)" "0"
expect_calls_lacks "no useradd without privilege" "useradd"
inst verify
expect_rc "verify without usable privilege exits 1" 1
expect_out_has "verify privilege failure is clear" "passwordless sudo"

fresh
inst frobnicate
expect_rc "unknown argument" 2

# ---- 6. --host: validated locally, forwarded quoted, script streamed ----
fresh
run_cmd bash "$script" install --host pi-test --pubkey-file "$T_TMP/key.pub" --from "10.*" --admin-user admin
expect_rc "--host install streams over ssh" 0
expect_calls_has "ssh batch mode" "ssh -o BatchMode=yes -- pi-test"
expect_calls_has "ssh remote command carries the quoted key" 'bash -s -- install --key ssh-ed25519\ AAAAC3NzaC1lZDI1NTE5AAAAIGFrZUtleUJ5dGVzRm9yVGVzdFVzZU9ubHkxMjM=\ deploy-test@laptop'
expect_calls_has "ssh remote command carries from=" '--from 10.\*'
if cmp -s "$script" "$STATE/ssh_stdin"; then _pass; else _fail "the installer itself is streamed to the remote bash"; fi
expect_eq "nothing was written locally under --host" "$(find "$T_TMP/root" -mindepth 1 | wc -l)" "0"

fresh
printf '%s\n' "command=\"/bin/sh\" $KEY" > "$T_TMP/bad.pub"
run_cmd bash "$script" install --host pi-test --pubkey-file "$T_TMP/bad.pub"
expect_rc "--host with a bad key" 2
expect_calls_lacks "ssh not called for a bad key" "ssh "

fresh
run_cmd bash "$script" install --host -oProxyCommand=x --pubkey-file "$T_TMP/key.pub"
expect_rc "option-looking --host refused" 2
expect_calls_lacks "ssh not called for an option-looking host" "ssh "

fresh
run_cmd bash "$script" verify --host pi-test
expect_rc "--host verify needs no key" 0
expect_calls_has "verify over ssh" "bash -s -- verify"

# ---- 7. prerequisites and existing-user handling ----
fresh
touch "$STATE/no_docker_group"
inst install --pubkey-file "$T_TMP/key.pub"
expect_rc "missing docker group" 1
expect_calls_lacks "no useradd without the docker group" "useradd"

fresh
inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
echo "deploy docker sudo" > "$STATE/user_groups"
t_reset_calls
inst install --pubkey-file "$T_TMP/key.pub"
expect_rc "deploy in the sudo group is refused" 1
expect_out_has "sudo membership named" "sudo group"

# Fail closed on an existing account: uid 0 and any extra group are refused before anything changes.
fresh
inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
echo 0 > "$STATE/user_uid"
t_reset_calls
inst install --pubkey-file "$T_TMP/key.pub"
expect_rc "existing deploy with uid 0 is refused" 1
expect_out_has "uid 0 named" "uid is not a nonzero number"
expect_calls_lacks "no usermod for a uid 0 account" "usermod"

fresh
inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
echo "deploy docker adm" > "$STATE/user_groups"
t_reset_calls
inst install --pubkey-file "$T_TMP/key.pub"
expect_rc "existing deploy with an extra group is refused" 1
expect_out_has "extra group named" "groups other than its own and docker"
expect_calls_lacks "no usermod for an account with an extra group" "usermod"

fresh
inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
echo "docker deploy" > "$STATE/user_groups"
inst install --pubkey-file "$T_TMP/key.pub"
expect_rc "group order from id -nG does not matter" 0

fresh
inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
echo "/bin/bash" > "$STATE/user_shell"
echo "deploy" > "$STATE/user_groups"
echo 0 > "$STATE/user_locked"
t_reset_calls
inst install --pubkey-file "$T_TMP/key.pub"
expect_rc "drifted user is repaired" 0
expect_calls_has "wrong shell repaired" "usermod --shell /usr/local/bin/platform-login deploy"
expect_calls_has "missing docker group repaired" "usermod -aG docker deploy"
expect_calls_has "unlocked password re-locked" "passwd -l deploy"

# A changed key is rewritten (not "already").
fresh
inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
printf '%s\n' "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGFub3RoZXJLZXlCeXRlc0ZvclRlc3RPbmx5MTIzNDU= other@laptop" > "$T_TMP/key2.pub"
inst install --pubkey-file "$T_TMP/key2.pub"
expect_rc "a different key is installed" 0
expect_out_has "key file changed" "changed: $(root $KEYFILE_PATH)"
expect_out_lacks "new key content replaces the old" "deploy-test@laptop"
expect_eq "key file holds the new key" "$(grep -c 'other@laptop' "$(root $KEYFILE_PATH)")" "1"

# ---- 8. verify / status ----
fresh
inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
inst verify
expect_rc "verify passes after install" 0
expect_out_lacks "verify has no FAIL after install" "FAIL"

# Negative cases: each tamper must turn verify red and status stays exit 0.
tamper_case() {
  local label="$1" want="$2"
  inst verify
  expect_rc "verify fails: $label" 1
  expect_out_has "verify names the problem: $label" "$want"
  inst status
  expect_rc "status exits 0 even when a check fails: $label" 0
  expect_out_has "status reports the failure: $label" "FAIL"
}

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
printf '%s %s\n' "$(root $KEYFILE_PATH)" "deploy:deploy" > "$STATE/stat_override"
tamper_case "key file owned by deploy" "key file owner/mode"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
chmod 664 "$(root $KEYFILE_PATH)"
tamper_case "key file group-writable" "key file owner/mode"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
printf '%s %s\n' "$(dirname "$(root $KEYFILE_PATH)")" "deploy:root" > "$STATE/stat_override"
tamper_case "keys directory owned by deploy" "keys directory owner/mode"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
printf '%s %s\n' "$(root $INSTALLED_DISPATCHER)" "deploy:deploy" > "$STATE/stat_override"
tamper_case "dispatcher owned by deploy" "dispatcher owner/mode"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
printf '%s %s\n' "$(root $INSTALLED_WRAPPER)" "deploy:deploy" > "$STATE/stat_override"
tamper_case "wrapper owned by deploy" "login wrapper owner/mode"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
printf '\n# tampered\n' >> "$(root $INSTALLED_DISPATCHER)"
tamper_case "dispatcher bytes altered" "dispatcher bytes differ"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
printf '\n# tampered\n' >> "$(root $INSTALLED_WRAPPER)"
tamper_case "wrapper bytes altered" "login wrapper bytes differ"

# The deploy helper tree: each file by bytes and owner/mode, plus the directories and the state directory.
HELPER_ROOT=/opt/platform/deploy
helper_files=(
  "$HELPER_ROOT/deploy.sh|$here/../deploy/deploy.sh|755|deploy helper"
  "$HELPER_ROOT/registry/validate-app-yaml.sh|$here/../registry/validate-app-yaml.sh|755|app.yaml validator"
  "$HELPER_ROOT/registry/check-unique-hosts.sh|$here/../registry/check-unique-hosts.sh|755|claim checker"
  "$HELPER_ROOT/registry/reserved-names.txt|$here/../registry/reserved-names.txt|644|reserved names"
  "$HELPER_ROOT/lib/yaml-subset.sh|$here/../lib/yaml-subset.sh|755|yaml reader"
)
for spec in "${helper_files[@]}"; do
  IFS='|' read -r dest src mode label <<<"$spec"
  fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
  if cmp -s "$src" "$(root "$dest")"; then _pass; else _fail "installed $label bytes equal the tracked source"; fi
  expect_eq "$label mode" "$(/usr/bin/stat -c %a "$(root "$dest")")" "$mode"
  expect_calls_has "$label is chowned root:root before the rename" "chown root:root $(root "$dest").new"
  printf '\n# tampered\n' >> "$(root "$dest")"
  tamper_case "$label bytes altered" "$label bytes differ"
  fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
  rm -f "$(root "$dest")"
  tamper_case "$label removed" "$label missing"
  fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
  printf '%s %s\n' "$(root "$dest")" "deploy:deploy" > "$STATE/stat_override"
  tamper_case "$label owned by deploy" "$label owner/mode"
  fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
  chmod 666 "$(root "$dest")"
  tamper_case "$label writable by others" "$label owner/mode"
done
for d in "$HELPER_ROOT" "$HELPER_ROOT/registry" "$HELPER_ROOT/lib"; do
  fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
  expect_eq "$d mode" "$(/usr/bin/stat -c %a "$(root "$d")")" "755"
  expect_calls_has "$d is chowned root:root" "chown root:root $(root "$d")"
  printf '%s %s\n' "$(root "$d")" "deploy:deploy" > "$STATE/stat_override"
  inst verify
  expect_rc "verify fails when $d is owned by deploy" 1
done

# deploy cannot write anything under /opt/platform/deploy: no path in the tree is owned by deploy (every chown aimed
# there is root:root) and none is group- or world-writable.
fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
expect_eq "no chown under /opt/platform/deploy hands anything to deploy" "$(grep '^chown ' "$CALL_LOG" | grep "$(root $HELPER_ROOT)" | grep -vc '^chown root:root ')" "0"
expect_eq "nothing under /opt/platform/deploy is group- or world-writable" "$(find "$(root $HELPER_ROOT)" -perm /022 | wc -l)" "0"
expect_eq "positive control: the helper tree was chowned root:root (3 dirs, 5 files)" "$(grep '^chown root:root ' "$CALL_LOG" | grep -c "$(root $HELPER_ROOT)")" "8"
expect_eq "the helper tree holds exactly the five files" "$(find "$(root $HELPER_ROOT)" -type f | wc -l)" "5"

# The state directory is the one thing deploy owns.
fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
expect_eq "state directory mode" "$(/usr/bin/stat -c %a "$(root /var/lib/platform/deploy)")" "755"
expect_calls_has "state directory is chowned to deploy" "chown deploy:deploy $(root /var/lib/platform/deploy)"
printf '%s %s\n' "$(root /var/lib/platform/deploy)" "root:root" > "$STATE/stat_override"
tamper_case "state directory not owned by deploy" "deploy state directory owner/mode"
fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
rm -rf "$(root /var/lib/platform/deploy)"
tamper_case "state directory removed" "deploy state directory missing"
fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
chmod 777 "$(root /var/lib/platform/deploy)"
tamper_case "state directory mode 777" "deploy state directory owner/mode"
fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
rm -rf "$(root /var/lib/platform/deploy)"
ln -s /tmp "$(root /var/lib/platform/deploy)"
tamper_case "state directory is a symlink" "deploy state directory is a symlink"
fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
rm -rf "$(root $HELPER_ROOT/lib)"
ln -s /tmp "$(root $HELPER_ROOT/lib)"
tamper_case "helper lib directory is a symlink" "helper lib directory is a symlink"

# The state directory is chowned to deploy only after the deploy user exists (a chown to a missing user fails on a host).
fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
u_line="$(grep -n -m1 '^useradd ' "$CALL_LOG" | cut -d: -f1)"
s_line="$(grep -n -m1 "chown deploy:deploy $(root /var/lib/platform/deploy)" "$CALL_LOG" | cut -d: -f1)"
if [ -n "$u_line" ] && [ -n "$s_line" ] && [ "$u_line" -lt "$s_line" ]; then _pass; else _fail "useradd precedes the state directory chown" "useradd line '$u_line', chown line '$s_line'"; fi

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
printf 'command="/bin/sh" %s\n' "$KEY" > "$(root $KEYFILE_PATH)"
tamper_case "key line without restrict,command" "key file is not exactly one"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
printf '%s\nrestrict,command="/usr/local/bin/platform" %s\n' "$KEY" "$KEY" > "$(root $KEYFILE_PATH)"
tamper_case "key file with two lines" "key file is not exactly one"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
sed -i '/AllowTcpForwarding/d;/PermitTTY/d' "$(root $DROPIN_PATH)"
tamper_case "drop-in missing the no-forwarding lines" "drop-in content differs"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
sed -i '/AllowTcpForwarding/d' "$(root $DROPIN_PATH)"
inst verify
expect_out_has "effective forwarding check also fails" "effective 'allowtcpforwarding no'"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
rm -f "$(root $DROPIN_PATH)"
tamper_case "drop-in removed" "sshd drop-in missing"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
echo "deploy docker sudo" > "$STATE/user_groups"
tamper_case "deploy in sudo" "deploy is in the sudo group"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
# the realistic regression: sudo smuggled in through the comma-separated useradd/usermod group list
t_reset_calls
"$STUB_BIN/useradd" --groups docker,sudo deploy
expect_eq "the group stub splits on commas like id -nG" "$(cat "$STATE/user_groups")" "deploy docker sudo"
# The direct stub call above is the fixture, not installer behaviour: clear it without the priv_watch sweep.
: > "$CALL_LOG"
tamper_case "useradd --groups docker,sudo" "deploy is in the sudo group"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
sed -i '/AllowStreamLocalForwarding/d' "$(root $DROPIN_PATH)"
inst verify
expect_out_has "effective stream-local forwarding is asserted" "effective 'allowstreamlocalforwarding no'"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
sed -i '/GatewayPorts/d' "$(root $DROPIN_PATH)"
inst verify
expect_out_has "effective gatewayports is asserted" "effective 'gatewayports no'"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
touch "$STATE/env_yes"
inst verify
expect_out_has "effective permituserenvironment is asserted" "effective 'permituserenvironment no'"

for dir_ in PasswordAuthentication KbdInteractiveAuthentication AuthenticationMethods AuthorizedKeysCommand; do
  fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
  sed -i "/$dir_/d" "$(root $DROPIN_PATH)"
  inst verify
  expect_out_has "effective $dir_ is asserted" "effective '$(echo "$dir_" | tr '[:upper:]' '[:lower:]') "
done

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
echo "deploy docker adm" > "$STATE/user_groups"
tamper_case "deploy in an extra group" "groups other than its own and docker"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
echo 0 > "$STATE/user_uid"
tamper_case "deploy uid 0" "uid is not a nonzero number"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
echo "deploy" > "$STATE/user_groups"
tamper_case "deploy not in docker" "deploy is not in the docker group"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
echo "/bin/bash" > "$STATE/user_shell"
tamper_case "login shell is a real shell" "login shell is '/bin/bash'"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
echo 0 > "$STATE/user_locked"
tamper_case "password unlocked" "password is not locked"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
rm -f "$STATE/user_shell"
tamper_case "user missing" "user deploy does not exist"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
touch "$STATE/leak_key"
tamper_case "administrator config references the deploy key file" "administrator's effective sshd config references"

fresh; inst install --pubkey-file "$T_TMP/key.pub" >/dev/null
ln -sf "$T_TMP/elsewhere" "$(root $KEYFILE_PATH).link"
rm -f "$(root $KEYFILE_PATH)"
printf '%s\n' "$KEY" > "$T_TMP/elsewhere"
ln -s "$T_TMP/elsewhere" "$(root $KEYFILE_PATH)"
tamper_case "key file is a symlink" "key file is a symlink"

priv_watch_finish
t_finish
