#!/usr/bin/env bash
# Mocked test of platform/host/test-instance.sh (the host-side test-instance lifecycle): stub docker, curl, logger, new-db.sh
# and rm-db.sh, a temp state directory, the REAL registry validator and the REAL yaml reader. The docker-class companion
# test_test_instance_live.sh runs the file-ownership and Redis parts against real containers.
#
# Rows (the garbled-state matrix drives status, reap, plain down, up and `down --app` for every kind of garbage):
#   usage, up (order, flags, files, state), problems collected before any change, image rules, capacity and replace,
#   down (ownership guard, order, images, idempotence), garbled matrix, reap (TTL, phase, lock), status, failure after the
#   state write, env override dropping, Redis snippet copies.
# shellcheck disable=SC1090,SC1091,SC2015,SC2016,SC2034
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"

SCRIPT="$here/test-instance.sh"
VALIDATOR="$here/../registry/validate-app-yaml.sh"
YAML_SRC="$here/../../apps/birthdays/app.yaml"
[ -f "$SCRIPT" ] || { echo "FAIL: $SCRIPT is missing"; exit 1; }
[ -f "$YAML_SRC" ] || { echo "FAIL: $YAML_SRC is missing"; exit 1; }

t_init

NOW=1800000000
ID_A="sha256:$(printf 'a%.0s' {1..64})"
ID_S="sha256:$(printf 'b%.0s' {1..64})"
ID_OLD_A="sha256:$(printf 'c%.0s' {1..64})"
ID_OLD_S="sha256:$(printf 'd%.0s' {1..64})"
REF="0123456789abcdef0123456789abcdef01234567"
REAL_AUD="$(printf 'f%.0s' {1..64})"
TEAM="example-team.cloudflareaccess.com"
ME_UID="$(id -u)"
ME_GID="$(id -g)"
ME_USER="$(id -un)"

ST="$T_TMP/state"
DK="$T_TMP/dk"
SEC="$T_TMP/secrets"
JSEC="$T_TMP/job-secrets"
REG="$T_TMP/registry"
LOCK="$T_TMP/lock"
BIN="$T_TMP/bin"
ACCESS="$T_TMP/access.env"
CONN="$T_TMP/connection.env"
YAML="$T_TMP/app.yaml"
mkdir -p "$BIN"
cp -- "$YAML_SRC" "$YAML"
export T_TMP

# ---- stubs ----

