#!/usr/bin/env bash
# install-data.sh: install and check the shared data stack (one Postgres, one Redis) on the app host (run yourself,
# not Claude).
#
# The stack is described by platform/data/compose.yaml. It runs as the Compose project platform-data from
# /opt/platform/data and joins the existing `platform` Docker network (created by install-ingress.sh). No port is
# published and no firewall rule is touched. Per-app databases and logins come later from `platform new-db`.
#
# Host-side inputs (you create them; the installer never writes a secret and never edits /etc/group):
#   /etc/platform/postgres-admin.password   the Postgres admin password: regular file, root:64322, mode exactly 0640,
#   /etc/platform/redis-admin.password      the Redis admin password: the same, one line (one trailing newline is fine)
#   a group with gid 64322 (admin secrets: the containers get it through group_add), a group with gid 64323 (app
#   secrets: app containers get it through group_add) and a group with gid 64324 (job secrets); all must have no members, be no account's primary group and
#   not be the Docker socket's group
#   the `deploy` user (make host-deploy-user) and the `platform` network (make host-ingress)
# The installer itself creates (as root, explicit owners and modes, never relying on umask):
#   /var/lib/platform            root:root 0755
#   /var/lib/platform/secrets    deploy:64323 2710 (setgid, so `platform new-db` running as deploy, which is not in that
#                                group and has no sudo, creates every file and directory with group 64323 and no chgrp)
#   /var/lib/platform/job-secrets deploy:64324 2710 (the same, for the per-app jobs-secret the jobs runner reads)
#   /var/lib/platform/notifs     deploy:64324 2750 (the platform's own 4irl-notifs key set, written by `platform
#                                platform-notifs-key` with platform-notifs-key.sh 0755 in the install directory)
#   /opt/platform/data           root:root 0755: compose.yaml, pg_hba.conf, reserved-names.txt and connection.env 0644,
#                                redis-entrypoint.sh 0755 (a 0644 entrypoint cannot be run by the non-root container user),
#                                new-db.sh 0755 (run by `platform new-db` as the deploy user),
#                                notifs-key.sh 0755 (run by `platform notifs-key` as the deploy user; writes the app's
#                                4irl-notifs key files into its secrets directory),
#                                rm-db.sh 0755 (admin-only app removal, run as root by `make host-app-rm`, never by `platform`)
#   the sysctl drop-in 99-platform-redis (under sysctl.d) root:root 0644: vm.overcommit_memory = 1, so Redis background
#                                saves keep working after a reboot; the live value is also set to 1 now
#
# The payload files (compose.yaml, pg_hba.conf, redis-entrypoint.sh, reserved-names.txt, new-db.sh, notifs-key.sh, rm-db.sh) are embedded below
# (BEGIN-PAYLOAD/END-PAYLOAD) because the host has no checkout: `platform/lint/embed-payloads.sh` regenerates them from
# the tracked sources (`make embed`) and `make lint` fails if they differ. connection.env (host and port values only) is
# generated here. verify checks every payload file's owner, mode and bytes.
#
# Usage: install-data.sh [install|status|verify] [--host ALIAS]
#   install   checks every precondition first (deploy user, platform network, both admin password files, both groups,
#             the secrets paths) and reports all problems together; nothing is installed and no mutating docker command
#             runs until they all pass. Then it places the files, creates the two directories, writes the sysctl drop-in
#             and sets the live vm.overcommit_memory (a failed live write only WARNs), starts the stack and waits
#             (bounded) for both containers to be healthy. Idempotent: a second run with unchanged inputs reports
#             "already:" for every item and makes no mutating docker call. A changed compose.yaml, pg_hba.conf or
#             redis-entrypoint.sh recreates the containers (a bind-mounted file is not re-read otherwise).
#   status    report every check (PASS/FAIL/WARN), exit 0
#   verify    the same checks, exit 1 on any FAIL (a WARN never changes the status)
#   --host    stream this script over one `ssh <alias> bash -s` call (BatchMode, no tty; passwordless sudo needed).
#
# Exit: 0 ok | 1 failed check, wrong state or unusable input | 2 usage error. ssh failures pass through ssh's status.
#
# Known gap: verify never logs in to Postgres with the admin password file (Postgres reads POSTGRES_PASSWORD_FILE only at
# first init, so a later change to the file diverges silently) and does not inspect the live containers' HostConfig
# (read-only root, dropped capabilities, memory limit); the on-disk compose.yaml bytes are compared instead. Both are
# validated only by the live run (platform/data/test_data_live.sh).
#
# Test overrides (env, test-only): INSTALL_DATA_ROOT (path prefix for every default host path), INSTALL_DATA_SUDO (the
# privilege prefix; "sudo -n" by default, none when already root), INSTALL_DATA_SOCKET (the Docker socket path),
# INSTALL_DATA_HEALTH_TIMEOUT / INSTALL_DATA_POLL (seconds), INSTALL_DATA_PG_CONTAINER / INSTALL_DATA_REDIS_CONTAINER
# (default platform-data-postgres / platform-data-redis), and per-path overrides, absolute and not prefixed by the root,
# so the live test can run the server-side checks against throwaway containers: INSTALL_DATA_DIR, INSTALL_DATA_VAR_DIR,
# INSTALL_DATA_SECRETS_ROOT, INSTALL_DATA_LOCK_DIR, INSTALL_DATA_PG_ADMIN_FILE, INSTALL_DATA_REDIS_ADMIN_FILE, INSTALL_DATA_OVERCOMMIT_FILE,
# INSTALL_DATA_SYSCTL_FILE (the vm.overcommit_memory drop-in), INSTALL_DATA_REDIS_CTR_ADMIN_FILE (where the Redis
# container sees its admin file), and INSTALL_DATA_NETWORK (the Docker network the containers must be on only;
# "platform" by default). The docker, stat, getent, install, chown and chmod commands are the ones on PATH, so a test
# puts stubs there.
set -euo pipefail

export LC_ALL=C
# groupadd, getent and friends live in /usr/sbin, which a non-root ssh user's PATH lacks
export PATH="$PATH:/usr/sbin:/sbin"

