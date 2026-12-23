#!/usr/bin/env bash
# Stub tests for install-status.sh. Every host path lands under INSTALL_STATUS_ROOT (honoured only with
# INSTALL_STATUS_TESTING=1), the privilege prefix is a logging fakesudo, and docker/systemctl/stat/chown/install/mv/df/ssh
# are stateful stubs on PATH (owners are recorded by the chown, install and mv stubs and reported by the stat stub; modes are
# real). No docker, systemd, network or real host is touched; the real image build is covered by test_status_image.sh.
#
# No routable address literals and no real key: the fixture values below are fake strings.
# SC2016: stub bodies are single-quoted on purpose. SC1091: lib.sh is sourced by relative path.
# SC2154: $out and $rc are set by run_cmd in lib.sh.
# shellcheck disable=SC1091,SC2016,SC2034,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
script="$here/install-status.sh"
status_src="$here/../status"

t_init
STATE="$T_TMP/state"
export STATE

# ---- stubs ----

# mkstub / mkstub_bash <name>: body from stdin under /bin/sh / bash; the stub first logs "<name> <argv...>" to the call log.
# shellcheck source=stub-lib.sh
. "$here/stub-lib.sh"
priv_watch chown install mv systemctl docker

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

mkstub getent <<'EOF'
case "$1" in
  passwd) [ "${2:-}" = deploy ] || exit 2; [ ! -f "$STATE/no_deploy_user" ] || exit 2; echo "deploy:x:1001:1001::/home/deploy:/bin/bash"; exit 0 ;;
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

# systemctl: the timer is enabled and active after `enable --now`; `start` writes a fresh snapshot (the collector ran).
mkstub systemctl <<'EOF'
S="$STATE"
case "$1" in
  daemon-reload) echo x >> "$S/reload_log"; exit 0 ;;
  enable) [ ! -f "$S/enable_fail" ] || exit 1; touch "$S/timer_enabled" "$S/timer_active"; exit 0 ;;
  is-enabled)
    q=0; [ "$2" != "--quiet" ] || q=1
    [ -f "$S/timer_enabled" ] || { [ "$q" -eq 1 ] || echo disabled; exit 1; }
    [ "$q" -eq 1 ] || echo enabled; exit 0 ;;
  is-active)
    q=0; [ "$2" != "--quiet" ] || q=1
    [ -f "$S/timer_active" ] || { [ "$q" -eq 1 ] || echo inactive; exit 1; }
    [ "$q" -eq 1 ] || echo active; exit 0 ;;
  start)
    [ ! -f "$S/collect_fail" ] || exit 1
    echo x >> "$S/collect_log"
    at="$(date -u -d "@$NOW" +%Y-%m-%dT%H:%M:%SZ)"
    mkdir -p "$SNAPDIR"
    printf '%s\t8000000\t4000000\t3\t100\t1\n' "$at" > "$SNAPDIR/host.tsv"
    printf 'demo\trunning\thealthy\tok\tabc\t2026-01-01T00:00:00Z\t1000\t2000\tdemo\t-\t-\n' > "$SNAPDIR/apps.tsv"
    exit 0 ;;
esac
exit 0
EOF