cat >"$STUB_BIN/docker" <<'EOF'
#!/usr/bin/env bash
printf 'docker' >>"$CALL_LOG"
for a in "$@"; do printf ' %s' "$a" >>"$CALL_LOG"; done
printf '\n' >>"$CALL_LOG"
D="$T_TMP/dk"
mkdir -p "$D/ctrs"
case "$1" in
  image)
    f="$4"
    id="$5"
    [ ! -e "$D/inspect-fail" ] || { echo "no such image" >&2; exit 1; }
    case "$f" in
      '{{.Id}}') key=id; def="$id" ;;
      '{{.Os}}/{{.Architecture}}') key=plat; def="linux/arm64" ;;
      '{{.Config.User}}') key=user; def="65532" ;;
      *Labels*) key=labels; def="" ;;
      *Config.Env*) key=env; def="" ;;
      *ExposedPorts*) key=ports; def="8080/tcp" ;;
      *) exit 1 ;;
    esac
    if [ -f "$D/ov-$key-${id:7:8}" ]; then cat "$D/ov-$key-${id:7:8}"
    elif [ -f "$D/ov-$key" ]; then cat "$D/ov-$key"
    elif [ -n "$def" ]; then printf '%s\n' "$def"; fi
    exit 0
    ;;
  network)
    [ ! -e "$D/hang" ] || exec sleep 30
    [ ! -e "$D/no-network" ] || exit 1
    exit 0
    ;;
  ps)
    x="${4#label=platform.app=}"
    [ -f "$D/ctrs/$x" ] && cat "$D/ctrs/$x"
    exit 0
    ;;
  inspect)
    f="$3"
    name="$4"
    case "$f" in
      *IPAddress*) printf '%s.%s.%s.%s\n' 10 0 0 7 ;;
      *State.Status*) if [ -e "$D/notrunning" ] || [ -e "$D/notrunning-$name" ]; then echo exited; else echo running; fi ;;
      *Labels*)
        for c in "$D"/ctrs/*; do
          [ -f "$c" ] || continue
          if grep -qxF -- "$name" "$c"; then basename "$c"; fi
        done
        ;;
      *) exit 1 ;;
    esac
    exit 0
    ;;
  run)
    name=""
    label=""
    prev=""
    for a in "$@"; do
      [ "$prev" != "--name" ] || name="$a"
      case "$a" in platform.app=*) [ "$prev" != "--label" ] || label="${a#platform.app=}" ;; esac
      prev="$a"
    done
    if [ -e "$D/run-fail-$name" ]; then echo "cannot start $name" >&2; exit 1; fi
    printf '%s\n' "$name" >>"$D/ctrs/$label"
    echo "cid-$name"
    exit 0
    ;;
  rm)
    name="$5"
    for c in "$D"/ctrs/*; do
      [ -f "$c" ] || continue
      grep -vxF -- "$name" "$c" >"$c.new" || true
      mv "$c.new" "$c"
    done
    exit 0
    ;;
  rmi)
    if [ -f "$D/busy" ] && grep -qxF -- "$3" "$D/busy"; then echo "image is in use" >&2; exit 1; fi
    exit 0
    ;;
  volume) exit 0 ;;
  logs) echo "fake container log line"; exit 0 ;;
  exec)
    case " $* " in
      *" LLEN "*)
        echo "redis-auth ${REDISCLI_AUTH:+set}" >>"$CALL_LOG"
        echo "redis-auth-value ${REDISCLI_AUTH-}" >>"$D/auth-seen"
        if [ -f "$D/llen" ]; then cat "$D/llen"; else echo 0; fi
        exit 0
        ;;
      *" LPUSH "*)
        printf '%s\n' "${@: -1}" >>"$D/pushed"
        echo 1
        exit 0
        ;;
    esac
    cat >>"$D/redis-stdin"
    [ ! -e "$D/redis-fail" ] || exit 1
    printf '0\n3\n'
    exit 0
    ;;
esac
exit 0
EOF
chmod +x "$STUB_BIN/docker"

cat >"$STUB_BIN/curl" <<'EOF'
#!/usr/bin/env bash
printf 'curl' >>"$CALL_LOG"
for a in "$@"; do printf ' %s' "$a" >>"$CALL_LOG"; done
printf '\n' >>"$CALL_LOG"
case "$*" in
  *"/ready")
    if [ -f "$T_TMP/dk/curl-code-ready" ]; then
      cat "$T_TMP/dk/curl-code-ready"
      exit 0
    fi
    ;;
esac
if [ -f "$T_TMP/dk/curl-code" ]; then cat "$T_TMP/dk/curl-code"; else printf '200'; fi
exit 0
EOF
chmod +x "$STUB_BIN/curl"
t_stub logger 0

cat >"$BIN/new-db.sh" <<'EOF'
#!/usr/bin/env bash
printf 'new-db %s\n' "$*" >>"$CALL_LOG"
if [ -f "$T_TMP/state/state" ]; then echo "new-db saw-state $(grep -c . "$T_TMP/state/state")" >>"$CALL_LOG"; fi
[ ! -e "$T_TMP/dk/newdb-fail" ] || { echo "new-db: boom" >&2; exit 1; }
mkdir -p "$T_TMP/secrets/$1" "$T_TMP/job-secrets/$1"
exit 0
EOF
cat >"$BIN/rm-db.sh" <<'EOF'
#!/usr/bin/env bash
printf 'rm-db %s\n' "$*" >>"$CALL_LOG"
if [ -f "$T_TMP/state/state" ]; then echo "rm-db saw-state" >>"$CALL_LOG"; fi
[ ! -e "$T_TMP/dk/rmdb-fail" ] || { echo "rm-db: boom" >&2; exit 1; }
rm -rf "$T_TMP/secrets/$1" "$T_TMP/job-secrets/$1"
exit 0
EOF
chmod +x "$BIN/new-db.sh" "$BIN/rm-db.sh"

TI_ENV=(
  TI_TESTING=1 "TI_STATE_DIR=$ST" "TI_LOCK_FILE=$LOCK" "TI_SECRETS_ROOT=$SEC" "TI_JOB_SECRETS_ROOT=$JSEC"
  "TI_REGISTRY_ROOT=$REG" "TI_NEW_DB=$BIN/new-db.sh" "TI_RM_DB=$BIN/rm-db.sh" "TI_VALIDATOR=$VALIDATOR"
  "TI_ACCESS_ENV=$ACCESS" "TI_CONNECTION_ENV=$CONN" "TI_ENV_UID=$ME_UID" "TI_AS_DEPLOY=" "TI_DEPLOY_USER=$ME_USER"
  "TI_ROOT_OWNER=$ME_UID:$ME_GID" "TI_SINK_OWNER=$ME_UID:$ME_GID" "TI_NOW=$NOW" "TI_HEALTH_WAIT=3" "TI_NOPATH_WAIT=1"
  TI_POLL=0.1 TI_LOCK_WAIT=5 TI_REAP_LOCK_WAIT=1 TI_EXEC_TIMEOUT=20 TI_NEWDB_TIMEOUT=20
)
XTRA=()

ti_run() { env "${TI_ENV[@]}" "${XTRA[@]+"${XTRA[@]}"}" bash "$SCRIPT" "$@" <"$YAML"; }

reset_world() {
  rm -rf "$ST" "$DK" "$SEC" "$JSEC" "$REG" "$LOCK"
  mkdir -p "$SEC" "$JSEC" "$REG" "$DK/ctrs"
  printf 'ACCESS_TEAM_DOMAIN=%s\nACCESS_AUD=%s\n' "$TEAM" "$REAL_AUD" >"$ACCESS"
  chmod 640 "$ACCESS"
  printf 'PLATFORM_PG_HOST=pg\nPLATFORM_PG_PORT=5432\nPLATFORM_REDIS_HOST=rd\nPLATFORM_REDIS_PORT=6379\n' >"$CONN"
  t_reset_calls
  XTRA=()
  cp -- "$YAML_SRC" "$YAML"
}

# put_state <app> <phase> <started> <image> <sink image> <ref>
put_state() {
  mkdir -p "$ST"
  printf 'app=%s\nphase=%s\nstarted=%s\nimage=%s\nsink_image=%s\nref=%s\n' "$1" "$2" "$3" "$4" "$5" "$6" >"$ST/state"
  chmod 600 "$ST/state"
}

# put_ctr <label> <name>...
put_ctr() {
  local l="$1"
  shift
  printf '%s\n' "$@" >>"$DK/ctrs/$l"
}

call_line() { grep -nF -- "$1" "$CALL_LOG" | head -n 1 | cut -d: -f1; }
mut_calls() { grep -E '^(docker|rm-db|new-db) ' "$CALL_LOG" || true; }
mut_calls_none() { [ -z "$(mut_calls)" ]; }
no_docker_mutation() { ! grep -qE '^docker (run|rm|rmi|volume|exec)' "$CALL_LOG"; }
state_get() { sed -n "s/^$1=//p" "$ST/state"; }

# ---- usage ----
reset_world
run_cmd ti_run
expect_rc "no verb is a usage error" 2
run_cmd ti_run bogus
expect_rc "unknown verb is a usage error" 2
run_cmd ti_run up birthdays --image "$ID_A"
expect_rc "up without --sink-image and --ref is a usage error" 2
run_cmd ti_run status extra
expect_rc "status takes no arguments" 2
run_cmd ti_run down --app
expect_rc "down --app needs a value" 2

# ---- status with no state ----
run_cmd ti_run status
expect_rc "status with no state is 0" 0
expect_out_has "status with no state says so" "no test instance"
run_cmd ti_run reap
expect_rc "reap with no state is 0" 0
no_docker_mutation && _pass || _fail "reap with no state touched docker"
run_cmd ti_run down
expect_rc "down with no state is 0" 0
expect_out_has "down with no state says already" "already: no test instance"

# ---- up: the happy path ----
reset_world
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "up succeeds" 0
expect_out_has "up reports the instance" "up: birthdays-test is running"
expect_eq "state app is the base name" "$(state_get app)" "birthdays"
expect_eq "state phase is up" "$(state_get phase)" "up"
expect_eq "state started is the clock" "$(state_get started)" "$NOW"
expect_eq "state image" "$(state_get image)" "$ID_A"
expect_eq "state sink_image" "$(state_get sink_image)" "$ID_S"
expect_eq "state ref" "$(state_get ref)" "$REF"
expect_eq "state file mode is 0600" "$(stat -c %a "$ST/state")" "600"
expect_file "registry entry exists" "$REG/birthdays-test/app.yaml"
reg="$(cat "$REG/birthdays-test/app.yaml" 2>/dev/null)"
expect_out_has_text "$reg" "name: birthdays-test" "registry entry carries the -test name"
want_cap="$(grep -m1 '^memory_cap: ' "$YAML_SRC")"
[ -n "$want_cap" ] || _fail "cannot read memory_cap from $YAML_SRC"
expect_out_has_text "$reg" "$want_cap" "registry entry keeps memory_cap"
expect_out_has_text "$reg" "name: reminder-scan" "registry entry keeps the jobs"
for k in schedule catch_up notifs_id hostname display_name; do
  if grep -q "$k" <<<"$reg"; then _fail "registry entry still has $k"; else _pass; fi
done
if [ "$(call_line 'new-db birthdays-test --test-instance')" ]; then _pass; else _fail "new-db was not called with --test-instance"; fi
expect_calls_has "state existed when new-db ran" "new-db saw-state"
l_newdb="$(call_line 'new-db birthdays-test --test-instance')"
l_sink="$(call_line 'platform-test-sink --label')"
l_app="$(call_line 'app-birthdays-test --label')"
l_purge="$(call_line 'docker exec -i platform-data-redis')"
if [ -n "$l_purge" ] && [ -n "$l_newdb" ] && [ "$l_newdb" -lt "$l_purge" ] && [ "$l_purge" -lt "$l_sink" ] && [ "$l_sink" -lt "$l_app" ]; then _pass; else _fail "order is new-db, redis purge, sink, app" "newdb=$l_newdb purge=$l_purge sink=$l_sink app=$l_app"; fi
expect_calls_has "sink is read-only" "--read-only"
expect_calls_has "sink records to its own file" "SINK_RECORD=/records/birthdays-test.tsv"
expect_calls_has "sink has the reserved alias" "--network-alias platform-test-sink"
expect_calls_has "app has no restart" "--restart no"
expect_calls_has "app carries the test marker" "PLATFORM_TEST_INSTANCE=1"
expect_calls_has "app joins both platform groups" "--group-add 64323 --group-add 64324"
expect_calls_has "app label is the -test name" "--label platform.app=birthdays-test"
expect_calls_has "app uses the real team domain" "ACCESS_TEAM_DOMAIN=$TEAM"
expect_calls_has "app runs the given image id" "$ID_A"
expect_calls_lacks "app has no APP_HOSTNAME" "APP_HOSTNAME"
expect_calls_lacks "app has no PLATFORM_DOMAIN" "PLATFORM_DOMAIN"
expect_calls_lacks "the real audience tag is never passed" "ACCESS_AUD=$REAL_AUD"
expect_calls_has "the app gets an ACCESS_AUD" "ACCESS_AUD="
expect_calls_lacks "no Redis password variable reaches an argv" "REDISCLI_AUTH=pw"
redis_in="$(cat "$DK/redis-stdin" 2>/dev/null)"
expect_out_has_text "$redis_in" "birthdays-test:*" "the Redis purge matches the test prefix only"
expect_out_has_text "$redis_in" "'SCAN'" "the Redis purge scans"
for f in notifs-key notifs-access-client-id notifs-access-client-secret notifs-base-url; do
  expect_file "fake $f exists" "$SEC/birthdays-test/$f"
  expect_eq "fake $f mode" "$(stat -c %a "$SEC/birthdays-test/$f" 2>/dev/null)" "440"
done
expect_eq "fake base url is the sink" "$(cat "$SEC/birthdays-test/notifs-base-url" 2>/dev/null)" "http://platform-test-sink:8080"
case "$(cat "$SEC/birthdays-test/notifs-key" 2>/dev/null)" in dak_*) _pass ;; *) _fail "fake notifs key is not dak_ shaped" ;; esac
run_cmd ti_run status
expect_rc "status after up is 0" 0
expect_out_has "status names the instance" "test instance: birthdays-test"
expect_out_has "status shows the phase" "phase: up"
expect_out_has "status shows the ref" "ref: $REF"
expect_out_has "status shows the remaining time" "ttl remaining: 7200s"

# ---- up: problems are collected before any change ----
reset_world
run_cmd ti_run up foo-test --image bad --sink-image "$ID_S" --ref nothex
expect_rc "bad name and image and ref refused" 1
expect_out_has "the -test name is named" "already ends in -test"
expect_out_has "the bad ref is named" "--ref"
[ ! -e "$ST/state" ] && _pass || _fail "a refused up wrote state"
no_docker_mutation && _pass || _fail "a refused up changed docker"
expect_calls_lacks "a refused up never calls new-db" "new-db"
reset_world
run_cmd ti_run up abcdefghijklmnopqrstuvwxyz0 --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "an over-long name is refused" 1
expect_out_has "the length rule is named" "over 26 characters"
reset_world
run_cmd ti_run up birthdays --image "bad1" --sink-image "bad2" --ref nothex
expect_rc "bad image ids and ref refused together" 1
expect_out_has "bad --image named" "--image"
expect_out_has "bad --sink-image named" "--sink-image"
expect_out_has "bad --ref named" "--ref"
reset_world
: >"$YAML"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "an empty app.yaml is refused" 1
expect_out_has "an empty app.yaml is named" "app.yaml is empty"
reset_world
sed -i 's/^name: birthdays/name: other/' "$YAML"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "an app.yaml of another name is refused" 1
reset_world
rm -f "$ACCESS"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "a missing access.env is refused" 1
expect_out_has "access.env fix is named" "make host-access-env"
[ ! -e "$ST/state" ] && _pass || _fail "a refused up wrote state (access.env)"
reset_world
chmod 666 "$ACCESS"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "a writable access.env is refused" 1

# host-file refusals: rc 1, the problem named, no docker mutation, no new-db call, no state written
host_refusal() { # label want-text
  run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
  expect_rc "refused: $1" 1
  expect_out_has "refused, problem named: $1" "$2"
  expect_calls_lacks "refused, no docker run: $1" "docker run"
  expect_calls_lacks "refused, no docker rm: $1" "docker rm"
  expect_calls_lacks "refused, no docker network create: $1" "docker network create"
  expect_calls_lacks "refused, no new-db call: $1" "new-db "
  [ ! -e "$ST/state" ] && _pass || _fail "refused up wrote state: $1"
}
reset_world
ln -s "$ACCESS" "$T_TMP/access-link.env"
XTRA=("TI_ACCESS_ENV=$T_TMP/access-link.env")
host_refusal "an access.env that is a symlink" "is a symlink"
rm -f "$T_TMP/access-link.env"
reset_world
# a non-root owner cannot be created without root, so a stat wrapper reports a foreign uid for access.env only
# (TI_ENV_UID itself would trip the lock-path owner check first)
mkdir -p "$T_TMP/statbin"
printf '#!/usr/bin/env bash\nif [ "${*: -1}" = "%s" ]; then echo "%s 640"; exit 0; fi\nexec %s "$@"\n' "$ACCESS" "$((ME_UID + 1))" "$(command -v stat)" >"$T_TMP/statbin/stat"
chmod +x "$T_TMP/statbin/stat"
XTRA=("PATH=$T_TMP/statbin:$PATH")
host_refusal "an access.env not owned by root" "is not owned by root"
rm -rf "$T_TMP/statbin"
reset_world
rm -f "$CONN"
host_refusal "a missing connection env file" "the connection file"
reset_world
printf 'PLATFORM_PG_HOST=pg\nPLATFORM_PG_PORT=notaport\nPLATFORM_REDIS_HOST=rd\nPLATFORM_REDIS_PORT=6379\n' >"$CONN"
host_refusal "a connection env file with a bad port" "PLATFORM_PG_PORT"
reset_world
mv "$BIN/new-db.sh" "$BIN/new-db.sh.gone"
host_refusal "a missing new-db.sh" "new-db.sh is missing or not executable"
mv "$BIN/new-db.sh.gone" "$BIN/new-db.sh"
reset_world
mv "$BIN/rm-db.sh" "$BIN/rm-db.sh.gone"
host_refusal "a missing rm-db.sh" "rm-db.sh is missing or not executable"
mv "$BIN/rm-db.sh.gone" "$BIN/rm-db.sh"
reset_world
touch "$DK/no-network"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "a missing network is refused" 1
expect_out_has "the network is named" "docker network"

# ---- up: the image rules ----
reset_world
printf '0\n' >"$DK/ov-user"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "a root image is refused" 1
expect_out_has "root user named" "USER is root"
[ ! -e "$ST/state" ] && _pass || _fail "a root image wrote state"
reset_world
: >"$DK/ov-user"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "an image with no USER is refused" 1
reset_world
printf 'appuser\n' >"$DK/ov-user"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "a non-numeric USER is refused" 1
reset_world
printf 'traefik.enable\n' >"$DK/ov-labels"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "a reserved label is refused" 1
expect_out_has "reserved label named" "reserved label"
reset_world
printf '8080/tcp\n9090/tcp\n' >"$DK/ov-ports"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "two exposed ports are refused" 1
reset_world
printf 'linux/amd64\n' >"$DK/ov-plat"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "the wrong architecture is refused" 1
reset_world
printf 'PLATFORM_TEST_INSTANCE=1\n' >"$DK/ov-env"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "an image that bakes the marker is refused" 1
reset_world
touch "$DK/inspect-fail"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "an absent image is refused" 1
expect_out_has "absent image named" "not present on the host"

# ---- up: capacity ----
reset_world
put_state other up $((NOW - 100)) "$ID_OLD_A" "$ID_OLD_S" "$REF"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "another app's live instance refuses" 1
expect_out_has "the other instance is named" "other-test is live"
no_docker_mutation && _pass || _fail "a capacity refusal changed docker"
expect_calls_lacks "capacity refusal does not tear down" "rm-db"
expect_eq "capacity refusal keeps the state" "$(state_get app)" "other"
reset_world
put_state other starting $((NOW - 100)) "$ID_OLD_A" "$ID_OLD_S" "$REF"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "another app's starting instance refuses" 1
reset_world
put_ctr birthdays-test app-birthdays-test
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "a leftover container with no state blocks up" 1
expect_out_has "the leftover is named" "exists with no state"
expect_out_has "the recovery is named" "down --app birthdays"

# ---- up: replacing the same app ----
reset_world
put_state birthdays up $((NOW - 100)) "$ID_OLD_A" "$ID_OLD_S" "$REF"
put_ctr birthdays-test app-birthdays-test
put_ctr platform-test-sink platform-test-sink
mkdir -p "$SEC/birthdays-test"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "the same app is replaced" 0
l_rm="$(call_line 'rm-db birthdays-test --confirm birthdays-test --stop')"
l_new="$(call_line 'new-db birthdays-test --test-instance')"
if [ -n "$l_rm" ] && [ -n "$l_new" ] && [ "$l_rm" -lt "$l_new" ]; then _pass; else _fail "replace runs rm-db before new-db" "rm=$l_rm new=$l_new"; fi
expect_calls_has "the old app image is removed" "docker rmi -- $ID_OLD_A"
expect_calls_has "the old sink image is removed" "docker rmi -- $ID_OLD_S"
expect_calls_lacks "the new app image is never removed" "docker rmi -- $ID_A"
expect_calls_lacks "the new sink image is never removed" "docker rmi -- $ID_S"
expect_eq "replace records the new image" "$(state_get image)" "$ID_A"
expect_eq "replace ends up" "$(state_get phase)" "up"
# the same image ids again: the replace-down must keep them
reset_world
put_state birthdays up $((NOW - 100)) "$ID_A" "$ID_S" "$REF"
put_ctr birthdays-test app-birthdays-test
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "replace with the same images succeeds" 0
expect_calls_lacks "the replace-down keeps this call's images" "docker rmi"

# ---- failure after the state write ----
reset_world
touch "$DK/newdb-fail"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "a new-db failure fails up" 1
expect_out_has "the failed phase is named" "phase 'new-db' failed"
expect_eq "a failed up leaves phase=starting" "$(state_get phase)" "starting"
rm -f "$DK/newdb-fail"
run_cmd ti_run down
expect_rc "down clears a failed up" 0
[ ! -e "$ST/state" ] && _pass || _fail "down left the state after a failed up"
reset_world
printf '500' >"$DK/curl-code"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "a sink that never answers fails up" 1
expect_out_has "the sink phase is named" "phase 'sink-health' failed"
expect_eq "state stays starting after a sink failure" "$(state_get phase)" "starting"
expect_calls_lacks "a sink that never answers means no app container run" "--name app-birthdays-test"
reset_world
touch "$DK/run-fail-app-birthdays-test"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "an app that cannot start fails up" 1
expect_out_has "the app-run phase is named" "phase 'app-run' failed"
expect_eq "state stays starting after an app failure" "$(state_get phase)" "starting"

# ---- down ----
reset_world
put_state birthdays up $((NOW - 100)) "$ID_A" "$ID_S" "$REF"
put_ctr birthdays-test app-birthdays-test
put_ctr platform-test-sink platform-test-sink
mkdir -p "$ST/sink" "$REG/birthdays-test" "$SEC/birthdays-test"
printf 'x\n' >"$ST/sink/birthdays-test.tsv"
run_cmd ti_run down
expect_rc "down succeeds" 0
expect_calls_has "down removes the app container" "docker rm -f -v -- app-birthdays-test"
expect_calls_has "down removes the sink" "docker rm -f -v -- platform-test-sink"
expect_calls_has "down calls rm-db in its one form" "rm-db birthdays-test --confirm birthdays-test --stop"
expect_calls_has "state existed when rm-db ran" "rm-db saw-state"
expect_calls_has "down removes the app image" "docker rmi -- $ID_A"
expect_calls_has "down removes the sink image" "docker rmi -- $ID_S"
[ ! -e "$ST/state" ] && _pass || _fail "down left the state"
[ ! -e "$REG/birthdays-test" ] && _pass || _fail "down left the registry dir"
[ ! -e "$ST/sink/birthdays-test.tsv" ] && _pass || _fail "down left the sink record"
run_cmd ti_run down
expect_rc "a second down is 0" 0
expect_out_has "a second down says already" "already: no test instance"
reset_world
put_state birthdays up $((NOW - 100)) "$ID_A" "$ID_S" "$REF"
printf '%s\n' "$ID_A" >"$DK/busy"
run_cmd ti_run down
expect_rc "an image still in use is skipped, not an error" 0
[ ! -e "$ST/state" ] && _pass || _fail "down kept the state because an image was busy"
reset_world
put_state birthdays up $((NOW - 100)) "$ID_A" "$ID_S" "$REF"
put_ctr birthdays-test someone-elses-container
run_cmd ti_run down
expect_rc "a container the tool did not create is refused" 1
expect_out_has "the guard names the container" "someone-elses-container"
expect_calls_lacks "the guard stops before rm-db" "rm-db"
expect_calls_lacks "the guard never removes it" "docker rm -f -v -- someone-elses-container"
reset_world
put_state birthdays up $((NOW - 100)) "$ID_A" "$ID_S" "$REF"
run_cmd ti_run down --app other
expect_rc "down --app of another app than the record is refused" 1
expect_calls_lacks "that refusal does not call rm-db" "rm-db"
run_cmd ti_run down --app birthdays-test
expect_rc "down --app with a -test name is refused" 1
run_cmd ti_run down --app birthdays
expect_rc "down --app of the recorded app works" 0
reset_world
run_cmd ti_run down --app birthdays
expect_rc "down --app with no state cleans leftovers" 0
expect_calls_has "down --app with no state still calls rm-db" "rm-db birthdays-test --confirm birthdays-test --stop"
expect_calls_lacks "no recorded images means no image removal" "docker rmi"

# ---- the garbled-state matrix ----
# garble <label> <line-writer>: writes a state file that the shared classifier must call garbled.
garble_check() {
  local label="$1" rawapp="${2:-}" runnable="${3:-}"
  [ -e "$ST/state" ] || [ -L "$ST/state" ] || { _fail "$label: no state to garble"; return 0; }
  t_reset_calls
  run_cmd ti_run status
  expect_rc "$label: status exits 1" 1
  expect_out_has "$label: status says garbled" "garbled state"
  expect_out_has "$label: status names the recovery" "down --app"
  [ ! -s "$CALL_LOG" ] && _pass || _fail "$label: status made an external call" "$(cat "$CALL_LOG")"
  if [ -n "$rawapp" ]; then expect_out_has "$label: status prints the recorded app=" "app=$rawapp"; fi
  # the printed recovery is runnable: the raw value when it is a valid base, else the literal placeholder
  if [ "$runnable" = "ph" ]; then
    expect_out_has "$label: an unusable recorded app gives the placeholder" "down --app <app>"
    expect_out_lacks "$label: the printed recovery never carries -test" "down --app $rawapp"
  elif [ -n "$rawapp" ]; then
    expect_out_has "$label: the printed recovery uses the recorded base" "down --app $rawapp"
  fi
  t_reset_calls
  run_cmd ti_run reap
  expect_rc "$label: reap exits 0" 0
  no_docker_mutation && ! grep -q '^rm-db' "$CALL_LOG" && _pass || _fail "$label: reap changed something"
  [ -e "$ST/state" ] || [ -L "$ST/state" ] && _pass || _fail "$label: reap removed the state"
  t_reset_calls
  run_cmd ti_run down
  expect_rc "$label: plain down is refused" 1
  expect_out_has "$label: plain down names the recovery" "down --app"
  mut_calls_none && _pass || _fail "$label: plain down made a call" "$(mut_calls)"
  t_reset_calls
  run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
  expect_rc "$label: up is refused" 1
  expect_out_has "$label: up names the recovery with the real app" "down --app birthdays"
  mut_calls_none && _pass || _fail "$label: up made a call before refusing" "$(mut_calls)"
  t_reset_calls
  run_cmd ti_run job-run birthdays reminder-scan
  expect_rc "$label: job-run is refused" 1
  expect_out_has "$label: job-run names the recovery" "down --app birthdays"
  mut_calls_none && _pass || _fail "$label: job-run made a call before refusing" "$(mut_calls)"
  t_reset_calls
  run_cmd ti_run down --app birthdays
  expect_rc "$label: down --app clears it" 0
  expect_calls_has "$label: down --app uses the argument" "rm-db birthdays-test --confirm birthdays-test --stop"
  if mut_calls | grep -q evil; then _fail "$label: a recorded value became a teardown target"; else _pass; fi
  [ ! -e "$ST/state" ] && [ ! -L "$ST/state" ] && _pass || _fail "$label: down --app left the state"
}

garble() { # <label> <printf-body for the state file> [<raw app= shown> [ph]]
  reset_world
  mkdir -p "$ST"
  printf '%b' "$2" >"$ST/state"
  chmod 600 "$ST/state"
  garble_check "$1" "${3:-}" "${4:-}"
}

good_tail="image=$ID_A\nsink_image=$ID_S\nref=$REF\n"
garble "missing started" "app=birthdays\nphase=up\n$good_tail" birthdays
garble "missing app" "phase=up\nstarted=$NOW\n$good_tail"
garble "missing ref" "app=birthdays\nphase=up\nstarted=$NOW\nimage=$ID_A\nsink_image=$ID_S\n" birthdays
garble "unknown phase" "app=birthdays\nphase=weird\nstarted=$NOW\n$good_tail" birthdays
garble "leading-zero started" "app=birthdays\nphase=up\nstarted=0000000009\n$good_tail" birthdays
garble "recorded app over 26 chars" "app=abcdefghijklmnopqrstuvwxyz0\nphase=up\nstarted=$NOW\n$good_tail" abcdefghijklmnopqrstuvwxyz0 ph
garble "a junk line beside valid keys" "app=birthdays\nphase=up\nstarted=$NOW\nthis is not a key\n$good_tail" birthdays
garble "an unknown key beside valid keys" "app=birthdays\nphase=up\nstarted=$NOW\nfoo=1\n$good_tail" birthdays
garble "non-numeric started" "app=birthdays\nphase=up\nstarted=soon\n$good_tail"
garble "short image id" "app=birthdays\nphase=up\nstarted=$NOW\nimage=sha256:abc\nsink_image=$ID_S\nref=$REF\n"
garble "bad sink image id" "app=birthdays\nphase=up\nstarted=$NOW\nimage=$ID_A\nsink_image=latest\nref=$REF\n"
garble "bad ref" "app=birthdays\nphase=up\nstarted=$NOW\nimage=$ID_A\nsink_image=$ID_S\nref=main\n"
garble "app already -test" "app=evil-test\nphase=up\nstarted=$NOW\n$good_tail" evil-test ph
garble "app with path characters" "app=../evil\nphase=up\nstarted=$NOW\n$good_tail" "..?evil" ph
garble "duplicate key" "app=birthdays\napp=other\nphase=up\nstarted=$NOW\n$good_tail"
garble "empty file" ""
garble "binary junk" "\\001\\002\\003garbage"
reset_world
mkdir -p "$ST"
printf 'x' >"$T_TMP/elsewhere"
ln -s "$T_TMP/elsewhere" "$ST/state"
garble_check "symlinked state"
reset_world
mkdir -p "$ST/state"
t_reset_calls
run_cmd ti_run status
expect_rc "a directory in place of the state is garbled" 1

# ---- reap ----
reset_world
put_state birthdays up $((NOW - 7199)) "$ID_A" "$ID_S" "$REF"
run_cmd ti_run reap
expect_rc "reap before the TTL is 0" 0
[ -e "$ST/state" ] && _pass || _fail "reap removed a young instance"
no_docker_mutation && _pass || _fail "reap touched docker for a young instance"
reset_world
put_state birthdays up $((NOW - 7200)) "$ID_A" "$ID_S" "$REF"
run_cmd ti_run reap
expect_rc "reap at the TTL is 0" 0
[ ! -e "$ST/state" ] && _pass || _fail "reap left an expired instance"
expect_calls_has "reap runs the full down" "rm-db birthdays-test --confirm birthdays-test --stop"
reset_world
put_state birthdays starting $((NOW - 9000)) "$ID_A" "$ID_S" "$REF"
run_cmd ti_run reap
expect_rc "reap of an expired starting instance is 0" 0
[ ! -e "$ST/state" ] && _pass || _fail "reap left an expired starting instance"
# a verb holding the lock: reap skips, status says so, nothing changes
reset_world
put_state birthdays up $((NOW - 9000)) "$ID_A" "$ID_S" "$REF"
flock "$LOCK" -c "touch '$T_TMP/lock-held'; sleep 4" &
holder=$!
for _ in $(seq 1 50); do [ -e "$T_TMP/lock-held" ] && break; sleep 0.1; done
run_cmd ti_run reap
expect_rc "reap with a verb running is 0" 0
expect_out_has "reap says it skipped" "reap: skipped"
[ -e "$ST/state" ] && _pass || _fail "reap tore down while a verb held the lock"
no_docker_mutation && _pass || _fail "reap touched docker while a verb held the lock"
run_cmd ti_run status
expect_rc "status while the lock is held is 0" 0
expect_out_has "status says a verb holds the lock" "a verb holds the lock"
kill "$holder" 2>/dev/null
wait "$holder" 2>/dev/null
rm -f "$T_TMP/lock-held"
reset_world
put_state birthdays up $((NOW - 100)) "$ID_A" "$ID_S" "$REF"
run_cmd ti_run status
expect_out_has "status shows the age" "age: 100s"
expect_out_has "status shows the remaining TTL" "ttl remaining: 7100s"
expect_out_lacks "status takes no lock when none is held" "a verb holds the lock"

up_birthdays() { run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"; }
# expect_call_line <label> <regex>: a whole line of the call log matches
expect_call_line() { if grep -qE -- "^$2\$" "$CALL_LOG"; then _pass; else _fail "$1" "call log has no line matching: $2"; fi; }

# ---- up: the contract names, and no real notifs value is ever reused ----
reset_world
mkdir -p "$SEC/birthdays"
printf 'dak_REALKEYREALKEYREALKEY1234567890realkey' >"$SEC/birthdays/notifs-key"
printf 'real-client-id-0000' >"$SEC/birthdays/notifs-access-client-id"
printf 'real-client-secret-1111' >"$SEC/birthdays/notifs-access-client-secret"
printf 'real-base-url-2222' >"$SEC/birthdays/notifs-base-url"
up_birthdays
expect_rc "up with real notifs files present succeeds" 0
expect_calls_has "app container name" "--name app-birthdays-test"
expect_calls_has "app network alias" "--network-alias birthdays-test"
expect_calls_has "DB_NAME" "DB_NAME=birthdays_test"
expect_calls_has "DB_USER" "DB_USER=birthdays_test"
expect_calls_has "REDIS_USER" "REDIS_USER=birthdays-test"
expect_calls_has "REDIS_KEY_PREFIX" "REDIS_KEY_PREFIX=birthdays-test:"
if grep -qE 'ACCESS_AUD=[0-9a-f]{64}( |$)' "$CALL_LOG"; then _pass; else _fail "ACCESS_AUD is not a 64-hex value"; fi
expect_calls_has "sink memory" "--memory 32m"
expect_calls_has "sink drops every capability" "--cap-drop ALL"
expect_calls_has "sink records mount" "-v $ST/sink:/records"
expect_calls_has "app secrets mount" "-v $SEC/birthdays-test:/run/platform/secrets:ro"
expect_calls_has "app job-secrets mount" "-v $JSEC/birthdays-test:/run/platform/job-secrets:ro"
for f in notifs-key notifs-access-client-id notifs-access-client-secret notifs-base-url; do
  real="$(cat "$SEC/birthdays/$f")"
  if grep -rqF -- "$real" "$SEC/birthdays-test"; then _fail "instance files contain the real $f value"; else _pass; fi
  expect_eq "the real $f file is untouched" "$(cat "$SEC/birthdays/$f")" "$real"
done

# ---- up: volumes ----
reset_world
printf 'volumes:\n  - name: data\n    path: /data\n' >>"$YAML"
up_birthdays
expect_rc "up with a volume succeeds" 0
reg="$(cat "$REG/birthdays-test/app.yaml" 2>/dev/null)"
expect_out_has_text "$reg" "volumes:" "the derived registry keeps volumes"
expect_out_has_text "$reg" "name: data" "the derived registry keeps the volume name"
expect_out_has_text "$reg" "path: /data" "the derived registry keeps the volume path"
expect_out_has_text "$reg" "health_path: /healthz" "the derived registry keeps health_path"
expect_calls_has "the volume is created with its labels" "docker volume create --label platform.app=birthdays-test --label platform.volume=data app_birthdays-test_data"
expect_calls_has "the app mounts the volume" "-v app_birthdays-test_data:/data"
l_vol="$(call_line 'docker volume create')"
l_app="$(call_line 'docker run -d --name app-birthdays-test')"
if [ -n "$l_vol" ] && [ -n "$l_app" ] && [ "$l_vol" -lt "$l_app" ]; then _pass; else _fail "the volume is created before the app runs" "vol=$l_vol app=$l_app"; fi
t_reset_calls
run_cmd ti_run down
expect_rc "down of an instance with a volume succeeds" 0
expect_calls_lacks "down leaves the volumes to rm-db" "docker volume rm"

# ---- up: the app-health failures ----
reset_world
touch "$DK/notrunning-app-birthdays-test"
up_birthdays
expect_rc "an app container that is not running fails up" 1
expect_out_has "the app-health phase is named (not running)" "phase 'app-health' failed"
expect_out_has "the container log tail is logged" "fake container log line"
expect_eq "state stays starting (not running)" "$(state_get phase)" "starting"
run_cmd ti_run status
expect_out_has "status reports the failed up as starting" "phase: starting"
sed -i 's/^name: birthdays/name: other/' "$YAML"
run_cmd ti_run up other --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "another app's up is refused after a failed up" 1
expect_out_has "the failed instance still counts for capacity" "birthdays-test is live"
reset_world
sed -i 's#^health_path: /healthz#health_path: /ready#' "$YAML"
printf '500' >"$DK/curl-code-ready"
up_birthdays
expect_rc "an app that answers 500 fails up" 1
expect_out_has "the app-health phase is named (500)" "phase 'app-health' failed"
expect_calls_has "the sink was probed healthy before the app" "/healthz"
expect_eq "state stays starting (500)" "$(state_get phase)" "starting"
reset_world
sed -i '/^health_path:/d' "$YAML"
up_birthdays
expect_rc "an app with no health_path that stays running comes up" 0
expect_eq "no health_path ends up" "$(state_get phase)" "up"
reset_world
sed -i '/^health_path:/d' "$YAML"
touch "$DK/notrunning-app-birthdays-test"
up_birthdays
expect_rc "an app with no health_path that exits fails up" 1
expect_out_has "the app-health phase is named (no health_path)" "phase 'app-health' failed"
expect_eq "state stays starting (no health_path)" "$(state_get phase)" "starting"
reset_world
sed -i 's#^health_path: /healthz#health_path: healthz#' "$YAML"
up_birthdays
expect_rc "a health_path without a leading slash is refused" 1
expect_out_has "the health_path is named" "health_path"
no_docker_mutation && _pass || _fail "a refused health_path changed docker"

# ---- up: the failures of teardown and Redis ----
reset_world
put_state birthdays up $((NOW - 100)) "$ID_A" "$ID_S" "$REF"
touch "$DK/rmdb-fail"
run_cmd ti_run down
expect_rc "an rm-db failure fails down" 1
expect_out_has "the rm-db phase is named" "phase 'rm-db' failed"
[ -e "$ST/state" ] && _pass || _fail "down removed the state although rm-db failed"
expect_calls_lacks "no image is removed after an rm-db failure" "docker rmi"
reset_world
touch "$DK/redis-fail"
up_birthdays
expect_rc "a Redis purge failure fails up" 1
expect_out_has "the redis-purge phase is named" "phase 'redis-purge' failed"
expect_eq "state stays starting after a purge failure" "$(state_get phase)" "starting"
expect_calls_lacks "no sink runs after a purge failure" "--name platform-test-sink"

# ---- up: every image problem in one refusal ----
reset_world
printf 'linux/amd64\n' >"$DK/ov-plat-aaaaaaaa"
printf '0\n' >"$DK/ov-user-aaaaaaaa"
printf 'traefik.enable\n' >"$DK/ov-labels-aaaaaaaa"
printf '9090/tcp\n' >"$DK/ov-ports-aaaaaaaa"
up_birthdays
expect_rc "an image with four violations is refused" 1
expect_out_has "the platform is named" "the app image platform is"
expect_out_has "the root user is named" "the app image USER is root"
expect_out_has "the reserved label is named" "the app image carries a reserved label"
expect_out_has "the wrong single port is named" "the app image must expose exactly 8080/tcp"
expect_out_lacks "the sink image is not blamed" "the sink image"
no_docker_mutation && _pass || _fail "an image refusal changed docker"
[ ! -e "$ST/state" ] && _pass || _fail "an image refusal wrote state"
reset_world
printf '0\n' >"$DK/ov-user-bbbbbbbb"
up_birthdays
expect_rc "a sink-only violation is refused" 1
expect_out_has "the sink image USER is named" "the sink image USER is root"
expect_out_lacks "the app image is not blamed" "the app image"
reset_world
printf '1000:0\n' >"$DK/ov-user-aaaaaaaa"
up_birthdays
expect_rc "a USER with gid 0 is refused" 1
expect_out_has "gid 0 is named" "gid 0"
reset_world
printf '1000:root\n' >"$DK/ov-user-aaaaaaaa"
up_birthdays
expect_rc "a USER with a named group is refused" 1
expect_out_has "the non-numeric gid is named" "non-numeric gid"
reset_world
printf 'PLATFORM_TEST_INSTANCE\n' >"$DK/ov-env-aaaaaaaa"
up_birthdays
expect_rc "a bare PLATFORM_TEST_INSTANCE env entry is refused" 1
expect_out_has "the marker is named" "sets PLATFORM_TEST_INSTANCE"
reset_world
rm -f "$ACCESS"
printf '0\n' >"$DK/ov-user-aaaaaaaa"
printf '0\n' >"$DK/ov-user-bbbbbbbb"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref nothex
expect_rc "image problems beside other problems are refused" 1
expect_out_has "the other problem is listed" "make host-access-env"
expect_out_has "the bad ref is listed" "--ref"
expect_out_has "the app image problem is listed with them" "the app image USER is root"
expect_out_has "the sink image problem is listed with them" "the sink image USER is root"

# ---- up: a -dirty ref, and the log contract ----
reset_world
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "${REF}-dirty"
expect_rc "a -dirty ref is accepted" 0
expect_eq "the -dirty ref is recorded" "$(state_get ref)" "${REF}-dirty"
expect_out_has "the log names the decided state" "state decided: absent"
expect_out_has "the log has a phase start" "phase=new-db start"
expect_out_has "the log has a phase end with rc and duration" "phase=new-db end rc=0 dur="
reset_world
touch "$DK/hang"
XTRA=(TI_EXEC_TIMEOUT=1)
up_birthdays
expect_rc "a hung docker call is refused after the timeout" 1
expect_out_has "the timeout is logged with rc 124" "rc=124"
expect_out_has "the timed-out phase is named" "phase=network"
[ ! -e "$ST/state" ] && _pass || _fail "a hung pre-check wrote state"

# ---- a started= in the future is expired ----
reset_world
put_state birthdays up $((NOW + 100000)) "$ID_A" "$ID_S" "$REF"
run_cmd ti_run status
expect_rc "status of a future started= is 0" 0
expect_out_has "a future started= shows no remaining time" "ttl remaining: 0s"
run_cmd ti_run reap
expect_rc "reap of a future started= is 0" 0
[ ! -e "$ST/state" ] && _pass || _fail "reap kept a future-dated instance"
expect_calls_has "reap tore the future-dated instance down" "rm-db birthdays-test --confirm birthdays-test --stop"

# ---- write_state is a temp file plus an atomic rename ----
ws="$(sed -n '/^write_state()/,/^}/p' "$SCRIPT")"
expect_out_has_text "$ws" 'mv -f -- "$tmp" "$STATE"' "write_state renames a temp file into place"
if grep -qE '>>?[[:space:]]*"\$STATE"' "$SCRIPT"; then _fail "the script redirects directly into \$STATE"; else _pass; fi

# ---- ownership: the chown and runuser calls are the contract ----
BIN2="$T_TMP/bin2"
mkdir -p "$BIN2"
cat >"$BIN2/chown" <<'EOF'
#!/usr/bin/env bash
printf 'chown %s\n' "$*" >>"$CALL_LOG"
exit 0
EOF
cat >"$BIN2/runuser" <<'EOF'
#!/usr/bin/env bash
printf 'runuser %s\n' "$*" >>"$CALL_LOG"
exec "${@:4}"
EOF
chmod +x "$BIN2/chown" "$BIN2/runuser"
reset_world
XTRA=("PATH=$BIN2:$PATH" "TI_AS_DEPLOY=runuser -u deploy --")
up_birthdays
expect_rc "up with logging chown and runuser stubs succeeds" 0
expect_call_line "the registry dir is chowned to deploy" "chown -h $ME_USER -- $REG/birthdays-test"
expect_call_line "the registry entry is chowned to deploy" "chown -h $ME_USER -- .*/[.]app[.]yaml[.][A-Za-z0-9]{6}"
for f in notifs-key notifs-access-client-id notifs-access-client-secret notifs-base-url; do
  expect_call_line "$f is chowned to deploy" "chown -h $ME_USER:[0-9]+ -- .*/[.]tmp[.]${f}[.][A-Za-z0-9]{6}"