readonly INSTALLER_STAMP=70abaab5c5e4e8f2
# Fixed, chosen without knowledge of the host's group database. ADMIN_GID must equal the numeric group_add of both
# services in compose.yaml (the stack test compares them); SECRETS_GID is the app-secrets group named in data/README.md.
readonly ADMIN_GID=64322
readonly SECRETS_GID=64323
# JOBS_GID is the job-secrets group (the jobs runner reads <app>/jobs-secret through it, and no DB password).
readonly JOBS_GID=64324
readonly PROJECT="platform-data"
NETWORK="${INSTALL_DATA_NETWORK:-platform}"
[[ "$NETWORK" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || { printf '%s\n' "INSTALL_DATA_NETWORK must be a Docker network name (letters, digits, _ . -)" >&2; exit 2; }
readonly NETWORK
# Where the Postgres container sees the mounted pg_hba.conf (the bind mount and hba_file in compose.yaml).
readonly PG_CTR_HBA="/etc/postgresql/pg_hba.conf"
readonly APP_RE='^[a-z][a-z0-9-]{1,30}$'
ROOT="${INSTALL_DATA_ROOT:-}"
INSTALL_DIR="${INSTALL_DATA_DIR:-$ROOT/opt/platform/data}"
# Where this installer records its INSTALLER_STAMP; the dispatcher's `stamps` command reads it back.
readonly STAMPS_DIR="$ROOT/opt/platform/stamps"
readonly STAMP_NAME="data"
VAR_DIR="${INSTALL_DATA_VAR_DIR:-$ROOT/var/lib/platform}"
SECRETS_DIR="${INSTALL_DATA_SECRETS_ROOT:-$VAR_DIR/secrets}"
JOB_SECRETS_DIR="${INSTALL_DATA_JOB_SECRETS_ROOT:-$VAR_DIR/job-secrets}"
LOCK_DIR="${INSTALL_DATA_LOCK_DIR:-$VAR_DIR/locks}"
# The platform's own 4irl-notifs key set (apps_platform), written by `platform platform-notifs-key`, read by the platform senders.
NOTIFS_DIR="${INSTALL_DATA_NOTIFS_DIR:-$VAR_DIR/notifs}"
readonly NOTIFS_KEY_FILES="notifs-key notifs-access-client-id notifs-access-client-secret notifs-base-url"
PG_ADMIN_FILE="${INSTALL_DATA_PG_ADMIN_FILE:-$ROOT/etc/platform/postgres-admin.password}"
REDIS_ADMIN_FILE="${INSTALL_DATA_REDIS_ADMIN_FILE:-$ROOT/etc/platform/redis-admin.password}"
REDIS_CTR_ADMIN_FILE="${INSTALL_DATA_REDIS_CTR_ADMIN_FILE:-/etc/platform/redis-admin.password}"
OVERCOMMIT_FILE="${INSTALL_DATA_OVERCOMMIT_FILE:-$ROOT/proc/sys/vm/overcommit_memory}"
SYSCTL_FILE="${INSTALL_DATA_SYSCTL_FILE:-$ROOT/etc/sysctl.d/99-platform-redis.conf}"
PG="${INSTALL_DATA_PG_CONTAINER:-platform-data-postgres}"
REDIS="${INSTALL_DATA_REDIS_CONTAINER:-platform-data-redis}"
SOCKET="${INSTALL_DATA_SOCKET:-/var/run/docker.sock}"
HEALTH_TIMEOUT="${INSTALL_DATA_HEALTH_TIMEOUT:-180}"
POLL="${INSTALL_DATA_POLL:-2}"

if [ -n "${INSTALL_DATA_SUDO+set}" ]; then
  read -r -a SUDO <<<"$INSTALL_DATA_SUDO"
elif [ "$EUID" -eq 0 ]; then
  SUDO=()
else
  SUDO=(sudo -n)
fi

FAILURES=0
CHANGED=0
FORCE_RECREATE=0
COMPOSE_CHANGED=0
LAST_PLACED=0
TMP=""
SECRET=""

info() { printf '%s\n' "$1"; }
err() { printf '%s\n' "$1" >&2; }
pass() { printf 'PASS: %s\n' "$1"; }
warn() { printf 'WARN: %s\n' "$1"; }
fail() { printf 'FAIL: %s\n' "$1"; FAILURES=$((FAILURES + 1)); }
die() { err "install-data: $1"; exit "${2:-1}"; }

# shellcheck disable=SC2329,SC2317 # invoked through the EXIT trap
cleanup() {
  [ -z "$TMP" ] || rm -rf "$TMP"
  return 0
}
trap cleanup EXIT

# priv <cmd...>: run with privilege; stdin is never forwarded (this script may itself be read from stdin).
priv() { "${SUDO[@]}" "$@" </dev/null; }
dk() { priv docker "$@"; }

require_privilege() {
  priv true || die "no usable privilege (sudo -n failed). Over --host the account needs passwordless sudo; otherwise copy this script to the host and run it there directly"
}

# ---- embedded payloads (regenerated by platform/lint/embed-payloads.sh; do not edit between the markers) ----

# BEGIN-PAYLOAD platform/data/compose.yaml
payload_compose_yaml() {
  cat <<'PLATFORM_PAYLOAD_EOF'
# Data stack: one shared Postgres and one shared Redis for every app, on the `platform` network only.
#
#   apps -> postgres:5432 / redis:6379 (the service names are the DNS names on `platform`); nothing is published.
#
# Host-side inputs (never written here, validated by install-data.sh): the admin secrets
# /etc/platform/postgres-admin.password and /etc/platform/redis-admin.password (root:64322 0640, read through
# group_add 64322), and the payloads installed to /opt/platform/data (pg_hba.conf, redis-entrypoint.sh).
#
# Rules this file keeps (platform/data/test_data_stack.sh enforces them):
# - It stays inside the small YAML subset (block style only) so the tests can read it without a YAML library.
# - No password appears in any environment value or command argument: Traefik can read every container's
#   Config.Env (a known gap, to be closed separately), so every secret is a mounted file. The one literal is the Redis healthcheck's
#   `--pass placeholder`: the nopass `health` user accepts any password, and the flag makes redis-cli send AUTH.
# - Postgres: log_statement=none and log_min_error_statement=panic keep a failing CREATE ROLE ... PASSWORD from
#   writing its statement (and so the password) into the container log. pg_hba.conf has one `local` line
#   (`local all postgres peer`, used by `docker exec` as the postgres uid) and only scram-sha-256 `host` lines.
# - Postgres memory (measured by test_data_live.sh): a heavy sort + hash-aggregate session costs about 15MB of private
#   memory with hash_mem_multiplier=1 (about twice that with the default 2), on top of 128MB shared_buffers and the
#   container's page cache. 24 such sessions at once stay inside the 512m cap only with hash_mem_multiplier=1; the
#   per-role cap of 3 connections and the 60-connection ceiling do not bound the sum, so a query-heavy app needs a bigger
#   mem_limit, not just more connections.
# - Redis: noeviction (queued jobs are never evicted) with AOF everysec. maxmemory is half the cgroup cap because the
#   AOF rewrite buffer and copy-on-write pages are not counted by maxmemory. Redis memory is shared by all apps with
#   no per-app quota: a full Redis rejects every app's writes (monitored by `install-data.sh verify`).
# - Every service drops all capabilities, cannot gain privileges, has a read-only root, a memory limit and restarts
#   unless stopped.
name: platform-data

services:
  postgres:
    image: docker.io/library/postgres:18.6@sha256:edb0c08dc33befd0262ab3b5cf1c4f3f8cfd8b09e88c05b45adee29d6761ddb6
    container_name: platform-data-postgres
    command:
      - postgres
      - -c
      - hba_file=/etc/postgresql/pg_hba.conf
      - -c
      - log_statement=none
      - -c
      - log_min_error_statement=panic
      - -c
      - shared_buffers=128MB
      - -c
      - effective_cache_size=512MB
      - -c
      - work_mem=4MB
      - -c
      - maintenance_work_mem=48MB
      - -c
      - max_connections=60
      - -c
      - huge_pages=off
      - -c
      - wal_compression=on
      - -c
      - max_parallel_workers_per_gather=0
      - -c
      - hash_mem_multiplier=1
    environment:
      POSTGRES_PASSWORD_FILE: /etc/platform/postgres-admin.password
    volumes:
      - platform-data-postgres:/var/lib/postgresql
      - /etc/platform/postgres-admin.password:/etc/platform/postgres-admin.password:ro
      - /opt/platform/data/pg_hba.conf:/etc/postgresql/pg_hba.conf:ro
    tmpfs:
      - /tmp
      - /var/run/postgresql
    user: "999:999"
    group_add:
      - "64322"
    networks:
      - platform
    restart: unless-stopped
    mem_limit: 512m
    shm_size: 128m
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    read_only: true
    healthcheck:
      test:
        - CMD
        - pg_isready
        - -U
        - postgres
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 30s

  redis:
    image: docker.io/library/redis:8.10.2@sha256:5c02d7c0f8d75af45958c0294a8004f2e14b42df98a1103e3a669aa7ec787be6
    container_name: platform-data-redis
    entrypoint:
      - /usr/local/bin/redis-entrypoint.sh
    command:
      - --maxmemory
      - 96mb
      - --maxmemory-policy
      - noeviction
      - --appendonly
      - "yes"
      - --appendfsync
      - everysec
      - --aclfile
      - /data/users.acl
      - --proto-max-bulk-len
      - 1mb
    volumes:
      - platform-data-redis:/data
      - /etc/platform/redis-admin.password:/etc/platform/redis-admin.password:ro
      - /opt/platform/data/redis-entrypoint.sh:/usr/local/bin/redis-entrypoint.sh:ro
    tmpfs:
      - /tmp
    user: "999:999"
    group_add:
      - "64322"
    networks:
      - platform
    restart: unless-stopped
    mem_limit: 192m
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    read_only: true
    healthcheck:
      test:
        - CMD
        - redis-cli
        - --user
        - health
        - --pass
        - placeholder
        - --no-auth-warning
        - ping
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 10s

volumes:
  platform-data-postgres:
    name: platform-data-postgres
  platform-data-redis:
    name: platform-data-redis

networks:
  platform:
    external: true
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/data/compose.yaml

# BEGIN-PAYLOAD platform/data/pg_hba.conf
payload_pg_hba_conf() {
  cat <<'PLATFORM_PAYLOAD_EOF'
# Postgres client authentication for the shared data stack (mounted read-only; hba_file is set in compose.yaml).
#
# The one local line is for `docker exec` (new-db and verify run as the postgres uid, so they need no password).
# Every host line uses scram-sha-256; `samenet` is the platform network, so no address literal appears here.
# The postgres superuser never logs in over the network: the reject line comes first (first match wins).
# platform/data/test_data_stack.sh enforces: exactly this one local line, the reject line first, then host lines with
# scram-sha-256 only.
local all postgres peer
host all postgres samenet reject
host all all samenet scram-sha-256
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/data/pg_hba.conf

# BEGIN-PAYLOAD platform/data/redis-entrypoint.sh
payload_redis_entrypoint_sh() {
  cat <<'PLATFORM_PAYLOAD_EOF'
#!/bin/sh
# redis-entrypoint.sh: Redis cannot read a password from a file, so this wrapper builds the ACL file from the
# mounted admin password file at first start, then execs redis-server with the arguments it was given.
#
# Mounted read-only into the redis container (set as the service entrypoint). Never prints the password or its hash
# and never passes either in the environment or on a command line.
#
# users.acl (built only when absent; ACL SAVE rewrites it at runtime with the per-app users):
#   user default off
#   user admin on #<sha256 of the admin password> ~* &* +@all
#   user health on nopass -@all +ping
# The admin password is the file's content with exactly one trailing newline stripped (new-db and verify strip
# identically for REDISCLI_AUTH, so the hash and the client password always agree).
# The write is atomic: a temp file in the data dir (created under umask 077) is moved to users.acl, so the file is
# either absent or complete. A leftover temp file from an interrupted start is removed at the next start.
#
# REDIS_ENTRYPOINT_DATA and REDIS_ENTRYPOINT_ADMIN_FILE exist only so the offline test can use a scratch tree.
set -eu

data="${REDIS_ENTRYPOINT_DATA:-/data}"
admin_file="${REDIS_ENTRYPOINT_ADMIN_FILE:-/etc/platform/redis-admin.password}"
acl="$data/users.acl"
tmp="$data/users.acl.tmp"

umask 077
rm -f "$tmp"

if [ ! -e "$acl" ]; then
  [ -r "$admin_file" ] || { echo "redis-entrypoint: cannot read the admin password file" >&2; exit 1; }
  # "$(cat; printf x)" keeps every trailing newline, then exactly one is stripped.
  pw="$(cat "$admin_file"; printf x)"
  pw="${pw%x}"
  nl='
'
  case "$pw" in
    *"$nl") pw="${pw%"$nl"}" ;;
  esac
  [ -n "$pw" ] || { echo "redis-entrypoint: admin password file is empty" >&2; exit 1; }
  hash="$(printf '%s' "$pw" | sha256sum | cut -d ' ' -f 1)"
  pw=""
  {
    printf 'user default off\n'
    printf 'user admin on #%s ~* &* +@all\n' "$hash"
    printf 'user health on nopass -@all +ping\n'
  } > "$tmp"
  # Flush the data blocks before the rename: a power loss must not leave a rename without its content.
  sync "$tmp"
  mv "$tmp" "$acl"
fi

# Fail closed: an ACL file without the default user switched off (truncated, hand-edited) would leave Redis open.
# ACL SAVE appends more tokens after "off" (such as sanitize-payload), so accept those, but never "on".
awk '$1 == "user" && $2 == "default" && $3 == "off" { ok = 1; for (i = 4; i <= NF; i++) if ($i == "on") ok = 0 } END { exit ok ? 0 : 1 }' "$acl" \
  || { echo "redis-entrypoint: users.acl does not switch the default user off" >&2; exit 1; }

exec redis-server "$@"
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/data/redis-entrypoint.sh

# BEGIN-PAYLOAD platform/registry/reserved-names.txt
payload_reserved_names_txt() {
  cat <<'PLATFORM_PAYLOAD_EOF'
# App names the platform refuses (one per line; blank lines and # comments are ignored).
# Read by validate-app-yaml.sh in the repo, and on the host by `platform new-db` through the copy that
# install-data.sh installs.
#
# Rule beyond this list: an app's Postgres identifier is its name with "-" replaced by "_"; that identifier
# must not start with pg_ or equal postgres, template0, template1 or public. Both the validator and new-db
# apply it, so the two cannot diverge.
postgres
redis
valkey
pgbouncer
traefik
cloudflared
socket-proxy
down-page
status
platform
runner
jobs
backup
admin
health
default
www
ingress-livetest
ingress-livetest-sibling
ingress-livetest-curl
ingress-livetest-hostile
platform-test-sink
platform-test-access
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/registry/reserved-names.txt

# BEGIN-PAYLOAD platform/data/new-db.sh
payload_new_db_sh() {
  cat <<'PLATFORM_PAYLOAD_EOF'
#!/bin/bash -p
# new-db.sh: give one app its own Postgres database and login and its own Redis user, with the credentials written to
# host-side secret files. Installed by install-data.sh to /opt/platform/data/new-db.sh (root:root 0755) and run by the
# `platform new-db <app>` dispatcher as the deploy user (Docker access, no sudo).
#
# Usage: new-db.sh <app> [--test-instance]
#   --test-instance: root only (EUID 0, the test tooling; the dispatcher passes exactly one word so it can never carry
#   it). A name ending -test requires it, and it is refused with any other name. A test instance's secrets and
#   job-secrets dirs are chowned to deploy (user only, group kept) before any file is written into them.
# Exit: 0 done | 1 refused or failed (the phase is named; nothing half-written) | 2 usage error
#
# What it does, in this order (each phase refuses before changing anything):
#   1. Validates the name (APP_RE, the installed reserved-names list, the Postgres identifier rule) before any docker
#      call or file write. A missing or unreadable list fails closed.
#   2. Takes the per-app lock <lock dir>/<app>.lock (flock, bounded wait); the lock dir is root-owned and sticky
#      (made by install-data.sh), shared with the restore script, which takes the same lock as root.
#   3. Checks both containers are healthy.
#   4. Read-only preflight: classifies the Postgres role/database and the Redis user against their two secret files. An
#      object present with its secret file absent exits 1 before anything is written (no silent password reset).
#   5. Per store: writes the secret file first (atomically), then creates the object, then re-applies every idempotent
#      statement so drift is repaired. A second run prints only "already:" lines and changes no password.
#
# Secrets: <secrets root>/<app>/{db-password,redis-password}, 40 characters [A-Za-z0-9] from /dev/urandom. The secrets
# root is deploy:64323 with the setgid bit (made by install-data.sh), so everything created inside inherits group 64323
# and this script never calls chgrp or chmod for the group (deploy is not a member of it). A password never appears in
# an argv, in stdout, in a log line or in the Postgres container log: SQL and ACL commands go to the container on stdin,
# the Redis admin password is read inside the container from the mounted admin file (one trailing newline stripped,
# as the entrypoint's hash does) and reaches redis-cli only through REDISCLI_AUTH.
#
# Job secret: <job-secrets root>/<app>/jobs-secret (same format, 0440, never rotated) in a separate root
# (deploy:64324 2710, made by install-data.sh) so the jobs runner can read it without reading any DB password.
#
# Logging: a timestamped line per phase start and end (rc and duration) on stderr and through `logger -t platform`;
# error text from docker is logged with both of the app's passwords masked. Every docker call runs under `timeout`.
#
# Needs bash >= 5.1 (a here-string then travels through a pipe, not a temp file holding a password). A docker call
# that times out kills only the docker client: the psql or redis-cli process may finish inside the container later;
# every statement is idempotent, so a re-run converges.
#
# Env overrides (tests only; the dispatcher runs this script with a scrubbed environment):
# NEW_DB_PG_CONTAINER / NEW_DB_REDIS_CONTAINER (default platform-data-postgres / platform-data-redis),
# NEW_DB_RESERVED_NAMES (default /opt/platform/data/reserved-names.txt), NEW_DB_SECRETS_ROOT
# (default /var/lib/platform/secrets), NEW_DB_JOB_SECRETS_ROOT (default /var/lib/platform/job-secrets), NEW_DB_LOCK_DIR (default /var/lib/platform/locks), NEW_DB_REDIS_CTR_ADMIN_FILE (the admin file as the Redis container sees it),
# NEW_DB_LOCK_WAIT (seconds, default 30), NEW_DB_EXEC_TIMEOUT (seconds per docker call, default 30).
set -euo pipefail

if [ "${BASH_VERSINFO[0]}" -lt 5 ] || { [ "${BASH_VERSINFO[0]}" -eq 5 ] && [ "${BASH_VERSINFO[1]}" -lt 1 ]; }; then
  echo "new-db: needs bash >= 5.1" >&2
  exit 1
fi

export LC_ALL=C

readonly APP_RE='^[a-z][a-z0-9-]{1,30}$'
readonly PW_RE='^[A-Za-z0-9]{20,128}$'
readonly PW_LEN=40
PG="${NEW_DB_PG_CONTAINER:-platform-data-postgres}"
REDIS="${NEW_DB_REDIS_CONTAINER:-platform-data-redis}"
RESERVED_FILE="${NEW_DB_RESERVED_NAMES:-/opt/platform/data/reserved-names.txt}"
SECRETS_ROOT="${NEW_DB_SECRETS_ROOT:-/var/lib/platform/secrets}"
JOB_SECRETS_ROOT="${NEW_DB_JOB_SECRETS_ROOT:-/var/lib/platform/job-secrets}"
LOCK_DIR="${NEW_DB_LOCK_DIR:-/var/lib/platform/locks}"
REDIS_CTR_ADMIN_FILE="${NEW_DB_REDIS_CTR_ADMIN_FILE:-/etc/platform/redis-admin.password}"
LOCK_WAIT="${NEW_DB_LOCK_WAIT:-30}"
EXEC_TIMEOUT="${NEW_DB_EXEC_TIMEOUT:-30}"

# Runs redis-cli as the admin user inside the Redis container; identical to install-data.sh's REDIS_ADMIN_SNIPPET (a
# test compares the two). The password is read from the mounted file inside the container, one trailing newline
# stripped, and handed over through REDISCLI_AUTH: never in an argv.
# shellcheck disable=SC2016 # expanded by the shell inside the container
readonly REDIS_ADMIN_SNIPPET='f="$1"; shift; pw="$(cat "$f"; printf x)"; pw="${pw%x}"; nl="$(printf "\nx")"; nl="${nl%x}"; case "$pw" in *"$nl") pw="${pw%"$nl"}" ;; esac; REDISCLI_AUTH="$pw" exec redis-cli --user admin --no-auth-warning "$@"'

TEST_INSTANCE=0
APP=""
PGROLE=""
DB_PW=""
REDIS_PW=""
JOB_PW=""
APPDIR=""
JOBDIR=""
ERRF=""
LOCKFD=""
PHASE_OUT=""
TMPFILES=()

info() { printf '%s\n' "$1"; }
err() { printf '%s\n' "$1" >&2; }

# mask <text>: the text with both of the app's passwords (when known) replaced.
mask() {
  local s="$1" p
  for p in "$DB_PW" "$REDIS_PW" "$JOB_PW"; do
    [ -z "$p" ] || s="${s//"$p"/***}"
  done
  printf '%s' "$s"
}

log() {
  printf '%s new-db app=%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${APP:-?}" "$*" >&2
  logger -t platform -- "new-db app=${APP:-?} $*" 2>/dev/null || true
}

# die <message> [rc]: a refusal before any phase ran (nothing was written).
die() {
  err "new-db: $1"
  log "refused: $1"
  exit "${2:-1}"
}

# shellcheck disable=SC2329,SC2317 # invoked through the EXIT trap
cleanup() {
  local f
  for f in "${TMPFILES[@]}"; do rm -f -- "$f"; done
  [ -z "$ERRF" ] || rm -f -- "$ERRF"
  return 0
}
trap cleanup EXIT

# phase <name> <stdin text> <cmd...>: runs the command under timeout with the text on stdin; sets PHASE_OUT to stdout.
# A non-zero rc (124 = timeout) exits 1 naming the phase, with docker's error text masked in the log.
phase() {
  local name="$1" input="$2" rc=0 start errtext
  shift 2
  log "phase=$name start"
  start=$SECONDS
  : >"$ERRF"
  PHASE_OUT="$(timeout "$EXEC_TIMEOUT" "$@" 2>"$ERRF" <<<"$input")" || rc=$?
  if [ "$rc" -ne 0 ]; then
    # Mask the whole text first and truncate afterwards: a password cut at the boundary would no longer match.
    errtext="$(mask "$(head -c 1000000 "$ERRF" | tr '\n' ' ')")"
    errtext="${errtext:0:2000}"
    if [ "$rc" -eq 124 ]; then
      log "phase=$name end rc=124 dur=$((SECONDS - start))s FAILED timed out after ${EXEC_TIMEOUT}s"
    else
      log "phase=$name end rc=$rc dur=$((SECONDS - start))s FAILED err=${errtext:-none}"
    fi
    err "new-db: phase '$name' failed (rc $rc); re-run to converge. Nothing is left half-written."
    exit 1
  fi
  log "phase=$name end rc=0 dur=$((SECONDS - start))s"
}

pg_run() { # <db>
  printf '%s\0' docker exec -i "$PG" psql -X -U postgres -d "$1" -At -v ON_ERROR_STOP=1
}

redis_run() {
  printf '%s\0' docker exec -i "$REDIS" sh -c "$REDIS_ADMIN_SNIPPET" sh "$REDIS_CTR_ADMIN_FILE"
}

# pg_phase <name> <db> <sql>
pg_phase() {
  local -a cmd
  mapfile -d '' -t cmd < <(pg_run "$2")
  phase "$1" "$3" "${cmd[@]}"
}

# redis_phase <name> <command text>
redis_phase() {
  local -a cmd
  mapfile -d '' -t cmd < <(redis_run)
  phase "$1" "$2" "${cmd[@]}"
}

# ---- 1. name validation (before any docker call or file write) ----

validate_name() {
  local line reserved=""
  [[ "$APP" =~ $APP_RE ]] || die "invalid app name (want $APP_RE)" 1
  case "$APP" in
    *-test)
      [ "$TEST_INSTANCE" -eq 1 ] || die "the name '$APP' ends in -test (reserved for test instances)" 1
      ;;
    *)
      [ "$TEST_INSTANCE" -eq 0 ] || die "--test-instance needs a name ending in -test" 1
      ;;
  esac
  # The real uid only: no environment variable can stand in for it (the tests answer a stubbed `id`).
  if [ "$TEST_INSTANCE" -eq 1 ] && [ "$(id -u)" != "0" ]; then
    die "--test-instance is honoured only as root" 1
  fi
  if [ ! -r "$RESERVED_FILE" ] || [ ! -f "$RESERVED_FILE" ]; then
    die "the reserved-names list is missing or unreadable ($RESERVED_FILE): run \`make host-data HOST=<alias> ARGS=install\`" 1
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    case "$line" in '' | '#'*) continue ;; esac
    reserved+="$line"$'\n'
    [ "$line" != "$APP" ] || die "the name '$APP' is reserved" 1
  done <"$RESERVED_FILE"
  [ -n "$reserved" ] || die "the reserved-names list has no entries ($RESERVED_FILE): run \`make host-data HOST=<alias> ARGS=install\`" 1
  PGROLE="${APP//-/_}"
  case "$PGROLE" in
    pg_* | postgres | template0 | template1 | public) die "the name '$APP' maps to the refused Postgres identifier '$PGROLE'" 1 ;;
    *) ;;
  esac
}

# ---- 2. lock ----

take_lock() {
  local lock old
  [ -d "$SECRETS_ROOT" ] && [ ! -L "$SECRETS_ROOT" ] || die "the secrets root $SECRETS_ROOT is missing or not a directory: run \`make host-data HOST=<alias> ARGS=install\`" 1
  [ -d "$JOB_SECRETS_ROOT" ] && [ ! -L "$JOB_SECRETS_ROOT" ] || die "the job-secrets root $JOB_SECRETS_ROOT is missing or not a directory: run \`make host-data HOST=<alias> ARGS=install\`" 1
  [ -d "$LOCK_DIR" ] && [ ! -L "$LOCK_DIR" ] || die "the lock directory $LOCK_DIR is missing or not a directory: run \`make host-data HOST=<alias> ARGS=install\`" 1
  lock="$LOCK_DIR/$APP.lock"
  [ ! -L "$lock" ] || die "the lock path $lock is a symlink" 1
  # Created under umask 077 and opened for append: the owner can always reopen it for the next run.
  old="$(umask)"
  umask 077
  exec {LOCKFD}>>"$lock"
  umask "$old"
  log "phase=lock start wait=${LOCK_WAIT}s"
  if ! flock -w "$LOCK_WAIT" "$LOCKFD"; then
    log "phase=lock end rc=1 FAILED another new-db for this app holds $lock"
    err "new-db: phase 'lock' failed: another new-db for '$APP' holds the lock after ${LOCK_WAIT}s. Nothing was written."
    exit 1
  fi
  log "phase=lock end rc=0"
}

# ---- 3. health ----

check_healthy() {
  local name
  for name in "$PG" "$REDIS"; do
    phase "health-$name" "" docker inspect --format '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$name"
    if [ "$PHASE_OUT" != "running|healthy" ]; then
      log "container $name is not healthy (${PHASE_OUT//[^A-Za-z0-9|_-]/?})"
      err "new-db: phase 'health' failed: container $name is not running and healthy. Nothing was written."
      exit 1
    fi
  done
}

# ---- 4. preflight ----

PG_ROLES=0
PG_DBS=0
RD_PRESENT=0
S_DB=0
S_RD=0
S_JOB=0

# secret_state <path>: 0 absent, 1 a valid regular file; anything else refuses (fail closed).
secret_state() {
  local p="$1" v
  if [ -L "$p" ]; then die "secret path $p is a symlink" 1; fi
  if [ ! -e "$p" ]; then return 1; fi
  [ -f "$p" ] || die "secret path $p is not a regular file" 1
  v="$(<"$p")" || die "cannot read $p" 1
  [[ "$v" =~ $PW_RE ]] || die "secret file $p does not hold a valid password (want $PW_RE); refusing to overwrite it" 1
  return 0
}

preflight() {
  local out problems=0
  [ ! -L "$APPDIR" ] || die "the app secrets path $APPDIR is a symlink" 1
  [ ! -e "$APPDIR" ] || [ -d "$APPDIR" ] || die "the app secrets path $APPDIR is not a directory" 1
  [ ! -L "$JOBDIR" ] || die "the app job-secrets path $JOBDIR is a symlink" 1
  [ ! -e "$JOBDIR" ] || [ -d "$JOBDIR" ] || die "the app job-secrets path $JOBDIR is not a directory" 1

  pg_phase "preflight-postgres" postgres "SELECT (SELECT count(*) FROM pg_roles WHERE rolname = '$PGROLE') || '|' || (SELECT count(*) FROM pg_database WHERE datname = '$PGROLE');"
  out="$PHASE_OUT"
  if ! [[ "$out" =~ ^([0-9]+)\|([0-9]+)$ ]]; then
    log "phase=preflight-postgres unexpected output shape"
    err "new-db: phase 'preflight-postgres' failed: unexpected reply from psql. Nothing was written."
    exit 1
  fi
  PG_ROLES="${BASH_REMATCH[1]}"
  PG_DBS="${BASH_REMATCH[2]}"

  redis_phase "preflight-redis" "ACL USERS"
  # redis-cli exits 0 on an error reply (NOAUTH, WRONGPASS, LOADING) and prints the error: only a real user list (the
  # admin user always exists) counts, so an error is never read as "this user is absent".
  if ! grep -qxF -- "admin" <<<"$PHASE_OUT"; then
    log "phase=preflight-redis unexpected reply"
    err "new-db: phase 'preflight-redis' failed: Redis did not return its user list (admin auth failed or Redis is loading). Nothing was written."
    exit 1
  fi
  if grep -qxF -- "$APP" <<<"$PHASE_OUT"; then RD_PRESENT=1; fi

  if secret_state "$APPDIR/db-password"; then S_DB=1; fi
  if secret_state "$APPDIR/redis-password"; then S_RD=1; fi
  if secret_state "$JOBDIR/jobs-secret"; then S_JOB=1; fi
  log "state postgres_role=$PG_ROLES postgres_db=$PG_DBS db_password_file=$S_DB redis_user=$RD_PRESENT redis_password_file=$S_RD jobs_secret_file=$S_JOB"

  if [ "$((PG_ROLES + PG_DBS))" -gt 0 ] && [ "$S_DB" -eq 0 ]; then
    err "new-db: the Postgres role or database '$PGROLE' exists but $APPDIR/db-password is missing."
    err "  Refusing to reset the password. Restore the file from a backup, or (if the app holds no data) drop the role"
    err "  and database by hand and run new-db again."
    problems=1
  fi
  if [ "$RD_PRESENT" -eq 1 ] && [ "$S_RD" -eq 0 ]; then
    err "new-db: the Redis user '$APP' exists but $APPDIR/redis-password is missing."
    err "  Refusing to reset the password. Restore the file from a backup, or (if the app holds no data) run"
    err "  ACL DELUSER $APP and ACL SAVE as the Redis admin, then run new-db again."
    problems=1
  fi
  if [ "$problems" -ne 0 ]; then
    log "FAILED preflight: an object exists without its secret file; nothing was modified"
    exit 1
  fi
}

# ---- 5. apply ----

gen_password() {
  local pw
  pw="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c "$PW_LEN" || true)"
  [ "${#pw}" -eq "$PW_LEN" ] || die "could not generate a password" 1
  printf '%s' "$pw"
}

# write_secret <path> <value>: temp file in the same directory (umask 227 gives 0440), then an atomic rename.
write_secret() {
  local dest="$1" value="$2" tmp
  tmp="${dest%/*}/.tmp.${dest##*/}.$$"
  TMPFILES+=("$tmp")
  (
    umask 227
    set -C
    printf '%s' "$value" >"$tmp"
  ) || die "cannot write the temp secret file in ${dest%/*}" 1
  mv -f -- "$tmp" "$dest" || die "cannot move the secret file into place at $dest" 1
}

ensure_appdir() {
  if [ ! -d "$APPDIR" ]; then
    (
      umask 027
      mkdir -- "$APPDIR"
    ) || die "cannot create $APPDIR" 1
    info "changed: $APPDIR/"
  else
    info "already: $APPDIR/"
  fi
  own_for_deploy "$APPDIR"
}

# own_for_deploy <dir>: a test instance's dir belongs to deploy (user only, the setgid group is kept) so the deploy user
# can remove it with rm-db.sh. Files written by this root run stay root-owned inside it.
own_for_deploy() {
  [ "$TEST_INSTANCE" -eq 1 ] || return 0
  chown deploy -- "$1" || die "cannot chown $1 to deploy" 1
}

ensure_jobdir() {
  if [ ! -d "$JOBDIR" ]; then
    (
      umask 027
      mkdir -- "$JOBDIR"
    ) || die "cannot create $JOBDIR" 1
    info "changed: $JOBDIR/"
  else
    info "already: $JOBDIR/"
  fi
  own_for_deploy "$JOBDIR"
}

# apply_jobs: the per-app job secret in its own root (group 64324), never rotated.
apply_jobs() {
  ensure_jobdir
  if [ "$S_JOB" -eq 1 ]; then
    JOB_PW="$(<"$JOBDIR/jobs-secret")"
    info "already: $JOBDIR/jobs-secret"
  else
    JOB_PW="$(gen_password)"
    write_secret "$JOBDIR/jobs-secret" "$JOB_PW"
    info "changed: $JOBDIR/jobs-secret"
  fi
}

apply_postgres() {
  local created=0 sql
  if [ "$S_DB" -eq 1 ]; then
    DB_PW="$(<"$APPDIR/db-password")"
    info "already: $APPDIR/db-password"
  else
    DB_PW="$(gen_password)"
    write_secret "$APPDIR/db-password" "$DB_PW"
    info "changed: $APPDIR/db-password"
  fi
  [ "$PG_ROLES" -gt 0 ] && [ "$PG_DBS" -gt 0 ] || created=1

  sql="SELECT 'CREATE ROLE \"$PGROLE\" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 3 PASSWORD ''$DB_PW''' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '$PGROLE') \\gexec"$'\n'
  sql+="ALTER ROLE \"$PGROLE\" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 3;"
  pg_phase "postgres-role" postgres "$sql"

  sql="SELECT 'CREATE DATABASE \"$PGROLE\" OWNER \"$PGROLE\"' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = '$PGROLE') \\gexec"$'\n'
  sql+="ALTER DATABASE \"$PGROLE\" OWNER TO \"$PGROLE\";"
  pg_phase "postgres-database" postgres "$sql"

  sql="REVOKE CONNECT ON DATABASE \"$PGROLE\" FROM PUBLIC;"$'\n'
  sql+="GRANT CONNECT ON DATABASE \"$PGROLE\" TO \"$PGROLE\";"$'\n'
  sql+="REVOKE CONNECT ON DATABASE postgres, template1 FROM PUBLIC;"
  pg_phase "postgres-grants" postgres "$sql"

  pg_phase "postgres-schema" "$PGROLE" "REVOKE ALL ON SCHEMA public FROM PUBLIC;"

  if [ "$created" -eq 1 ]; then info "changed: postgres role and database $PGROLE"; else info "already: postgres role and database $PGROLE"; fi
}

apply_redis() {
  local created=0 rule
  if [ "$S_RD" -eq 1 ]; then
    REDIS_PW="$(<"$APPDIR/redis-password")"
    info "already: $APPDIR/redis-password"
  else
    REDIS_PW="$(gen_password)"
    write_secret "$APPDIR/redis-password" "$REDIS_PW"
    info "changed: $APPDIR/redis-password"
  fi
  [ "$RD_PRESENT" -eq 1 ] || created=1

  rule="ACL SETUSER $APP on clearselectors resetpass >$REDIS_PW resetkeys ~$APP:* resetchannels -@all +@read +@write +@keyspace +@string +@hash +@list +@set +@sortedset +@stream +@connection -@dangerous -@scripting -@pubsub -scan -randomkey -dbsize"
  redis_phase "redis-acl-setuser" "$rule"
  [ "$PHASE_OUT" = "OK" ] || { log "phase=redis-acl-setuser unexpected reply"; err "new-db: phase 'redis-acl-setuser' failed: Redis did not reply OK. Re-run to converge."; exit 1; }
  redis_phase "redis-acl-save" "ACL SAVE"
  [ "$PHASE_OUT" = "OK" ] || { log "phase=redis-acl-save unexpected reply"; err "new-db: phase 'redis-acl-save' failed: Redis did not reply OK. Re-run to converge."; exit 1; }

  if [ "$created" -eq 1 ]; then info "changed: redis user $APP"; else info "already: redis user $APP"; fi
}

main() {
  [ "$#" -ge 1 ] && [ "$#" -le 2 ] || { err "usage: new-db.sh <app> [--test-instance]"; exit 2; }
  APP="$1"
  if [ "$#" -eq 2 ]; then
    [ "$2" = "--test-instance" ] || { err "usage: new-db.sh <app> [--test-instance]"; exit 2; }
    TEST_INSTANCE=1
  fi
  [[ "$LOCK_WAIT" =~ ^[0-9]+$ ]] || { err "new-db: NEW_DB_LOCK_WAIT must be a whole number of seconds"; exit 2; }
  [[ "$EXEC_TIMEOUT" =~ ^[0-9]+$ ]] || { err "new-db: NEW_DB_EXEC_TIMEOUT must be a whole number of seconds"; exit 2; }

  validate_name
  APPDIR="$SECRETS_ROOT/$APP"
  JOBDIR="$JOB_SECRETS_ROOT/$APP"
  log "start"
  take_lock
  ERRF="$(mktemp)"
  check_healthy
  preflight
  ensure_appdir
  apply_postgres
  apply_redis
  apply_jobs
  log "end rc=0"
  info "new-db: done $APP"
}

main "$@"
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/data/new-db.sh

# BEGIN-PAYLOAD platform/data/notifs-key.sh
payload_notifs_key_sh() {
  cat <<'PLATFORM_PAYLOAD_EOF'
#!/bin/bash -p
# notifs-key.sh: store one app's 4irl-notifs key set in its host-side secrets directory. Installed by install-data.sh to
# /opt/platform/data/notifs-key.sh (root:root 0755) and run by the `platform notifs-key <app>` dispatcher as the deploy
# user (the same user and secrets root as new-db.sh).
#
# Usage: notifs-key.sh <app>      (stdin: 4 lines - key, access client id, access client secret, base URL)
# Exit: 0 written | 1 refused or failed | 2 usage error. A refusal writes nothing and leaves an existing key set untouched.
# A failure during the final rename phase names the failing file and may leave new credentials beside the old key (the key
# is renamed last); the next successful run converges.
#
# Files, in <secrets root>/<app>/ (mode 0440 via umask 227, group inherited from the setgid secrets root, so no chgrp or
# chmod runs): notifs-key, notifs-access-client-id, notifs-access-client-secret, notifs-base-url. Every file is written to
# a temp file in the same directory first and then renamed; the key is renamed last, so a reader that sees a new key
# always finds the matching credentials already in place.
#
# Refuses (non-zero, nothing written): a name failing the app-name rule, an app with no registry entry (it has never
# deployed), a registry app.yaml without `notifs: true`, a key not matching ^dak_[A-Za-z0-9_-]{43}$, a base URL that is
# not https://, an empty or whitespace-bearing client id or secret, a missing or symlinked secrets directory, a stdin that
# is not exactly 4 lines or does not arrive within the timeout.
#
# Output: only sha256(key) on stdout. The key and the client credentials never appear in an argv, a log line or an error.
#
# Logging: a timestamped line per phase start and end (rc and duration) on stderr and through `logger -t platform`.
#
# Env overrides (tests only; the dispatcher runs this script with a scrubbed environment):
# NOTIFS_KEY_SECRETS_ROOT (default /var/lib/platform/secrets), NOTIFS_KEY_REGISTRY_ROOT (default
# /var/lib/platform/registry), NOTIFS_KEY_LOCK_DIR (default /var/lib/platform/locks), NOTIFS_KEY_LOCK_WAIT (seconds,
# default 30), NOTIFS_KEY_STDIN_TIMEOUT (seconds per stdin line, default 10).
set -euo pipefail

export LC_ALL=C

readonly APP_RE='^[a-z][a-z0-9-]{1,30}$'
readonly KEY_RE='^dak_[A-Za-z0-9_-]{43}$'
readonly CRED_RE='^[^[:space:]]{1,512}$'
readonly URL_RE='^https://[^[:space:]]{1,500}$'
SECRETS_ROOT="${NOTIFS_KEY_SECRETS_ROOT:-/var/lib/platform/secrets}"
REGISTRY_ROOT="${NOTIFS_KEY_REGISTRY_ROOT:-/var/lib/platform/registry}"
LOCK_DIR="${NOTIFS_KEY_LOCK_DIR:-/var/lib/platform/locks}"
LOCK_WAIT="${NOTIFS_KEY_LOCK_WAIT:-30}"
STDIN_TIMEOUT="${NOTIFS_KEY_STDIN_TIMEOUT:-10}"

APP=""
APPDIR=""
LOCKFD=""
START=$SECONDS
TMPFILES=()

err() { printf '%s\n' "$1" >&2; }

log() {
  printf '%s notifs-key app=%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${APP:-?}" "$*" >&2
  logger -t platform -- "notifs-key app=${APP:-?} $*" 2>/dev/null || true
}

# die <message>: a refusal; nothing was written (or, after the rename phase started, the failed step is named).
die() {
  err "notifs-key: $1"
  log "refused: $1 dur=$((SECONDS - START))s"
  exit 1
}

# shellcheck disable=SC2329,SC2317 # invoked through the EXIT trap
cleanup() {
  local f
  for f in "${TMPFILES[@]}"; do rm -f -- "$f"; done
  return 0
}
trap cleanup EXIT

# read_input: the 4 stdin lines into KEY, CID, CSEC, BASE. Each read is bounded by STDIN_TIMEOUT; a fifth line refuses.
read_input() {
  local extra
  log "phase=stdin start timeout=${STDIN_TIMEOUT}s"
  IFS= read -r -t "$STDIN_TIMEOUT" KEY || die "stdin did not deliver the key line (missing or timed out)"
  IFS= read -r -t "$STDIN_TIMEOUT" CID || die "stdin did not deliver the access client id line"
  IFS= read -r -t "$STDIN_TIMEOUT" CSEC || die "stdin did not deliver the access client secret line"
  IFS= read -r -t "$STDIN_TIMEOUT" BASE || die "stdin did not deliver the base URL line"
  extra=""
  if IFS= read -r -t 1 extra; then
    die "stdin carries more than 4 lines"
  elif [ -n "$extra" ]; then
    die "stdin carries more than 4 lines (unterminated fifth line)"
  fi
  log "phase=stdin end rc=0"
}

validate_input() {
  [[ "$KEY" =~ $KEY_RE ]] || die "the key is not a dak_ key (want $KEY_RE)"
  [[ "$CID" =~ $CRED_RE ]] || die "the access client id is empty or malformed"
  [[ "$CSEC" =~ $CRED_RE ]] || die "the access client secret is empty or malformed"
  [[ "$BASE" =~ $URL_RE ]] || die "the base URL must start with https://"
}

# check_registry: the app has deployed (registry entry exists) and its registry app.yaml opts in with notifs: true.
check_registry() {
  local dir="$REGISTRY_ROOT/$APP" f
  [ -d "$REGISTRY_ROOT" ] && [ ! -L "$REGISTRY_ROOT" ] || die "the registry root is missing or not a directory"
  [ -d "$dir" ] && [ ! -L "$dir" ] || die "app '$APP' has no registry entry (it has never deployed)"
  f="$dir/app.yaml"
  [ -f "$f" ] && [ ! -L "$f" ] || die "app '$APP' has no registry app.yaml"
  [ "$(grep -c '^notifs:' "$f" || true)" = "1" ] || die "app '$APP' must have exactly one notifs: line in its registry app.yaml"
  grep -qxE 'notifs:[[:space:]]+true[[:space:]]*' "$f" || die "app '$APP' does not declare notifs: true"
}

take_lock() {
  local lock old
  [ -d "$LOCK_DIR" ] && [ ! -L "$LOCK_DIR" ] || die "the lock directory $LOCK_DIR is missing or not a directory: run \`make host-data HOST=<alias> ARGS=install\`"
  lock="$LOCK_DIR/$APP.lock"
  [ ! -L "$lock" ] || die "the lock path $lock is a symlink"
  old="$(umask)"
  umask 077
  { exec {LOCKFD}>>"$lock"; } 2>/dev/null || { umask "$old"; die "cannot open the lock file $lock"; }
  umask "$old"
  log "phase=lock start wait=${LOCK_WAIT}s"
  if ! flock -w "$LOCK_WAIT" "$LOCKFD"; then
    die "another operation for '$APP' holds the lock after ${LOCK_WAIT}s"
  fi
  log "phase=lock end rc=0"
}

# stage <name> <value>: a temp file in the app directory (umask 227 gives 0440), named by name and pid.
stage() {
  local name="$1" value="$2" tmp
  tmp="$APPDIR/.tmp.$name.$$"
  TMPFILES+=("$tmp")
  (
    umask 227
    set -C
    printf '%s' "$value" >"$tmp"
  ) || die "cannot write a temp file in $APPDIR"
}

# place <name>: atomic rename of the staged temp file over the secret.
place() {
  mv -f -- "$APPDIR/.tmp.$1.$$" "$APPDIR/$1" || die "cannot move $1 into place in $APPDIR (rename phase failed; new credentials may sit beside the old key, rerun to converge)"
}

write_files() {
  local n
  log "phase=write start"
  [ -d "$APPDIR" ] && [ ! -L "$APPDIR" ] || die "the secrets directory for '$APP' is missing or a symlink: run \`platform new-db $APP\` first"
  for n in notifs-key notifs-access-client-id notifs-access-client-secret notifs-base-url; do
    [ ! -L "$APPDIR/$n" ] || die "secret path $APPDIR/$n is a symlink"
    [ ! -e "$APPDIR/$n" ] || [ -f "$APPDIR/$n" ] || die "secret path $APPDIR/$n is not a regular file"
  done
  stage notifs-key "$KEY"
  stage notifs-access-client-id "$CID"
  stage notifs-access-client-secret "$CSEC"
  stage notifs-base-url "$BASE"
  # The key last: a reader that sees the new key finds the matching credentials already in place.
  place notifs-access-client-id
  place notifs-access-client-secret
  place notifs-base-url
  place notifs-key
  log "phase=write end rc=0"
}

main() {
  [ "$#" -eq 1 ] || { err "usage: notifs-key.sh <app>"; exit 2; }
  APP="$1"
  [[ "$LOCK_WAIT" =~ ^[0-9]+$ ]] || { err "notifs-key: NOTIFS_KEY_LOCK_WAIT must be a whole number of seconds"; exit 2; }
  [[ "$STDIN_TIMEOUT" =~ ^[1-9][0-9]*$ ]] || { err "notifs-key: NOTIFS_KEY_STDIN_TIMEOUT must be a positive whole number of seconds"; exit 2; }
  [[ "$APP" =~ $APP_RE ]] || { err "notifs-key: invalid app name (want $APP_RE)"; exit 2; }
  APPDIR="$SECRETS_ROOT/$APP"
  log "start"
  read_input
  validate_input
  check_registry
  take_lock
  # Re-check under the lock: the registry entry may have changed while waiting.
  check_registry
  write_files
  log "end rc=0 dur=$((SECONDS - START))s"
  printf '%s\n' "$(printf '%s' "$KEY" | sha256sum | cut -d' ' -f1)"
}

main "$@"
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/data/notifs-key.sh

# BEGIN-PAYLOAD platform/data/platform-notifs-key.sh
payload_platform_notifs_key_sh() {
  cat <<'PLATFORM_PAYLOAD_EOF'
#!/bin/bash -p
# platform-notifs-key.sh: store the platform's own 4irl-notifs key set (identity apps_platform, shared by the status
# alerter, the jobs runner and the nightly backup) in the platform key directory. Installed by install-data.sh to
# /opt/platform/data/platform-notifs-key.sh (root:root 0755) and run by the `platform platform-notifs-key` dispatcher
# verb as the deploy user. Mirrors notifs-key.sh but has no app argument and no registry check.
#
# Usage: platform-notifs-key.sh      (no arguments; stdin: 4 lines - key, access client id, access client secret, base URL)
# Exit: 0 written | 1 refused or failed | 2 usage error. A refusal writes nothing and leaves an existing key set untouched.
# A failure during the final rename phase names the failing file and may leave new credentials beside the old key (the key
# is renamed last); the next successful run converges.
#
# Files, in the key directory (/var/lib/platform/notifs, deploy:64324 2750, made by install-data.sh; mode 0640 via umask
# 027, group inherited from the setgid directory, so no chgrp or chmod runs): notifs-key, notifs-access-client-id,
# notifs-access-client-secret, notifs-base-url. Every file is written to a temp file in the same directory first and then
# renamed; the key is renamed last, so a reader that sees a new key always finds the matching credentials in place.
# This helper never touches /var/lib/platform/secrets/<app>/.
#
# Refuses (non-zero, nothing written): any argument, a key not matching ^dak_[A-Za-z0-9_-]{43}$, a base URL that is not
# https://, an empty or whitespace-bearing client id or secret, a missing or symlinked key directory, a stdin that is not
# exactly 4 lines or does not arrive within the timeout.
#
# Output: only sha256(key) on stdout. The key and the client credentials never appear in an argv, a log line or an error.
#
# Logging: a timestamped line per phase start and end (rc and duration) on stderr and through `logger -t platform`.
#
# Env overrides (tests only; the dispatcher runs this script with a scrubbed environment):
# PLATFORM_NOTIFS_DIR (default /var/lib/platform/notifs), PLATFORM_NOTIFS_LOCK_DIR (default /var/lib/platform/locks),
# PLATFORM_NOTIFS_LOCK_WAIT (seconds, default 30), PLATFORM_NOTIFS_STDIN_TIMEOUT (seconds per stdin line, default 10).
set -euo pipefail

export LC_ALL=C

readonly KEY_RE='^dak_[A-Za-z0-9_-]{43}$'
readonly CRED_RE='^[^[:space:]]{1,512}$'
readonly URL_RE='^https://[^[:space:]]{1,500}$'
KEY_DIR="${PLATFORM_NOTIFS_DIR:-/var/lib/platform/notifs}"
LOCK_DIR="${PLATFORM_NOTIFS_LOCK_DIR:-/var/lib/platform/locks}"
LOCK_WAIT="${PLATFORM_NOTIFS_LOCK_WAIT:-30}"
STDIN_TIMEOUT="${PLATFORM_NOTIFS_STDIN_TIMEOUT:-10}"

LOCKFD=""
START=$SECONDS
TMPFILES=()

err() { printf '%s\n' "$1" >&2; }

log() {
  printf '%s platform-notifs-key %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2
  logger -t platform -- "platform-notifs-key $*" 2>/dev/null || true
}

# die <message>: a refusal; nothing was written (or, after the rename phase started, the failed step is named).
die() {
  err "platform-notifs-key: $1"
  log "refused: $1 dur=$((SECONDS - START))s"
  exit 1
}

# shellcheck disable=SC2329,SC2317 # invoked through the EXIT trap
cleanup() {
  local f
  for f in "${TMPFILES[@]}"; do rm -f -- "$f"; done
  return 0
}
trap cleanup EXIT

# read_input: the 4 stdin lines into KEY, CID, CSEC, BASE. Each read is bounded by STDIN_TIMEOUT; a fifth line refuses.
read_input() {
  local extra
  log "phase=stdin start timeout=${STDIN_TIMEOUT}s"
  IFS= read -r -t "$STDIN_TIMEOUT" KEY || die "stdin did not deliver the key line (missing or timed out)"
  IFS= read -r -t "$STDIN_TIMEOUT" CID || die "stdin did not deliver the access client id line"
  IFS= read -r -t "$STDIN_TIMEOUT" CSEC || die "stdin did not deliver the access client secret line"
  IFS= read -r -t "$STDIN_TIMEOUT" BASE || die "stdin did not deliver the base URL line"
  extra=""
  if IFS= read -r -t 1 extra; then
    die "stdin carries more than 4 lines"
  elif [ -n "$extra" ]; then
    die "stdin carries more than 4 lines (unterminated fifth line)"
  fi
  log "phase=stdin end rc=0"
}

validate_input() {
  [[ "$KEY" =~ $KEY_RE ]] || die "the key is not a dak_ key (want $KEY_RE)"
  [[ "$CID" =~ $CRED_RE ]] || die "the access client id is empty or malformed"
  [[ "$CSEC" =~ $CRED_RE ]] || die "the access client secret is empty or malformed"
  [[ "$BASE" =~ $URL_RE ]] || die "the base URL must start with https://"
}

take_lock() {
  local lock old
  [ -d "$LOCK_DIR" ] && [ ! -L "$LOCK_DIR" ] || die "the lock directory $LOCK_DIR is missing or not a directory: run \`make host-data HOST=<alias> ARGS=install\`"
  lock="$LOCK_DIR/platform-notifs.lock"
  [ ! -L "$lock" ] || die "the lock path $lock is a symlink"
  old="$(umask)"
  umask 077
  { exec {LOCKFD}>>"$lock"; } 2>/dev/null || { umask "$old"; die "cannot open the lock file $lock"; }
  umask "$old"
  log "phase=lock start wait=${LOCK_WAIT}s"
  if ! flock -w "$LOCK_WAIT" "$LOCKFD"; then
    die "another platform-notifs-key run holds the lock after ${LOCK_WAIT}s"
  fi
  log "phase=lock end rc=0"
}

# stage <name> <value>: a temp file in the key directory (umask 027 gives 0640), named by name and pid.
stage() {
  local name="$1" value="$2" tmp
  tmp="$KEY_DIR/.tmp.$name.$$"
  TMPFILES+=("$tmp")
  (
    umask 027
    set -C
    printf '%s' "$value" >"$tmp"
  ) || die "cannot write a temp file in $KEY_DIR"
}

# place <name>: atomic rename of the staged temp file over the secret.
place() {
  mv -f -- "$KEY_DIR/.tmp.$1.$$" "$KEY_DIR/$1" || die "cannot move $1 into place in $KEY_DIR (rename phase failed; new credentials may sit beside the old key, rerun to converge)"
}

write_files() {
  local n
  log "phase=write start"
  [ -d "$KEY_DIR" ] && [ ! -L "$KEY_DIR" ] || die "the key directory $KEY_DIR is missing or a symlink: run \`make host-data HOST=<alias> ARGS=install\`"
  for n in notifs-key notifs-access-client-id notifs-access-client-secret notifs-base-url; do
    [ ! -L "$KEY_DIR/$n" ] || die "secret path $KEY_DIR/$n is a symlink"
    [ ! -e "$KEY_DIR/$n" ] || [ -f "$KEY_DIR/$n" ] || die "secret path $KEY_DIR/$n is not a regular file"
  done
  stage notifs-key "$KEY"
  stage notifs-access-client-id "$CID"
  stage notifs-access-client-secret "$CSEC"
  stage notifs-base-url "$BASE"
  # The key last: a reader that sees the new key finds the matching credentials already in place.
  place notifs-access-client-id
  place notifs-access-client-secret
  place notifs-base-url
  place notifs-key
  log "phase=write end rc=0"
}

main() {
  [ "$#" -eq 0 ] || { err "usage: platform-notifs-key.sh (no arguments)"; exit 2; }
  [[ "$LOCK_WAIT" =~ ^[0-9]+$ ]] || { err "platform-notifs-key: PLATFORM_NOTIFS_LOCK_WAIT must be a whole number of seconds"; exit 2; }
  [[ "$STDIN_TIMEOUT" =~ ^[1-9][0-9]*$ ]] || { err "platform-notifs-key: PLATFORM_NOTIFS_STDIN_TIMEOUT must be a positive whole number of seconds"; exit 2; }
  log "start"
  read_input
  validate_input
  take_lock
  write_files
  log "end rc=0 dur=$((SECONDS - START))s"
  printf '%s\n' "$(printf '%s' "$KEY" | sha256sum | cut -d' ' -f1)"
}

main "$@"
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/data/platform-notifs-key.sh

# BEGIN-PAYLOAD platform/data/rm-db.sh
payload_rm_db_sh() {
  cat <<'PLATFORM_PAYLOAD_EOF'
#!/bin/bash -p
# rm-db.sh: remove one retired app completely: its containers, registry entry, Redis keys and user, Postgres database and
# role, secret files, deploy state and local images. Installed by install-data.sh to /opt/platform/data/rm-db.sh
# (root:root 0755) and run ONLY from an admin session as root (`make host-app-rm`, over ssh with sudo -n). It is not
# reachable through `platform` or `platform-login`, so a leaked CI credential can never destroy data.
#
# Usage: rm-db.sh <app> --confirm <app> [--stop]
# Exit: 0 done | 1 refused or failed (the phase is named; a re-run converges) | 2 usage error
#
# Remove apps/<name>/ by PR first (so nothing redeploys it), then run this. R2 snapshots keep the data until the
# backup retention prunes them; the jobs-status history stays.
#
# Order (every step is idempotent, so a re-run after a failure at any step completes):
#   1. Name validation (APP_RE, the installed reserved-names list, the Postgres identifier rule), and --confirm must equal
#      the app name. Both refuse before any docker call or file change.
#   2. The per-app lock <lock dir>/<app>.lock, the lock new-db.sh and deploy.sh take (restore.sh's take_app_lock): the lock
#      dir is root-owned and sticky and the deploy user also writes it there, so a missing lock is created with noclobber
#      (O_EXCL, mode 0666) and the lock is taken with flock -n on a READ-ONLY descriptor. A held lock exits 1.
#   3. Containers carrying the platform.app=<app> label (a leftover app-<app>-old counts): refused unless --stop, which
#      removes every one of them first. Volumes labelled platform.app=<app> (declared app volumes) are checked at the same
#      time: also refused without --stop (naming them), and with --stop deleted after the containers, listed first.
#      Every refusal happens before any change.
#   4. The registry dir (the jobs runner stops scheduling the app) and the app's Traefik route file
#      <routes dir>/app-<app>.yml (written by platform deploy; absent is fine).
#   5. Redis: every <app>:* key by admin SCAN plus DEL, then ACL DELUSER and ACL SAVE.
#   6. Postgres: DROP DATABASE ... WITH (FORCE), then DROP ROLE.
#   7. secrets/<app>, job-secrets/<app>, the deploy state and the app's local images (this app's repository only). The
#      secrets go after the data stores so new-db's preflight never sees an object without its secret.
#   8. A final re-scan of everything above: exit 1 naming whatever remains.
# Deletes under the deploy-owned dirs run as the deploy user (runuser), never as root following a deploy-controlled path.
#
# Logging: a timestamped line per phase start and end (rc and duration) on stderr and through `logger -t platform`; docker
# error text is logged. Every docker call runs under `timeout`.
#
# Env overrides (tests only, honoured only with RM_DB_TESTING=1): RM_DB_PG_CONTAINER / RM_DB_REDIS_CONTAINER (default platform-data-postgres /
# platform-data-redis), RM_DB_RESERVED_NAMES (/opt/platform/data/reserved-names.txt), RM_DB_SECRETS_ROOT
# (/var/lib/platform/secrets), RM_DB_JOB_SECRETS_ROOT (/var/lib/platform/job-secrets), RM_DB_STATE_ROOT
# (/var/lib/platform/deploy), RM_DB_REGISTRY_ROOT (/var/lib/platform/registry), RM_DB_LOCK_DIR (/var/lib/platform/locks),
# RM_DB_ROUTES_DIR (/opt/platform/ingress/dynamic, where platform deploy writes app-<app>.yml),
# RM_DB_IMAGE_NS (ghcr.io/gpropersi/apps), RM_DB_REDIS_CTR_ADMIN_FILE (the admin file as the Redis container sees it),
# RM_DB_AS_DEPLOY (the command prefix that runs a delete as the deploy user; default "runuser -u deploy --"),
# RM_DB_EXEC_TIMEOUT (seconds per external call, default 30).
set -euo pipefail

export LC_ALL=C

# The RM_DB_* overrides are test hooks and this script runs as root: they are honoured ONLY with RM_DB_TESTING=1 and are
# otherwise unset (named in a warning, never their values), so a leaked environment cannot redirect a root run or switch
# off the run-as-deploy prefix.
if [ "${RM_DB_TESTING:-}" != "1" ]; then
  dropped=""
  for v in $(compgen -v RM_DB_); do
    unset "$v"
    dropped="$dropped $v"
  done
  if [ -n "$dropped" ]; then echo "WARN: ignoring test overrides without RM_DB_TESTING=1:$dropped" >&2; fi
  unset dropped v
fi

readonly APP_RE='^[a-z][a-z0-9-]{1,30}$'
PG="${RM_DB_PG_CONTAINER:-platform-data-postgres}"
REDIS="${RM_DB_REDIS_CONTAINER:-platform-data-redis}"
RESERVED_FILE="${RM_DB_RESERVED_NAMES:-/opt/platform/data/reserved-names.txt}"
SECRETS_ROOT="${RM_DB_SECRETS_ROOT:-/var/lib/platform/secrets}"
JOB_SECRETS_ROOT="${RM_DB_JOB_SECRETS_ROOT:-/var/lib/platform/job-secrets}"
STATE_ROOT="${RM_DB_STATE_ROOT:-/var/lib/platform/deploy}"
REGISTRY_ROOT="${RM_DB_REGISTRY_ROOT:-/var/lib/platform/registry}"
LOCK_DIR="${RM_DB_LOCK_DIR:-/var/lib/platform/locks}"
ROUTES_DIR="${RM_DB_ROUTES_DIR:-/opt/platform/ingress/dynamic}"
IMAGE_NS="${RM_DB_IMAGE_NS:-ghcr.io/gpropersi/apps}"
REDIS_CTR_ADMIN_FILE="${RM_DB_REDIS_CTR_ADMIN_FILE:-/etc/platform/redis-admin.password}"
EXEC_TIMEOUT="${RM_DB_EXEC_TIMEOUT:-30}"
DEPLOY_PREFIX="${RM_DB_AS_DEPLOY-runuser -u deploy --}"

# Runs redis-cli as the admin user inside the Redis container; identical to new-db.sh's REDIS_ADMIN_SNIPPET (a test
# compares the copies). The password is read from the mounted file inside the container, one trailing newline stripped,
# and handed over through REDISCLI_AUTH: never in an argv.
# shellcheck disable=SC2016 # expanded by the shell inside the container
readonly REDIS_ADMIN_SNIPPET='f="$1"; shift; pw="$(cat "$f"; printf x)"; pw="${pw%x}"; nl="$(printf "\nx")"; nl="${nl%x}"; case "$pw" in *"$nl") pw="${pw%"$nl"}" ;; esac; REDISCLI_AUTH="$pw" exec redis-cli --user admin --no-auth-warning "$@"'

# One SCAN page per call: deletes (or only counts) the keys of one app. Prints the next cursor, then the page's key count.
# Double quotes outside, single quotes inside: redis-cli splits the line like a shell would.
# shellcheck disable=SC2016
readonly SCAN_SCRIPT="local r=redis.call('SCAN',ARGV[1],'MATCH',ARGV[2],'COUNT',1000) local n=0 for _,k in ipairs(r[2]) do if ARGV[3]=='del' then redis.call('DEL',k) end n=n+1 end return {r[1],n}"

APP=""
CONFIRM=""
STOP=0
PGROLE=""
ERRF=""
LOCKFD=""
PHASE_OUT=""
IMAGE_REPO=""
DEPLOY_RUN=()

info() { printf '%s\n' "$1"; }
err() { printf '%s\n' "$1" >&2; }

log() {
  printf '%s rm-db app=%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${APP:-?}" "$*" >&2
  logger -t platform -- "rm-db app=${APP:-?} $*" 2>/dev/null || true
}

# die <message> [rc]: a refusal (nothing was changed by this step).
die() {
  err "rm-db: $1"
  log "refused: $1"
  exit "${2:-1}"
}

# shellcheck disable=SC2329,SC2317 # invoked through the EXIT trap
cleanup() {
  [ -z "$ERRF" ] || rm -f -- "$ERRF"
  return 0
}
trap cleanup EXIT

# phase <name> <stdin text> <cmd...>: runs the command under timeout with the text on stdin; sets PHASE_OUT to stdout.
# A non-zero rc (124 = timeout) exits 1 naming the phase.
phase() {
  local name="$1" input="$2" rc=0 start errtext
  shift 2
  log "phase=$name start"
  start=$SECONDS
  : >"$ERRF"
  PHASE_OUT="$(timeout "$EXEC_TIMEOUT" "$@" 2>"$ERRF" <<<"$input")" || rc=$?
  if [ "$rc" -ne 0 ]; then
    errtext="$(head -c 2000 "$ERRF" | tr '\n' ' ')"
    if [ "$rc" -eq 124 ]; then
      log "phase=$name end rc=124 dur=$((SECONDS - start))s FAILED timed out after ${EXEC_TIMEOUT}s"
    else
      log "phase=$name end rc=$rc dur=$((SECONDS - start))s FAILED err=${errtext:-none}"
    fi
    err "rm-db: phase '$name' failed (rc $rc); fix the cause and re-run, it converges. Removal may be partial."
    exit 1
  fi
  log "phase=$name end rc=0 dur=$((SECONDS - start))s"
}

pg_phase() { # <name> <db> <sql>
  phase "$1" "$3" docker exec -i "$PG" psql -X -U postgres -d "$2" -At -v ON_ERROR_STOP=1
}

redis_phase() { # <name> <command text>
  phase "$1" "$2" docker exec -i "$REDIS" sh -c "$REDIS_ADMIN_SNIPPET" sh "$REDIS_CTR_ADMIN_FILE"
}

# ---- 1. arguments and name validation (before any docker call or file change) ----

parse_args() {
  [ "$#" -ge 1 ] || { err "usage: rm-db.sh <app> --confirm <app> [--stop]"; exit 2; }
  APP="$1"
  shift
  local have_confirm=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --confirm)
        [ "$#" -ge 2 ] && [ "$have_confirm" -eq 0 ] || { err "usage: rm-db.sh <app> --confirm <app> [--stop]"; exit 2; }
        CONFIRM="$2"
        have_confirm=1
        shift 2
        ;;
      --stop)
        STOP=1
        shift
        ;;
      *)
        err "usage: rm-db.sh <app> --confirm <app> [--stop]"
        exit 2
        ;;
    esac
  done
  [ "$have_confirm" -eq 1 ] || { err "rm-db: --confirm <app> is required: type the app name again to confirm the removal"; exit 2; }
  [[ "$EXEC_TIMEOUT" =~ ^[0-9]+$ ]] || { err "rm-db: RM_DB_EXEC_TIMEOUT must be a whole number of seconds"; exit 2; }
}

validate_name() {
  local line reserved=""
  [[ "$APP" =~ $APP_RE ]] || die "invalid app name (want $APP_RE)" 1
  [ "$CONFIRM" = "$APP" ] || die "--confirm '$CONFIRM' does not match the app name '$APP'; nothing was changed" 1
  if [ ! -r "$RESERVED_FILE" ] || [ ! -f "$RESERVED_FILE" ]; then
    die "the reserved-names list is missing or unreadable ($RESERVED_FILE): run \`make host-data HOST=<alias> ARGS=install\`" 1
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    case "$line" in '' | '#'*) continue ;; esac
    reserved+="$line"$'\n'
    [ "$line" != "$APP" ] || die "the name '$APP' is reserved (a platform object, never an app)" 1
  done <"$RESERVED_FILE"
  [ -n "$reserved" ] || die "the reserved-names list has no entries ($RESERVED_FILE): run \`make host-data HOST=<alias> ARGS=install\`" 1
  PGROLE="${APP//-/_}"
  case "$PGROLE" in
    pg_* | postgres | template0 | template1 | public) die "the name '$APP' maps to the refused Postgres identifier '$PGROLE'" 1 ;;
    *) ;;
  esac
  IMAGE_REPO="$IMAGE_NS/$APP"
  if [ -n "$DEPLOY_PREFIX" ]; then read -r -a DEPLOY_RUN <<<"$DEPLOY_PREFIX"; fi
}

