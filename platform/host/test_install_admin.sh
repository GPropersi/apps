#!/usr/bin/env bash
# Stub tests for install-admin.sh. Every host path lands under INSTALL_ADMIN_ROOT (honoured only with
# INSTALL_ADMIN_TESTING=1), the privilege prefix is a logging fakesudo, and docker/getent/stat/chown/install/mv/df/ssh are
# stateful stubs on PATH (owners are recorded by the chown, install and mv stubs and by the fixtures, and reported by the stat
# stub; modes are real). No docker, systemd, network or real host is touched; the real image build is covered by
# platform/access/test_admin_image.sh.
#
# No routable address literals and no real token: the fixture values below are fake strings.
# SC2016: stub bodies are single-quoted on purpose. SC1091: lib.sh is sourced by relative path.
# SC2154: $out and $rc are set by run_cmd in lib.sh.
# shellcheck disable=SC1091,SC2016,SC2034,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
script="$here/install-admin.sh"
access_src="$here/../access"

t_init
STATE="$T_TMP/state"
export STATE

# ---- stubs ----

# mkstub / mkstub_bash <name>: body from stdin under /bin/sh / bash; the stub first logs "<name> <argv...>" to the call log.
# shellcheck source=stub-lib.sh
. "$here/stub-lib.sh"
priv_watch chown install mv docker

# fakesudo: `test` runs as the shell builtin (the installer's many `priv test -e/-f/-d/-L/-s` probes), sparing an exec.
mkstub fakesudo <<'EOF'
case "${1:-}" in test) shift; test "$@"; exit ;; esac
exec "$@"
EOF

mkstub_bash chown <<'EOF'
spec="$1"
path="$2"
u="${spec%%:*}"
g="${spec#*:}"
[ "$u" != root ] || u=0
[ "$g" != root ] || g=0
mkdir -p "$STATE/owner"
echo "$u:$g" > "$STATE/owner/${path//\//_}"
exit 0
EOF

mkstub_bash install <<'EOF'
mode=""
own=""
grp=""
isdir=0
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    -d) isdir=1; shift ;;
    -m) mode="$2"; shift 2 ;;
    -o) own="$2"; shift 2 ;;
    -g) grp="$2"; shift 2 ;;
    --) shift ;;
    *) args+=("$1"); shift ;;
  esac
done
if [ "$isdir" -eq 1 ]; then
  dir="${args[0]}"
  mkdir -p "$dir"
else
  dir="${args[1]}"
  rm -f -- "$dir"
  cp -- "${args[0]}" "$dir"
fi
chmod "$mode" "$dir"
[ "$own" != root ] || own=0
[ "$grp" != root ] || grp=0
mkdir -p "$STATE/owner"
echo "$own:$grp" > "$STATE/owner/${dir//\//_}"
exit 0
EOF

# mv carries the recorded owner of the source to the destination, as a real rename does.
mkstub_bash mv <<'EOF'
while [ $# -gt 0 ]; do
  case "$1" in
    -f | -T | -fT | -Tf) shift ;;
    --) shift; break ;;
    *) break ;;
  esac
done
src="$1"
dest="$2"
if [ -f "$STATE/owner/${src//\//_}" ]; then
  cp "$STATE/owner/${src//\//_}" "$STATE/owner/${dest//\//_}"
  rm -f "$STATE/owner/${src//\//_}"
fi
/usr/bin/mv -f -T -- "$src" "$dest"
EOF

mkstub_bash stat <<'EOF'
fmt="$2"
path="${@: -1}"
if [ ! -e "$path" ] && [ ! -L "$path" ]; then exit 1; fi
ug="$(cat "$STATE/owner/${path//\//_}" 2>/dev/null || echo 0:0)"
case "$fmt" in
  '%u:%g %a') echo "$ug $(/usr/bin/stat -c '%a' -- "$path")" ;;
  *) /usr/bin/stat -c "$fmt" -- "$path" ;;
esac
EOF

# getent: `group platform-access` answers from $STATE/group_line (absent file: not found), and `passwd` with no name lists
# every account from $STATE/passwd_all (the primary-group scan reads all of them).
mkstub getent <<'EOF'
case "$1" in
  group) [ "${2:-}" = platform-access ] && [ -f "$STATE/group_line" ] || exit 2; cat "$STATE/group_line"; exit 0 ;;
  passwd) [ -z "${2:-}" ] || exit 2; cat "$STATE/passwd_all" 2>/dev/null; exit 0 ;;
esac
exit 2
EOF

mkstub ssh <<'EOF'
cat > "$STATE/ssh_stdin"
exit 0
EOF

mkstub df <<'EOF'
printf 'Filesystem 1024-blocks Used Available Capacity Mounted\nstub 1 1 %s 1%% /\n' "$(cat "$STATE/df_avail" 2>/dev/null || echo 99999999)"
EOF