# docker: stateful. Switch files live in $STATE. Images are one ref per line in $STATE/images; a container exists when
# $STATE/cimg_<name> holds its image. `compose up` creates absent containers, replaces ones on another image, and with
# --force-recreate replaces the named one; every container creation is appended to $STATE/created_log.
mkstub docker <<'EOF'
S="$STATE"
sub="$1"
shift
mkctr() { # name image
  printf '%s\n' "$2" > "$S/cimg_$1"
  printf 'running|healthy\n' > "$S/state_$1"
  : > "$S/labels_$1"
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
    nodeps=0
    svc=""
    prev=""
    for a in "$@"; do
      case "$a" in
        up) up=1 ;;
        --force-recreate) force=1 ;;
        --no-deps) nodeps=1 ;;
        platform-status | platform-alerter) [ "$prev" = "-p" ] || svc="$a" ;;
      esac
      prev="$a"
    done
    [ "$up" -eq 1 ] || exit 0
    printf 'STATUS_TAG=%s PLATFORM_DOMAIN=%s\n' "${STATUS_TAG:-}" "${PLATFORM_DOMAIN:-}" > "$S/compose_env"
    printf 'up force=%s nodeps=%s svc=%s\n' "$force" "$nodeps" "$svc" >> "$S/compose_log"
    [ ! -f "$S/up_fail" ] || exit 1
    want="platform-status:$STATUS_TAG"
    for c in platform-status platform-alerter; do
      [ -z "$svc" ] || [ "$svc" = "$c" ] || continue
      if [ ! -f "$S/cimg_$c" ] || [ "$(cat "$S/cimg_$c")" != "$want" ] || [ "$force" -eq 1 ]; then
        mkctr "$c" "$want"
        [ ! -f "$S/unhealthy_after_up" ] || printf 'running|unhealthy\n' > "$S/state_$c"
      fi
    done
    exit 0 ;;
  port) cat "$S/port_$1" 2>/dev/null; exit 0 ;;
  inspect)
    fmt="$2"
    name="$3"
    [ -f "$S/cimg_$name" ] || exit 1
    case "$fmt" in
      *State.Status*) cat "$S/state_$name" 2>/dev/null || echo "running|healthy" ;;
      *Config.Image*) cat "$S/cimg_$name" ;;
      *Labels*) cat "$S/labels_$name" 2>/dev/null ;;
      *GroupAdd*) cat "$S/groupadd_$name" 2>/dev/null || echo "[64324]" ;;
      *Mounts*)
        if [ -f "$S/mounts_$name" ]; then cat "$S/mounts_$name"
        else printf '%s/var/lib/platform/notifs|/var/lib/platform/notifs|false\n' "${INSTALL_STATUS_ROOT:-}"; fi ;;
    esac
    exit 0 ;;
esac
exit 0
EOF

# ---- fixtures ----

KEYVAL='dak_fixture_key_value_not_real'
AUD="$(printf 'a%.0s' $(seq 1 64))"
AUD2="$(printf 'b%.0s' $(seq 1 64))"
NOW=1800000000
export NOW

setowner() { mkdir -p "$STATE/owner"; echo "$2" > "$STATE/owner/${1//\//_}"; }

# fresh: a clean root and state for the next scenario, all inputs valid, nothing installed yet.
fresh() {
  rm -rf "$T_TMP/root" "$STATE"
  R="$T_TMP/root"
  mkdir -p "$R/etc/platform" "$R/etc/systemd/system" "$R/opt/platform/ingress/dynamic" "$R/var/lib/platform/jobs-status" "$R/var/lib/platform/backup-status" "$R/var/lib/platform/notifs" "$STATE/owner"
  t_reset_calls
  printf 'ACCESS_TEAM_DOMAIN=team.example.test\nACCESS_AUD=%s\n' "$AUD" > "$R/etc/platform/access.env"
  printf 'PLATFORM_DOMAIN=example.test\n' > "$R/etc/platform/ingress.env"
  chmod 644 "$R/etc/platform/access.env" "$R/etc/platform/ingress.env"
  # the hub key directory as install-data.sh leaves it: deploy:64324 2750, empty (no key delivered yet)
  chmod 2750 "$R/var/lib/platform/notifs"
  setowner "$R/var/lib/platform/notifs" "1001:64324"
  touch "$STATE/network_exists"
  : > "$STATE/images"
  SNAPDIR="$R/var/lib/platform/status"
  export SNAPDIR
  export INSTALL_STATUS_TESTING=1
  export INSTALL_STATUS_ROOT="$R"
  export INSTALL_STATUS_SUDO=fakesudo
  export INSTALL_STATUS_HEALTH_TIMEOUT=2
  export INSTALL_STATUS_POLL=0.1
  export INSTALL_STATUS_NOW="$NOW"
  export INSTALL_STATUS_NET_TIMEOUT=30
}

ins() { run_cmd "$script" "$@"; }
installed() { fresh; ins install; t_reset_calls; }

# meta <path>: "<uid>:<gid> <mode>" as the stat stub reports it.
meta() { stat -c '%u:%g %a' -- "$1"; }

only_already() { # label
  local extra
  extra="$(grep -v '^already:' <<<"$out" | grep -v '^$' || true)"
  if [ -n "$out" ] && [ -z "$extra" ]; then _pass; else _fail "$1" "non-already lines: $extra"; fi
}

STATUS_TAG_NOW="$(INSTALL_STATUS_TESTING=1 INSTALL_STATUS_SOURCE_ONLY=1 bash -c '. "$1"; d="$(mktemp -d)"; write_inputs "$d"; source_hash "$d"; rm -rf "$d"' _ "$script")"

# ---- usage ----

