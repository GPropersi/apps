#!/usr/bin/env bash
# test-class: docker
# Pre-merge run of the parts of platform/host/test-instance.sh that only a real daemon can prove, with real containers:
#   - the Redis purge (SCAN + DEL of <app>-test:* through the admin snippet) against a REAL Redis (the pinned image from
#     platform/data/compose.yaml) with an ACL file and an admin password file, across more than one SCAN page, with
#     positive controls (the keys existed first) and a prefix that must NOT match (<app>-test2:, <app>:, other-test:);
#   - the fake notifs files: written 0440 in a setgid-style directory, readable by a container user that holds the directory's
#     group through --group-add (the way the app container reads them) and NOT readable without it (the paired control);
#   - the two secrets of a second run differ from the first (random per up).
# The sink container, the app container and the root-only chown targets (deploy owner, group 64323) need the real host and
# are covered by the mocked test_test_instance.sh plus the plan's live Step 12 run; this file says so rather than faking them.
# DEFERRED to the plan's Step 12 live run (not covered here, deliberately): the real new-db.sh / rm-db.sh round trip (rm-db
# leaving no secrets dir and no job-secrets dir), the Redis ACL proof (the instance's own user can LPUSH onto
# <app>-test:jobs:queue and is refused outside <app>-test:), and the sink record written by the sink uid into the records
# directory. The group-inheritance check below runs as the same gid as the directory, so it proves the 0440 mode and the
# --group-add read path, not the chown to the deploy user.
#
# Needs docker; on a host without a usable daemon it skips with a loud notice and exits 0. Run it once un-skipped before merge,
# with REQUIRE_DOCKER=1 so a missing docker or daemon is a failure instead of a skip:
#   REQUIRE_DOCKER=1 bash platform/host/test_test_instance_live.sh > /tmp/claude/ti-live.txt 2>&1
# Opt out with TILIVE_SKIP=1 (ordinary `make test` runs): it skips with a notice, and is still a failure under REQUIRE_DOCKER=1.
# An image that is not cached and cannot be pulled (offline, rate-limited) is a skip as well.
#
# Isolation: every container carries the unique prefix tilive-<pid>-<random>; nothing touches the real platform containers,
# network or volumes. Everything is removed on every exit path.
# shellcheck disable=SC1090,SC1091,SC2015,SC2030,SC2031,SC2034
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
# shellcheck source=../lib/yaml-subset.sh
. "$here/../lib/yaml-subset.sh"

skip() {
  if [ "${REQUIRE_DOCKER:-0}" = 1 ]; then
    echo "FAIL: $(basename "$0"): $1 (REQUIRE_DOCKER=1 turns a skip into a failure)"
    exit 1
  fi
  echo "################################################################"
  echo "## $(basename "$0") SKIPPED: $1"
  echo "## The real-docker test-instance check did NOT run. Run it on a docker host before merge (REQUIRE_DOCKER=1)."
  echo "################################################################"
  exit 0
}

[ "${TILIVE_SKIP:-0}" != 1 ] || skip "TILIVE_SKIP=1"
command -v docker >/dev/null 2>&1 || skip "docker is not installed"
docker info >/dev/null 2>&1 || skip "the docker daemon is not reachable by this user"

t_init

SCRIPT="$here/test-instance.sh"
rid="tilive-$$-$RANDOM"
RDC="$rid-redis"
ME_UID="$(id -u)"
ME_GID="$(id -g)"
ME_USER="$(id -un)"