# ---- 2. lock ----

take_lock() {
  local lock root
  for root in "$SECRETS_ROOT" "$JOB_SECRETS_ROOT" "$STATE_ROOT" "$REGISTRY_ROOT"; do
    [ -d "$root" ] && [ ! -L "$root" ] || die "the root $root is missing or not a directory: run the installers (host-data, host-deploy-user, host-jobs)" 1
  done
  [ -d "$LOCK_DIR" ] && [ ! -L "$LOCK_DIR" ] || die "the lock directory $LOCK_DIR is missing or not a directory: run \`make host-data HOST=<alias> ARGS=install\`" 1
  lock="$LOCK_DIR/$APP.lock"
  [ ! -L "$lock" ] || die "the lock path $lock is a symlink" 1
  # The lock dir is sticky (the deploy user creates its own lock files there), so root never opens one with O_CREAT: a
  # missing lock is created with noclobber (O_EXCL, never follows a symlink; mode 0666 so the deploy user can still open
  # it for append) and the lock is then taken on a READ-ONLY descriptor (flock needs no write access).
  if [ ! -e "$lock" ]; then (umask 0111 && set -o noclobber && : >"$lock") 2>/dev/null || true; fi
  [ -f "$lock" ] && [ ! -L "$lock" ] || die "the lock path $lock is not a regular file" 1
  exec {LOCKFD}<"$lock" || die "cannot open $lock" 1
  log "phase=lock start"
  if ! flock -n "$LOCKFD"; then
    log "phase=lock end rc=1 FAILED another operation holds $lock"
    err "rm-db: another operation (new-db, deploy, restore or rm-db) holds the lock for '$APP'. Nothing was changed."
    exit 1
  fi
  log "phase=lock end rc=0"
}