ins --bogus
expect_rc "an unknown argument is a usage error" 2
ins install --host
expect_rc "--host without a value is a usage error" 2
ins status --host -oProxyCommand=x
expect_rc "an option-looking --host is refused" 2
run_cmd env -u INSTALL_STATUS_TESTING INSTALL_STATUS_ROOT=/nonexistent/secret-root "$script" --help
expect_rc "--help works without the testing guard" 0
expect_out_has "an override without INSTALL_STATUS_TESTING is dropped with its name" "ignoring test overrides without INSTALL_STATUS_TESTING=1: INSTALL_STATUS_ROOT"
expect_out_lacks "the dropped override's value is never printed" "/nonexistent/secret-root"

# ---- a clean install ----

fresh
ins install
expect_rc "install on a prepared host" 0
expect_out_has "install reports done" "install-status: done (page and alerter healthy)"
expect_eq "an empty hub key directory passes (no key delivered yet)" "$(find "$R/var/lib/platform/notifs" -mindepth 1 | wc -l | tr -d ' ')" "0"
expect_out_lacks "the empty key directory is accepted: no key-directory problem is reported" "hub key directory"
expect_eq "the hub key directory is left deploy:64324 2750" "$(meta "$R/var/lib/platform/notifs")" "1001:64324 2750"
expect_eq "the snapshot directory is root:root 0755" "$(meta "$R/var/lib/platform/status")" "0:0 755"
expect_eq "the state directory is 65532:65532 0755" "$(meta "$R/var/lib/platform/status-state")" "65532:65532 755"
expect_eq "the install directory is root:root 0755" "$(meta "$R/opt/platform/status")" "0:0 755"
expect_eq "the page input directory is a directory root:root 0755" "$(meta "$R/etc/platform/status-page")" "0:0 755"
expect_eq "the page's access.env copy is root:65532 0640" "$(meta "$R/etc/platform/status-page/access.env")" "0:65532 640"
expect_eq "collect.sh is root:root 0755" "$(meta "$R/opt/platform/status/collect.sh")" "0:0 755"
expect_eq "compose.yaml is root:root 0644" "$(meta "$R/opt/platform/status/compose.yaml")" "0:0 644"
expect_eq "the route file is root:root 0644" "$(meta "$R/opt/platform/ingress/dynamic/status.yml")" "0:0 644"
expect_eq "inputs.sha256 is root:root 0600" "$(meta "$R/opt/platform/status/inputs.sha256")" "0:0 600"
expect_eq "the unit is root:root 0644" "$(meta "$R/etc/systemd/system/platform-status-collect.service")" "0:0 644"
expect_eq "the timer unit is root:root 0644" "$(meta "$R/etc/systemd/system/platform-status-collect.timer")" "0:0 644"
expect_eq "the route file is the template with the domain filled in" "$(cat "$R/opt/platform/ingress/dynamic/status.yml")" "$(sed 's/\${PLATFORM_DOMAIN}/example.test/g' "$status_src/route.yml.tmpl")"
expect_eq "compose runs with the source-hash image tag and the domain" "$(cat "$STATE/compose_env")" "STATUS_TAG=$STATUS_TAG_NOW PLATFORM_DOMAIN=example.test"
expect_eq "the image was built once" "$(wc -l < "$STATE/build_log" | tr -d ' ')" "1"
expect_eq "both containers were created, none twice" "$(sort "$STATE/created_log" | tr '\n' ' ')" "platform-alerter platform-status "
expect_eq "the timer was enabled" "$([ -f "$STATE/timer_enabled" ] && echo yes)" "yes"
expect_eq "one snapshot was taken before the containers started" "$(wc -l < "$STATE/collect_log" | tr -d ' ')" "1"
if grep -q -E '^[[:space:]]+depends_on:' "$R/opt/platform/status/compose.yaml"; then _fail "no depends_on in the installed compose file" "found"; else _pass; fi

# ---- a second run changes nothing ----

: > "$STATE/created_log"
t_reset_calls
ins install
expect_rc "second install" 0
only_already "a second install prints only already: lines"
expect_eq "no container was created on the second run" "$(wc -c < "$STATE/created_log" | tr -d ' ')" "0"
expect_eq "the image was not rebuilt" "$(wc -l < "$STATE/build_log" | tr -d ' ')" "1"
expect_calls_lacks "no recreate on the second run" "--force-recreate"
expect_calls_lacks "no systemctl enable on the second run" "systemctl enable"
expect_calls_lacks "no daemon-reload on the second run" "systemctl daemon-reload"
expect_eq "no new snapshot was forced on the second run" "$(wc -l < "$STATE/collect_log" | tr -d ' ')" "1"

# ---- verify: clean, read-only ----