cleanup() {
  docker rm -fv "$RDC" >/dev/null 2>&1
  t_cleanup
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

t_stub logger 0

flat="$T_TMP/compose-flat"
if ! ys_flatten <"$here/../data/compose.yaml" >"$flat"; then
  echo "FAIL: compose.yaml is outside the YAML subset the tests understand"
  exit 1
fi
rdimg="$(ys_get "$flat" services/redis/image)"
if ! docker image inspect "$rdimg" >/dev/null 2>&1; then
  timeout 300 docker pull -q "$rdimg" >/dev/null 2>"$T_TMP/pull-err" || { cat "$T_TMP/pull-err"; skip "cannot pull $rdimg (offline or rate-limited)"; }
fi

# ---- a real Redis with an admin user and the admin password file at the path the script reads ----

rand() { LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c "$1"; }
admin_pw="$(rand 24)"
acl_dir="$T_TMP/acl"
mkdir -p "$acl_dir"
chmod 755 "$acl_dir"
printf 'user default off\nuser admin on >%s ~* &* +@all\n' "$admin_pw" >"$acl_dir/users.acl"
printf '%s\n' "$admin_pw" >"$acl_dir/admin.password"
chmod 644 "$acl_dir/users.acl" "$acl_dir/admin.password"
if ! docker run -d --name "$RDC" --memory 128m --cap-drop ALL --security-opt no-new-privileges:true \
  -v "$acl_dir/users.acl:/acl/users.acl:ro" -v "$acl_dir/admin.password:/etc/platform/redis-admin.password:ro" \
  "$rdimg" redis-server --save "" --appendonly no --aclfile /acl/users.acl >"$T_TMP/run-out" 2>&1; then
  cat "$T_TMP/run-out"
  echo "FAIL: cannot start the throwaway Redis"
  exit 1
fi

# The admin snippet is the one the script runs (read from the real script, never retyped).
snippet="$(sed -n "s/^readonly REDIS_ADMIN_SNIPPET='\(.*\)'\$/\1/p" "$SCRIPT")"
[ -n "$snippet" ] || { echo "FAIL: cannot read REDIS_ADMIN_SNIPPET from test-instance.sh"; exit 1; }
rdadmin() { docker exec -i "$RDC" sh -c "$snippet" sh /etc/platform/redis-admin.password "$@" 2>&1 </dev/null; }

ready=""
for _ in $(seq 1 50); do
  if [ "$(rdadmin PING)" = "PONG" ]; then ready=1; break; fi
  sleep 0.3
done
[ -n "$ready" ] || { docker logs "$RDC" 2>&1 | tail -n 15; echo "FAIL: the throwaway Redis never answered PING"; exit 1; }

# ---- the Redis purge ----

# purge <instance>: runs the script's own purge_redis_keys in a subshell (the script traps EXIT, so it never runs in this shell).
purge() {
  (
    export TI_TESTING=1 TI_SOURCE_ONLY=1 TI_REDIS_CONTAINER="$RDC"
    . "$SCRIPT"
    ERRF="$(mktemp)"
    INST="$1"
    purge_redis_keys
  ) 2>&1
}

seed_eval="for i=1,2500 do redis.call('SET','birthdays-test:k'..i,'1') end return 1"
rdadmin EVAL "$seed_eval" 0 >/dev/null
rdadmin SET "birthdays-test2:x" 1 >/dev/null
rdadmin SET "birthdays:keep" 1 >/dev/null
rdadmin SET "other-test:x" 1 >/dev/null
expect_eq "control: the test prefix has 2500 keys before the purge" "$(rdadmin EVAL "return #redis.call('KEYS','birthdays-test:*')" 0)" "2500"
expect_eq "control: 2503 keys exist before the purge" "$(rdadmin DBSIZE)" "2503"

out="$(purge birthdays-test)"
rc=$?
expect_eq "purge exits 0" "$rc" "0"
expect_out_has "purge logs how many keys it removed" "removed 2500 stale key(s) matching birthdays-test:*"
expect_eq "no key of the test prefix is left" "$(rdadmin EVAL "return #redis.call('KEYS','birthdays-test:*')" 0)" "0"
expect_eq "only the three other keys remain" "$(rdadmin DBSIZE)" "3"
expect_eq "a near-miss prefix survives" "$(rdadmin EXISTS birthdays-test2:x)" "1"
expect_eq "the base app's key survives" "$(rdadmin EXISTS birthdays:keep)" "1"
expect_eq "another test prefix survives" "$(rdadmin EXISTS other-test:x)" "1"
out="$(purge birthdays-test)"
expect_out_has "a second purge removes nothing" "removed 0 stale key(s)"
expect_eq "a second purge leaves the three keys" "$(rdadmin DBSIZE)" "3"

# ---- the fake notifs files and their group-readable mode ----

secrets="$T_TMP/secrets"
sdir="$secrets/birthdays-test"
mkdir -p "$sdir"
chmod 2750 "$sdir"

write_files() {
  (
    export TI_TESTING=1 TI_SOURCE_ONLY=1 "TI_SECRETS_ROOT=$secrets" "TI_DEPLOY_USER=$ME_USER"
    . "$SCRIPT"
    ERRF="$(mktemp)"
    TMPD="$(mktemp -d)"
    INST="birthdays-test"
    write_notifs_files
    rm -rf "$TMPD"
  ) 2>&1
}

out="$(write_files)"
rc=$?
expect_eq "write_notifs_files exits 0" "$rc" "0"
for f in notifs-key notifs-access-client-id notifs-access-client-secret notifs-base-url; do
  expect_eq "$f mode" "$(stat -c %a "$sdir/$f" 2>/dev/null)" "440"
  expect_eq "$f group is the directory's group" "$(stat -c %g "$sdir/$f" 2>/dev/null)" "$ME_GID"
done
first_key="$(cat "$sdir/notifs-key" 2>/dev/null)"
expect_eq "the base URL is the recording sink" "$(cat "$sdir/notifs-base-url" 2>/dev/null)" "http://platform-test-sink:8080"
if [[ "$first_key" =~ ^dak_[A-Za-z0-9]{43}$ ]]; then _pass; else _fail "the fake key is not dak_ shaped"; fi

read_as() { # <group-add args...>: cat the key as the app's uid inside a container
  docker run --rm --user 65532:65532 --cap-drop ALL --security-opt no-new-privileges:true --read-only "$@" \
    -v "$sdir:/run/platform/secrets:ro" "$rdimg" cat /run/platform/secrets/notifs-key 2>&1
}
got="$(read_as --group-add "$ME_GID")"
expect_eq "a container holding the directory's group reads the key" "$got" "$first_key"
got_no="$(read_as)"
case "$got_no" in *"Permission denied"*) _pass ;; *) _fail "control: a container WITHOUT the group read the key" "got: ${got_no:0:80}" ;; esac