# docker: stateful. Switch files live in $STATE. Images are one ref per line in $STATE/images; the container exists when
# $STATE/cimg_platform-admin holds its image. `compose up` creates it when absent or on another image, and with
# --force-recreate replaces it; every creation is appended to $STATE/created_log, every up to $STATE/compose_log.
mkstub docker <<'EOF'
S="$STATE"
sub="$1"
shift
mkctr() { # name image
  printf '%s\n' "$2" > "$S/cimg_$1"
  printf 'running|healthy\n' > "$S/state_$1"
  echo "$1" >> "$S/created_log"
}
case "$sub" in
  network)
    case "$1" in
      inspect) [ -f "$S/network_exists" ] || exit 1; cat "$S/network_desc" 2>/dev/null || echo "bridge false"; exit 0 ;;
    esac
    exit 0 ;;
  image)
    [ "$1" = inspect ] || exit 0
    grep -qxF -- "$2" "$S/images" 2>/dev/null || exit 1
    exit 0 ;;
  pull) [ ! -f "$S/pull_fail" ] || { echo "pull error: stub registry down" >&2; exit 1; }; exit 0 ;;
  run) [ ! -f "$S/moddl_fail" ] || { echo "go: module proxy error: stub" >&2; exit 1; }; exit 0 ;;
  build)
    ref=""
    while [ $# -gt 0 ]; do
      case "$1" in -t) ref="$2"; shift 2 ;; *) shift ;; esac
    done
    [ ! -f "$S/build_fail" ] || { echo "build error: stub" >&2; exit 1; }
    echo "$ref" >> "$S/images"
    echo "$ref" >> "$S/build_log"
    exit 0 ;;
  compose)
    up=0
    force=0
    svc=""
    prev=""
    for a in "$@"; do
      case "$a" in
        up) up=1 ;;
        --force-recreate) force=1 ;;
        platform-admin) [ "$prev" = "-p" ] || svc="$a" ;;
      esac
      prev="$a"
    done
    [ "$up" -eq 1 ] || exit 0
    printf 'ADMIN_TAG=%s PLATFORM_DOMAIN=%s\n' "${ADMIN_TAG:-}" "${PLATFORM_DOMAIN:-}" > "$S/compose_env"
    printf 'up force=%s svc=%s\n' "$force" "$svc" >> "$S/compose_log"
    [ ! -f "$S/up_fail" ] || exit 1
    want="platform-admin:$ADMIN_TAG"
    if [ ! -f "$S/cimg_platform-admin" ] || [ "$(cat "$S/cimg_platform-admin")" != "$want" ] || [ "$force" -eq 1 ]; then
      mkctr platform-admin "$want"
      [ ! -f "$S/unhealthy_after_up" ] || printf 'running|unhealthy\n' > "$S/state_platform-admin"
    fi
    exit 0 ;;
  inspect)
    fmt="$2"
    name="$3"
    [ -f "$S/cimg_$name" ] || exit 1
    # Each field comes from its own state file (one file per drift case), with the installed hardening as the default.
    case "$fmt" in
      *State.Status*)
        if [ -f "$S/health" ]; then printf 'running|%s\n' "$(cat "$S/health")"; else cat "$S/state_$name" 2>/dev/null || echo "running|healthy"; fi ;;
      *Config.Image*) cat "$S/image_tag" 2>/dev/null || cat "$S/cimg_$name" ;;
      *ReadonlyRootfs*) cat "$S/readonly_rootfs" 2>/dev/null || echo true ;;
      *Config.User*) cat "$S/user" 2>/dev/null || echo 65532:65532 ;;
      *HostConfig.Memory*) cat "$S/memory" 2>/dev/null || echo 50331648 ;;
      *GroupAdd*) cat "$S/group_add" 2>/dev/null || echo "[64325]" ;;
      *Config.Labels*) cat "$S/labels" 2>/dev/null || true ;;
      *.Mounts*)
        if [ -f "$S/mounts" ]; then cat "$S/mounts"; else
          printf '%s\n' "$INSTALL_ADMIN_ROOT/etc/platform/admin-portal|/etc/platform/admin-portal|false" "$INSTALL_ADMIN_ROOT/etc/platform/access-token|/etc/platform/access-token|false" "$INSTALL_ADMIN_ROOT/var/lib/platform/access|/var/lib/platform/access|true"
        fi ;;
    esac
    exit 0 ;;
  port) [ -f "$S/cimg_$1" ] || exit 1; cat "$S/ports" 2>/dev/null || true; exit 0 ;;
esac
exit 0
EOF

# ---- fixtures ----

TOK_A='AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-ab'
TOK_B='ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210_-zy'
AUD="$(printf 'a%.0s' $(seq 1 64))"
AUD2="$(printf 'b%.0s' $(seq 1 64))"
AUD3="$(printf 'c%.0s' $(seq 1 64))"
ACCT='0123456789abcdef0123456789abcdef'
G1='11111111-1111-4111-8111-111111111111'
G2='22222222-2222-4222-8222-222222222222'
G3='33333333-3333-4333-8333-333333333333'

R="$T_TMP/root"
ETC="$R/etc/platform"
TD="$ETC/access-token"
TF="$TD/token"
GE="$TD/group.env"
SD="$R/var/lib/platform/access"
AL="$SD/audit.log"
LK="$SD/access.lock"
DYN="$R/opt/platform/ingress/dynamic"
ROUTE="$DYN/admin.yml"
IDIR="$R/opt/platform/admin"
COPYD="$ETC/admin-portal"
COPY="$COPYD/admin-access.env"
REC="$IDIR/inputs.sha256"

setowner() { mkdir -p "$STATE/owner"; echo "$2" > "$STATE/owner/${1//\//_}"; }

# mkf <path> <mode> <content as printf %b>: a file owned root:64325.
mkf() { printf '%b' "$3" > "$1"; chmod "$2" "$1"; setowner "$1" "0:64325"; }

genv() { printf 'ACCESS_ACCOUNT_ID=%s\nACCESS_GROUP_ID=%s\nACCESS_ADMIN_GROUP_ID=%s\n' "$ACCT" "$G1" "$G2"; }

# fresh: a clean root and state for the next scenario, all inputs valid, nothing installed yet.
fresh() {
  rm -rf "$R" "$STATE" "$T_TMP/sym-target"
  mkdir -p "$ETC" "$DYN" "$STATE/owner" "$TD" "$SD" "$T_TMP/sym-target"
  t_reset_calls
  printf 'ACCESS_TEAM_DOMAIN=team.example.test\nACCESS_AUD=%s\n' "$AUD" > "$ETC/access.env"
  printf 'ACCESS_TEAM_DOMAIN=team.example.test\nACCESS_AUD=%s\n' "$AUD2" > "$ETC/admin-access.env"
  printf 'PLATFORM_DOMAIN=example.test\n' > "$ETC/ingress.env"
  chmod 644 "$ETC/access.env" "$ETC/admin-access.env" "$ETC/ingress.env"
  chmod 750 "$TD"
  setowner "$TD" "0:64325"
  chmod 2770 "$SD"
  setowner "$SD" "0:64325"
  mkf "$TF" 640 "$TOK_A\n"
  mkf "$GE" 640 "$(genv)\n"
  mkf "$AL" 660 ""
  mkf "$LK" 660 ""
  printf 'platform-access:x:64325:\n' > "$STATE/group_line"
  printf 'root:x:0:0::/root:/bin/bash\ndeploy:x:1001:1001::/home/deploy:/bin/bash\n' > "$STATE/passwd_all"
  touch "$STATE/network_exists"
  : > "$STATE/images"
  export INSTALL_ADMIN_TESTING=1
  export INSTALL_ADMIN_ROOT="$R"
  export INSTALL_ADMIN_SUDO=fakesudo
  export INSTALL_ADMIN_HEALTH_TIMEOUT=2
  export INSTALL_ADMIN_POLL=0.1
  export INSTALL_ADMIN_NET_TIMEOUT=30
}

ins() { run_cmd "$script" "$@"; }
installed() { fresh; ins install; t_reset_calls; }

# meta <path>: "<uid>:<gid> <mode>" as the stat stub reports it.
meta() { stat -c '%u:%g %a' -- "$1"; }

# only_already <label>: every output line is an already: line, the next: line or a phase timing line.
only_already() {
  local extra
  extra="$(grep -v -E '^already:|^next: |^[0-9T:Z-]+ phase ' <<<"$out" | grep -v '^$' || true)"
  if [ -n "$out" ] && [ -z "$extra" ]; then _pass; else _fail "$1" "non-already lines: $extra"; fi
}

# want_record: the record install-admin must hold, computed from the placed copy and the host files.
want_record() {
  printf 'admin-access.env=%s\ntoken=%s\ngroup.env=%s\n' "$(sha256sum < "$COPY" | cut -d ' ' -f 1)" "$(sha256sum < "$TF" | cut -d ' ' -f 1)" "$(sha256sum < "$GE" | cut -d ' ' -f 1)"
}