t_reset_calls
ins verify
expect_rc "verify on a clean install" 0
expect_out_has "verify passes" "install-status: all checks passed"
for mut in "install -" "mv " "chown " "systemctl enable" "systemctl start" "systemctl daemon-reload" "compose -p platform-status -f $R/opt/platform/status/compose.yaml up" "docker build" "docker pull"; do
  expect_calls_lacks "verify is read-only: no '$mut'" "$mut"
done

# each failing check is reported (and status stays rc 0)
vcase() { # label, mutate function, expected text
  installed
  "$2"
  ins verify
  expect_rc "verify fails: $1" 1
  expect_out_has "verify names the cause: $1" "$3"
  ins status
  expect_rc "status stays rc 0: $1" 0
}
m_timer_off() { rm -f "$STATE/timer_active"; }
m_timer_disabled() { rm -f "$STATE/timer_enabled"; }
m_snapshot_old() { printf '%s\t8000000\t4000000\t3\t100\t1\n' "$(date -u -d "@$((NOW - 200))" +%Y-%m-%dT%H:%M:%SZ)" > "$SNAPDIR/host.tsv"; }
m_snapshot_gone() { rm -f "$SNAPDIR/host.tsv"; }
m_page_unhealthy() { printf 'running|unhealthy\n' > "$STATE/state_platform-status"; }
m_alerter_down() { printf 'exited|\n' > "$STATE/state_platform-alerter"; }
m_route_gone() { rm -f "$R/opt/platform/ingress/dynamic/status.yml"; }
m_route_edited() { printf '      priority: 1\n' >> "$R/opt/platform/ingress/dynamic/status.yml"; }
m_access_changed() { printf 'ACCESS_TEAM_DOMAIN=team.example.test\nACCESS_AUD=%s\n' "$AUD2" > "$R/etc/platform/access.env"; }
m_copy_edited() { printf 'ACCESS_TEAM_DOMAIN=team.example.test\nACCESS_AUD=%s\n' "$AUD2" > "$R/etc/platform/status-page/access.env"; }
m_notifs_mode() { chmod 2770 "$R/var/lib/platform/notifs"; }
m_notifs_gone() { rmdir "$R/var/lib/platform/notifs"; }
m_notifs_unmounted() { printf '%s/var/lib/platform/notifs|/var/lib/platform/notifs|true\n' "$R" > "$STATE/mounts_platform-alerter"; }
m_notifs_file_mounted() { printf '%s/var/lib/platform/notifs/notifs-key|/var/lib/platform/notifs/notifs-key|false\n' "$R" > "$STATE/mounts_platform-alerter"; }
m_alerter_no_group() { printf '[]\n' > "$STATE/groupadd_platform-alerter"; }
m_copy_owner() { setowner "$R/etc/platform/status-page/access.env" "0:0"; }
m_state_owner() { setowner "$R/var/lib/platform/status-state" "0:0"; }
m_apps_dash_state() { printf 'demo\t-\t-\t-\tabc\t2026-01-01T00:00:00Z\t-\t2000\tdemo\t-\t-\n' > "$SNAPDIR/apps.tsv"; }
m_apps_dash_mem() { printf 'demo\trunning\thealthy\tok\tabc\t2026-01-01T00:00:00Z\t-\t2000\tdemo\t-\t-\n' > "$SNAPDIR/apps.tsv"; }
m_host_dash_mem() { printf '%s\t-\t4000000\t3\t100\t1\n' "$(date -u -d "@$NOW" +%Y-%m-%dT%H:%M:%SZ)" > "$SNAPDIR/host.tsv"; }
m_host_dash_pg() { printf '%s\t8000000\t4000000\t-\t-\t1\n' "$(date -u -d "@$NOW" +%Y-%m-%dT%H:%M:%SZ)" > "$SNAPDIR/host.tsv"; }
m_host_dash_apps() { printf '%s\t8000000\t4000000\t3\t100\t-\n' "$(date -u -d "@$NOW" +%Y-%m-%dT%H:%M:%SZ)" > "$SNAPDIR/host.tsv"; }
m_image_gone() { : > "$STATE/images"; }
m_port() { echo "8080/tcp -> 0.0.0.0:8080" > "$STATE/port_platform-status"; }
m_label() { echo "platform.app" > "$STATE/labels_platform-alerter"; }
m_record_gone() { rm -f "$R/opt/platform/status/inputs.sha256"; }
m_compose_edited() { printf '# drift\n' >> "$R/opt/platform/status/compose.yaml"; }
m_collect_edited() { printf '# drift\n' >> "$R/opt/platform/status/collect.sh"; }
m_unit_edited() { printf '# drift\n' >> "$R/etc/systemd/system/platform-status-collect.timer"; }
vcase "the timer is not active" m_timer_off "timer: platform-status-collect.timer is 'inactive', want active"
vcase "the timer is not enabled" m_timer_disabled "platform-status-collect.timer is 'disabled', want enabled"
vcase "the snapshot is older than 90 s" m_snapshot_old "the snapshot is 200s old (limit 90s)"
vcase "the snapshot is missing" m_snapshot_gone "host.tsv is missing"
vcase "the page is unhealthy" m_page_unhealthy "platform-status is unhealthy"
vcase "the alerter is not running" m_alerter_down "platform-alerter is exited"
vcase "the route file is missing" m_route_gone "route file"
vcase "the route file was edited" m_route_edited "route file $R/opt/platform/ingress/dynamic/status.yml differs from the rendered template"
vcase "access.env changed at the source" m_access_changed "access.env copy ($R/etc/platform/status-page/access.env) differs from its source"
vcase "the page's access.env copy was edited" m_copy_edited "access.env copy"
vcase "the hub key directory has the wrong mode" m_notifs_mode "uid:gid/mode is '1001:64324 2770', want '1001:64324 2750'"
vcase "the hub key directory is missing" m_notifs_gone "the hub key directory $R/var/lib/platform/notifs is missing"
vcase "the alerter mounts the key directory read-write" m_notifs_unmounted "is not mounted read-only at /var/lib/platform/notifs in platform-alerter"
vcase "the alerter mounts a single key file" m_notifs_file_mounted "is not mounted read-only at /var/lib/platform/notifs in platform-alerter"
vcase "the alerter lacks the key group" m_alerter_no_group "platform-alerter HostConfig.GroupAdd is '[]', want '[64324]'"
vcase "the page copy has the wrong owner" m_copy_owner "status-page access.env uid:gid/mode is '0:0 640', want '0:65532 640'"
vcase "the state directory has the wrong owner" m_state_owner "state directory uid:gid/mode is '0:0 755', want '65532:65532 755'"
vcase "an app row has - in state" m_apps_dash_state "apps.tsv row demo has - in state"
vcase "a running app row has - in mem_current_b" m_apps_dash_mem "apps.tsv row demo is running but has - in mem_current_b"
vcase "host.tsv has - in mem_total_kb" m_host_dash_mem "host.tsv mem_total_kb is -"
vcase "host.tsv has - in pg_conns" m_host_dash_pg "host.tsv pg_conns is -"
vcase "host.tsv has - in app_count" m_host_dash_apps "host.tsv app_count is -"
vcase "the image is missing" m_image_gone "is missing (source hash drift"
vcase "a container publishes a port" m_port "platform-status publishes a port"
vcase "a container carries the platform.app label" m_label "platform-alerter carries the platform.app label"
vcase "inputs.sha256 is missing" m_record_gone "inputs.sha256 missing"
vcase "compose.yaml drifted" m_compose_edited "compose.yaml bytes differ from the embedded payload"
vcase "collect.sh drifted" m_collect_edited "collect.sh bytes differ from the embedded payload"
vcase "the timer unit drifted" m_unit_edited "platform-status-collect.timer bytes differ from the embedded payload"