out="$(write_files)"
expect_eq "a second up writes a different key" "$([ "$(cat "$sdir/notifs-key")" != "$first_key" ] && echo different)" "different"

# ---- the fake Access issuer: init, place, serve over TLS ----
# Builds platform/testinstance/fakeaccess, runs the script's own setup_access (init in a one-shot hardened container, then the
# placement) and the sink-like sidecar, and proves the JWKS is served over TLS to a client that trusts only ca.pem. The files
# are owned by the invoking user here (the real host chowns the sidecar dir to 65532), so the sidecar run below makes them
# world-readable first; that is the one difference from the host.
acc_img="tilive-$rid-access"
acc_net="$rid-net"
ACC_C="$rid-access-ctr"
build_log="$T_TMP/access-build"
if ! timeout 600 docker build -q -t "$acc_img" "$here/../testinstance/fakeaccess" >"$build_log" 2>&1; then
  cat "$build_log"
  skip "cannot build the fakeaccess image (offline or rate-limited)"
fi
acc_id="$(docker image inspect --format '{{.Id}}' "$acc_img")"
docker network create "$acc_net" >/dev/null 2>&1 || { echo "FAIL: cannot create the throwaway network"; exit 1; }
cleanup_access() {
  docker rm -fv "$ACC_C" >/dev/null 2>&1
  docker network rm "$acc_net" >/dev/null 2>&1
  docker rmi "$acc_img" >/dev/null 2>&1
}
trap 'cleanup_access; cleanup' EXIT

astate="$T_TMP/astate"
mkdir -p "$astate" "$T_TMP/dkbin"
# A docker wrapper for the init run only: the staging dir is owned by the invoking user here (the host chowns it to 65532), so
# the one-shot init container runs as that user instead.
real_docker="$(command -v docker)"
# shellcheck disable=SC2016 # the wrapper's own source, expanded when it runs
printf '#!/usr/bin/env bash\nargs=()\nfor a in "$@"; do [ "$a" != "65532:65532" ] || a="%s:%s"; args+=("$a"); done\nexec %s "${args[@]}"\n' "$ME_UID" "$ME_GID" "$real_docker" >"$T_TMP/dkbin/docker"
chmod +x "$T_TMP/dkbin/docker"
setup_out="$(
  (
    export TI_TESTING=1 TI_SOURCE_ONLY=1 "TI_STATE_DIR=$astate" "TI_ROOT_OWNER=$ME_UID:$ME_GID" "TI_SINK_OWNER=$ME_UID:$ME_GID"
    . "$SCRIPT"
    ERRF="$(mktemp)"
    TMPD="$(mktemp -d)"
    ACCESS_IMAGE="$acc_img"
    ACC_TEAM="real-team.cloudflareaccess.com"
    REAL_AUD="$(printf 'f%.0s' {1..64})"
    PORT=8080
    # The init container runs as 65532; the staging dir is chowned to TI_SINK_OWNER (the invoking user here), so open it up.
    export PATH="$T_TMP/dkbin:$PATH"
    setup_access
    printf 'TEAM=%s\n' "$FAKE_TEAM"
    rm -rf "$TMPD"
  ) 2>&1
)"
rc=$?
if [ "$rc" -ne 0 ]; then echo "$setup_out"; fi
expect_eq "setup_access (init then place) exits 0" "$rc" "0"
live_team="$(sed -n 's/^TEAM=//p' <<<"$setup_out")"
expect_eq "the placed team matches the generated one" "$(cat "$astate/access/team" 2>/dev/null)" "$live_team"
if [[ "$live_team" =~ ^ti-[0-9a-f]{12}\.cloudflareaccess\.com$ ]]; then _pass; else _fail "the live team is ti-<12 hex>.cloudflareaccess.com" "$live_team"; fi
expect_eq "access/ is 0700" "$(stat -c %a "$astate/access")" "700"
for f in jwt-key.pem team aud port; do expect_eq "access/$f mode" "$(stat -c %a "$astate/access/$f" 2>/dev/null)" "600"; done
expect_eq "access-sidecar/ is 0500" "$(stat -c %a "$astate/access-sidecar")" "500"
for f in tls.pem tls-key.pem jwks.json; do expect_eq "access-sidecar/$f mode" "$(stat -c %a "$astate/access-sidecar/$f" 2>/dev/null)" "400"; done
expect_eq "ca.pem mode" "$(stat -c %a "$astate/access-ca/ca.pem" 2>/dev/null)" "644"
expect_eq "calls/ exists and is empty" "$(find "$astate/calls" -mindepth 1 2>/dev/null | wc -l)" "0"
expect_eq "access/port holds the port" "$(cat "$astate/access/port" 2>/dev/null)" "8080"
if [ -f "$astate/access-sidecar/jwt-key.pem" ]; then _fail "the signing key is in the sidecar dir"; else _pass; fi