# ---- health (after the lock, before the steps; a precondition of steps 1-2, not a numbered step) ----

check_healthy() {
  local name
  for name in "$PG" "$REDIS"; do
    phase "health-$name" "" docker inspect --format '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$name"
    if [ "$PHASE_OUT" != "running|healthy" ]; then
      log "container $name is not healthy (${PHASE_OUT//[^A-Za-z0-9|_-]/?})"
      err "rm-db: phase 'health' failed: container $name is not running and healthy. Nothing was changed."
      exit 1
    fi
  done
}

# ---- steps 3-7 ----

# labelled_containers: sets PHASE_OUT to the names of every container (any state) with this app's label.
labelled_containers() {
  phase "$1" "" docker ps -a --filter "label=platform.app=$APP" --format '{{.Names}}'
}

# labelled_volumes: sets PHASE_OUT to the names of every volume with this app's label (an exact label match: another
# app's volume, even one whose name shares a prefix, and an unlabelled volume never appear).
labelled_volumes() {
  phase "$1" "" docker volume ls -q --filter "label=platform.app=$APP"
}

# step 3 (containers and volumes: refusals first)
step_containers() {
  local name found vols
  labelled_containers "containers-list"
  found="$PHASE_OUT"
  labelled_volumes "volumes-list"
  vols="$PHASE_OUT"
  # Every refusal happens here, before any change (the route file and registry entry go only after them).
  if [ "$STOP" -eq 0 ] && { [ -n "$found" ] || [ -n "$vols" ]; }; then
    if [ -n "$found" ]; then
      err "rm-db: containers carry the label platform.app=$APP:"
      while IFS= read -r name; do err "  $name"; done <<<"$found"
    fi
    if [ -n "$vols" ]; then
      err "rm-db: volumes carry the label platform.app=$APP (their files would be deleted):"
      while IFS= read -r name; do err "  $name"; done <<<"$vols"
    fi
    die "refusing to remove an app that has containers (a leftover app-$APP-old counts) or volumes; re-run with --stop to remove them first. Nothing was changed." 1
  fi
  [ -n "$found" ] || { info "already: no container labelled platform.app=$APP"; return 0; }
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    phase "container-rm" "" docker rm -f -v -- "$name"
    info "removed: container $name"
  done <<<"$found"
}