done
t_reset_calls
run_cmd ti_run down
expect_rc "down with the runuser stub succeeds" 0
expect_call_line "the registry dir is removed as deploy" "runuser -u deploy -- rm -rf -- $REG/birthdays-test"

# ---- the registry dir is never followed through a symlink ----
reset_world
mkdir -p "$T_TMP/elsewhere-dir"
ln -s "$T_TMP/elsewhere-dir" "$REG/birthdays-test"
up_birthdays
expect_rc "a symlink at the registry entry fails up" 1
expect_out_has "the registry phase is named" "phase 'registry' failed"
[ -z "$(ls -A "$T_TMP/elsewhere-dir")" ] && _pass || _fail "a write went through the registry symlink"
reset_world
: >"$REG/birthdays-test"
up_birthdays
expect_rc "a file at the registry entry fails up" 1
expect_out_has "the non-directory is named" "not a directory"

# ---- the lock ----
hold_lock() { # <seconds>
  rm -f "$T_TMP/lock-held"
  flock "$LOCK" -c "touch '$T_TMP/lock-held'; sleep $1" &
  holder=$!
  for _ in $(seq 1 50); do [ -e "$T_TMP/lock-held" ] && break; sleep 0.1; done
}
reset_world
put_state birthdays up $((NOW - 100)) "$ID_A" "$ID_S" "$REF"
hold_lock 4
XTRA=(TI_LOCK_WAIT=1)
run_cmd ti_run down
expect_rc "down blocked by a lock holder fails" 1
expect_out_has "down names the lock phase" "phase 'lock' failed"
[ -e "$ST/state" ] && _pass || _fail "a blocked down changed the state"
no_docker_mutation && ! grep -q '^rm-db' "$CALL_LOG" && _pass || _fail "a blocked down changed something"
run_cmd ti_run up birthdays --image "$ID_A" --sink-image "$ID_S" --ref "$REF"
expect_rc "up blocked by a lock holder fails" 1
expect_out_has "up names the lock phase" "phase 'lock' failed"
wait "$holder" 2>/dev/null
reset_world
put_state birthdays up $((NOW - 9000)) "$ID_A" "$ID_S" "$REF"
hold_lock 2
XTRA=(TI_REAP_LOCK_WAIT=10)
run_cmd ti_run reap
expect_rc "reap that waits for the lock succeeds" 0
[ ! -e "$ST/state" ] && _pass || _fail "reap did not run after waiting for the lock"
expect_calls_has "reap tore down after the wait" "rm-db birthdays-test --confirm birthdays-test --stop"
wait "$holder" 2>/dev/null
reset_world
put_state birthdays up $((NOW - 100)) "$ID_A" "$ID_S" "$REF"
ln -s "$T_TMP/elsewhere-dir" "$LOCK"
run_cmd ti_run down
expect_rc "a symlinked lock path is refused" 1
expect_out_has "the symlinked lock path is named" "is a symlink"
no_docker_mutation && _pass || _fail "a refused lock path changed docker"
rm -f "$LOCK"
: >"$LOCK"
XTRA=("TI_ENV_UID=$((ME_UID + 1))")
run_cmd ti_run down
expect_rc "a lock file owned by someone else is refused" 1
expect_out_has "the foreign owner is named" "is not owned by uid"
[ -e "$ST/state" ] && _pass || _fail "a refused lock path changed the state"

