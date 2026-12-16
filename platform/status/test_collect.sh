#!/usr/bin/env bash
# Mocked tests for collect.sh, the status page's host collector. The docker, curl and logger stubs are stateful: containers
# live as files under $W/ctr/<name> ("<status> <health> <full id> <ip>", one line, exactly what the collector's inspect
# format prints), and a case injects a failure with $W/fail_<key> (the file holds the exit code) or a hang with
# $W/noop_<key>. Keys: version, inspect_<container>, pgready, psql, ping, curl_<ip>. $W/docker_down makes every docker
# call fail like an unreachable daemon. Real docker is never used.
#
# SC1091: lib.sh is sourced by relative path. SC2154: $out and $rc are set by run_cmd. SC2034: fixture variables.
# shellcheck disable=SC1091,SC2016,SC2034,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
# shellcheck source=../test/areamap-lib.sh
. "$here/../test/areamap-lib.sh"
script="$here/collect.sh"

t_init
export W="$T_TMP/world"
REG="$T_TMP/registry"
DEP="$T_TMP/deploy"
OUT="$T_TMP/out"
CG="$T_TMP/cgroup"
MI="$T_TMP/meminfo"
export CALL_LOG

# ---- stubs ----

cat >"$STUB_BIN/docker" <<'EOF'
#!/usr/bin/env bash
{ printf 'docker'; for a in "$@"; do printf ' %s' "$a"; done; printf '\n'; } >>"$CALL_LOG"
inj() {
  if [ -e "$W/noop_$1" ]; then exec sleep 5; fi
  if [ -e "$W/fail_$1" ]; then echo "injected failure $1" >&2; exit "$(cat "$W/fail_$1")"; fi
}
if [ -e "$W/docker_down" ]; then echo "Cannot connect to the Docker daemon" >&2; exit 1; fi
case "$1" in
  version) inj version; echo 27.0; exit 0 ;;
  container)
    name="${*: -1}"
    inj "inspect_$name"
    [ -f "$W/ctr/$name" ] || { echo "Error: No such container: $name" >&2; exit 1; }
    cat "$W/ctr/$name"
    exit 0
    ;;
  exec)
    for a in "$@"; do
      case "$a" in
        pg_isready) inj pgready; echo "accepting connections"; exit 0 ;;
        psql) inj psql; cat "$W/psql_out"; exit 0 ;;
        redis-cli) inj ping; cat "$W/ping_out"; exit 0 ;;
      esac
    done
    ;;
esac
echo "docker stub: unexpected call: $*" >&2
exit 99
EOF
chmod +x "$STUB_BIN/docker"

cat >"$STUB_BIN/curl" <<'EOF'
#!/usr/bin/env bash
{ printf 'curl'; for a in "$@"; do printf ' %s' "$a"; done; printf '\n'; } >>"$CALL_LOG"
url="${*: -1}"
host="${url#http://}"
host="${host%%:*}"
if [ -e "$W/noop_curl_$host" ]; then exec sleep 6; fi
mkdir -p "$W/run"
: >"$W/run/$$"
n="$(find "$W/run" -type f | wc -l)"
echo "$n" >>"$W/conc.log"
sleep 0.5
rm -f "$W/run/$$"
if [ -e "$W/fail_curl_$host" ]; then exit "$(cat "$W/fail_curl_$host")"; fi
exit 0
EOF
chmod +x "$STUB_BIN/curl"

t_stub logger 0

# ---- fixtures ----

mkid() { printf '%s%063d' "$1" 0; }

reset_world() {
  rm -rf "$W" "$REG" "$DEP" "$OUT" "$CG" "$MI"
  mkdir -p "$W/ctr" "$REG" "$DEP" "$OUT" "$CG"
  printf '12|100\n' >"$W/psql_out"
  printf 'PONG\n' >"$W/ping_out"
  printf 'MemTotal:        1000000 kB\nMemFree:          100000 kB\nMemAvailable:     400000 kB\n' >"$MI"
  t_reset_calls
}

# add_app <name> <health_path|-> [extra yaml line]
add_app() {
  mkdir -p "$REG/$1" "$DEP/$1/current"
  {
    printf 'schema_version: 1\nname: %s\nowner: family\npurpose: test app\ntemplate: go-react\n' "$1"
    printf 'memory_cap: 64m\nport: 8080\n'
    if [ "$2" != "-" ]; then printf 'health_path: %s\n' "$2"; fi
    printf 'access: family\n'
    if [ -n "${3:-}" ]; then printf '%s\n' "$3"; fi
  } >"$REG/$1/app.yaml"
  printf 'v1-%s\n' "$1" >"$DEP/$1/current/tag"
  printf '2026-11-01T10:00:00Z\n' >"$DEP/$1/current/deployed-at"
}