# ---- install preconditions fail before any mutation ----

pcase() { # label, mutate function, expected text
  fresh
  "$1"
  ins install
  expect_rc "install refuses: $2" 1
  expect_out_has "the refusal names the cause: $2" "$3"
  expect_out_has "nothing was installed" "nothing was installed"
  expect_calls_lacks "no compose call: $2" "docker compose"
  expect_calls_lacks "no build: $2" "docker build"
  expect_calls_lacks "no systemctl: $2" "systemctl"
  expect_calls_lacks "no install call: $2" "install -"
}
p_notifs_gone() { rmdir "$R/var/lib/platform/notifs"; }
p_notifs_mode() { chmod 2770 "$R/var/lib/platform/notifs"; }
p_notifs_owner() { setowner "$R/var/lib/platform/notifs" "0:64324"; }
p_notifs_gid() { setowner "$R/var/lib/platform/notifs" "1001:100"; }
p_notifs_symlink() { rmdir "$R/var/lib/platform/notifs"; mkdir -p "$T_TMP/notifs-elsewhere"; ln -s "$T_TMP/notifs-elsewhere" "$R/var/lib/platform/notifs"; }
p_notifs_file_mode() { printf 'x\n' > "$R/var/lib/platform/notifs/notifs-key"; chmod 600 "$R/var/lib/platform/notifs/notifs-key"; setowner "$R/var/lib/platform/notifs/notifs-key" "1001:64324"; }
p_notifs_file_owner() { printf 'x\n' > "$R/var/lib/platform/notifs/notifs-key"; chmod 640 "$R/var/lib/platform/notifs/notifs-key"; setowner "$R/var/lib/platform/notifs/notifs-key" "0:64324"; }
p_notifs_file_gid() { printf 'x\n' > "$R/var/lib/platform/notifs/notifs-key"; chmod 640 "$R/var/lib/platform/notifs/notifs-key"; setowner "$R/var/lib/platform/notifs/notifs-key" "1001:100"; }
p_no_deploy_user() { touch "$STATE/no_deploy_user"; }
p_notifs_file_symlink() { ln -s /nonexistent "$R/var/lib/platform/notifs/notifs-key"; }
p_no_access() { rm -f "$R/etc/platform/access.env"; }
p_bad_access() { printf 'ACCESS_TEAM_DOMAIN=team.example.test\n' > "$R/etc/platform/access.env"; }
p_no_ingress_env() { rm -f "$R/etc/platform/ingress.env"; }
p_bad_domain() { printf 'PLATFORM_DOMAIN=Not_A_Domain\n' > "$R/etc/platform/ingress.env"; }
p_no_dynamic() { rm -rf "$R/opt/platform/ingress/dynamic"; }
p_no_jobs_status() { rm -rf "$R/var/lib/platform/jobs-status"; }
p_no_backup_status() { rm -rf "$R/var/lib/platform/backup-status"; }
p_no_network() { rm -f "$STATE/network_exists"; }
p_symlink_dir() { mkdir -p "$T_TMP/elsewhere"; ln -s "$T_TMP/elsewhere" "$R/etc/platform/status-page"; }
p_route_dir() { mkdir -p "$R/opt/platform/ingress/dynamic/status.yml"; }
p_route_new_dir() { mkdir -p "$R/opt/platform/ingress/dynamic/status.yml.new"; }
p_route_symlink() { : > "$T_TMP/route-target"; ln -s "$T_TMP/route-target" "$R/opt/platform/ingress/dynamic/status.yml"; }
p_unit_dir() { mkdir -p "$R/etc/systemd/system/platform-status-collect.service"; }
p_copy_symlink() { mkdir -p "$R/etc/platform/status-page"; : > "$T_TMP/copy-target"; ln -s "$T_TMP/copy-target" "$R/etc/platform/status-page/access.env"; }
p_pull_fail() { touch "$STATE/pull_fail"; }
p_moddl_fail() { touch "$STATE/moddl_fail"; }
p_disk_low() { echo 100 > "$STATE/df_avail"; }
pcase p_notifs_gone "the key directory missing" "the hub key directory $R/var/lib/platform/notifs is missing"
pcase p_notifs_mode "the key directory has the wrong mode" "uid:gid/mode is '1001:64324 2770', want '1001:64324 2750'"
pcase p_notifs_owner "the key directory has the wrong owner" "uid:gid/mode is '0:64324 2750', want '1001:64324 2750'"
pcase p_notifs_gid "the key directory has the wrong gid" "uid:gid/mode is '1001:100 2750', want '1001:64324 2750'"
pcase p_notifs_symlink "the key directory is a symlink" "is a symlink"
pcase p_notifs_file_mode "a key file has the wrong mode" "notifs-key uid:gid/mode is"
pcase p_notifs_file_owner "a key file has the wrong owner" "notifs-key uid:gid/mode is '0:64324 640', want '1001:64324 640'"
pcase p_notifs_file_gid "a key file has the wrong gid" "notifs-key uid:gid/mode is '1001:100 640', want '1001:64324 640'"
pcase p_no_deploy_user "the deploy user is unknown" "the deploy user was not found, so the owner of the hub key directory $R/var/lib/platform/notifs cannot be verified"
pcase p_notifs_file_symlink "a key file is a symlink" "notifs-key is a symlink"
pcase p_no_access "access.env missing" "access.env missing"
pcase p_bad_access "access.env without ACCESS_AUD" "access.env ($R/etc/platform/access.env) must hold exactly"
pcase p_no_ingress_env "ingress.env missing" "ingress.env is missing"
pcase p_bad_domain "an invalid PLATFORM_DOMAIN" "PLATFORM_DOMAIN in"
pcase p_no_dynamic "the ingress dynamic directory missing" "the ingress dynamic directory"
pcase p_no_jobs_status "jobs-status missing" "the jobs-status directory"
pcase p_no_backup_status "backup-status missing" "the backup-status directory"
pcase p_no_network "the platform network missing" "network platform is missing"
pcase p_symlink_dir "a symlinked input directory" "status-page input directory is a symlink"
pcase p_route_dir "a directory in place of the route file" "$R/opt/platform/ingress/dynamic/status.yml is a directory"
pcase p_route_new_dir "a directory in place of the route .new file" "$R/opt/platform/ingress/dynamic/status.yml.new is a directory"
pcase p_route_symlink "a symlink in place of the route file" "$R/opt/platform/ingress/dynamic/status.yml is a symlink"
pcase p_unit_dir "a directory in place of a unit file" "$R/etc/systemd/system/platform-status-collect.service is a directory"
pcase p_copy_symlink "a symlink in place of an input copy" "$R/etc/platform/status-page/access.env is a symlink"