# The sidecar: 65532, no capabilities, unprivileged port 443 through the sysctl, only the sidecar dir mounted.
chmod 755 "$astate/access-sidecar"
chmod 444 "$astate/access-sidecar"/*
if docker run -d --name "$ACC_C" --network "$acc_net" --network-alias "$live_team" --cap-drop ALL --security-opt no-new-privileges:true \
  --read-only --user 65532:65532 --memory 16m --memory-swap 16m --pids-limit 32 --restart no \
  --sysctl net.ipv4.ip_unprivileged_port_start=443 -v "$astate/access-sidecar:/access:ro" "$acc_img" serve -dir /access -addr :443 \
  >"$T_TMP/acc-run" 2>&1; then _pass; else cat "$T_TMP/acc-run"; _fail "the sidecar did not start as 65532 with cap-drop ALL"; fi
acc_ip=""
code=""
for _ in $(seq 1 30); do
  acc_ip="$(docker inspect --format "{{(index .NetworkSettings.Networks \"$acc_net\").IPAddress}}" "$ACC_C" 2>/dev/null)"
  if [ -n "$acc_ip" ]; then
    code="$(curl -s -o "$T_TMP/jwks.out" -w '%{http_code}' --max-time 3 --cacert "$astate/access-ca/ca.pem" --resolve "$live_team:443:$acc_ip" "https://$live_team/cdn-cgi/access/certs" 2>/dev/null)"
    [ "$code" != 200 ] || break
  fi
  sleep 0.3
done
expect_eq "the sidecar serves the JWKS over TLS to a client trusting only ca.pem" "$code" "200"
expect_eq "the served JWKS is jwks.json" "$(cmp -s "$T_TMP/jwks.out" "$astate/access-sidecar/jwks.json" && echo same)" "same"
code_no="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 --resolve "$live_team:443:$acc_ip" "https://$live_team/cdn-cgi/access/certs" 2>/dev/null)"
expect_eq "control: a client that does not trust ca.pem cannot connect" "$code_no" "000"
expect_eq "the sidecar runs as 65532" "$(docker inspect --format '{{.Config.User}}' "$ACC_C" 2>/dev/null)" "65532:65532"

# A generated team equal to the real one is refused (rand_hex forced to the real team's suffix).
out="$(
  (
    export TI_TESTING=1 TI_SOURCE_ONLY=1 "TI_STATE_DIR=$T_TMP/astate2" "TI_ROOT_OWNER=$ME_UID:$ME_GID" "TI_SINK_OWNER=$ME_UID:$ME_GID"
    . "$SCRIPT"
    ERRF="$(mktemp)"
    TMPD="$(mktemp -d)"
    ACCESS_IMAGE="$acc_img"
    # shellcheck disable=SC2329 # called by setup_access
    rand_hex() { printf '%0*d' "$1" 0; }
    ACC_TEAM="ti-000000000000.cloudflareaccess.com"
    REAL_AUD="$(printf 'f%.0s' {1..64})"
    setup_access
  ) 2>&1
)"
rc=$?
expect_eq "a fake team equal to the real one is refused" "$rc" "1"
expect_out_has "the equal-team refusal is named" "equals the real one"

t_finish