# add_ctr <container> <status> <health> <id> <ip>
add_ctr() { printf '%s %s %s %s\n' "$2" "$3" "$4" "$5" >"$W/ctr/$1"; }
add_cg() { mkdir -p "$CG/system.slice/docker-$1.scope"; printf '%s\n' "$2" >"$CG/system.slice/docker-$1.scope/memory.current"; }
base_services() {
  add_ctr platform-data-postgres running healthy "$(mkid 1)" ""
  add_ctr platform-data-redis running healthy "$(mkid 2)" ""
  add_ctr platform-status running healthy "$(mkid 3)" ""
  add_ctr platform-alerter running none "$(mkid 4)" ""
}

collect() {
  run_cmd env COLLECT_TESTING=1 COLLECT_OUT_DIR="$OUT" COLLECT_REGISTRY_ROOT="$REG" COLLECT_DEPLOY_ROOT="$DEP" \
    COLLECT_MEMINFO="$MI" COLLECT_CGROUP_ROOT="$CG" "$@" "$script"
}

# afield <app> <n>: column n of the app's apps.tsv row. sfield <name> <n>: column n of a services.tsv row.
afield() { awk -F'\t' -v a="$1" -v n="$2" '$1 == a { print $n }' "$OUT/apps.tsv"; }
sfield() { awk -F'\t' -v a="$1" -v n="$2" '$1 == a { print $n }' "$OUT/services.tsv"; }
hfield() { awk -F'\t' -v n="$1" '{ print $n }' "$OUT/host.tsv"; }

IP_A="$(t_ip4 10 77 0 11)"
IP_B="$(t_ip4 10 77 0 12)"
IP_C="$(t_ip4 10 77 0 13)"

# ---- 1. a healthy host ----

reset_world
base_services
add_app alpha /healthz
add_app beta -
add_ctr app-alpha running healthy "$(mkid a)" "$IP_A"
add_ctr app-beta running none "$(mkid b)" "$IP_B"
add_cg "$(mkid a)" 12345678
add_cg "$(mkid b)" 2222
collect
expect_rc "a healthy run exits 0" 0
expect_eq "host.tsv has 6 columns" "$(awk -F'\t' '{ print NF }' "$OUT/host.tsv")" "6"
expect_eq "host.tsv is one line" "$(wc -l <"$OUT/host.tsv" | tr -d ' ')" "1"
case "$(hfield 1)" in
  [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z) _pass ;;
  *) _fail "collected_at is UTC ISO 8601 Z" "got $(hfield 1)" ;;
esac
expect_eq "mem_total_kb" "$(hfield 2)" "1000000"
expect_eq "mem_available_kb" "$(hfield 3)" "400000"
expect_eq "pg_conns" "$(hfield 4)" "12"
expect_eq "pg_max_conns" "$(hfield 5)" "100"
expect_eq "app_count" "$(hfield 6)" "2"
expect_eq "apps.tsv has one line per app" "$(wc -l <"$OUT/apps.tsv" | tr -d ' ')" "2"
expect_eq "apps.tsv rows have eleven columns" "$(awk -F'\t' '{ print NF }' "$OUT/apps.tsv" | sort -u | tr '\n' ' ')" "11 "
expect_eq "no display_name or notifs id in a plain app is -/-" "$(afield alpha 10)/$(afield alpha 11)" "-/-"
expect_eq "alpha state" "$(afield alpha 2)" "running"
expect_eq "alpha docker_health" "$(afield alpha 3)" "healthy"
expect_eq "alpha probe" "$(afield alpha 4)" "ok"
expect_eq "alpha tag" "$(afield alpha 5)" "v1-alpha"
expect_eq "alpha deployed_at" "$(afield alpha 6)" "2026-11-01T10:00:00Z"
expect_eq "alpha mem_current_b from the cgroup" "$(afield alpha 7)" "12345678"
expect_eq "alpha mem_cap_b from memory_cap" "$(afield alpha 8)" "67108864"
expect_eq "alpha hostname defaults to the name" "$(afield alpha 9)" "alpha"
expect_eq "beta docker_health none (no healthcheck)" "$(afield beta 3)" "none"
expect_eq "beta probe na (no health_path)" "$(afield beta 4)" "na"
expect_calls_has "alpha is probed on its container address" "curl -fsS --noproxy * --proto =http -o /dev/null --max-time 3 -- http://$IP_A:8080/healthz"
expect_calls_lacks "beta (no health_path) gets no HTTP request" "$IP_B"
expect_eq "postgres up" "$(sfield postgres 2)" "up"
expect_eq "redis up" "$(sfield redis 2)" "up"
expect_eq "platform-status healthy is up" "$(sfield platform-status 2)" "up"
expect_eq "platform-alerter with no healthcheck is up" "$(sfield platform-alerter 2)" "up"
expect_eq "services.tsv has four rows of three columns" "$(awk -F'\t' '{ print NF }' "$OUT/services.tsv" | sort | uniq -c | tr -s ' ' | tr '\n' ';')" " 4 3;"
expect_eq "files are 0644" "$(stat -c %a "$OUT/host.tsv" "$OUT/apps.tsv" "$OUT/services.tsv" | sort -u | tr '\n' ' ')" "644 "
expect_eq "no temp file is left behind" "$(find "$OUT" -name '.*' -type f | wc -l | tr -d ' ')" "0"
expect_calls_has "each phase is logged with rc and duration" "phase=docker-ping rc=0 dur="
expect_calls_has "the logs go through logger with the tag" "logger -t platform-status-collect"