# step 3b: with --stop, the app's volumes go once its containers are gone (only reached with --stop: without it step 3 refused).
step_volumes() {
  local name found
  labelled_volumes "volumes-list"
  found="$PHASE_OUT"
  [ -n "$found" ] || { info "already: no volume labelled platform.app=$APP"; return 0; }
  info "will remove these volumes (their files are deleted):"
  while IFS= read -r name; do [ -z "$name" ] || info "  $name"; done <<<"$found"
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    phase "volume-rm" "" docker volume rm -- "$name"
    info "removed: volume $name"
  done <<<"$found"
}

# step 4
step_registry() {
  phase "registry-rm" "" "${DEPLOY_RUN[@]}" rm -rf -- "$REGISTRY_ROOT/$APP"
  info "removed: $REGISTRY_ROOT/$APP"
  # The route file is deploy-owned in a sticky directory: the delete runs as the deploy user, idempotent when absent.
  phase "route-rm" "" "${DEPLOY_RUN[@]}" rm -f -- "$ROUTES_DIR/app-$APP.yml"
  info "removed: $ROUTES_DIR/app-$APP.yml"
}

# redis_scan <del|count>: walks every page of the app's keys; sets SCAN_TOTAL to the number of keys seen.
redis_scan() {
  local mode="$1" cursor="0" n guard=0
  SCAN_TOTAL=0
  while :; do
    redis_phase "redis-scan-$mode" "EVAL \"$SCAN_SCRIPT\" 0 $cursor $APP:* $mode"
    cursor="$(sed -n '1p' <<<"$PHASE_OUT")"
    n="$(sed -n '2p' <<<"$PHASE_OUT")"
    if ! [[ "$cursor" =~ ^[0-9]+$ ]] || ! [[ "$n" =~ ^[0-9]+$ ]]; then
      log "phase=redis-scan-$mode unexpected reply"
      err "rm-db: phase 'redis-scan-$mode' failed: Redis did not return a cursor and a count (admin auth failed or Redis is loading)."
      exit 1
    fi
    SCAN_TOTAL=$((SCAN_TOTAL + n))
    [ "$cursor" != "0" ] || break
    guard=$((guard + 1))
    [ "$guard" -lt 1000000 ] || { err "rm-db: the Redis scan did not finish"; exit 1; }
  done
}

# step 5
step_redis() {
  redis_scan del
  info "removed: $SCAN_TOTAL Redis key(s) matching $APP:*"
  redis_phase "redis-acl-deluser" "ACL DELUSER $APP"
  [[ "$PHASE_OUT" =~ ^[01]$ ]] || { log "phase=redis-acl-deluser unexpected reply"; err "rm-db: phase 'redis-acl-deluser' failed: Redis did not reply 0 or 1. Re-run to converge."; exit 1; }
  redis_phase "redis-acl-save" "ACL SAVE"
  [ "$PHASE_OUT" = "OK" ] || { log "phase=redis-acl-save unexpected reply"; err "rm-db: phase 'redis-acl-save' failed: Redis did not reply OK. Re-run to converge."; exit 1; }
  info "removed: Redis user $APP"
}

# step 6
step_postgres() {
  pg_phase "postgres-drop-database" postgres "DROP DATABASE IF EXISTS \"$PGROLE\" WITH (FORCE);"
  pg_phase "postgres-drop-role" postgres "DROP ROLE IF EXISTS \"$PGROLE\";"
  info "removed: Postgres database and role $PGROLE"
}

# app_images: sets PHASE_OUT to "<id> <repo> <tag> <digest>" lines for this app's repository only.
app_images() {
  local line id repo tag dig out=""
  phase "$1" "" docker image ls --no-trunc --digests --format '{{.ID}} {{.Repository}} {{.Tag}} {{.Digest}}' "$IMAGE_REPO"
  while read -r id repo tag dig; do
    [ -n "$id" ] && [ "$repo" = "$IMAGE_REPO" ] || continue
    out+="$id $repo $tag $dig"$'\n'
  done <<<"$PHASE_OUT"
  line="${out%$'\n'}"
  PHASE_OUT="$line"
}

# step 7
step_files_and_images() {
  local p id repo tag dig ref listing
  for p in "$SECRETS_ROOT/$APP" "$JOB_SECRETS_ROOT/$APP" "$STATE_ROOT/$APP"; do
    phase "files-rm" "" "${DEPLOY_RUN[@]}" rm -rf -- "$p"
    info "removed: $p"
  done
  app_images "images-list"
  listing="$PHASE_OUT"
  while read -r id repo tag dig; do
    [ -n "$id" ] || continue
    if [ "$tag" != "<none>" ]; then
      ref="$repo:$tag"
    elif [ "$dig" != "<none>" ]; then
      ref="$repo@$dig"
    else
      continue # neither a tag nor a digest: cannot be named without touching every tag of the ID
    fi
    # A failure is judged by the final re-scan (an image already gone through a sibling tag is not an error).
    log "phase=image-rm start ref=$ref"
    if timeout "$EXEC_TIMEOUT" docker rmi -- "$ref" 2>"$ERRF" >/dev/null; then
      log "phase=image-rm end rc=0"
      info "removed: image $ref"
    else
      log "phase=image-rm end rc=1 err=$(head -c 500 "$ERRF" | tr '\n' ' ')"
    fi
  done <<<"$listing"
}