forces() { grep -c 'force=1' "$STATE/compose_log" || true; }

ADMIN_TAG_NOW="$(INSTALL_ADMIN_TESTING=1 INSTALL_ADMIN_SOURCE_ONLY=1 bash -c '. "$1"; d="$(mktemp -d)"; write_inputs "$d"; source_hash "$d"; rm -rf "$d"' _ "$script")"

# ---- usage ----

ins --bogus
expect_rc "an unknown argument is a usage error" 2
ins install --host
expect_rc "--host without a value is a usage error" 2
ins install --host -oProxyCommand=x
expect_rc "an option-looking --host is refused" 2
run_cmd env -u INSTALL_ADMIN_TESTING INSTALL_ADMIN_ROOT=/nonexistent/secret-root "$script" --help
expect_rc "--help works without the testing guard" 0
expect_out_has "an override without INSTALL_ADMIN_TESTING is dropped with its name" "ignoring test overrides without INSTALL_ADMIN_TESTING=1: INSTALL_ADMIN_ROOT"
expect_out_lacks "the dropped override's value is never printed" "/nonexistent/secret-root"

# a privilege prefix that fails: install, status and verify refuse before any docker call or file mutation
mkstub failsudo <<'EOF'
exit 1
EOF
for sub in install status verify; do
  fresh
  run_cmd env INSTALL_ADMIN_SUDO=failsudo "$script" "$sub"
  expect_rc "$sub with a failing sudo is refused" 1
  expect_out_has "$sub with a failing sudo says so" "no usable privilege (sudo -n failed)"
  expect_calls_lacks "$sub with a failing sudo makes no docker call" "docker"
  expect_calls_lacks "$sub with a failing sudo installs no file" "install -"
  expect_calls_lacks "$sub with a failing sudo moves no file" "mv "
  expect_eq "$sub with a failing sudo creates no install directory" "$([ -e "$IDIR" ] && echo yes || echo no)" "no"
done
# a non-numeric timeout or poll is a usage error (rc 2)
for knob in INSTALL_ADMIN_HEALTH_TIMEOUT INSTALL_ADMIN_BUILD_TIMEOUT INSTALL_ADMIN_NET_TIMEOUT INSTALL_ADMIN_POLL; do
  fresh
  run_cmd env "$knob=abc" "$script" install
  expect_rc "a non-numeric $knob is refused" 2
  expect_out_has "a non-numeric $knob is named" "$knob must be"
  expect_calls_lacks "a non-numeric $knob makes no docker call" "docker"
done

# ---- a clean install ----

fresh
ins install
expect_rc "install on a prepared host" 0
expect_out_has "install reports done" "install-admin: done (admin portal healthy and routed)"
expect_out_has "the next command is printed" 'next: make host-verify-ingress HOST=<alias> ARGS="--domain <domain>"'
expect_out_has "the build is bracketed by phase lines" " phase build start"
expect_out_has "the build end line carries rc and duration" " phase build end rc=0 dur="
expect_out_has "the builder pull is a phase" " phase pull end rc=0 dur="
expect_out_has "the module download is a phase" " phase mod-download end rc=0 dur="
expect_out_has "compose up is a phase" " phase compose-up end rc=0 dur="
expect_eq "the install directory is root:root 0755" "$(meta "$IDIR")" "0:0 755"
expect_eq "the copy directory is root:root 0755" "$(meta "$COPYD")" "0:0 755"
expect_eq "the copy is root:64325 0640" "$(meta "$COPY")" "0:64325 640"
expect_eq "the copy equals the host source" "$(cmp -s "$COPY" "$ETC/admin-access.env" && echo same)" "same"
expect_eq "compose.yaml is root:root 0644" "$(meta "$IDIR/compose.yaml")" "0:0 644"
expect_eq "the route file is root:root 0644" "$(meta "$ROUTE")" "0:0 644"
expect_eq "inputs.sha256 is root:root 0600" "$(meta "$REC")" "0:0 600"
expect_eq "the route file is the template with the domain filled in" "$(cat "$ROUTE")" "$(sed 's/\${PLATFORM_DOMAIN}/example.test/g' "$access_src/admin-route.yml.tmpl")"
expect_eq "compose runs with the source-hash image tag and the domain" "$(cat "$STATE/compose_env")" "ADMIN_TAG=$ADMIN_TAG_NOW PLATFORM_DOMAIN=example.test"
expect_eq "the image was built once" "$(wc -l < "$STATE/build_log" | tr -d ' ')" "1"
expect_calls_has "the build targets the portal stage with buildkit" "env DOCKER_BUILDKIT=1 timeout 1200 docker build --target portal"
expect_calls_has "the build gets the tag as VERSION" "--build-arg VERSION=$ADMIN_TAG_NOW -t platform-admin:$ADMIN_TAG_NOW"
expect_eq "the container was created once" "$(sort "$STATE/created_log" | tr '\n' ' ')" "platform-admin "
expect_eq "no recreate on a first install" "$(forces)" "0"
expect_eq "the record holds the three hashes" "$(cat "$REC")" "$(want_record)"
expect_calls_lacks "the hostname is never curled" "curl"
expect_out_lacks "no token value in the output" "$TOK_A"
expect_out_lacks "no aud value in the output" "$AUD2"
expect_out_lacks "no account id in the output" "$ACCT"
expect_out_lacks "no group id in the output" "$G1"
expect_out_lacks "no admin group id in the output" "$G2"
for v in "$TOK_A" "$AUD" "$AUD2" "$ACCT" "$G1" "$G2"; do
  expect_calls_lacks "no secret value on an argv" "$v"
done

# ---- a second run changes nothing ----

: > "$STATE/created_log"
t_reset_calls
ins install
expect_rc "second install" 0
only_already "a second install prints only already: lines"
expect_out_lacks "no done line on an unchanged rerun" "install-admin: done"
expect_out_has "the next line is still printed" 'next: make host-verify-ingress HOST=<alias> ARGS="--domain <domain>"'
expect_eq "no container was created on the second run" "$(wc -c < "$STATE/created_log" | tr -d ' ')" "0"
expect_eq "the image was not rebuilt" "$(wc -l < "$STATE/build_log" | tr -d ' ')" "1"
expect_calls_lacks "no recreate on the second run" "--force-recreate"
expect_calls_lacks "the hostname is never curled on a rerun" "curl"

# ---- a drifted install directory is corrected, with privilege ----

chmod 700 "$IDIR"
setowner "$IDIR" "1001:1001"
t_reset_calls
ins install
expect_rc "install over a drifted install directory" 0
expect_out_has "the drift is reported with the old and new owner and mode" "changed: $IDIR/ (was '1001:1001 700', now '0:0 755')"
expect_eq "the install directory is root:root 0755 again" "$(meta "$IDIR")" "0:0 755"
expect_privileged "the owner correction" chown