# Redis uses the passwordless health user only and never the admin password file.
expect_calls_has "redis ping runs as the health user" "docker exec platform-data-redis redis-cli --user health --pass placeholder --no-auth-warning ping"
expect_calls_lacks "redis admin is never used" "--user admin"
expect_calls_lacks "the admin password file is never named" "redis-admin"
if grep -qE 'redis-admin|REDISCLI_AUTH|--user admin' "$script"; then _fail "collect.sh never references the Redis admin password"; else _pass; fi
# The collector's PING is the same invocation as the platform-data-redis healthcheck.
if grep -A8 'redis-cli$' "$here/../data/compose.yaml" | sed -E 's/^ *- //' | tr '\n' ' ' | grep -qF -- 'redis-cli --user health --pass placeholder --no-auth-warning ping'; then _pass; else _fail "the collector's Redis invocation matches the compose healthcheck"; fi
# The documents the collector's contract leans on still say what it assumes (a README change re-runs this test).
if grep -qF health_path "$here/../registry/README.md"; then _pass; else _fail "the registry README documents health_path"; fi
if grep -qF platform-data-redis "$here/../data/README.md"; then _pass; else _fail "the data README names the Redis container"; fi

# ---- 1b. a throwaway test instance is never reported ----

reset_world
base_services
add_app foo -
add_app foo-test -
add_ctr app-foo running none "$(mkid f)" "$IP_A"
add_ctr app-foo-test running none "$(mkid g)" "$IP_B"
collect
expect_rc "a registry with a -test entry exits 0" 0
expect_eq "apps.tsv holds only foo (the -test entry is skipped)" "$(cut -f1 "$OUT/apps.tsv" | tr '\n' ' ')" "foo "
expect_eq "app_count counts only foo" "$(hfield 6)" "1"

# ---- 2. docker_health encoding ----

reset_world
base_services
add_app a1 -
add_app a2 -
add_app a3 -
add_ctr app-a1 running unhealthy "$(mkid a)" "$IP_A"
add_ctr app-a2 running starting "$(mkid b)" "$IP_B"
add_ctr app-a3 running none "$(mkid c)" "$IP_C"
collect
expect_eq "unhealthy is written as the word" "$(afield a1 3)" "unhealthy"
expect_eq "starting is written as the word" "$(afield a2 3)" "starting"
expect_eq "no healthcheck is written none, never empty" "$(afield a3 3)" "none"
# The fake docker ignores --format, so pin the template: a container with no healthcheck has no State.Health key, and
# `{{if .State.Health}}` fails on it ("map has no entry for key"), which left every such app's state as - on the live host.
if grep -qF '{{if index .State "Health"}}' "$script" && ! grep -qF '{{if .State.Health}}' "$script"; then _pass; else _fail "the inspect template guards State.Health with index (a missing key must not fail)"; fi

# ---- 3. docker unreachable ----