# ---- 8. final re-scan ----

final_scan() {
  local left="" p users pgout roles dbs
  labelled_containers "final-containers"
  [ -z "$PHASE_OUT" ] || left+="containers: ${PHASE_OUT//$'\n'/ }"$'\n'
  labelled_volumes "final-volumes"
  [ -z "$PHASE_OUT" ] || left+="volumes: ${PHASE_OUT//$'\n'/ }"$'\n'
  for p in "$REGISTRY_ROOT/$APP" "$ROUTES_DIR/app-$APP.yml" "$SECRETS_ROOT/$APP" "$JOB_SECRETS_ROOT/$APP" "$STATE_ROOT/$APP"; do
    if [ -e "$p" ] || [ -L "$p" ]; then left+="path: $p"$'\n'; fi
  done
  redis_scan count
  [ "$SCAN_TOTAL" -eq 0 ] || left+="redis keys: $SCAN_TOTAL matching $APP:*"$'\n'
  redis_phase "final-redis-users" "ACL USERS"
  users="$PHASE_OUT"
  grep -qxF -- "admin" <<<"$users" || { err "rm-db: phase 'final-redis-users' failed: Redis did not return its user list."; exit 1; }
  if grep -qxF -- "$APP" <<<"$users"; then left+="redis user: $APP"$'\n'; fi
  pg_phase "final-postgres" postgres "SELECT (SELECT count(*) FROM pg_roles WHERE rolname = '$PGROLE') || '|' || (SELECT count(*) FROM pg_database WHERE datname = '$PGROLE');"
  pgout="$PHASE_OUT"
  if ! [[ "$pgout" =~ ^([0-9]+)\|([0-9]+)$ ]]; then
    err "rm-db: phase 'final-postgres' failed: unexpected reply from psql."
    exit 1
  fi
  roles="${BASH_REMATCH[1]}"
  dbs="${BASH_REMATCH[2]}"
  [ "$roles" -eq 0 ] || left+="postgres role: $PGROLE"$'\n'
  [ "$dbs" -eq 0 ] || left+="postgres database: $PGROLE"$'\n'
  app_images "final-images"
  [ -z "$PHASE_OUT" ] || left+="images: ${PHASE_OUT//$'\n'/; }"$'\n'
  if [ -n "$left" ]; then
    log "FAILED final re-scan: something remains"
    err "rm-db: the final re-scan found what is left of '$APP':"
    while IFS= read -r p; do [ -z "$p" ] || err "  $p"; done <<<"$left"
    err "rm-db: fix the cause and re-run; each step is idempotent."
    exit 1
  fi
}

main() {
  parse_args "$@"
  validate_name
  log "start stop=$STOP"
  take_lock
  ERRF="$(mktemp)"
  check_healthy
  step_containers
  step_volumes
  step_registry
  step_redis
  step_postgres
  step_files_and_images
  final_scan
  log "end rc=0"
  info "rm-db: done $APP (R2 snapshots keep its data until the backup retention prunes them; jobs-status history stays)"
}

main "$@"
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/data/rm-db.sh

# connection_env: the platform-wide, non-secret connection contract (service names on the platform network).
connection_env() {
  printf '%s\n' 'PLATFORM_PG_HOST=postgres' 'PLATFORM_PG_PORT=5432' 'PLATFORM_REDIS_HOST=redis' 'PLATFORM_REDIS_PORT=6379'
}

# reserved_names: one reserved app name per line (comments and blank lines dropped), from the embedded list.
# shellcheck disable=SC2329 # reached through chk_redis_acl, which run_check invokes by name
reserved_names() { payload_reserved_names_txt | sed -e 's/#.*//' -e 's/[[:space:]]*$//' | grep -v '^$' || true; }

# ---- host inputs: each chk_* prints one line per problem (never a file's content) and always returns 0 ----

# file_meta <path>: "<uid>:<gid> <octal mode>".
file_meta() { priv stat -c '%u:%g %a' -- "$1"; }

# socket_gid: the numeric group of the Docker socket, from stat (not a docker call).
socket_gid() { stat -c '%g' -- "$SOCKET"; }

deploy_uid() { getent passwd deploy | cut -d: -f3; }

# read_secret <path>: sets SECRET to the file's content with exactly one trailing newline stripped. Never printed.
read_secret() {
  local raw
  raw="$(priv cat -- "$1" 2>/dev/null && printf x)" || return 1
  raw="${raw%x}"
  if [[ "$raw" == *$'\n' ]]; then raw="${raw%$'\n'}"; fi
  SECRET="$raw"
}

chk_deploy_user() {
  local uid
  if ! getent passwd deploy >/dev/null 2>&1; then
    echo "the deploy user does not exist: run \`make host-deploy-user HOST=<alias> ARGS=\"install --pubkey-file <path>\"\` first"
    return 0
  fi
  uid="$(deploy_uid)"
  [[ "$uid" =~ ^[0-9]+$ ]] || echo "cannot read the deploy user's numeric uid"
}

chk_network() {
  local desc
  desc="$(dk network inspect --format '{{.Driver}} {{.EnableIPv6}}' "$NETWORK" 2>/dev/null)" || { echo "network $NETWORK is missing: run \`make host-ingress HOST=<alias> ARGS=install\` first"; return 0; }
  [ "$desc" = "bridge false" ] || echo "network $NETWORK is '$desc', want 'bridge false' (a bridge with IPv6 off)"
}

# chk_admin_file <label> <path>: regular, not a symlink, root:ADMIN_GID 0640, non-empty and one line.
chk_admin_file() {
  local label="$1" p="$2" meta
  if ! priv test -e "$p"; then echo "$label admin password file missing: $p"; return 0; fi
  if priv test -L "$p"; then echo "$label admin password file is a symlink: $p"; return 0; fi
  if ! priv test -f "$p"; then echo "$label admin password file is not a regular file: $p"; return 0; fi
  meta="$(file_meta "$p")" || { echo "cannot stat the $label admin password file"; return 0; }
  [ "$meta" = "0:$ADMIN_GID 640" ] || echo "$label admin password file uid:gid/mode is '$meta', want '0:$ADMIN_GID 640' (owner root, group $ADMIN_GID, mode 0640)"
  if ! priv test -s "$p"; then echo "$label admin password file is empty"; return 0; fi
  read_secret "$p" || { echo "cannot read the $label admin password file"; return 0; }
  if [[ "$SECRET" == *$'\n'* ]]; then
    echo "$label admin password file has more than one line (one trailing newline is fine)"
  elif [ -z "$SECRET" ]; then
    echo "$label admin password file has no content"
  fi
}

# chk_group <gid> <label>: exists, no members, nobody's primary group, not the Docker socket's group.
chk_group() {
  local gid="$1" label="$2" entry egid members sgid accounts groups_all dup prim
  entry="$(getent group "$gid" || true)"
  egid=""
  members=""
  [ -z "$entry" ] || IFS=: read -r _ _ egid members <<<"$entry"
  if [ "$egid" != "$gid" ]; then
    echo "no group with gid $gid exists ($label); create it, see the instructions below"
    return 0
  fi
  [ -z "$members" ] || echo "$label group (gid $gid) has members; it must have none"
  # getent group <gid> shows only the first entry: a second entry with the same gid and a member must also fail.
  groups_all="$(getent group || true)"
  if [ -n "$groups_all" ]; then
    dup="$(awk -F: -v g="$gid" '$3 == g { n++; if ($4 != "") m++ } END { print (n + 0) " " (m + 0) }' <<<"$groups_all")"
    if [ "${dup%% *}" -gt 1 ] 2>/dev/null; then echo "more than one group entry carries gid $gid ($label group must be unique)"; fi
    if [ "${dup##* }" -gt 0 ] 2>/dev/null && [ -z "$members" ]; then echo "a group entry with gid $gid has members; it must have none"; fi
  fi
  accounts="$(getent passwd || true)"
  if [ -z "$accounts" ]; then
    echo "cannot list accounts to check the $label group is nobody's primary group"
  else
    prim=0
    awk -F: -v g="$gid" '$4 == g { f = 1 } END { exit f ? 0 : 1 }' <<<"$accounts" || prim=$?
    case "$prim" in
      0) echo "$label group (gid $gid) is an account's primary group" ;;
      1) ;;
      *) echo "cannot check the accounts' primary groups (awk failed)" ;;
    esac
  fi
  if sgid="$(socket_gid 2>/dev/null)" && [ "$sgid" = "$gid" ]; then
    echo "$label group (gid $gid) is the Docker socket's group"
  fi
}

chk_groups() { chk_group "$ADMIN_GID" "admin-secrets"; chk_group "$SECRETS_GID" "app-secrets"; chk_group "$JOBS_GID" "job-secrets"; }

# chk_path_kind <label> <path>: a symlink or a non-directory at a directory path fails closed.
chk_path_kind() {
  if priv test -L "$2"; then
    echo "$1 is a symlink: $2 (refusing to follow it)"
  elif priv test -e "$2" && ! priv test -d "$2"; then
    echo "$1 is not a directory: $2"
  fi
}

chk_secret_paths() {
  chk_path_kind "install directory" "$INSTALL_DIR"
  chk_path_kind "platform state directory" "$VAR_DIR"
  chk_path_kind "secrets root" "$SECRETS_DIR"
  chk_path_kind "job-secrets root" "$JOB_SECRETS_DIR"
  chk_path_kind "platform notifs key directory" "$NOTIFS_DIR"
  chk_path_kind "lock directory" "$LOCK_DIR"
}

# chk_secrets_dirs: owner/group/mode of the two directories (verify only; install creates or corrects them).
# shellcheck disable=SC2329 # invoked by name through run_check
chk_secrets_dirs() {
  local uid meta
  if [ ! -d "$VAR_DIR" ] || [ -L "$VAR_DIR" ]; then echo "$VAR_DIR is missing or not a directory"; else
    meta="$(file_meta "$VAR_DIR")" || meta="unreadable"
    [ "$meta" = "0:0 755" ] || echo "$VAR_DIR uid:gid/mode is '$meta', want '0:0 755'"
  fi
  uid="$(deploy_uid 2>/dev/null || true)"
  if [ ! -d "$SECRETS_DIR" ] || [ -L "$SECRETS_DIR" ]; then echo "$SECRETS_DIR is missing or not a directory"
  elif ! [[ "$uid" =~ ^[0-9]+$ ]]; then echo "cannot read the deploy user's uid to judge the secrets root owner"
  else
    meta="$(file_meta "$SECRETS_DIR")" || meta="unreadable"
    [ "$meta" = "$uid:$SECRETS_GID 2710" ] || echo "$SECRETS_DIR uid:gid/mode is '$meta', want '$uid:$SECRETS_GID 2710' (owner deploy, group $SECRETS_GID, setgid, mode 2710)"
  fi
  if [ ! -d "$JOB_SECRETS_DIR" ] || [ -L "$JOB_SECRETS_DIR" ]; then echo "$JOB_SECRETS_DIR is missing or not a directory"
  elif [[ "$uid" =~ ^[0-9]+$ ]]; then
    meta="$(file_meta "$JOB_SECRETS_DIR")" || meta="unreadable"
    [ "$meta" = "$uid:$JOBS_GID 2710" ] || echo "$JOB_SECRETS_DIR uid:gid/mode is '$meta', want '$uid:$JOBS_GID 2710' (owner deploy, group $JOBS_GID, setgid, mode 2710)"
  fi
  # The platform key directory is always checked; its four files only when present (empty before the first exchange).
  if [ ! -d "$NOTIFS_DIR" ] || [ -L "$NOTIFS_DIR" ]; then echo "$NOTIFS_DIR is missing or not a directory"
  elif [[ "$uid" =~ ^[0-9]+$ ]]; then
    local nf
    meta="$(file_meta "$NOTIFS_DIR")" || meta="unreadable"
    [ "$meta" = "$uid:$JOBS_GID 2750" ] || echo "$NOTIFS_DIR uid:gid/mode is '$meta', want '$uid:$JOBS_GID 2750' (owner deploy, group $JOBS_GID, setgid, mode 2750)"
    for nf in $NOTIFS_KEY_FILES; do
      if [ -L "$NOTIFS_DIR/$nf" ]; then echo "$NOTIFS_DIR/$nf is a symlink"
      elif [ -e "$NOTIFS_DIR/$nf" ]; then
        meta="$(file_meta "$NOTIFS_DIR/$nf")" || meta="unreadable"
        [ "$meta" = "$uid:$JOBS_GID 640" ] || echo "$NOTIFS_DIR/$nf uid:gid/mode is '$meta', want '$uid:$JOBS_GID 640' (owner deploy, group $JOBS_GID, mode 0640)"
      fi
    done
  fi
  if [ ! -d "$LOCK_DIR" ] || [ -L "$LOCK_DIR" ]; then echo "$LOCK_DIR is missing or not a directory"; return 0; fi
  meta="$(file_meta "$LOCK_DIR")" || meta="unreadable"
  [ "$meta" = "0:0 1777" ] || echo "$LOCK_DIR uid:gid/mode is '$meta', want '0:0 1777' (root-owned sticky lock directory)"
  local cl="$LOCK_DIR/_hostname-claims.lock"
  if [ -L "$cl" ]; then echo "$cl is a symlink"
  elif [ ! -e "$cl" ]; then echo "$cl is missing: run \`make host-data HOST=<alias> ARGS=install\`"
  elif [ ! -f "$cl" ]; then echo "$cl is not a regular file"
  else
    meta="$(file_meta "$cl")" || meta="unreadable"
    [ "$meta" = "0:0 666" ] || echo "$cl uid:gid/mode is '$meta', want '0:0 666' (root-owned host claims lock the deploy user opens for append)"
  fi
}

print_instructions() {
  err ""
  err "Create the host-side inputs yourself (nothing here writes a secret or edits /etc/group):"
  err "  sudo groupadd --gid $ADMIN_GID platform-data-admin     # once; no members, no account may use it as primary group"
  err "  sudo groupadd --gid $SECRETS_GID platform-app-secrets  # once; the same rules"
  err "  sudo groupadd --gid $JOBS_GID platform-job-secrets     # once; the same rules"
  err "  sudo install -d -m 0755 -o root -g root /etc/platform"
  err "  sudo install -m 0640 -o root -g $ADMIN_GID /dev/null $PG_ADMIN_FILE"
  err "  openssl rand -hex 24 | sudo tee $PG_ADMIN_FILE >/dev/null     # or paste your own single-line password"
  err "  sudo install -m 0640 -o root -g $ADMIN_GID /dev/null $REDIS_ADMIN_FILE"
  err "  openssl rand -hex 24 | sudo tee $REDIS_ADMIN_FILE >/dev/null"
  err "  (the deploy user and the platform network come from make host-deploy-user and make host-ingress)"
}

# ---- file helpers ----

# place_file <src> <dest> <mode>: copy, own as root, chmod, then atomic rename. Reports already/changed.
place_file() {
  local src="$1" dest="$2" mode="$3"
  LAST_PLACED=0
  if [ -f "$dest" ] && [ ! -L "$dest" ] && cmp -s "$src" "$dest" && [ "$(file_meta "$dest")" = "0:0 $mode" ]; then
    info "already: $dest"
    return 0
  fi
  # install replaces a pre-planted $dest.new instead of following it, and sets owner and mode in one step.
  priv install -m "$mode" -o root -g root -- "$src" "$dest.new"
  priv mv -f -- "$dest.new" "$dest"
  info "changed: $dest"
  CHANGED=1
  LAST_PLACED=1
}

# ensure_dir <dir> <uid> <gid> <mode>: create root:root 0755 when absent, then correct owner and mode of the directory
# itself only (never recursive, never touching what is inside). It does not itself reject a symlink or non-directory:
# the directories chk_path_kind covers are rejected earlier; the stamps directory is not, so install replaces a
# symlink there (the link only, never its target) before calling it.
ensure_dir() {
  local dir="$1" uid="$2" gid="$3" mode="$4" meta created=0 parent
  if ! priv test -d "$dir"; then
    # install -d sets the mode only on the last component: create a missing parent explicitly too (never an existing one)
    parent="$(dirname "$dir")"
    priv test -d "$parent" || priv install -d -m 0755 -o root -g root "$parent"
    priv install -d -m 0755 -o root -g root "$dir"
    created=1
  fi
  meta="$(file_meta "$dir")" || meta="unreadable"
  if [ "$meta" = "$uid:$gid $mode" ]; then
    if [ "$created" -eq 1 ]; then info "changed: $dir/"; CHANGED=1; else info "already: $dir/"; fi
    return 0
  fi
  priv chown "$uid:$gid" "$dir"
  priv chmod "$mode" "$dir"
  # GNU chmod keeps an existing setgid bit on a directory whatever the numeric mode, so a mode without one clears it.
  [ "${#mode}" -ge 4 ] || priv chmod ug-s "$dir"
  if [ "$created" -eq 1 ]; then info "changed: $dir/ (created as $uid:$gid $mode)"; else info "changed: $dir/ (was '$meta', now '$uid:$gid $mode')"; fi
  CHANGED=1
}

