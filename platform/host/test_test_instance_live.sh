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

t_finish