# ---- install preconditions fail before any mutation ----

# pcase <expected text> <label> <mutator and args...>: the mutator runs on a fresh host, install must refuse.
pcase() {
  local want="$1" label="$2"
  shift 2
  fresh
  "$@"
  ins install
  expect_rc "install refuses: $label" 1
  expect_out_has "the refusal names the cause: $label" "$want"
  expect_out_has "nothing was installed: $label" "nothing was installed"
  expect_calls_lacks "no compose call: $label" "docker compose"
  expect_calls_lacks "no build: $label" "docker build"
  expect_calls_lacks "no install call: $label" "install -"
}
# pok <label> <mutator and args...>: the mutated host still installs.
pok() {
  local label="$1"
  shift
  fresh
  "$@"
  ins install
  expect_rc "install accepts: $label" 0
  expect_out_has "installed: $label" "install-admin: done"
}
m_rm() { rm -rf "$1"; }
m_mode() { chmod "$2" "$1"; }
m_own() { setowner "$1" "$2"; }
m_sym() { rm -rf "$1"; mkdir -p "$(dirname "$1")"; ln -s "$T_TMP/sym-target" "$1"; }
m_wr() { printf '%b' "$2" > "$1"; }
m_dir() { mkdir -p "$1"; }

# the two env sources
pcase "admin-access.env missing" "admin-access.env missing" m_rm "$ETC/admin-access.env"
pcase "admin-access.env is empty" "admin-access.env empty" m_wr "$ETC/admin-access.env" ""
pcase "admin-access.env ($ETC/admin-access.env) must hold exactly" "admin-access.env without ACCESS_AUD" m_wr "$ETC/admin-access.env" "ACCESS_TEAM_DOMAIN=team.example.test\n"
pcase "admin-access.env ($ETC/admin-access.env) must hold exactly" "admin-access.env with a short aud" m_wr "$ETC/admin-access.env" "ACCESS_TEAM_DOMAIN=team.example.test\nACCESS_AUD=abc\n"
pcase "admin-access.env is a symlink" "admin-access.env is a symlink" m_sym "$ETC/admin-access.env"
pcase "admin-access.env uid:gid/mode is '1000:0 644', want '0:0 644'" "admin-access.env wrong owner" m_own "$ETC/admin-access.env" "1000:0"
pcase "access.env uid:gid/mode is '0:0 666', want '0:0 644'" "access.env world-writable" m_mode "$ETC/access.env" 666
pcase "access.env missing" "access.env missing" m_rm "$ETC/access.env"
pcase "access.env ($ETC/access.env) must hold exactly" "access.env malformed" m_wr "$ETC/access.env" "ACCESS_TEAM_DOMAIN=team.example.test\n"
pcase "admin-access.env carries the wildcard ACCESS_AUD; set ACCESS_ADMIN_AUD to the admin Access app's aud and rerun make host-access-env" "admin aud equals the wildcard aud" m_wr "$ETC/admin-access.env" "ACCESS_TEAM_DOMAIN=team.example.test\nACCESS_AUD=$AUD\n"

# platform inputs
pcase "network platform is missing" "the platform network is missing" m_rm "$STATE/network_exists"
pcase "the ingress dynamic directory" "the dynamic directory is missing" m_rm "$DYN"
pcase "ingress.env is missing" "ingress.env missing" m_rm "$ETC/ingress.env"
pcase "PLATFORM_DOMAIN in" "an invalid PLATFORM_DOMAIN" m_wr "$ETC/ingress.env" "PLATFORM_DOMAIN=Not_A_Domain\n"
pcase "ingress.env must hold exactly one PLATFORM_DOMAIN= line" "two PLATFORM_DOMAIN lines" m_wr "$ETC/ingress.env" "PLATFORM_DOMAIN=example.test\nPLATFORM_DOMAIN=other.test\n"

# the platform-access group
pcase "group platform-access is missing" "the group is missing" m_rm "$STATE/group_line"
pcase "group platform-access has members" "the group has members" m_wr "$STATE/group_line" "platform-access:x:64325:deploy\n"
pcase "group platform-access has gid 64326, want 64325" "the group has the wrong gid" m_wr "$STATE/group_line" "platform-access:x:64326:\n"
pcase "gid 64325 is some account's primary group" "the group is an account's primary group" m_wr "$STATE/passwd_all" "root:x:0:0::/root:/bin/bash\nsvc:x:1002:64325::/nonexistent:/usr/sbin/nologin\n"

# the token directory, exact owner:gid:mode, never followed when a symlink
pcase "token directory is missing" "token directory missing" m_rm "$TD"
pcase "token directory uid:gid/mode is '0:64325 755', want '0:64325 750'" "token directory too loose" m_mode "$TD" 755
pcase "token directory uid:gid/mode is '0:64325 700', want '0:64325 750'" "token directory too tight" m_mode "$TD" 700
pcase "token directory uid:gid/mode is '1000:64325 750', want '0:64325 750'" "token directory wrong uid" m_own "$TD" "1000:64325"
pcase "token directory uid:gid/mode is '0:100 750', want '0:64325 750'" "token directory wrong gid" m_own "$TD" "0:100"
pcase "token directory is a symlink" "token directory is a symlink" m_sym "$TD"

# the token file
pcase "token file is missing" "token missing" m_rm "$TF"
pcase "token file uid:gid/mode is '0:64325 600', want '0:64325 640'" "token too tight" m_mode "$TF" 600
pcase "token file uid:gid/mode is '0:64325 644', want '0:64325 640'" "token too loose" m_mode "$TF" 644
pcase "token file uid:gid/mode is '1000:64325 640', want '0:64325 640'" "token wrong uid" m_own "$TF" "1000:64325"
pcase "token file uid:gid/mode is '0:100 640', want '0:64325 640'" "token wrong gid" m_own "$TF" "0:100"
pcase "token file is a symlink" "token is a symlink" m_sym "$TF"
pcase "the token file $TF must be one line of 20-200 characters" "token of 19 characters" m_wr "$TF" "${TOK_A:0:19}\n"
pcase "the token file $TF must be one line of 20-200 characters" "token of 201 characters" m_wr "$TF" "$(printf 'a%.0s' $(seq 1 201))\n"
pcase "the token file $TF must be one line of 20-200 characters" "token with a bad character" m_wr "$TF" "${TOK_A:0:39}!\n"
pcase "the token file $TF must be one line of 20-200 characters" "a two-line token" m_wr "$TF" "$TOK_A\nsecond-line-here-is-long-enough\n"
pcase "the token file $TF must be one line of 20-200 characters" "a CRLF token" m_wr "$TF" "$TOK_A\r\n"
pcase "the token file $TF must be one line of 20-200 characters" "a token ending in two newlines" m_wr "$TF" "$TOK_A\n\n"
pok "a token without a trailing newline" m_wr "$TF" "$TOK_A"
pok "a token of exactly 20 characters" m_wr "$TF" "${TOK_A:0:20}\n"
pok "a token of exactly 200 characters" m_wr "$TF" "$(printf 'a%.0s' $(seq 1 200))\n"