reset_world
base_services
add_app alpha /healthz
add_app beta -
add_ctr app-alpha running healthy "$(mkid a)" "$IP_A"
add_cg "$(mkid a)" 999
touch "$W/docker_down"
collect
expect_rc "docker down still exits 0 and writes the snapshot" 0
expect_eq "host.tsv is still written (a fresh collected_at)" "$(hfield 1 | grep -c Z)" "1"
expect_eq "docker down: alpha state is -" "$(afield alpha 2)" "-"
expect_eq "docker down: alpha docker_health is -" "$(afield alpha 3)" "-"
expect_eq "docker down: alpha probe is - (not completed)" "$(afield alpha 4)" "-"
expect_eq "docker down: beta state is -" "$(afield beta 2)" "-"
expect_eq "docker down: beta probe is na (no probe applies)" "$(afield beta 4)" "na"
expect_eq "docker down: no container id, so mem_current_b is -" "$(afield alpha 7)" "-"
expect_eq "docker down: registry facts survive (mem_cap_b)" "$(afield alpha 8)" "67108864"
expect_eq "docker down: tag survives" "$(afield alpha 5)" "v1-alpha"
expect_eq "docker down: app_count still counts the registry" "$(hfield 6)" "2"
expect_eq "docker down: pg_conns is -" "$(hfield 4)" "-"
expect_eq "docker down: memory is still read" "$(hfield 2)" "1000000"
for s in postgres redis platform-status platform-alerter; do
  expect_eq "docker down: $s state is - (never down)" "$(sfield $s 2)" "-"
done
expect_calls_lacks "docker down: no probe request" "curl"

# ---- 4. one failing source leaves - in exactly that field ----

reset_world
base_services
add_app alpha /healthz
add_app beta /healthz
add_app gamma /healthz
add_ctr app-alpha running healthy "$(mkid a)" "$IP_A"
add_ctr app-beta running healthy "$(mkid b)" "$IP_B"
add_ctr app-gamma running healthy "$(mkid c)" "$IP_C"
add_cg "$(mkid b)" 4242
add_cg "$(mkid c)" 5151
printf '22\n' >"$W/fail_curl_$IP_A"
collect
expect_eq "an HTTP failure writes probe=fail" "$(afield alpha 4)" "fail"
expect_eq "the other probes are unaffected" "$(afield beta 4)" "ok"
expect_eq "an unreadable cgroup is - for that app only" "$(afield alpha 7)" "-"
expect_eq "the next app keeps its own memory" "$(afield beta 7)" "4242"
expect_eq "and the third keeps its own" "$(afield gamma 7)" "5151"
expect_eq "alpha's other fields are still right" "$(afield alpha 2)/$(afield alpha 3)/$(afield alpha 5)" "running/healthy/v1-alpha"

rm -f "$W/fail_curl_$IP_A"
printf '28\n' >"$W/fail_curl_$IP_B"
collect
expect_eq "a curl-reported timeout is - (not completed), never na or fail" "$(afield beta 4)" "-"

rm -f "$W/fail_curl_$IP_B"
printf '1\n' >"$W/fail_inspect_app-beta"
collect
expect_eq "an inspect failure other than absent is state - for that app" "$(afield beta 2)" "-"
expect_eq "and its docker_health is -" "$(afield beta 3)" "-"
expect_eq "other apps still read" "$(afield alpha 2)" "running"
rm -f "$W/fail_inspect_app-beta"

# A health_path whose probe hangs is - and is logged as rc=124 with its phase name.
touch "$W/noop_curl_$IP_C"
t_reset_calls
collect COLLECT_PROBE_TIMEOUT=1
expect_eq "a hung probe is - (never na)" "$(afield gamma 4)" "-"
expect_eq "the other probes still finish" "$(afield alpha 4)" "ok"
expect_calls_has "the hung call is logged with its phase name and rc=124" "phase=probe-gamma rc=124"
rm -f "$W/noop_curl_$IP_C"

# ---- 4b. display_name and notifs_app_id (the last two apps.tsv columns) ----