# ---- compose helpers ----

compose() { dk compose -p "$PROJECT" -f "$INSTALL_DIR/compose.yaml" "$@"; }

# stack_problems [run]: one line per container that is absent, not running or (without "run") not healthy.
stack_problems() {
  local only_run="${1:-}" name st state health
  for name in "$PG" "$REDIS"; do
    if ! st="$(dk inspect --format '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$name" 2>/dev/null)"; then
      echo "container $name does not exist"
      continue
    fi
    state="${st%%|*}"
    health="${st#*|}"
    if [ "$state" != "running" ]; then
      echo "$name is $state"
    elif [ -z "$only_run" ] && [ "$health" != "healthy" ]; then
      echo "$name is ${health:-without a health status}"
    fi
  done
}

wait_healthy() {
  local deadline problems
  deadline=$((SECONDS + HEALTH_TIMEOUT))
  while :; do
    problems="$(stack_problems)"
    if [ -z "$problems" ]; then
      info "healthy: both containers"
      return 0
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      err "$problems"
      die "the stack is not healthy after ${HEALTH_TIMEOUT}s (unhealthy: $(tr '\n' ';' <<<"$problems"))"
    fi
    sleep "$POLL"
  done
}

# ---- install ----

sysctl_payload() { printf '%s\n' 'vm.overcommit_memory = 1'; }

# install_overcommit: Redis wants vm.overcommit_memory=1 for background saves, and a plain `sysctl -w` reverts at the
# next boot. Write the drop-in (an existing /etc/sysctl.d is never touched) and set the live value only when it differs.
# shellcheck disable=SC2016 # expanded by the shell that sudo starts
install_overcommit() {
  local dir v
  dir="$(dirname "$SYSCTL_FILE")"
  priv test -d "$dir" || ensure_dir "$dir" 0 0 755
  sysctl_payload > "$TMP/sysctl.conf"
  place_file "$TMP/sysctl.conf" "$SYSCTL_FILE" 644
  v="$(priv cat -- "$OVERCOMMIT_FILE" 2>/dev/null)" || v=""
  if [ "$v" = "1" ]; then
    info "already: vm.overcommit_memory is 1"
    return 0
  fi
  if ! priv sh -c 'printf "1\n" > "$1"' sh "$OVERCOMMIT_FILE"; then
    warn "cannot set vm.overcommit_memory (is '${v:-unreadable}'): the drop-in is in place, so it applies at the next boot"
    return 0
  fi
  info "changed: vm.overcommit_memory set to 1 (was '${v:-unreadable}')"
  CHANGED=1
}

# ensure_claims_lock: the host-wide hostname-claims lock deploy.sh flocks (root-owned, mode 0666: the deploy user opens it
# for append, which is all flock needs, and the sticky lock directory stops it deleting or replacing root's file). Created
# with noclobber (O_EXCL, never follows a symlink); an existing correct file is left alone; a wrong owner or mode, a
# symlink or a non-regular file is refused (never repaired in place: root would follow a swapped-in symlink).
ensure_claims_lock() {
  local f="$LOCK_DIR/_hostname-claims.lock" meta
  if priv test -L "$f" || { priv test -e "$f" && ! priv test -f "$f"; }; then
    die "$f is a symlink or not a regular file: remove it by hand, then run this installer again"
  fi
  if ! priv test -e "$f"; then
    # shellcheck disable=SC2016 # $1 is expanded by the inner sh, not here
    priv sh -c 'umask 0111 && set -o noclobber && : >"$1"' sh "$f" || die "cannot create $f"
    info "changed: $f"
    CHANGED=1
    return 0
  fi
  meta="$(file_meta "$f")" || die "cannot examine $f"
  if [ "$meta" = "0:0 666" ]; then
    info "already: $f"
    return 0
  fi
  # never repair in place: a wrong owner means someone else owns the file and could swap it for a symlink between the
  # test above and a chown/chmod run as root
  die "$f uid:gid/mode is '$meta', want '0:0 666': remove it by hand, then run this installer again"
}

do_install() {
  local problems line uid stopped
  require_privilege
  TMP="$(mktemp -d)"

  problems="$(chk_deploy_user; chk_network; chk_admin_file Postgres "$PG_ADMIN_FILE"; chk_admin_file Redis "$REDIS_ADMIN_FILE"; chk_groups; chk_secret_paths)"
  if [ -n "$problems" ]; then
    while IFS= read -r line; do err "install-data: $line"; done <<<"$problems"
    print_instructions
    die "preconditions failed; nothing was installed and no mutating docker command was run"
  fi
  uid="$(deploy_uid)"

  payload_compose_yaml > "$TMP/compose.yaml"
  payload_pg_hba_conf > "$TMP/pg_hba.conf"
  payload_redis_entrypoint_sh > "$TMP/redis-entrypoint.sh"
  payload_reserved_names_txt > "$TMP/reserved-names.txt"
  payload_new_db_sh > "$TMP/new-db.sh"
  payload_rm_db_sh > "$TMP/rm-db.sh"
  payload_notifs_key_sh > "$TMP/notifs-key.sh"
  payload_platform_notifs_key_sh > "$TMP/platform-notifs-key.sh"
  connection_env > "$TMP/connection.env"

  ensure_dir "$INSTALL_DIR" 0 0 755
  # A new install directory means a first install: everything below is new, so recreate.
  [ "$CHANGED" -eq 0 ] || FORCE_RECREATE=1
  place_file "$TMP/compose.yaml" "$INSTALL_DIR/compose.yaml" 644
  COMPOSE_CHANGED="$LAST_PLACED"
  # pg_hba.conf and the entrypoint are bind-mounted: a running container does not re-read them, and a config hash does
  # not see their content, so a change forces a recreate. A changed compose.yaml is handled by a plain `up -d`, which
  # recreates exactly the services whose configuration changed.
  place_file "$TMP/pg_hba.conf" "$INSTALL_DIR/pg_hba.conf" 644
  [ "$LAST_PLACED" -eq 0 ] || FORCE_RECREATE=1
  place_file "$TMP/redis-entrypoint.sh" "$INSTALL_DIR/redis-entrypoint.sh" 755
  [ "$LAST_PLACED" -eq 0 ] || FORCE_RECREATE=1
  place_file "$TMP/reserved-names.txt" "$INSTALL_DIR/reserved-names.txt" 644
  # new-db.sh is run by `platform new-db` (the deploy user), not mounted: a change never recreates the containers.
  place_file "$TMP/new-db.sh" "$INSTALL_DIR/new-db.sh" 755
  # rm-db.sh is run only by an admin as root (`make host-app-rm`); the dispatcher has no arm for it.
  place_file "$TMP/rm-db.sh" "$INSTALL_DIR/rm-db.sh" 755
  # notifs-key.sh is run by `platform notifs-key` (the deploy user), beside new-db.sh; not mounted either.
  place_file "$TMP/notifs-key.sh" "$INSTALL_DIR/notifs-key.sh" 755
  # platform-notifs-key.sh is run by `platform platform-notifs-key` (the deploy user); it writes the platform key directory.
  place_file "$TMP/platform-notifs-key.sh" "$INSTALL_DIR/platform-notifs-key.sh" 755
  place_file "$TMP/connection.env" "$INSTALL_DIR/connection.env" 644
  ensure_dir "$VAR_DIR" 0 0 755
  ensure_dir "$SECRETS_DIR" "$uid" "$SECRETS_GID" 2710
  ensure_dir "$JOB_SECRETS_DIR" "$uid" "$JOBS_GID" 2710
  # The platform key directory: deploy writes it, gid 64324 and root read it; mounted read-only into the platform senders.
  ensure_dir "$NOTIFS_DIR" "$uid" "$JOBS_GID" 2750
  # The per-app lock files (new-db.sh as deploy, restore.sh as root) live in this root-owned sticky directory, never in the
  # deploy-owned secrets root, so root never creates or follows a path the deploy user controls.
  ensure_dir "$LOCK_DIR" 0 0 1777
  ensure_claims_lock
  install_overcommit

  # Always run `up -d`: it is a no-op on a converged stack, and it closes the window where an earlier run placed new files
  # and then failed before `up` (the next run sees every file as "already" but the containers are stale).
  if [ "$FORCE_RECREATE" -eq 1 ]; then
    compose up -d --remove-orphans --force-recreate || die "docker compose up failed"
    info "changed: stack started"
  else
    stopped="$(stack_problems run)"
    compose up -d --remove-orphans || die "docker compose up failed"
    if [ -n "$stopped" ] || [ "$COMPOSE_CHANGED" -eq 1 ]; then info "changed: stack started"; else info "already: stack running"; fi
  fi
  wait_healthy
  # The stamp is the last action: a failed install leaves the previous stamp (or none), so the deploy gate fails closed.
  # It is placed after the compose up section, so it can never change a recreate decision.
  printf '%s\n' "$INSTALLER_STAMP" > "$TMP/stamp"
  # A symlink in place of the stamps directory is removed (the link only, never its target), as install-ingress does.
  if priv test -L "$STAMPS_DIR"; then priv rm -f -- "$STAMPS_DIR"; fi
  ensure_dir "$STAMPS_DIR" 0 0 755
  place_file "$TMP/stamp" "$STAMPS_DIR/$STAMP_NAME" 644
  info "install-data: done"
}

# ---- status / verify ----

check_meta() {
  local label="$1" path="$2" want="$3" meta
  if [ ! -e "$path" ]; then fail "$label missing: $path"; return 1; fi
  if [ -L "$path" ]; then fail "$label is a symlink: $path"; return 1; fi
  meta="$(file_meta "$path")" || meta="unreadable"
  if [ "$meta" = "$want" ]; then pass "$label owner/mode ($meta)"; else fail "$label uid:gid/mode is '$meta', want '$want'"; return 1; fi
}

check_payload() {
  local label="$1" path="$2" fn="$3"
  if [ -f "$path" ] && "$fn" | cmp -s - "$path"; then pass "$label bytes equal the embedded payload"; else fail "$label bytes differ from the embedded payload"; fi
}

# run_check <label> <fn> [args...]: PASS when the chk function prints nothing, one FAIL per printed problem otherwise.
run_check() {
  local label="$1" probs line
  shift
  probs="$("$@")"
  if [ -z "$probs" ]; then
    pass "$label"
  else
    while IFS= read -r line; do fail "$label: $line"; done <<<"$probs"
  fi
}

# container_checks <name>: the per-container security properties. Admin passwords are compared inside this shell only:
# never printed, never in an argv.
# shellcheck disable=SC2016 # the {{ }} docker templates are literal on purpose
container_checks() {
  local name="$1" out envcmd label pw esc
  out="$(dk port "$name" 2>/dev/null || true)"
  if [ -z "$out" ]; then pass "$name publishes no port"; else fail "$name publishes a port"; fi

  out="$(dk inspect --format '{{range $k, $v := .Config.Labels}}{{$k}}{{"\n"}}{{end}}' "$name" 2>/dev/null || echo "inspect-failed")"
  if [ "$out" = "inspect-failed" ]; then fail "cannot inspect the labels of $name"
  elif grep -qxF "platform.app" <<<"$out"; then fail "$name carries the platform.app label"
  else pass "$name carries no platform.app label"; fi

  out="$(dk inspect --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{"\n"}}{{end}}' "$name" 2>/dev/null || echo "inspect-failed")"
  if [ "$out" = "inspect-failed" ]; then fail "cannot inspect the networks of $name"
  elif [ "$out" = "$NETWORK" ]; then pass "$name is only on the $NETWORK network"
  else fail "$name is not exactly on the $NETWORK network (networks: $(tr '\n' ' ' <<<"$out"))"; fi

  envcmd="$(dk inspect --format '{{json .Config.Env}} {{json .Config.Cmd}} {{json .Config.Healthcheck}}' "$name" 2>/dev/null || true)"
  for label in Postgres Redis; do
    if [ "$label" = "Postgres" ]; then read_secret "$PG_ADMIN_FILE" || SECRET=""; else read_secret "$REDIS_ADMIN_FILE" || SECRET=""; fi
    pw="$SECRET"
    SECRET=""
    if [ -z "$pw" ] || [ -z "$envcmd" ]; then
      fail "cannot compare the $label admin password with the Env, Cmd and Healthcheck of $name"
      continue
    fi
    esc="${pw//\\/\\\\}"
    esc="${esc//\"/\\\"}"
    if [[ "$envcmd" == *"$pw"* ]] || [[ "$envcmd" == *"$esc"* ]]; then
      fail "the $label admin password appears in the Env, Cmd or Healthcheck of $name"
    else
      pass "the $label admin password is not in the Env, Cmd or Healthcheck of $name"
    fi
  done
}

# Runs redis-cli as the admin user inside the Redis container. The password is read from the mounted file inside the
# container, with exactly one trailing newline stripped (as the entrypoint's hash does), and handed over through
# REDISCLI_AUTH: it is never in an argv on the host or in the container.
# shellcheck disable=SC2016 # expanded by the shell inside the container
readonly REDIS_ADMIN_SNIPPET='f="$1"; shift; pw="$(cat "$f"; printf x)"; pw="${pw%x}"; nl="$(printf "\nx")"; nl="${nl%x}"; case "$pw" in *"$nl") pw="${pw%"$nl"}" ;; esac; REDISCLI_AUTH="$pw" exec redis-cli --user admin --no-auth-warning "$@"'
redis_admin() { dk exec "$REDIS" sh -c "$REDIS_ADMIN_SNIPPET" sh "$REDIS_CTR_ADMIN_FILE" "$@"; }

# redis_get <config key>: the value of one CONFIG GET (second line of the reply).
redis_get() {
  local reply
  reply="$(redis_admin config get "$1" | tr -d '\r')" || return 1
  sed -n '2p' <<<"$reply"
}

# acl_tok <token>: a token made safe to print. Anything that could be credential material (a hash, a password token)
# is redacted; otherwise only a conservative character class survives (no '#').
# shellcheck disable=SC2329 # reached through acl_problems, which run_check invokes by name
acl_tok() {
  case "$1" in
    "#"* | ">"* | "<"*) printf '<redacted>' ;;
    *) printf '%s' "${1//[^A-Za-z0-9_@:*~&%+-]/?}" ;;
  esac
}

# The jobs runner's Redis user (installed by install-jobs.sh; kept equal to its RUNNER_ACL_RULE by a test). The password
# token is a placeholder: the live rule carries a #<hash> instead, so both sides drop their password token.
readonly RUNNER_ACL_RULE='runner on resetpass ><password> resetkeys ~*:jobs:* resetchannels -@all +@list +@sortedset +@string +@keyspace +@transaction +@connection -@dangerous -@scripting -@pubsub -scan -randomkey -dbsize'

# runner_problems <the runner line after "user runner">: one line per difference between the live rule and
# RUNNER_ACL_RULE. Compares token sequences after dropping the tokens Redis rewrites (on, sanitize-payload, resetpass,
# the #<hash> or ><password> token, resetkeys); never a literal string compare, and no password token is ever printed.
# shellcheck disable=SC2329 # reached through acl_problems, which run_check invokes by name
runner_problems() {
  local t hashes=0 want_seq="" live_seq="" want_set=" " live_set=" "
  local -a live want
  read -r -a live <<<"$1"
  read -r -a want <<<"${RUNNER_ACL_RULE#runner }"
  [[ " $1 " == *" on "* ]] || echo "the Redis runner user is not enabled"
  for t in "${live[@]}"; do
    case "$t" in
      on | sanitize-payload | resetpass | resetkeys) ;;
      "#"*) hashes=$((hashes + 1)) ;;
      *) live_seq+="$t "; live_set+="$t " ;;
    esac
  done
  [ "$hashes" -eq 1 ] || echo "the Redis runner user has $hashes password hashes, want exactly 1"
  for t in "${want[@]}"; do
    case "$t" in
      on | sanitize-payload | resetpass | resetkeys | ">"*) ;;
      *) want_seq+="$t "; want_set+="$t " ;;
    esac
  done
  set -f # the rule tokens hold '*': no globbing while they are word-split below
  for t in $live_seq; do
    [[ "$want_set" == *" $t "* ]] && continue
    case "$t" in
      "~"* | "%"* | allkeys | "&"* | allchannels) echo "the Redis runner user has an extra key or channel scope '$(acl_tok "$t")'" ;;
      *) echo "the Redis runner user has an unexpected rule '$(acl_tok "$t")'" ;;
    esac
  done
  for t in $want_seq; do
    [[ "$live_set" == *" $t "* ]] || echo "the Redis runner user lacks '$(acl_tok "$t")'"
  done
  # Same members in a different order or count (an allow after the deny rules re-enables a command).
  if [ "$live_seq" != "$want_seq" ] && [ -z "$(runner_member_diff "$live_set" "$want_set")" ]; then
    echo "the Redis runner user rule differs from RUNNER_ACL_RULE in order or repetition"
  fi
  set +f
}