# a build-time precondition: the build network and the disk are checked only when the image must be built
fresh
touch "$STATE/pull_fail"
ins install
expect_rc "an unreachable builder registry refuses install" 1
expect_out_has "the registry problem is named" "cannot pull the pinned builder image"
expect_calls_lacks "no build after a failed pull" "docker build"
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

# a build failure dies naming the build, leaving no containers
fresh
touch "$STATE/build_fail"
ins install
expect_rc "a failed build fails install" 1
expect_out_has "the build failure is named" "the build of platform-status:"
expect_eq "no container after a failed build" "$([ -e "$STATE/cimg_platform-status" ] && echo yes || echo no)" "no"

# ---- input changes recreate only the affected container ----

installed
m_access_changed
ins install
expect_rc "install after access.env changed" 0
expect_out_has "the page copy is re-copied" "changed: $R/etc/platform/status-page/access.env"
expect_out_has "the page container is recreated" "changed: platform-status recreated"
expect_out_lacks "the alerter is not recreated" "platform-alerter recreated"
expect_eq "only the page container was force-recreated" "$(grep 'force=1' "$STATE/compose_log" | tr '\n' ';')" "up force=1 nodeps=1 svc=platform-status;"
expect_calls_has "the recreate is a --force-recreate --no-deps of the page container only" "--force-recreate --no-deps platform-status"
expect_calls_lacks "the alerter is never named in a recreate" "--no-deps platform-alerter"
ins verify
expect_rc "verify passes after the page recreate" 0