reset_world
base_services
add_app alpha /healthz $'display_name: Alpha Tool\nnotifs: true\nnotifs_id: a0b0c0d0e0'
add_app beta /healthz $'notifs_id: k1m2n3p4q5'
add_app gamma /healthz $'display_name: Gamma\nnotifs: true\nnotifs_id: g0g0g0g0g0'
add_app delta -
add_app epsilon - $'display_name: <b>x</b> & y\nnotifs: true\nnotifs_id: Bad-Id'
# gamma's app.yaml is a symlink, which root never reads; delta was never deployed.
rm -f "$REG/gamma/app.yaml"
printf 'name: gamma\n' >"$W/elsewhere.yaml"
ln -s "$W/elsewhere.yaml" "$REG/gamma/app.yaml"
rm -rf "$DEP/delta"
add_ctr app-alpha running healthy "$(mkid a)" ""
add_ctr app-beta running healthy "$(mkid b)" ""
add_ctr app-gamma running healthy "$(mkid c)" ""
collect
expect_rc "a run with display_name and notifs fields exits 0" 0
expect_eq "apps.tsv rows have eleven columns" "$(awk -F'\t' '{ print NF }' "$OUT/apps.tsv" | sort -u | tr '\n' ' ')" "11 "
expect_eq "display_name is written when app.yaml has one" "$(afield alpha 10)" "Alpha Tool"
expect_eq "notifs_app_id is apps_<notifs_id> for a notifs: true app" "$(afield alpha 11)" "apps_a0b0c0d0e0"
expect_eq "display_name is - when app.yaml has none" "$(afield beta 10)" "-"
expect_eq "notifs_app_id is - without notifs: true even though app.yaml carries a notifs_id" "$(afield beta 11)" "-"
expect_eq "an unreadable app.yaml keeps its row with - fields" "$(afield gamma 10)/$(afield gamma 11)/$(afield gamma 8)/$(afield gamma 9)" "-/-/-/-"
expect_eq "an unreadable app.yaml does not change the other rows" "$(afield alpha 10)/$(afield alpha 11)" "Alpha Tool/apps_a0b0c0d0e0"
expect_eq "an app never deployed has tag and deployed_at -" "$(afield delta 5)/$(afield delta 6)" "-/-"
expect_eq "a display_name outside the validated shape is - (no markup reaches the snapshot)" "$(afield epsilon 10)" "-"
expect_eq "a notifs_id outside the validated shape is -" "$(afield epsilon 11)" "-"
# Flipping notifs: true on is picked up by the next collect.
add_app beta /healthz $'notifs: true\nnotifs_id: k1m2n3p4q5'
collect
expect_eq "flipping notifs: true on shows the id on the next collect" "$(afield beta 11)" "apps_k1m2n3p4q5"

# ---- 5. a registered app with no container ----

reset_world
base_services
add_app alpha /healthz
add_app ghost /healthz
add_ctr app-alpha running healthy "$(mkid a)" "$IP_A"
collect
expect_eq "no container is absent (docker answered)" "$(afield ghost 2)" "absent"
expect_eq "absent: docker_health is -" "$(afield ghost 3)" "-"
expect_eq "absent: probe is -" "$(afield ghost 4)" "-"
expect_eq "absent: memory is -" "$(afield ghost 7)" "-"
expect_eq "absent: the registry facts are kept" "$(afield ghost 8)" "67108864"
expect_calls_lacks "absent: no probe request for it" "curl -fsS --noproxy * --proto =http -o /dev/null --max-time 3 -- http://-"

# ---- 6. the app list ----

reset_world
base_services
rm -rf "$REG"
collect
expect_eq "an unreadable registry directory writes app_count=-" "$(hfield 6)" "-"
expect_eq "and an empty apps.tsv" "$(wc -c <"$OUT/apps.tsv" | tr -d ' ')" "0"

reset_world
base_services
collect
expect_eq "a readable empty registry writes app_count=0" "$(hfield 6)" "0"
expect_eq "with an empty apps.tsv" "$(wc -c <"$OUT/apps.tsv" | tr -d ' ')" "0"

reset_world
base_services
add_app alpha -
add_app beta -
mkdir -p "$REG/Not_An_App"
printf 'stray\n' >"$REG/stray-file"
add_ctr app-alpha running none "$(mkid a)" ""
add_ctr app-beta running none "$(mkid b)" ""
collect
expect_eq "app_count equals the apps.tsv line count (non-app entries are not counted)" "$(hfield 6)/$(wc -l <"$OUT/apps.tsv" | tr -d ' ')" "2/2"

reset_world
base_services
add_app alpha /healthz "hostname: web-alpha"
add_ctr app-alpha running healthy "$(mkid a)" "$IP_A"
collect
expect_eq "hostname is the served host label" "$(afield alpha 9)" "web-alpha"
rm -f "$REG/alpha/app.yaml"
mkdir "$REG/alpha/app.yaml"
collect
expect_eq "an unreadable app.yaml gives probe -" "$(afield alpha 4)" "-"
expect_eq "and no cap" "$(afield alpha 8)" "-"
expect_eq "and no hostname" "$(afield alpha 9)" "-"
expect_eq "and the container state is still read" "$(afield alpha 2)" "running"

# ---- 7. services.tsv state mapping ----

reset_world
base_services
add_app alpha -
add_ctr app-alpha running none "$(mkid a)" ""
rm -f "$W/ctr/platform-data-postgres"
collect
expect_eq "an absent Postgres container is down" "$(sfield postgres 2)/$(sfield postgres 3)" "down/absent"
expect_eq "no connection counts without Postgres" "$(hfield 4)/$(hfield 5)" "-/-"

reset_world
base_services
printf '2\n' >"$W/fail_pgready"
collect
expect_eq "a failing pg_isready is down" "$(sfield postgres 2)" "down"
expect_eq "and writes - connection counts" "$(hfield 4)/$(hfield 5)" "-/-"