# ---- job-run ----
live_instance() {
  reset_world
  up_birthdays >/dev/null
  printf 'pw-job-run-secret' >"$SEC/birthdays-test/redis-password"
  rm -f "$DK/pushed" "$DK/auth-seen" "$DK/llen"
  t_reset_calls
}
no_redis_call() { ! grep -qE '^docker exec' "$CALL_LOG"; }
pushed_count() { if [ -f "$DK/pushed" ]; then wc -l <"$DK/pushed" | tr -d ' '; else echo 0; fi; }
now_z="$(date -u -d "@$NOW" +%Y-%m-%dT%H:%M:%SZ)"

live_instance
run_cmd ti_run job-run birthdays reminder-scan --at 2026-12-15T07:00:00-08:00
expect_rc "job-run with --at succeeds" 0
expect_out_has "job-run prints the queued id" "queued: "
expect_eq "exactly one envelope was pushed" "$(pushed_count)" "1"
pushed="$(cat "$DK/pushed" 2>/dev/null)"
if [[ "$pushed" =~ ^\{\"v\":1,\"id\":\"[0-9A-HJKMNP-TV-Z]{26}\",\"job\":\"reminder-scan\",\"payload\":null,\"enqueued_at\":\"$now_z\",\"now\":\"2026-12-15T15:00:00Z\"\}$ ]]; then _pass; else _fail "the envelope has exactly the contract fields, now in UTC Z" "$pushed"; fi
expect_calls_has "job-run authenticates as the instance's Redis user" "redis-cli --user birthdays-test --no-auth-warning LPUSH birthdays-test:jobs:queue"
expect_calls_has "job-run reads the length of the instance's own queue" "LLEN birthdays-test:jobs:queue"
expect_calls_has "the password is forwarded by name" "docker exec -i -e REDISCLI_AUTH platform-data-redis"
expect_calls_has "the password reached redis-cli's environment" "redis-auth set"
expect_calls_lacks "the password never appears in an argv" "pw-job-run-secret"
expect_eq "REDISCLI_AUTH carries the instance's redis password" "$(sed 's/^redis-auth-value //' "$DK/auth-seen" 2>/dev/null | head -n 1)" "pw-job-run-secret"
expect_eq "the pushed id is the printed id" "$(sed -n 's/.*"id":"\([^"]*\)".*/\1/p' <<<"$pushed")" "$(sed -n 's/^queued: //p' <<<"$out")"
expect_eq "no key outside birthdays-test: was touched" "$(grep -E '^docker exec' "$CALL_LOG" | grep -vc 'birthdays-test:jobs:queue')" "0"

live_instance
run_cmd ti_run job-run birthdays send-reminder
expect_rc "job-run without --at succeeds" 0
pushed="$(cat "$DK/pushed" 2>/dev/null)"
if [[ "$pushed" =~ ^\{\"v\":1,\"id\":\"[0-9A-HJKMNP-TV-Z]{26}\",\"job\":\"send-reminder\",\"payload\":null,\"enqueued_at\":\"$now_z\"\}$ ]]; then _pass; else _fail "without --at the envelope has no now field" "$pushed"; fi
run_cmd ti_run job-run birthdays reminder-scan --at 2026-12-15T07:00Z
expect_rc "--at without seconds is accepted" 0
expect_out_has_text "$(tail -n 1 "$DK/pushed")" '"now":"2026-12-15T07:00:00Z"' "--at without seconds is normalised"

live_instance
printf '1000\n' >"$DK/llen"
run_cmd ti_run job-run birthdays reminder-scan
expect_rc "job-run at LLEN 1000 is refused" 1
expect_out_has "the full queue is named" "already holds 1000 jobs"
expect_eq "a full queue gets no LPUSH" "$(pushed_count)" "0"
printf '999\n' >"$DK/llen"
run_cmd ti_run job-run birthdays reminder-scan
expect_rc "job-run at LLEN 999 is accepted" 0

live_instance
put_state birthdays starting $((NOW - 10)) "$ID_A" "$ID_S" "$REF"
run_cmd ti_run job-run birthdays reminder-scan
expect_rc "job-run on a starting instance is refused" 1
expect_out_has "a starting instance is not live" "refused: no live test instance for birthdays"
no_redis_call && _pass || _fail "a starting instance got a redis call"

live_instance
put_state birthdays up $((NOW - 10)) "$ID_A" "$ID_S" "not-a-ref"
run_cmd ti_run job-run birthdays reminder-scan
expect_rc "job-run over a garbled state is refused" 1
expect_out_has "garbled state names the recovery" "run: down --app birthdays"
no_redis_call && _pass || _fail "a garbled state got a redis call"
printf 'app=birthdays\nphase=up\n' >"$ST/state"
run_cmd ti_run job-run birthdays reminder-scan
expect_rc "job-run over a state with missing keys is refused" 1
expect_out_has "missing keys name the recovery" "run: down --app birthdays"
no_redis_call && _pass || _fail "a state with missing keys got a redis call"

live_instance
rm -f "$ST/state"
run_cmd ti_run job-run birthdays reminder-scan
expect_rc "job-run with no instance is refused" 1
expect_out_has "no instance is named" "refused: no live test instance for birthdays"
no_redis_call && _pass || _fail "no instance still got a redis call"
live_instance
t_reset_calls
run_cmd ti_run job-run foo reminder-scan
expect_rc "job-run for another app is refused" 1
expect_out_has "another app is not live" "refused: no live test instance for foo"
no_redis_call && _pass || _fail "another app's job-run got a redis call"
t_reset_calls
run_cmd ti_run job-run birthdays no-such-job
expect_rc "an undeclared job is refused" 1
expect_out_has "the undeclared job is named" "is not declared by birthdays-test"
no_redis_call && _pass || _fail "an undeclared job got a redis call"
for bad_at in tomorrow 2026-12-15T07:00:00 2026-13-45T07:00Z; do
  t_reset_calls
  run_cmd ti_run job-run birthdays reminder-scan --at "$bad_at"
  expect_rc "a malformed --at '$bad_at' is refused" 1
  no_redis_call && _pass || _fail "a malformed --at '$bad_at' got a redis call"
done
for bad_app in birthdays-test 'birthdays-test:x'; do
  t_reset_calls
  run_cmd ti_run job-run "$bad_app" reminder-scan
  expect_rc "app name '$bad_app' is refused" 1
  no_redis_call && _pass || _fail "app name '$bad_app' got a redis call"
done
t_reset_calls
run_cmd ti_run job-run birthdays 'x;y'
expect_rc "a bad job name is refused" 1
run_cmd ti_run job-run birthdays
expect_rc "job-run without a job is a usage error" 2
run_cmd ti_run job-run birthdays reminder-scan --bogus
expect_rc "an unknown job-run flag is a usage error" 2
no_redis_call && _pass || _fail "a refused job-run made a redis call"
touch "$DK/notrunning-app-birthdays-test"
run_cmd ti_run job-run birthdays reminder-scan
expect_rc "job-run with a stopped app container is refused" 1
expect_out_has "a stopped container is not live" "refused: no live test instance for birthdays"
no_redis_call && _pass || _fail "a stopped container got a redis call"

# ---- env overrides are dropped without TI_TESTING ----
reset_world
out="$(env -u TI_TESTING TI_STATE_DIR=/nonexistent-ti-dir bash "$SCRIPT" status 2>&1)"
rc=$?
expect_out_has "an ignored override is named" "ignoring test overrides without TI_TESTING=1: TI_STATE_DIR"
expect_out_lacks "an ignored override's value is never printed" "nonexistent-ti-dir"

# ---- the Redis admin snippet is the same in all three scripts ----
snip() { grep -m1 "^readonly REDIS_ADMIN_SNIPPET=" "$1"; }
expect_eq "the Redis snippet equals new-db.sh's" "$(snip "$SCRIPT")" "$(snip "$here/../data/new-db.sh")"
expect_eq "the Redis snippet equals rm-db.sh's" "$(snip "$SCRIPT")" "$(snip "$here/../data/rm-db.sh")"
scan() { grep -m1 "^readonly SCAN_SCRIPT=" "$1"; }
expect_eq "the SCAN script equals rm-db.sh's" "$(scan "$SCRIPT")" "$(scan "$here/../data/rm-db.sh")"

# ---- every tracked app.yaml derives to an entry the real validator accepts (under the base name) ----
for y in "$here"/../../apps/*/app.yaml; do
  [ -f "$y" ] || continue
  a="$(basename "$(dirname "$y")")"
  vd="$T_TMP/derive-check/$a"
  mkdir -p "$vd"
  (
    export TI_TESTING=1 TI_SOURCE_ONLY=1
    . "$SCRIPT"
    derive_yaml "$a" <"$y" >"$vd/app.yaml"
    derive_yaml "$a-test" <"$y" >"$vd/test.yaml"
  )
  run_cmd "$VALIDATOR" "$vd/app.yaml"
  expect_rc "the derived entry of $a validates" 0
  if grep -qE '^(hostname|access|notifs|notifs_id|display_name|previous_names):' "$vd/test.yaml" || grep -qE '(schedule|catch_up):' "$vd/test.yaml"; then
    _fail "the derived entry of $a keeps a dropped key"
  else _pass; fi
  expect_eq "the derived entry of $a carries the -test name" "$(sed -n 's/^name: //p' "$vd/test.yaml")" "$a-test"
done

t_finish