# group.env: exact owner:gid:mode, then every rule the portal enforces at startup
pcase "group.env is missing" "group.env missing" m_rm "$GE"
pcase "group.env uid:gid/mode is '0:64325 600', want '0:64325 640'" "group.env too tight" m_mode "$GE" 600
pcase "group.env uid:gid/mode is '0:64325 644', want '0:64325 640'" "group.env too loose" m_mode "$GE" 644
pcase "group.env uid:gid/mode is '1000:64325 640', want '0:64325 640'" "group.env wrong uid" m_own "$GE" "1000:64325"
pcase "group.env uid:gid/mode is '0:100 640', want '0:64325 640'" "group.env wrong gid" m_own "$GE" "0:100"
pcase "group.env is a symlink" "group.env is a symlink" m_sym "$GE"
pcase "group.env line 4 is unexpected" "an unexpected line" m_wr "$GE" "$(genv)\nEXTRA=1\n"
pcase "group.env: ACCESS_ACCOUNT_ID is missing" "a missing account id" m_wr "$GE" "ACCESS_GROUP_ID=$G1\nACCESS_ADMIN_GROUP_ID=$G2\n"
pcase "group.env: ACCESS_GROUP_ID is missing" "a missing group id" m_wr "$GE" "ACCESS_ACCOUNT_ID=$ACCT\nACCESS_ADMIN_GROUP_ID=$G2\n"
pcase "group.env: ACCESS_ADMIN_GROUP_ID is missing" "a missing admin group id" m_wr "$GE" "ACCESS_ACCOUNT_ID=$ACCT\nACCESS_GROUP_ID=$G1\n"
pcase "group.env: duplicate ACCESS_ACCOUNT_ID" "a duplicate account id" m_wr "$GE" "$(genv)\nACCESS_ACCOUNT_ID=$ACCT\n"
pcase "group.env: duplicate ACCESS_GROUP_ID" "a duplicate group id" m_wr "$GE" "$(genv)\nACCESS_GROUP_ID=$G1\n"
pcase "group.env: duplicate ACCESS_ADMIN_GROUP_ID" "a duplicate admin group id" m_wr "$GE" "$(genv)\nACCESS_ADMIN_GROUP_ID=$G3\n"
pcase "group.env: ACCESS_ACCOUNT_ID must be 32 lowercase hex characters" "a bad account id" m_wr "$GE" "ACCESS_ACCOUNT_ID=0123456789ABCDEF0123456789abcdef\nACCESS_GROUP_ID=$G1\nACCESS_ADMIN_GROUP_ID=$G2\n"
pcase "group.env: ACCESS_GROUP_ID must be a lowercase UUID" "a bad group id" m_wr "$GE" "ACCESS_ACCOUNT_ID=$ACCT\nACCESS_GROUP_ID=not-a-uuid\nACCESS_ADMIN_GROUP_ID=$G2\n"
pcase "group.env: ACCESS_ADMIN_GROUP_ID must be a lowercase UUID" "a bad admin group id" m_wr "$GE" "ACCESS_ACCOUNT_ID=$ACCT\nACCESS_GROUP_ID=$G1\nACCESS_ADMIN_GROUP_ID=NOT-A-UUID\n"
pcase "group.env: ACCESS_ADMIN_GROUP_ID must differ from ACCESS_GROUP_ID" "the admin id equals the group id" m_wr "$GE" "ACCESS_ACCOUNT_ID=$ACCT\nACCESS_GROUP_ID=$G1\nACCESS_ADMIN_GROUP_ID=$G1\n"
pcase "group.env: ACCESS_ACCOUNT_ID must be 32 lowercase hex characters with no quotes or whitespace" "a quoted account id" m_wr "$GE" "ACCESS_ACCOUNT_ID=\"$ACCT\"\nACCESS_GROUP_ID=$G1\nACCESS_ADMIN_GROUP_ID=$G2\n"
pcase "group.env: ACCESS_GROUP_ID must be a lowercase UUID with no quotes or whitespace" "a group id with trailing whitespace" m_wr "$GE" "ACCESS_ACCOUNT_ID=$ACCT\nACCESS_GROUP_ID=$G1 \nACCESS_ADMIN_GROUP_ID=$G2\n"
pcase "group.env: ACCESS_ADMIN_GROUP_ID must be a lowercase UUID with no quotes or whitespace" "an admin id with a CR" m_wr "$GE" "ACCESS_ACCOUNT_ID=$ACCT\nACCESS_GROUP_ID=$G1\nACCESS_ADMIN_GROUP_ID=$G2\r\n"
expect_out_lacks "a bad group.env value is never printed" "$G2"
pcase "group.env line 2 is unexpected" "a blank line" m_wr "$GE" "ACCESS_ACCOUNT_ID=$ACCT\n\nACCESS_GROUP_ID=$G1\nACCESS_ADMIN_GROUP_ID=$G2\n"
pcase "group.env line 1 is unexpected" "a comment line" m_wr "$GE" "# note\n$(genv)\n"
pcase "group.env line 4 is unexpected" "a double trailing newline (blank last line)" m_wr "$GE" "$(genv)\n\n"
pok "group.env without a trailing newline" m_wr "$GE" "ACCESS_ACCOUNT_ID=$ACCT\nACCESS_GROUP_ID=$G1\nACCESS_ADMIN_GROUP_ID=$G2"

# the state directory and its two files
pcase "state directory is missing" "state directory missing" m_rm "$SD"
pcase "state directory uid:gid/mode is '0:64325 770', want '0:64325 2770'" "state directory without setgid" m_mode "$SD" 00770
pcase "state directory uid:gid/mode is '1000:64325 2770', want '0:64325 2770'" "state directory wrong uid" m_own "$SD" "1000:64325"
pcase "state directory uid:gid/mode is '0:100 2770', want '0:64325 2770'" "state directory wrong gid" m_own "$SD" "0:100"
pcase "state directory is a symlink" "state directory is a symlink" m_sym "$SD"
pcase "audit.log is missing" "audit.log missing" m_rm "$AL"
pcase "audit.log uid:gid/mode is '0:64325 600', want '0:64325 660'" "audit.log wrong mode" m_mode "$AL" 600
pcase "audit.log uid:gid/mode is '1000:64325 660', want '0:64325 660'" "audit.log wrong uid" m_own "$AL" "1000:64325"
pcase "audit.log uid:gid/mode is '0:100 660', want '0:64325 660'" "audit.log wrong gid" m_own "$AL" "0:100"
pcase "audit.log is a symlink" "audit.log is a symlink" m_sym "$AL"
pcase "access.lock is missing" "access.lock missing" m_rm "$LK"
pcase "access.lock uid:gid/mode is '0:64325 664', want '0:64325 660'" "access.lock wrong mode" m_mode "$LK" 664
pcase "access.lock uid:gid/mode is '1000:64325 660', want '0:64325 660'" "access.lock wrong uid" m_own "$LK" "1000:64325"
pcase "access.lock uid:gid/mode is '0:100 660', want '0:64325 660'" "access.lock wrong gid" m_own "$LK" "0:100"
pcase "access.lock is a symlink" "access.lock is a symlink" m_sym "$LK"