reset_world
base_services
printf '1\n' >"$W/fail_psql"
collect
expect_eq "a failing connection query keeps Postgres up" "$(sfield postgres 2)" "up"
expect_eq "with - counts, never 0" "$(hfield 4)/$(hfield 5)" "-/-"

reset_world
base_services
printf '1\n' >"$W/fail_ping"
collect
expect_eq "a failing Redis PING is down" "$(sfield redis 2)" "down"

reset_world
base_services
printf 'LOADING\n' >"$W/ping_out"
collect
expect_eq "a Redis reply that is not PONG is down" "$(sfield redis 2)" "down"

reset_world
base_services
add_ctr platform-data-redis exited none "$(mkid 2)" ""
collect
expect_eq "an exited Redis container is down with the docker state" "$(sfield redis 2)/$(sfield redis 3)" "down/exited"

reset_world
base_services
add_ctr platform-status running unhealthy "$(mkid 3)" ""
add_ctr platform-alerter running starting "$(mkid 4)" ""
collect
expect_eq "platform-status running and unhealthy is down (unhealthy)" "$(sfield platform-status 2)/$(sfield platform-status 3)" "down/unhealthy"
expect_eq "platform-alerter running and starting is up (starting)" "$(sfield platform-alerter 2)/$(sfield platform-alerter 3)" "up/starting"

reset_world
base_services
add_ctr platform-status exited none "$(mkid 3)" ""
rm -f "$W/ctr/platform-alerter"
collect
expect_eq "platform-status exited is down" "$(sfield platform-status 2)/$(sfield platform-status 3)" "down/exited"
expect_eq "platform-alerter absent is down" "$(sfield platform-alerter 2)/$(sfield platform-alerter 3)" "down/absent"

reset_world
base_services
add_ctr platform-status running none "$(mkid 3)" ""
collect
expect_eq "platform-status running with no healthcheck is up" "$(sfield platform-status 2)" "up"

# ---- 8. sibling prefixes ----

reset_world
base_services
add_app foo -
add_ctr app-foo-bar running none "$(mkid d)" ""
add_cg "$(mkid d)" 777
collect
expect_eq "foo does not pick up the foo-bar container" "$(afield foo 2)" "absent"
expect_eq "nor its cgroup" "$(afield foo 7)" "-"

reset_world
base_services
add_app foo -
add_app foo-bar -
add_ctr app-foo running none "$(mkid e)" ""
add_ctr app-foo-bar running none "$(mkid f)" ""
add_cg "$(mkid e)" 111
add_cg "$(mkid f)" 222
collect
expect_eq "foo keeps its own memory" "$(afield foo 7)" "111"
expect_eq "foo-bar keeps its own memory" "$(afield foo-bar 7)" "222"

# ---- 9. the whole-run deadline with every probe hanging ----

reset_world
base_services
for n in 1 2 3 4 5 6; do
  add_app "hang$n" /healthz
  add_ctr "app-hang$n" running healthy "$(mkid a)" "$(t_ip4 10 77 1 "$n")"
  touch "$W/noop_curl_$(t_ip4 10 77 1 "$n")"
done
t0=$SECONDS
collect COLLECT_DEADLINE=3 COLLECT_PROBE_TIMEOUT=2 COLLECT_PROBE_BOUND=2
elapsed=$((SECONDS - t0))
expect_rc "all-hanging probes still exit 0" 0
expect_eq "host.tsv is written (complete: 6 columns)" "$(awk -F'\t' '{ print NF }' "$OUT/host.tsv")" "6"
expect_eq "all six apps are listed" "$(wc -l <"$OUT/apps.tsv" | tr -d ' ')" "6"
expect_eq "the unfinished probes are - " "$(awk -F'\t' '{ print $4 }' "$OUT/apps.tsv" | sort -u | tr '\n' ' ')" "- "
if [ "$elapsed" -le 5 ]; then _pass; else _fail "the run ends near the deadline (under TimeoutStartSec)" "took ${elapsed}s with a 3 s deadline"; fi
expect_calls_has "a probe skipped by the deadline is logged" "rc=124"
# Slow probes never starve the fixed-cost docker checks: the service rows are collected first and stay real.
expect_eq "slow probes leave the four service rows real, never - (no false docker unknown)" \
  "$(sfield postgres 2)/$(sfield redis 2)/$(sfield platform-status 2)/$(sfield platform-alerter 2)" "up/up/up/up"