# key files arriving later change nothing: no recreate, files are re-read per send
installed
for nf in notifs-key notifs-access-client-id notifs-access-client-secret notifs-base-url; do
  printf '%s\n' "$KEYVAL" > "$R/var/lib/platform/notifs/$nf"
  chmod 640 "$R/var/lib/platform/notifs/$nf"
  setowner "$R/var/lib/platform/notifs/$nf" "1001:64324"
done
ins install
expect_rc "install with the four key files present" 0
only_already "delivered key files change nothing"
expect_calls_lacks "no recreate when the key arrives" "--force-recreate"
expect_out_lacks "the key value is never printed" "$KEYVAL"
expect_calls_lacks "the key value is on no argv" "$KEYVAL"
ins verify
expect_rc "verify passes with the key files present" 0

# a failure injected between the copy and the container start converges on the next run
installed
m_access_changed
REC="$R/opt/platform/status/inputs.sha256"
REC_BEFORE="$(cat "$REC")"
touch "$STATE/up_fail"
ins install
expect_rc "install fails when compose up fails" 1
expect_eq "inputs.sha256 is unchanged after the failed up" "$(cat "$REC")" "$REC_BEFORE"
expect_eq "the page copy was already replaced" "$(grep -c "$AUD2" "$R/etc/platform/status-page/access.env")" "1"
rm -f "$STATE/up_fail"
t_reset_calls
ins install
expect_rc "the re-run after the injected failure" 0
expect_out_has "the re-run recreates the page container (the copy was already in place)" "changed: platform-status recreated"
ins verify
expect_rc "verify passes after the half-failed install converged" 0
ins install
only_already "a further run is a no-op"

# unhealthy containers after up fail install and leave no record
installed
m_access_changed
REC="$R/opt/platform/status/inputs.sha256"
REC_BEFORE="$(cat "$REC")"
touch "$STATE/unhealthy_after_up"
ins install
expect_rc "an unhealthy container fails install" 1
expect_out_has "the unhealthy container is named" "platform-status is unhealthy"
expect_eq "inputs.sha256 is unchanged after the unhealthy run" "$(cat "$REC")" "$REC_BEFORE"
rm -f "$STATE/unhealthy_after_up"
ins install
expect_rc "the next install converges" 0
ins verify
expect_rc "verify passes after converging" 0