# placed-file paths: a directory or symlink where a file goes, and where a directory goes
pcase "$ROUTE is a directory" "a directory in place of admin.yml" m_dir "$ROUTE"
pcase "$ROUTE.new is a directory" "a directory in place of admin.yml.new" m_dir "$ROUTE.new"
pcase "$ROUTE is a symlink" "a symlink in place of admin.yml" m_sym "$ROUTE"
pcase "$COPY is a symlink" "a symlink in place of the copy" m_sym "$COPY"
pcase "$COPY.new is a symlink" "a symlink in place of the copy .new" m_sym "$COPY.new"
pcase "$IDIR/compose.yaml is a directory" "a directory in place of compose.yaml" m_dir "$IDIR/compose.yaml"
pcase "$REC is a directory" "a directory in place of inputs.sha256" m_dir "$REC"
pcase "install directory is a symlink" "a symlinked install directory" m_sym "$IDIR"
pcase "admin-portal input directory is a symlink" "a symlinked copy directory" m_sym "$COPYD"
pcase "admin-portal input directory is not a directory" "a file in place of the copy directory" m_wr "$COPYD" "x\n"

# all problems are printed together, not first failure only
fresh
chmod 644 "$TF"
rm -rf "$SD"
ins install
expect_rc "two failures refuse install" 1
expect_out_has "the loose token is named" "token file uid:gid/mode is '0:64325 644'"
expect_out_has "the missing state directory is named too" "state directory is missing"
expect_out_has "the instructions are printed" "Prerequisites are installed by their own targets"

# a build-time precondition: the build network and the disk are checked only when the image must be built
fresh
touch "$STATE/pull_fail"
ins install
expect_rc "an unreachable builder registry refuses install" 1
expect_out_has "the registry problem is named" "cannot pull the pinned builder image"
expect_out_has "the failed pull is a phase with its rc" " phase pull end rc=1 dur="
expect_calls_lacks "no build after a failed pull" "docker build"
fresh
touch "$STATE/moddl_fail"
ins install
expect_rc "an unreachable module proxy refuses install" 1
expect_out_has "the module problem is named" "go mod download"
fresh
echo 100 > "$STATE/df_avail"
ins install
expect_rc "low disk refuses install" 1
expect_out_has "the disk problem is named" "free disk space"
installed
touch "$STATE/pull_fail" "$STATE/moddl_fail"
echo 100 > "$STATE/df_avail"
ins install
expect_rc "with the image present neither the network nor the disk is checked" 0
only_already "an unchanged install on an offline, full host is a no-op"

# a build failure dies naming the build, leaving no container and no route
fresh
touch "$STATE/build_fail"
ins install
expect_rc "a failed build fails install" 1
expect_out_has "the build failure is named" "the build of platform-admin:"
expect_out_has "the failed build is a phase with its rc" " phase build end rc=1 dur="
expect_eq "no container after a failed build" "$([ -e "$STATE/cimg_platform-admin" ] && echo yes || echo no)" "no"
expect_eq "no route after a failed build" "$([ -e "$ROUTE" ] && echo yes || echo no)" "no"

# ---- input changes recreate the container exactly once ----

recreate_block() { # label, mutator
  installed
  "$2"
  ins install
  expect_rc "install after a change: $1" 0
  expect_out_has "the container is reported recreated: $1" "changed: platform-admin recreated"
  if [ "$1" = "admin-access.env" ]; then expect_out_has "the copy is re-placed" "changed: $COPY"; fi
  expect_eq "exactly one --force-recreate: $1" "$(forces)" "1"
  expect_calls_has "the recreate names the service: $1" "--force-recreate platform-admin"
  expect_eq "the record equals the wanted record: $1" "$(cat "$REC")" "$(want_record)"
  : > "$STATE/compose_log"
  t_reset_calls
  ins install
  expect_rc "rerun after the recreate: $1" 0
  only_already "a rerun after the recreate prints only already: lines: $1"
  expect_eq "nothing is forced on the rerun: $1" "$(forces)" "0"
  expect_calls_lacks "no --force-recreate on the rerun: $1" "--force-recreate"
}
c_copy() { printf 'ACCESS_TEAM_DOMAIN=team.example.test\nACCESS_AUD=%s\n' "$AUD3" > "$ETC/admin-access.env"; }
c_token() { printf '%s\n' "$TOK_B" > "$TF"; }
c_group() { printf 'ACCESS_ACCOUNT_ID=%s\nACCESS_GROUP_ID=%s\nACCESS_ADMIN_GROUP_ID=%s\n' "$ACCT" "$G1" "$G3" > "$GE"; }
recreate_block "admin-access.env" c_copy
recreate_block "the token" c_token
recreate_block "group.env" c_group

# installed host, changed copy, compose up fails: the old route and the record stay, the rerun recreates exactly once
installed
c_copy
REC_BEFORE="$(cat "$REC")"
ROUTE_BEFORE="$(cat "$ROUTE")"
touch "$STATE/up_fail"
ins install
expect_rc "install fails when compose up fails" 1
expect_out_has "the failed up is a phase with its rc" " phase compose-up end rc=1 dur="
expect_eq "inputs.sha256 is unchanged after the failed up" "$(cat "$REC")" "$REC_BEFORE"
expect_eq "the old admin.yml is unchanged after the failed up" "$(cat "$ROUTE")" "$ROUTE_BEFORE"
rm -f "$STATE/up_fail"
: > "$STATE/compose_log"
ins install
expect_rc "the rerun after the failed up" 0
expect_eq "the rerun does exactly one --force-recreate" "$(forces)" "1"
expect_eq "the record equals the wanted record after the rerun" "$(cat "$REC")" "$(want_record)"
ins install
only_already "a further run is a no-op"