# A phase skipped by the deadline is "not attempted" (-), never down.
reset_world
base_services
# (a hung pg_isready burns the whole 2 s budget: its own timeout is down, everything after it is skipped)
touch "$W/noop_pgready"
collect COLLECT_DEADLINE=2 COLLECT_EXEC_TIMEOUT=2
expect_eq "a real timeout is down" "$(sfield postgres 2)/$(sfield postgres 3)" "down/timeout"
expect_eq "a phase skipped by the deadline is -, never down" "$(sfield redis 2)" "-"
expect_calls_has "the skip is logged" "skipped: whole-run deadline"
rm -f "$W/noop_pgready"

# ---- 9b. a root-run collector never follows registry or deploy-user controlled paths ----

reset_world
base_services
add_app alpha -
add_app beta -
add_app gamma -
add_ctr app-alpha running none "$(mkid a)" ""
add_ctr app-beta running none "$(mkid b)" ""
add_ctr app-gamma running none "$(mkid c)" ""
printf 'root-secret\n' >"$T_TMP/secret"
rm -f "$DEP/alpha/current/tag"
ln -s "$T_TMP/secret" "$DEP/alpha/current/tag"
rm -f "$DEP/beta/current/tag"
mkfifo "$DEP/beta/current/tag"
printf 'bad\033tag\n' >"$DEP/gamma/current/tag"
t0=$SECONDS
collect
expect_eq "a symlinked tag is -, its target never published" "$(afield alpha 5)" "-"
expect_eq "a FIFO tag is - and does not hang the run" "$(afield beta 5)" "-"
if [ $((SECONDS - t0)) -le 4 ]; then _pass; else _fail "a FIFO does not stall the run"; fi
expect_eq "a tag with an escape character is -" "$(afield gamma 5)" "-"
if grep -qF root-secret "$OUT/apps.tsv"; then _fail "no root file content reaches apps.tsv"; else _pass; fi
expect_eq "the rest of the row is still right" "$(afield alpha 2)/$(afield alpha 6)" "running/2026-11-01T10:00:00Z"

rm -rf "$DEP/alpha/current"
ln -s "$DEP/beta/current" "$DEP/alpha/current"
collect
expect_eq "a symlinked current directory is not followed" "$(afield alpha 5)/$(afield alpha 6)" "-/-"

reset_world
base_services
add_app alpha /healthz
add_app beta -
add_ctr app-alpha running healthy "$(mkid a)" "$IP_A"
add_ctr app-beta running none "$(mkid b)" ""
rm -f "$REG/alpha/app.yaml"
ln -s "$T_TMP/secret" "$REG/alpha/app.yaml"
mkfifo "$REG/beta/app.yaml" 2>/dev/null || { rm -f "$REG/beta/app.yaml"; mkfifo "$REG/beta/app.yaml"; }
mkdir -p "$T_TMP/elsewhere"
ln -s "$T_TMP/elsewhere" "$REG/linked"
t0=$SECONDS
collect
expect_eq "a symlinked app.yaml is unreadable: probe -" "$(afield alpha 4)" "-"
expect_eq "a FIFO app.yaml is unreadable: probe -" "$(afield beta 4)" "-"
expect_eq "unreadable app.yaml: cap and hostname -" "$(afield alpha 8)/$(afield alpha 9)" "-/-"
if [ $((SECONDS - t0)) -le 4 ]; then _pass; else _fail "a FIFO app.yaml does not stall the run"; fi
expect_eq "a symlinked app directory is not listed" "$(hfield 6)/$(wc -l <"$OUT/apps.tsv" | tr -d ' ')" "2/2"

# An unrelated docker error that merely contains "No such" is not an absent container.
reset_world
base_services
add_app alpha -
add_ctr app-alpha running none "$(mkid a)" ""
printf '1\n' >"$W/fail_inspect_app-alpha"
collect
expect_eq "an inspect failure that is not 'No such container' is - not absent" "$(afield alpha 2)" "-"
rm -f "$W/fail_inspect_app-alpha"

# ---- 9c. writes: services first, host.tsv last, each atomic ----

reset_world
base_services
add_app alpha -
add_ctr app-alpha running none "$(mkid a)" ""
for f in host apps services; do printf 'previous-%s\n' "$f" >"$OUT/$f.tsv"; done
rm -f "$OUT/apps.tsv"
mkdir "$OUT/apps.tsv"
collect
expect_rc "a failed apps.tsv write exits non-zero" 1
expect_eq "host.tsv is not touched when an earlier write fails (it is written last)" "$(cat "$OUT/host.tsv")" "previous-host"
expect_eq "services.tsv (written first) is the new one" "$(sfield postgres 2)" "up"
expect_eq "no temp file is left behind by a failed write" "$(find "$OUT" -maxdepth 1 -name '.*.*' -type f | wc -l | tr -d ' ')" "0"
if grep -qE 'mv -f -T' "$script"; then _pass; else _fail "writes rename with -T so a directory target is refused, not entered"; fi
if grep -qF 'COLLECT_DEADLINE:-20' "$script"; then _pass; else _fail "the default whole-run deadline is 20 s"; fi