# runner_member_diff <live set> <want set>: non-empty when the two sets have different members (helper for the above).
# shellcheck disable=SC2329 # reached through runner_problems
runner_member_diff() {
  local t
  set -f
  for t in $1; do [[ "$2" == *" $t "* ]] || { printf x; return 0; }; done
  for t in $2; do [[ "$1" == *" $t "* ]] || { printf x; return 0; }; done
}

# acl_problems <ACL LIST text>: one line per problem. Accepted: default (off), admin, health (each restricted), and any
# non-reserved app user whose rule is key-scoped (~<name>:*), has no channels and has the dangerous commands denied.
# shellcheck disable=SC2329 # reached through chk_redis_acl, which run_check invokes by name
acl_problems() {
  local text="$1" reserved line name rest t seen=" " d later
  local -a tok
  reserved="$(reserved_names)"
  while IFS= read -r line; do
    line="${line%$'\r'}"
    [ -n "$line" ] || continue
    read -r -a tok <<<"$line"
    if [ "${tok[0]:-}" != "user" ] || [ -z "${tok[1]:-}" ]; then echo "unparseable Redis ACL line"; continue; fi
    name="${tok[1]}"
    rest="${tok[*]:2}"
    seen+="$name "
    case "$name" in
      default)
        [[ " $rest " == *" off "* ]] || echo "the Redis default user is not switched off"
        [[ " $rest " != *" on "* ]] || echo "the Redis default user is enabled"
        ;;
      admin)
        [[ " $rest " == *" on "* ]] || echo "the Redis admin user is not enabled"
        [[ " $rest " != *" nopass "* ]] || echo "the Redis admin user has no password (nopass)"
        ;;
      health)
        for t in "${tok[@]:2}"; do
          case "$t" in
            on | nopass | sanitize-payload | skip-sanitize-payload | resetchannels | -@all | +ping) ;;
            *) echo "the Redis health user has an unexpected rule '$(acl_tok "$t")'" ;;
          esac
        done
        for t in on nopass -@all +ping; do
          [[ " $rest " == *" $t "* ]] || echo "the Redis health user lacks '$t'"
        done
        ;;
      runner)
        runner_problems "$rest"
        ;;
      *)
        if ! [[ "$name" =~ $APP_RE ]] || grep -qxF -- "$name" <<<"$reserved"; then
          echo "unexpected Redis ACL user '${name//[^A-Za-z0-9_-]/?}'"
          continue
        fi
        [[ " $rest " == *" on "* ]] || echo "Redis user $name is not enabled"
        [[ " $rest " != *" nopass "* ]] || echo "Redis user $name has no password (nopass)"
        [[ " $rest " == *" ~$name:* "* ]] || echo "Redis user $name lacks the key scope ~$name:*"
        [[ " $rest " == *" resetchannels "* ]] || echo "Redis user $name lacks resetchannels"
        for d in -@dangerous -scan -randomkey -dbsize; do
          [[ " $rest " == *" $d "* ]] || echo "Redis user $name lacks $d"
        done
        # Allowlist of tokens: anything else (a selector, reset, nocommands, alldbs, a password token, ...) fails.
        for t in "${tok[@]:2}"; do
          case "$t" in
            "("* | *")" | reset | nocommands | alldbs) echo "Redis user $name has an unexpected rule '$(acl_tok "$t")' (selector or reset)" ;;
            "~$name:*") ;;
            "~"* | "%"* | allkeys | "&"* | allchannels) echo "Redis user $name has an extra key or channel scope '$(acl_tok "$t")'" ;;
            on | nopass | sanitize-payload | skip-sanitize-payload | resetchannels | allcommands) ;;
            "+"* | "-"*) ;;
            "#"*) [[ "$t" =~ ^#[A-Za-z0-9]+$ ]] || echo "Redis user $name has an unexpected rule '$(acl_tok "$t")'" ;;
            *) echo "Redis user $name has an unexpected rule '$(acl_tok "$t")'" ;;
          esac
        done
        # The deny tokens must come last: an allow added after them would re-enable the command.
        later=0
        for t in "${tok[@]:2}"; do
          case "$t" in
            -@dangerous | -scan | -randomkey | -dbsize) later=1 ;;
            +* | allcommands) [ "$later" -eq 0 ] || echo "Redis user $name allows '$(acl_tok "$t")' after the deny rules" ;;
          esac
        done
        ;;
    esac
  done <<<"$text"
  for name in default admin health; do
    [[ "$seen" == *" $name "* ]] || echo "the Redis $name user is missing"
  done
}

# shellcheck disable=SC2329 # invoked by name through run_check
chk_redis_acl() {
  local text
  text="$(redis_admin acl list)" || { echo "cannot read ACL LIST (admin auth failed or Redis is down)"; return 0; }
  acl_problems "$text"
}

# check_runner_present: an absent runner user is advisory (install-jobs.sh creates it), so a WARN, never a FAIL. It is
# emitted here, outside run_check (which turns every output line into a FAIL), and an unreadable ACL LIST is left to
# chk_redis_acl to report.
check_runner_present() {
  local text
  text="$(redis_admin acl list 2>/dev/null)" || return 0
  grep -q '^user runner ' <<<"$text" || warn "the Redis runner user is not installed yet (install-jobs.sh creates it)"
}

check_redis_config() {
  local v
  if v="$(redis_get maxmemory-policy)" && [ -n "$v" ]; then
    if [ "$v" = "noeviction" ]; then pass "Redis eviction policy is noeviction"; else fail "Redis eviction policy is '${v//[^A-Za-z0-9_-]/?}', want noeviction"; fi
  else
    fail "cannot read the Redis maxmemory-policy"
  fi
  if v="$(redis_get appendonly)" && [ -n "$v" ]; then
    if [ "$v" = "yes" ]; then pass "Redis AOF is on"; else fail "Redis appendonly is '${v//[^A-Za-z0-9_-]/?}', want yes"; fi
  else
    fail "cannot read the Redis appendonly setting"
  fi
}

# check_redis_memory: WARN at about 80% of maxmemory (advisory, never changes the exit status); an unreadable INFO fails.
check_redis_memory() {
  local info used max
  if ! info="$(redis_admin info memory | tr -d '\r')"; then fail "cannot read INFO memory from Redis"; return 0; fi
  used="$(sed -n 's/^used_memory:\([0-9][0-9]*\)$/\1/p' <<<"$info" | head -n 1)"
  max="$(sed -n 's/^maxmemory:\([0-9][0-9]*\)$/\1/p' <<<"$info" | head -n 1)"
  if [ -z "$used" ] || [ -z "$max" ]; then fail "INFO memory has no used_memory or maxmemory"; return 0; fi
  if [ "$max" -eq 0 ]; then fail "Redis maxmemory is 0 (unbounded)"; return 0; fi
  if [ $((used * 100)) -ge $((max * 80)) ]; then
    warn "Redis memory is at $((used * 100 / max))% of maxmemory ($used of $max bytes); it is shared by all apps and a full Redis rejects every app's writes"
  else
    pass "Redis memory is at $((used * 100 / max))% of maxmemory"
  fi
}

# pg_query <sql>: one query over the local socket as the postgres user (peer auth, no password), tuples only.
pg_query() { dk exec "$PG" psql -X -U postgres -d postgres -At -v ON_ERROR_STOP=1 -c "$1"; }

check_postgres() {
  local v open apps
  if v="$(pg_query "SHOW log_min_error_statement")"; then
    if [ "$v" = "panic" ]; then pass "Postgres log_min_error_statement is panic"; else fail "Postgres log_min_error_statement is '${v//[^A-Za-z0-9_-]/?}', want panic"; fi
  else
    fail "cannot read Postgres log_min_error_statement"
  fi
  if v="$(pg_query "SHOW log_statement")"; then
    if [ "$v" = "none" ]; then pass "Postgres log_statement is none"; else fail "Postgres log_statement is '${v//[^A-Za-z0-9_-]/?}', want none"; fi
  else
    fail "cannot read Postgres log_statement"
  fi
  # The running server must use the installed pg_hba.conf (as the container sees it) and every rule must parse and be
  # peer (the one local line) or scram-sha-256: a container left over from a failed `up` could run other rules.
  if v="$(pg_query "SHOW hba_file")"; then
    if [ "$v" = "$PG_CTR_HBA" ]; then pass "Postgres hba_file is $PG_CTR_HBA"; else fail "Postgres hba_file is '${v//[^A-Za-z0-9_./-]/?}', want $PG_CTR_HBA"; fi
  else
    fail "cannot read the Postgres hba_file"
  fi
  if v="$(pg_query "SELECT count(*) FROM pg_hba_file_rules WHERE error IS NOT NULL OR auth_method IS NULL OR auth_method NOT IN ('peer', 'scram-sha-256', 'reject')")" && [[ "$v" =~ ^[0-9]+$ ]]; then
    if [ "$v" -eq 0 ]; then pass "every pg_hba rule parses and uses peer, scram-sha-256 or reject"; else fail "pg_hba_file_rules has $v rule(s) with an error or an auth method other than peer, scram-sha-256 or reject"; fi
  else
    fail "cannot read pg_hba_file_rules"
  fi
  # datacl NULL means the default privileges, which include CONNECT for PUBLIC.
  if ! open="$(pg_query "SELECT datname FROM pg_database WHERE datname IN ('postgres', 'template1') AND (datacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(datacl) a WHERE a.grantee = 0 AND a.privilege_type = 'CONNECT')) ORDER BY 1")"; then
    fail "cannot read the PUBLIC CONNECT privilege on postgres and template1"
    return 0
  fi
  if ! apps="$(pg_query "SELECT count(*) FROM pg_database WHERE datname NOT IN ('postgres', 'template0', 'template1')")" || ! [[ "$apps" =~ ^[0-9]+$ ]]; then
    fail "cannot count the app databases"
    return 0
  fi
  if [ -z "$open" ]; then
    pass "PUBLIC has no CONNECT on postgres and template1"
  elif [ "$apps" -eq 0 ]; then
    info "already: no apps yet, posture applied by new-db"
  else
    fail "PUBLIC still has CONNECT on: $(tr '\n' ' ' <<<"$open")(an app database exists, so new-db should have revoked it)"
  fi
}

check_overcommit() {
  local v
  if ! v="$(priv cat -- "$OVERCOMMIT_FILE" 2>/dev/null)" || [ "$v" != "1" ]; then
    warn "vm.overcommit_memory is '${v:-unreadable}', Redis wants 1 for background saves under memory pressure: run install, which writes $SYSCTL_FILE and sets it"
  elif [ -f "$SYSCTL_FILE" ] && sysctl_payload | cmp -s - "$SYSCTL_FILE" && [ "$(file_meta "$SYSCTL_FILE" 2>/dev/null)" = "0:0 644" ]; then
    pass "vm.overcommit_memory is 1 and persisted in $SYSCTL_FILE"
  else
    warn "vm.overcommit_memory is 1 now but $SYSCTL_FILE is missing, differs or is not root:root 0644, so it may revert at the next boot: run install"
  fi
}

do_checks() {
  local problems line name
  check_meta "install directory" "$INSTALL_DIR" "0:0 755" || true
  check_meta "compose.yaml" "$INSTALL_DIR/compose.yaml" "0:0 644" || true
  check_payload "compose.yaml" "$INSTALL_DIR/compose.yaml" payload_compose_yaml
  check_meta "pg_hba.conf" "$INSTALL_DIR/pg_hba.conf" "0:0 644" || true
  check_payload "pg_hba.conf" "$INSTALL_DIR/pg_hba.conf" payload_pg_hba_conf
  check_meta "redis-entrypoint.sh" "$INSTALL_DIR/redis-entrypoint.sh" "0:0 755" || true
  check_payload "redis-entrypoint.sh" "$INSTALL_DIR/redis-entrypoint.sh" payload_redis_entrypoint_sh
  check_meta "reserved-names.txt" "$INSTALL_DIR/reserved-names.txt" "0:0 644" || true
  check_payload "reserved-names.txt" "$INSTALL_DIR/reserved-names.txt" payload_reserved_names_txt
  check_meta "new-db.sh" "$INSTALL_DIR/new-db.sh" "0:0 755" || true
  check_payload "new-db.sh" "$INSTALL_DIR/new-db.sh" payload_new_db_sh
  check_meta "rm-db.sh" "$INSTALL_DIR/rm-db.sh" "0:0 755" || true
  check_payload "rm-db.sh" "$INSTALL_DIR/rm-db.sh" payload_rm_db_sh
  check_meta "notifs-key.sh" "$INSTALL_DIR/notifs-key.sh" "0:0 755" || true
  check_payload "notifs-key.sh" "$INSTALL_DIR/notifs-key.sh" payload_notifs_key_sh
  check_meta "platform-notifs-key.sh" "$INSTALL_DIR/platform-notifs-key.sh" "0:0 755" || true
  check_payload "platform-notifs-key.sh" "$INSTALL_DIR/platform-notifs-key.sh" payload_platform_notifs_key_sh
  check_meta "connection.env" "$INSTALL_DIR/connection.env" "0:0 644" || true
  check_payload "connection.env" "$INSTALL_DIR/connection.env" connection_env
  check_meta "stamps directory" "$STAMPS_DIR" "0:0 755" || true
  if check_meta "installer stamp" "$STAMPS_DIR/$STAMP_NAME" "0:0 644" && [ -f "$STAMPS_DIR/$STAMP_NAME" ] && [ ! -L "$STAMPS_DIR/$STAMP_NAME" ] && printf '%s\n' "$INSTALLER_STAMP" | cmp -s - "$STAMPS_DIR/$STAMP_NAME"; then
    pass "installer stamp matches this installer"
  else
    fail "stamp $STAMPS_DIR/$STAMP_NAME differs from this installer (run install)"
  fi

  run_check "deploy user" chk_deploy_user
  run_check "network $NETWORK" chk_network
  run_check "Postgres admin password file" chk_admin_file Postgres "$PG_ADMIN_FILE"
  run_check "Redis admin password file" chk_admin_file Redis "$REDIS_ADMIN_FILE"
  run_check "secret groups are private" chk_groups
  run_check "secrets paths" chk_secret_paths
  run_check "secrets root and its parent" chk_secrets_dirs

  problems="$(stack_problems)"
  if [ -z "$problems" ]; then
    pass "both containers are running and healthy"
  else
    while IFS= read -r line; do fail "$line"; done <<<"$problems"
  fi
  for name in "$PG" "$REDIS"; do container_checks "$name"; done

  run_check "Redis ACL users" chk_redis_acl
  check_runner_present
  check_redis_config
  check_redis_memory
  check_postgres
  check_overcommit
}

do_report() {
  require_privilege
  do_checks
  if [ "$FAILURES" -gt 0 ]; then
    printf 'install-data: %d check(s) failed\n' "$FAILURES"
    [ "$1" = "status" ] || exit 1
  else
    printf 'install-data: all checks passed\n'
  fi
}

# ---- main ----

main() {
  local cmd="install" host=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      install | status | verify) cmd="$1"; shift ;;
      --host) { [ "$#" -ge 2 ] && [ -n "$2" ]; } || die "missing value for --host" 2; host="$2"; shift 2 ;;
      -h | --help) awk 'NR == 1 { next } /^#/ { print; next } { exit }' "${BASH_SOURCE[0]}"; exit 0 ;;
      *) die "unknown argument: $1" 2 ;;
    esac
  done
  case "$host" in -*) die "refusing option-looking --host: $host" 2 ;; esac
  [[ "$HEALTH_TIMEOUT" =~ ^[0-9]+$ ]] || die "INSTALL_DATA_HEALTH_TIMEOUT must be a whole number of seconds" 2
  [[ "$POLL" =~ ^[0-9]+([.][0-9]+)?$ ]] || die "INSTALL_DATA_POLL must be a number of seconds" 2

  if [ -n "$host" ]; then
    exec ssh -o BatchMode=yes -- "$host" "bash -s -- $cmd" < "${BASH_SOURCE[0]}"
  fi

  case "$cmd" in
    install) do_install ;;
    status | verify) do_report "$cmd" ;;
  esac
}

main "$@"
exit 0