# half-failed first installs: no route, no record, and the rerun converges
half_failed() { # label, switch file
  fresh
  touch "$STATE/$2"
  ins install
  expect_rc "a first install fails: $1" 1
  expect_eq "no admin.yml after the failed first install: $1" "$([ -e "$ROUTE" ] && echo yes || echo no)" "no"
  expect_eq "no inputs.sha256 after the failed first install: $1" "$([ -e "$REC" ] && echo yes || echo no)" "no"
  rm -f "$STATE/$2"
  : > "$STATE/compose_log"
  ins install
  expect_rc "the rerun converges: $1" 0
  expect_expect_route="$([ -e "$ROUTE" ] && echo yes || echo no)"
  expect_eq "the rerun places the route: $1" "$expect_expect_route" "yes"
  expect_eq "the rerun writes the record: $1" "$(cat "$REC")" "$(want_record)"
  ins install
  only_already "a further run is a no-op: $1"
  ins verify
  expect_rc "verify passes after the converged rerun: $1" 0
}
half_failed "compose up fails" up_fail
expect_eq "no force-recreate after a first-install up failure (no container existed)" "$(forces)" "0"
half_failed "the container is unhealthy" unhealthy_after_up
expect_eq "the unhealthy first install is recreated once on the rerun" "$(forces)" "1"

# unhealthy after a change: the record stays, the rerun converges
installed
c_copy
REC_BEFORE="$(cat "$REC")"
touch "$STATE/unhealthy_after_up"
ins install
expect_rc "an unhealthy container fails install" 1
expect_out_has "the unhealthy container is named" "platform-admin is unhealthy"
expect_eq "inputs.sha256 is unchanged after the unhealthy run" "$(cat "$REC")" "$REC_BEFORE"
rm -f "$STATE/unhealthy_after_up"
ins install
expect_rc "the next install converges" 0
expect_eq "the record equals the wanted record after converging" "$(cat "$REC")" "$(want_record)"

# rollback rerun: healthy container, admin.yml deleted: only the route is re-placed
installed
REC_BEFORE="$(cat "$REC")"
rm -f "$ROUTE"
: > "$STATE/compose_log"
ins install
expect_rc "the rollback rerun" 0
expect_out_has "the route is re-placed" "changed: $ROUTE"
expect_eq "the route is the only changed: line" "$(grep -c '^changed:' <<<"$out" || true)" "1"
expect_eq "nothing is recreated on the rollback rerun" "$(forces)" "0"
expect_eq "the record is unchanged on the rollback rerun" "$(cat "$REC")" "$REC_BEFORE"
expect_eq "the container was not created again" "$(wc -l < "$STATE/created_log" | tr -d ' ')" "1"
ins install
only_already "a further run after the rollback rerun is a no-op"
ins verify
expect_rc "verify passes after the rollback rerun re-placed admin.yml" 0

# ---- verify and status ----

installed
ins verify
expect_rc "verify on a clean install" 0
expect_out_has "verify reports all checks passed" "install-admin: all checks passed"
expect_out_lacks "a clean verify prints no FAIL" "FAIL:"
expect_out_has "the image tag check ran" "runs the image for the current source hash ($ADMIN_TAG_NOW)"
expect_out_has "the mounts check ran" "mounts exactly the copy (ro), token (ro) and state (rw) directories"
expect_out_has "the memory check ran" "memory limit is 48m"
expect_out_has "the route check ran" "route file equals the rendered template"
expect_out_lacks "verify prints no token" "$TOK_A"
expect_out_lacks "verify prints no admin aud" "$AUD2"
expect_out_lacks "verify prints no account id" "$ACCT"
expect_out_lacks "verify prints no group id" "$G1"
expect_out_lacks "verify prints no admin group id" "$G2"
ins status
expect_rc "status on a clean install" 0
expect_out_has "status reports all checks passed" "install-admin: all checks passed"

# vcase <expected text> <label> <mutator and args...>: one drift on an installed host. verify exits 1 naming the cause, status
# exits 0 and names it too, and neither makes a mutating call.
vcase() {
  local want="$1" label="$2"
  shift 2
  installed
  "$@"
  t_reset_calls
  ins verify
  expect_rc "verify fails: $label" 1
  expect_out_has "verify names the cause: $label" "$want"
  expect_out_has "verify counts the failure: $label" "check(s) failed"
  expect_calls_lacks "verify never runs compose: $label" "docker compose"
  expect_calls_lacks "verify never builds: $label" "docker build"
  expect_calls_lacks "verify never pulls: $label" "docker pull"
  expect_calls_lacks "verify never runs a container: $label" "docker run"
  expect_calls_lacks "verify never installs a file: $label" "install -"
  expect_calls_lacks "verify never moves a file: $label" "mv "
  expect_calls_lacks "verify never chowns: $label" "chown"
  ins status
  expect_rc "status stays 0: $label" 0
  expect_out_has "status names the cause: $label" "$want"
  expect_out_lacks "no token value in the output: $label" "$TOK_A"
  expect_out_lacks "no admin aud value in the output: $label" "$AUD2"
  expect_out_lacks "no group id in the output: $label" "$G2"
}
m_append() { printf '%b' "$2" >> "$1"; }
m_images_rm() { : > "$STATE/images"; }
MNT_COPY="$R/etc/platform/admin-portal|/etc/platform/admin-portal|false"
MNT_TOKEN="$R/etc/platform/access-token|/etc/platform/access-token|false"
MNT_STATE="$R/var/lib/platform/access|/var/lib/platform/access|true"
m_mounts() { printf '%s\n' "$@" > "$STATE/mounts"; }