# ---- 10. probe concurrency is bounded ----

reset_world
base_services
for n in 1 2 3 4 5 6 7; do
  add_app "web$n" /healthz
  add_ctr "app-web$n" running healthy "$(mkid a)" "$(t_ip4 10 77 2 "$n")"
done
collect COLLECT_PROBE_BOUND=3
max="$(sort -n "$W/conc.log" 2>/dev/null | tail -n1)"
max="${max:-0}"
if [ "$max" -le 3 ] && [ "$max" -ge 2 ]; then _pass; else _fail "no more than the bound of probes run at once (and they do overlap)" "max overlap $max, bound 3"; fi
expect_eq "every probe finished ok" "$(awk -F'\t' '{ print $4 }' "$OUT/apps.tsv" | sort -u | tr '\n' ' ')" "ok "

# ---- 11. a run killed mid-way leaves the previous complete files ----

reset_world
base_services
add_app alpha -
add_ctr app-alpha running none "$(mkid a)" ""
for f in host apps services; do printf 'previous-%s\n' "$f" >"$OUT/$f.tsv"; done
touch "$W/noop_ping"
env COLLECT_TESTING=1 COLLECT_OUT_DIR="$OUT" COLLECT_REGISTRY_ROOT="$REG" COLLECT_DEPLOY_ROOT="$DEP" COLLECT_MEMINFO="$MI" \
  COLLECT_CGROUP_ROOT="$CG" "$script" >/dev/null 2>&1 &
pid=$!
sleep 1.5
kill -KILL "$pid" 2>/dev/null
wait "$pid" 2>/dev/null
expect_eq "a killed run leaves the previous host.tsv" "$(cat "$OUT/host.tsv")" "previous-host"
expect_eq "and the previous apps.tsv" "$(cat "$OUT/apps.tsv")" "previous-apps"
expect_eq "and the previous services.tsv" "$(cat "$OUT/services.tsv")" "previous-services"
rm -f "$W/noop_ping"

# ---- 12. a hung external call is cut by its timeout ----

reset_world
base_services
touch "$W/noop_ping"
collect COLLECT_EXEC_TIMEOUT=1
expect_eq "a hung Redis PING is down (timed out)" "$(sfield redis 2)/$(sfield redis 3)" "down/timeout"
expect_calls_has "the timeout is logged with the phase name and rc=124" "phase=redis-ping rc=124"
expect_eq "host.tsv is still written" "$(hfield 6)" "0"
rm -f "$W/noop_ping"

# ---- 13. test overrides need the guard variable ----

reset_world
base_services
secret_dir="$T_TMP/guarded-out-dir"
mkdir -p "$secret_dir"
# Without the guard the production defaults apply, so these two runs only happen where they cannot touch a real host
# (no production snapshot directory on the machine running the suite).
if [ ! -e /var/lib/platform/status ] && [ ! -e /var/lib/platform/registry ]; then
  run_cmd env -u COLLECT_TESTING COLLECT_OUT_DIR="$secret_dir" COLLECT_DEADLINE=1 "$script"
  expect_out_has "the dropped override is named" "COLLECT_OUT_DIR"
  expect_out_lacks "its value is never printed" "$secret_dir"
  expect_eq "the override is not honoured (nothing written there)" "$(find "$secret_dir" -type f | wc -l | tr -d ' ')" "0"
  run_cmd env COLLECT_TESTING=0 COLLECT_OUT_DIR="$secret_dir" "$script"
  expect_out_has "any value other than 1 also drops them" "COLLECT_OUT_DIR"
  expect_eq "and writes nothing there" "$(find "$secret_dir" -type f | wc -l | tr -d ' ')" "0"
fi

# ---- 14. a change to the files the status tests read selects them ----

am_load "$here/../test/areas.map" || _fail "areas.map loads" "$AM_ERR"
for p in platform/jobs/GO_VERSION platform/jobs/Dockerfile platform/registry/README.md platform/data/README.md platform/status/collect.sh; do
  am_lookup "$p" || _fail "$p has an areas.map row"
  case ",$AM_RESULT," in *,status,* | *,all,*) _pass ;; *) _fail "a change to $p selects the status tests" "targets: $AM_RESULT" ;; esac
done

t_finish