# a first install whose containers never turn healthy writes no record, and the re-run converges
fresh
touch "$STATE/unhealthy_after_up"
ins install
expect_rc "a first install with unhealthy containers fails" 1
expect_eq "no inputs.sha256 after the failed first install" "$([ -e "$R/opt/platform/status/inputs.sha256" ] && echo yes || echo no)" "no"
rm -f "$STATE/unhealthy_after_up"
ins install
expect_rc "the re-run after the failed first install converges" 0
ins verify
expect_rc "verify passes after the first install converged" 0
ins install
only_already "a further run is a no-op"

# a failed first collector run is a warning, not a failure
fresh
touch "$STATE/collect_fail"
ins install
expect_rc "install continues when the first collector run fails" 0
expect_out_has "the collector failure is a warning" "WARN: the first collector run failed"

# a symlink at the route path is replaced by the real file, never followed
installed
rm -f "$R/opt/platform/ingress/dynamic/status.yml"
ln -s /nonexistent-target "$R/opt/platform/ingress/dynamic/status.yml"
ins verify
expect_rc "verify fails on a symlinked route file" 1

# ---- the embedded payloads ship what the Dockerfile COPYs ----

inputs_list="$(INSTALL_STATUS_TESTING=1 INSTALL_STATUS_SOURCE_ONLY=1 bash -c '. "$1"; image_inputs' _ "$script" | cut -d ' ' -f 1 | grep -v '^Dockerfile$' | LC_ALL=C sort)"
copy_list="$(awk '/^COPY / && !/--from/ { for (i = 2; i < NF; i++) print $i }' "$status_src/Dockerfile" | LC_ALL=C sort)"
expect_eq "the installer's build inputs are exactly the files the Dockerfile COPYs (plus the Dockerfile)" "$inputs_list" "$copy_list"
for path in $inputs_list; do
  if [ -f "$status_src/$path" ]; then _pass; else _fail "build input $path exists in platform/status" "missing"; fi
done
extra="$(cd "$status_src" && find . -maxdepth 1 -name '*.go' ! -name '*_test.go' -printf '%f\n' | LC_ALL=C sort | while read -r f; do grep -qx "$f" <<<"$inputs_list" || echo "$f"; done)"
expect_eq "every non-test Go source in platform/status is a build input" "$extra" ""

# the embedded payloads equal their sources (the same property make lint checks, asserted here beside the build inputs)
payload_diff="$(INSTALL_STATUS_TESTING=1 INSTALL_STATUS_SOURCE_ONLY=1 bash -c '
  . "$1"; src="$2"
  while read -r path fn; do "$fn" | cmp -s - "$src/$path" || echo "differs: $path"; done < <(image_inputs)
  payload_compose_yaml | cmp -s - "$src/compose.yaml" || echo "differs: compose.yaml"
  payload_route_yml_tmpl | cmp -s - "$src/route.yml.tmpl" || echo "differs: route.yml.tmpl"
  payload_collect_sh | cmp -s - "$src/collect.sh" || echo "differs: collect.sh"
  payload_platform_status_collect_service | cmp -s - "$src/platform-status-collect.service" || echo "differs: service"
  payload_platform_status_collect_timer | cmp -s - "$src/platform-status-collect.timer" || echo "differs: timer"
' _ "$script" "$status_src")"
expect_eq "every embedded payload equals its tracked source" "$payload_diff" ""

# the unit files carry the plan's timer and timeout values
if grep -qx 'OnUnitActiveSec=30s' "$status_src/platform-status-collect.timer"; then _pass; else _fail "the timer fires every 30 s" "OnUnitActiveSec=30s missing"; fi
if grep -qx 'TimeoutStartSec=25' "$status_src/platform-status-collect.service"; then _pass; else _fail "the unit has TimeoutStartSec=25" "missing"; fi

# the installer does not join the deploy gate: it writes no stamp file
installed
expect_eq "no stamp file is written" "$([ -e "$R/opt/platform/stamps/status" ] && echo yes || echo no)" "no"

# over --host the script is streamed through one ssh call
fresh
ins install --host alias
expect_rc "install over --host" 0
expect_calls_has "one ssh call carries the install" "ssh -o BatchMode=yes -- alias bash -s -- install"

priv_watch_finish
t_finish