vcase "route file missing: $ROUTE" "the route is gone" m_rm "$ROUTE"
vcase "route file $ROUTE differs from the rendered template" "the route is edited" m_append "$ROUTE" "# edit\n"
vcase "admin-access.env copy ($COPY) differs from its source" "the copy is edited" m_append "$COPY" "# edit\n"
vcase "admin-access.env copy ($COPY) differs from its source" "the source changed" c_copy
vcase "admin-access.env copy uid:gid/mode is '0:100 640'" "the copy has the wrong owner" m_own "$COPY" "0:100"
vcase "compose.yaml bytes differ from the embedded payload" "compose.yaml drifted" m_append "$IDIR/compose.yaml" "# edit\n"
vcase "image platform-admin:$ADMIN_TAG_NOW is missing" "the image is gone" m_images_rm
vcase "runs image 'platform-admin:0000000000000000'" "the image tag is stale" m_wr "$STATE/image_tag" "platform-admin:0000000000000000\n"
vcase "publishes a port" "a published port" m_wr "$STATE/ports" "8080/tcp\n"
vcase "carries the platform.app label" "the app label" m_wr "$STATE/labels" "platform.app\n"
vcase "ReadonlyRootfs is 'false'" "read-only root off" m_wr "$STATE/readonly_rootfs" "false\n"
vcase "Config.User is '0:0'" "the user changed" m_wr "$STATE/user" "0:0\n"
vcase "HostConfig.GroupAdd is not exactly [64325]" "an extra group" m_wr "$STATE/group_add" "[64325 100]\n"
vcase "HostConfig.GroupAdd is not exactly [64325]" "a missing group" m_wr "$STATE/group_add" "[]\n"
vcase "mounts differ from the three directories" "the token directory mounted rw" m_mounts "$MNT_COPY" "${MNT_TOKEN%false}true" "$MNT_STATE"
vcase "mounts differ from the three directories" "a single-file mount" m_mounts "$MNT_COPY" "$MNT_TOKEN" "$MNT_STATE" "$R/etc/platform/admin-portal/admin-access.env|/etc/platform/admin-portal/admin-access.env|false"
vcase "mounts differ from the three directories" "docker.sock mounted" m_mounts "$MNT_COPY" "$MNT_TOKEN" "$MNT_STATE" "/var/run/docker.sock|/var/run/docker.sock|true"
vcase "mounts differ from the three directories" "the state directory mounted ro" m_mounts "$MNT_COPY" "$MNT_TOKEN" "${MNT_STATE%true}false"
vcase "mounts differ from the three directories" "a missing mount" m_mounts "$MNT_COPY" "$MNT_STATE"
vcase "memory limit is '134217728'" "the memory limit changed" m_wr "$STATE/memory" "134217728\n"
vcase "platform-admin is unhealthy" "the container is unhealthy" m_wr "$STATE/health" "unhealthy\n"
vcase "$REC is missing" "the record is gone" m_rm "$REC"
vcase "changed since its container was created" "the token changed (record differs)" c_token
vcase "changed since its container was created" "group.env changed (record differs)" c_group
vcase "install directory uid:gid/mode is '0:100 755'" "the install directory meta is wrong" m_own "$IDIR" "0:100"
vcase "admin-portal input directory uid:gid/mode is '0:0 700'" "the copy directory meta is wrong" m_mode "$COPYD" 700
vcase "token file uid:gid/mode is '0:64325 644'" "the token mode is loosened" m_mode "$TF" 644
vcase "admin aud differs from the wildcard aud: admin-access.env carries the wildcard ACCESS_AUD" "the admin aud equals the wildcard aud" m_wr "$ETC/admin-access.env" "ACCESS_TEAM_DOMAIN=team.example.test\nACCESS_AUD=$AUD\n"
vcase "network platform is missing" "the platform network is missing" m_rm "$STATE/network_exists"
vcase "group platform-access has gid 64326, want 64325" "the platform-access group has the wrong gid" m_wr "$STATE/group_line" "platform-access:x:64326:\n"
vcase "state directory uid:gid/mode is '0:64325 770', want '0:64325 2770'" "the state directory has the wrong mode" m_mode "$SD" 00770
vcase "group.env: ACCESS_ADMIN_GROUP_ID must be a lowercase UUID" "group.env is invalid" m_wr "$GE" "ACCESS_ACCOUNT_ID=$ACCT\nACCESS_GROUP_ID=$G1\nACCESS_ADMIN_GROUP_ID=NOT-A-UUID\n"
vcase "ingress.env is missing" "ingress.env is missing" m_rm "$ETC/ingress.env"
vcase "cannot render the route file" "ingress.env is missing (route cannot render)" m_rm "$ETC/ingress.env"
vcase "PLATFORM_DOMAIN in" "ingress.env is invalid" m_wr "$ETC/ingress.env" "PLATFORM_DOMAIN=Not_A_Domain\n"
vcase "cannot render the route file" "ingress.env is invalid (route cannot render)" m_wr "$ETC/ingress.env" "PLATFORM_DOMAIN=Not_A_Domain\n"

# ---- the embedded payloads ship what the Dockerfile COPYs ----

inputs_list="$(INSTALL_ADMIN_TESTING=1 INSTALL_ADMIN_SOURCE_ONLY=1 bash -c '. "$1"; image_inputs' _ "$script" | cut -d ' ' -f 1 | grep -v '^Dockerfile$' | LC_ALL=C sort)"
copy_list="$(awk '/^FROM / { stage = $NF } /^COPY / && !/--from/ && (stage == "build" || stage == "portal-build") { for (i = 2; i < NF; i++) print $i }' "$access_src/Dockerfile" | LC_ALL=C sort)"
expect_eq "the installer's build inputs are exactly the build and portal-build COPY sources (plus the Dockerfile)" "$inputs_list" "$copy_list"
for path in $inputs_list; do
  if [ -f "$access_src/$path" ]; then _pass; else _fail "build input $path exists in platform/access" "missing"; fi
done
cli_leak="$(grep -E '^cmd/access-user/' <<<"$inputs_list" || true)"
expect_eq "no cmd/access-user source is a build input" "$cli_leak" ""
mutation_inputs="$(grep -E '^internal/audit/audit\.go$|^internal/membership/membership\.go$|^cmd/admin-portal/mutate\.go$' <<<"$inputs_list" | tr '\n' ' ')"
expect_eq "the shared audit and membership sources and mutate.go are build inputs" "$mutation_inputs" "cmd/admin-portal/mutate.go internal/audit/audit.go internal/membership/membership.go "

# the embedded payloads equal their sources (the same property make lint checks, asserted here beside the build inputs)
payload_diff="$(INSTALL_ADMIN_TESTING=1 INSTALL_ADMIN_SOURCE_ONLY=1 bash -c '
  . "$1"; src="$2"
  while read -r path fn; do "$fn" | cmp -s - "$src/$path" || echo "differs: $path"; done < <(image_inputs)
  payload_compose_yaml | cmp -s - "$src/compose.yaml" || echo "differs: compose.yaml"
  payload_admin_route_yml_tmpl | cmp -s - "$src/admin-route.yml.tmpl" || echo "differs: admin-route.yml.tmpl"
' _ "$script" "$access_src")"
expect_eq "every embedded payload equals its tracked source" "$payload_diff" ""
# install-ingress.sh embeds the same route template (its guard admits admin.yml by exact body); compare the two regions
# textually (the marker, function and heredoc lines are dropped), since sourcing the ingress installer would run it.
route_region() { sed -n '/^# BEGIN-PAYLOAD platform\/access\/admin-route.yml.tmpl$/,/^# END-PAYLOAD platform\/access\/admin-route.yml.tmpl$/p' "$1" | tail -n +4 | head -n -3; }
expect_eq "the admin route template embedded here is non-empty" "$([ -n "$(route_region "$script")" ] && echo yes)" "yes"
expect_eq "payload_admin_route_yml_tmpl equals install-ingress.sh's" "$(route_region "$script")" "$(route_region "$here/install-ingress.sh")"

# the installer does not join the deploy gate: it writes no stamp file
installed
expect_eq "no stamp file is written" "$([ -e "$R/opt/platform/stamps/admin" ] && echo yes || echo no)" "no"

# over --host the script is streamed through exactly one ssh call
fresh
ins install --host alias
expect_rc "install over --host" 0
expect_calls_has "one ssh call carries the install" "ssh -o BatchMode=yes -- alias bash -s -- install"
expect_eq "exactly one ssh call" "$(grep -c '^ssh ' "$CALL_LOG" || true)" "1"

priv_watch_finish
t_finish
