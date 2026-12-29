#!/usr/bin/env bash
# Sourced by accept-run.sh (never executed), after accept-lib.sh. The local app stack of `up`: a private network, Postgres,
# Redis with the real ACLs, fakeaccess, the app image and the real jobs runner with no schedules, all wired to the hub.
#
# Entry points: accept_up <app> (needs accept_init and a parsed hub block), accept_http_ok <net> <url> [<ca dir>].
#
# Everything the stack needs from production is read from the real files at run time, never retyped: images and Redis flags
# from platform/data/compose.yaml, the runner and app ACL rules from install-data.sh and new-db.sh, the registry entry from
# test-instance.sh derive_yaml, the curl image pin from test-instance.sh. Nothing is published to the host (no -p), no host
# gid is required, every container is memory-capped and carries platform.accept=$ACCEPT_ID.
#
# Test seams (optional): ACCEPT_APPS_ROOT (repo root), ACCEPT_UP_WAIT (readiness deadline, 120 s), ACCEPT_PROBE_WAIT (hub
# probe deadline, 30 s), ACCEPT_BUILD_TIMEOUT (1200 s per image build).
# The path seams (ACCEPT_APPS_ROOT, ACCEPT_INSTALL_DATA, ACCEPT_NEW_DB, ACCEPT_TEST_INSTANCE_SH) are honoured only when
# ACCEPT_TESTING=1 (the test-instance script is sourced as code).
# shellcheck disable=SC2034,SC2154,SC2153,SC1091,SC1090 # HUB_* are set by accept_parse_hub; ACCEPT_ID by accept-lib.sh (which shellcheck may lint in another batch)

if [ "${ACCEPT_TESTING:-0}" != 1 ]; then
  ACCEPT_APPS_ROOT=""
  ACCEPT_INSTALL_DATA=""
  ACCEPT_NEW_DB=""
  ACCEPT_TEST_INSTANCE_SH=""
fi
ACCEPT_UP_WAIT="${ACCEPT_UP_WAIT:-120}"
ACCEPT_PROBE_WAIT="${ACCEPT_PROBE_WAIT:-30}"
ACCEPT_BUILD_TIMEOUT="${ACCEPT_BUILD_TIMEOUT:-1200}"
ACCEPT_APPS_ROOT="${ACCEPT_APPS_ROOT:-$(cd "$ACCEPT_LIB_DIR/../.." && pwd)}"

# shellcheck source=../lib/yaml-subset.sh
. "$ACCEPT_APPS_ROOT/platform/lib/yaml-subset.sh"

# Values of the running stack (set by accept_up).
ACCEPT_APP=""
ACCEPT_INST=""
ACCEPT_NET=""
ACCEPT_PG=""
ACCEPT_REDIS=""
ACCEPT_APPCTR=""
ACCEPT_RUNNER=""
ACCEPT_TEAM=""
ACCEPT_AUD=""
ACCEPT_REDIS_ADMIN_PW=""
ACCEPT_CURL_IMAGE=""
ACCEPT_APP_PORT=""
ACCEPT_APP_HEALTH=""
ACCEPT_FLAT=""

# accept_yaml_top <file> <key>: the scalar value of a top-level key, quotes stripped.
accept_yaml_top() {
  awk -v k="$2" 'index($0, k ":") == 1 { v = substr($0, length(k) + 2); sub(/^[ ]+/, "", v); sub(/[ ]+$/, "", v); gsub(/"/, "", v); print v; exit }' "$1"
}

# accept_wait <phase> <secs> <cmd...>: retries the command (a function or program that bounds itself) until it succeeds or the
# deadline passes; logs one start and one end line with rc, duration and the last error. Sets PHASE_RC, returns 0.
accept_wait() {
  local name="$1" secs="$2" start="$SECONDS" deadline rc errf
  shift 2
  deadline=$((SECONDS + secs))
  errf="$(accept_mktemp)"
  accept_log "phase=$name start"
  while :; do
    rc=0
    # Background + wait, so a trapped signal runs at once; teardown kills ACCEPT_CHILD.
    "$@" >/dev/null 2>"$errf" &
    ACCEPT_CHILD=$!
    wait "$ACCEPT_CHILD" || rc=$?
    ACCEPT_CHILD=""
    [ "$rc" -eq 0 ] && break
    [ "$SECONDS" -lt "$deadline" ] || break
    sleep "$ACCEPT_POLL"
  done
  PHASE_RC=$rc
  if [ "$rc" -eq 0 ]; then
    accept_log "phase=$name end rc=0 dur=$((SECONDS - start))s"
  else
    accept_log "phase=$name end rc=$rc dur=$((SECONDS - start))s err=$(head -c 2000 "$errf" | tr -c '[:print:]' ' ')"
  fi
  rm -f -- "$errf"
}

# accept_http_ok <net spec> <url> [<ca dir>]: a throwaway pinned curl container on the network (a name, or container:<name>
# to share that container's network namespace) gets a 2xx. With a CA dir its ca.pem is trusted.
accept_http_ok() {
  local net="$1" url="$2" cadir="${3:-}" code rc=0
  local -a extra=() cacert=()
  [ -z "$cadir" ] || extra=(-v "$cadir:/ca:ro")
  [ -z "$cadir" ] || cacert=(--cacert /ca/ca.pem)
  code="$(timeout -k 5 30 docker run --rm --label "platform.accept=$ACCEPT_ID" --network "$net" --cap-drop ALL \
    --security-opt no-new-privileges:true --read-only --memory 32m --memory-swap 32m --pids-limit 32 --user 65532:65532 \
    "${extra[@]+"${extra[@]}"}" "$ACCEPT_CURL_IMAGE" -sS -o /dev/null -w '%{http_code}' --max-time 5 \
    "${cacert[@]+"${cacert[@]}"}" "$url")" || rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "curl/docker failed rc=$rc (http_code=${code:-none}) for $url" >&2
    return 1
  fi
  [[ "$code" =~ ^2[0-9][0-9]$ ]] || { echo "answered $code from $url" >&2; return 1; }
}

# accept_redis_ok <phase> <redis-cli args...>: runs redis-cli as admin in the Redis container; the reply must be OK.
accept_redis_ok() {
  local name="$1" out in reply
  shift
  out="$(accept_mktemp)"
  in="$(accept_mktemp)"
  # Like new-db.sh, nothing secret is in argv: the first stdin line is the admin password (read into REDISCLI_AUTH inside the
  # container), the rest is the command, so neither the admin password nor the ACL rule's passwords show in a process list.
  printf '%s\n%s\n' "$ACCEPT_REDIS_ADMIN_PW" "$*" >"$in"
  # shellcheck disable=SC2016
  PHASE_LOG="$out" PHASE_IN="$in" accept_phase "$name" "$ACCEPT_EXEC_TIMEOUT" docker exec -i "$ACCEPT_REDIS" sh -c \
    'IFS= read -r pw; REDISCLI_AUTH="$pw" exec redis-cli --user admin --no-auth-warning'
  rm -f -- "$in"
  if [ "$PHASE_RC" -ne 0 ] || ! grep -qx 'OK' "$out"; then
    reply="$(head -c 500 "$out" | tr -c '[:print:]' ' ')"
    rm -f -- "$out"
    accept_die "redis $name failed rc=$PHASE_RC reply=$reply"
  fi
  rm -f -- "$out"
}

# accept_pg <phase> <database> <sql...>: the statements (one argument each) go to psql on stdin inside the Postgres container
# as the postgres superuser over TCP, never in argv (the role password is one of them).
accept_pg() {
  local name="$1" db="$2" in stmt
  shift 2
  in="$(accept_mktemp)"
  for stmt in "$@"; do printf '%s;\n' "$stmt" >>"$in"; done
  # shellcheck disable=SC2016
  PHASE_IN="$in" accept_phase "$name" "$ACCEPT_EXEC_TIMEOUT" docker exec -i "$ACCEPT_PG" sh -c \
    'PGPASSWORD="$(cat /pgpw)" exec psql -X -h 127.0.0.1 -U postgres -At -v ON_ERROR_STOP=1 -d "$1"' sh "$db"
  rm -f -- "$in"
  [ "$PHASE_RC" -eq 0 ] || accept_die "postgres $name failed rc=$PHASE_RC"
}

# accept_pg_ready: Postgres answers select 1 as the superuser (a retried readiness probe).
# shellcheck disable=SC2016
accept_pg_ready() {
  [ "$(timeout -k 5 20 docker exec "$ACCEPT_PG" sh -c 'PGPASSWORD="$(cat /pgpw)" exec psql -X -h 127.0.0.1 -U postgres -At -c "select 1"')" = 1 ]
}

# accept_redis_ready: Redis answers PONG to the health user (a retried readiness probe).
accept_redis_ready() {
  [ "$(timeout -k 5 20 docker exec "$ACCEPT_REDIS" redis-cli --user health --pass x --no-auth-warning ping)" = PONG ]
}

# accept_must <phase> <secs> <cmd...>: accept_phase that dies on failure.
accept_must() {
  local name="$1"
  accept_phase "$@"
  [ "$PHASE_RC" -eq 0 ] || accept_die "phase $name failed rc=$PHASE_RC"
}

# accept_up_dirs: the scratch tree under the state dir. Directories the containers (uid 65532, no host gid) write are 0777
# and files they read are 0644; the state dir itself stays 0700.
accept_up_dirs() {
  local d
  for d in secrets job-secrets/"$ACCEPT_INST" registry/"$ACCEPT_INST" status jobstate window notifs-empty access pg; do
    mkdir -p -- "$ACCEPT_STATE/$d" || accept_die "cannot create $ACCEPT_STATE/$d"
  done
  chmod 755 "$ACCEPT_STATE/secrets" "$ACCEPT_STATE/job-secrets" "$ACCEPT_STATE/job-secrets/$ACCEPT_INST" "$ACCEPT_STATE/registry" \
    "$ACCEPT_STATE/registry/$ACCEPT_INST" "$ACCEPT_STATE/window" "$ACCEPT_STATE/notifs-empty" "$ACCEPT_STATE/pg" ||
    accept_die "cannot chmod the scratch dirs"
  chmod 777 "$ACCEPT_STATE/status" "$ACCEPT_STATE/jobstate" "$ACCEPT_STATE/access" || accept_die "cannot chmod the writable scratch dirs"
  # The runner refuses every run while window.env is missing or invalid (fail closed). A one-minute window stands in for the
  # host's backup window; it sits 12 hours from the UTC time of this call, so a run (minutes to a couple of hours) never overlaps it.
  accept_window_env
  accept_put "$ACCEPT_STATE/window/window.env" "$ACCEPT_WINDOW_ENV"
}

# accept_window_env: sets ACCEPT_WINDOW_ENV (with its trailing newline) to a one-minute UTC window 12 hours away from now (never
# wrapping past midnight); logs it.
accept_window_env() {
  local now_h now_m start end
  now_h="$(date -u +%H)"
  now_m="$(date -u +%M)"
  start=$(((10#$now_h * 60 + 10#$now_m + 720) % 1440))
  [ "$start" -lt 1439 ] || start=1438
  end=$((start + 1))
  accept_log "backup window (never overlaps this run) start=$(printf '%02d:%02d' $((start / 60)) $((start % 60))) UTC"
  printf -v ACCEPT_WINDOW_ENV 'BACKUP_WINDOW_START=%02d:%02d\nBACKUP_WINDOW_END=%02d:%02d\nBACKUP_WINDOW_TZ=UTC\n' \
    $((start / 60)) $((start % 60)) $((end / 60)) $((end % 60))
}

# accept_put <path> <value>: a 0644 file with no trailing newline (the containers read it as uid 65532).
accept_put() {
  printf '%s' "$2" >"$1" || accept_die "cannot write $1"
  chmod 644 "$1" || accept_die "cannot chmod $1"
}

# accept_up_net: the run's private docker network.
accept_up_net() {
  accept_record network "$ACCEPT_NET"
  accept_must network "$ACCEPT_EXEC_TIMEOUT" docker network create --label "platform.accept=$ACCEPT_ID" "$ACCEPT_NET"
}

# accept_up_postgres: starts Postgres and creates the app's role and database like new-db.sh.
accept_up_postgres() {
  local img role db_pw admin_pw
  img="$(ys_get "$ACCEPT_FLAT" services/postgres/image)"
  [ -n "$img" ] || accept_die "cannot read the postgres image from compose.yaml"
  role="${ACCEPT_APP//-/_}"
  accept_rand 'A-Za-z0-9' 24 admin_pw
  accept_rand 'A-Za-z0-9' 32 db_pw
  accept_put "$ACCEPT_STATE/pg/pgpw" "$admin_pw"
  accept_record container "$ACCEPT_PG"
  accept_must postgres-run "$ACCEPT_EXEC_TIMEOUT" docker run -d --name "$ACCEPT_PG" --label "platform.accept=$ACCEPT_ID" --network "$ACCEPT_NET" \
    --user 999:999 --cap-drop ALL --security-opt no-new-privileges:true --read-only --memory 384m --memory-swap 384m --pids-limit 200 \
    --shm-size 128m --tmpfs /tmp --tmpfs /var/run/postgresql:uid=999,gid=999,mode=0755 \
    --tmpfs /var/lib/postgresql:uid=999,gid=999,mode=0700 -v "$ACCEPT_STATE/pg/pgpw:/pgpw:ro" -e POSTGRES_PASSWORD_FILE=/pgpw \
    "$img" postgres -c max_connections=60 -c huge_pages=off -c shared_buffers=64MB -c hash_mem_multiplier=1
  accept_wait postgres-ready "$ACCEPT_UP_WAIT" accept_pg_ready
  [ "$PHASE_RC" -eq 0 ] || accept_die "postgres did not answer select 1 within ${ACCEPT_UP_WAIT}s"
  # The role and database like new-db.sh builds them (one -c per statement: CREATE DATABASE cannot share a transaction).
  accept_pg postgres-role postgres "CREATE ROLE \"$role\" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 3 PASSWORD '$db_pw'" \
    "CREATE DATABASE \"$role\" OWNER \"$role\"" "REVOKE CONNECT ON DATABASE \"$role\" FROM PUBLIC" \
    "GRANT CONNECT ON DATABASE \"$role\" TO \"$role\""
  accept_pg postgres-schema "$role" "REVOKE ALL ON SCHEMA public FROM PUBLIC"
  accept_put "$ACCEPT_STATE/secrets/db-password" "$db_pw"
}

# accept_up_redis: starts Redis with the production flags and installs the runner and app ACL users.
accept_up_redis() {
  local img vol hash runner_pw app_pw rule app_rule inst_data newdb
  local -a flags=() rule_a=() app_rule_a=()
  inst_data="${ACCEPT_INSTALL_DATA:-$ACCEPT_APPS_ROOT/platform/host/install-data.sh}"
  newdb="${ACCEPT_NEW_DB:-$ACCEPT_APPS_ROOT/platform/data/new-db.sh}"
  img="$(ys_get "$ACCEPT_FLAT" services/redis/image)"
  [ -n "$img" ] || accept_die "cannot read the redis image from compose.yaml"
  mapfile -t flags < <(awk '/^  redis:/{r=1} r&&/^    command:/{c=1;next} c&&/^      - /{sub(/^      - /,""); gsub(/"/,""); print; next} c{exit}' "$ACCEPT_APPS_ROOT/platform/data/compose.yaml")
  [ "${#flags[@]}" -ge 8 ] || accept_die "cannot read the redis command flags from compose.yaml (got ${#flags[@]})"
  rule="$(sed -n "s/^readonly RUNNER_ACL_RULE='\(.*\)'\$/\1/p" "$inst_data")"
  [ -n "$rule" ] || accept_die "cannot read RUNNER_ACL_RULE from $inst_data"
  # shellcheck disable=SC2016
  app_rule="$(sed -n 's/^  rule="ACL SETUSER \$APP \(.*\)"$/\1/p' "$newdb")"
  [ -n "$app_rule" ] || accept_die "cannot read the app ACL rule from $newdb"
  accept_rand 'A-Za-z0-9' 24 ACCEPT_REDIS_ADMIN_PW
  accept_rand 'A-Za-z0-9' 24 runner_pw
  accept_rand 'A-Za-z0-9' 24 app_pw
  rule="${rule//<password>/$runner_pw}"
  app_rule="${app_rule//\$REDIS_PW/$app_pw}"
  app_rule="${app_rule//\$APP/$ACCEPT_INST}"
  read -r -a rule_a <<<"$rule"
  read -r -a app_rule_a <<<"$app_rule"
  hash="$(printf '%s' "$ACCEPT_REDIS_ADMIN_PW" | sha256sum | cut -d ' ' -f 1)"
  vol="$ACCEPT_ID-redis-data"
  accept_record volume "$vol"
  accept_must redis-volume "$ACCEPT_EXEC_TIMEOUT" docker volume create --label "platform.accept=$ACCEPT_ID" "$vol"
  printf 'user default off\nuser admin on #%s ~* &* +@all\nuser health on nopass -@all +ping\n' "$hash" >"$ACCEPT_STATE/redis-seed.acl" ||
    accept_die "cannot write the Redis ACL seed"
  accept_must redis-seed "$ACCEPT_EXEC_TIMEOUT" docker run --rm --label "platform.accept=$ACCEPT_ID" --network none --memory 32m --memory-swap 32m \
    -v "$vol:/data" -v "$ACCEPT_STATE/redis-seed.acl:/seed.acl:ro" --entrypoint sh "$img" -c 'cat /seed.acl > /data/users.acl && chown 999:999 /data/users.acl && chmod 600 /data/users.acl'
  accept_record container "$ACCEPT_REDIS"
  accept_must redis-run "$ACCEPT_EXEC_TIMEOUT" docker run -d --name "$ACCEPT_REDIS" --label "platform.accept=$ACCEPT_ID" --network "$ACCEPT_NET" \
    --user 999:999 --cap-drop ALL --security-opt no-new-privileges:true --read-only --tmpfs /tmp --memory 192m --memory-swap 192m --pids-limit 100 \
    -v "$vol:/data" "$img" "${flags[@]}"
  accept_wait redis-ready "$ACCEPT_UP_WAIT" accept_redis_ready
  [ "$PHASE_RC" -eq 0 ] || accept_die "redis did not answer ping as health within ${ACCEPT_UP_WAIT}s"
  accept_redis_ok redis-acl-runner ACL SETUSER "${rule_a[@]}"
  accept_redis_ok redis-acl-app ACL SETUSER "$ACCEPT_INST" "${app_rule_a[@]}"
  accept_put "$ACCEPT_STATE/jobs-redis.password" "$runner_pw"
  accept_put "$ACCEPT_STATE/secrets/redis-password" "$app_pw"
}

# accept_up_access: builds and starts fakeaccess (the Cloudflare Access stand-in) with a throwaway CA and signing key.
accept_up_access() {
  local img="$ACCEPT_ID-access"
  local team_id
  accept_rand 'a-f0-9' 12 team_id
  ACCEPT_TEAM="ti-$team_id.cloudflareaccess.com"
  accept_rand 'a-f0-9' 64 ACCEPT_AUD
  accept_must build-access "$ACCEPT_BUILD_TIMEOUT" docker build --label "platform.accept=$ACCEPT_ID" -t "$img" "$ACCEPT_APPS_ROOT/platform/testinstance/fakeaccess"
  accept_must access-init "$ACCEPT_EXEC_TIMEOUT" docker run --rm --pull never --label "platform.accept=$ACCEPT_ID" --network none --cap-drop ALL \
    --security-opt no-new-privileges:true --read-only --user 65532:65532 --memory 32m --memory-swap 32m --pids-limit 16 \
    -v "$ACCEPT_STATE/access:/out" "$img" init -team "$ACCEPT_TEAM" -out /out
  [ -f "$ACCEPT_STATE/access/ca.pem" ] || accept_die "fakeaccess init did not write ca.pem"
  # init writes the signing key 0600 as uid 65532; the mint step feeds it to the mint container on stdin from this user, so the
  # owner (same uid, no capability needed) opens it up. It is a throwaway key inside the 0700 state dir, removed with it.
  accept_must access-key-mode "$ACCEPT_EXEC_TIMEOUT" docker run --rm --pull never --label "platform.accept=$ACCEPT_ID" --network none --cap-drop ALL \
    --security-opt no-new-privileges:true --read-only --user 65532:65532 --memory 32m --memory-swap 32m --pids-limit 16 \
    -v "$ACCEPT_STATE/access:/out" --entrypoint chmod "$ACCEPT_CURL_IMAGE" 0644 /out/jwt-key.pem
  accept_record container "$ACCEPT_ID-access"
  accept_must access-run "$ACCEPT_EXEC_TIMEOUT" docker run -d --name "$ACCEPT_ID-access" --label "platform.accept=$ACCEPT_ID" --network "$ACCEPT_NET" \
    --network-alias "$ACCEPT_TEAM" --cap-drop ALL --security-opt no-new-privileges:true --read-only --user 65532:65532 --memory 16m --memory-swap 16m \
    --pids-limit 32 --sysctl net.ipv4.ip_unprivileged_port_start=443 \
    -v "$ACCEPT_STATE/access/tls.pem:/access/tls.pem:ro" -v "$ACCEPT_STATE/access/tls-key.pem:/access/tls-key.pem:ro" \
    -v "$ACCEPT_STATE/access/jwks.json:/access/jwks.json:ro" "$img" serve -dir /access -addr :443
}

accept_access_ready() {
  accept_http_ok "$ACCEPT_NET" "https://$ACCEPT_TEAM/cdn-cgi/access/certs" "$ACCEPT_STATE/access"
}

accept_up_registry() {
  local ti="${ACCEPT_TEST_INSTANCE_SH:-$ACCEPT_APPS_ROOT/platform/host/test-instance.sh}" js
  accept_derive_fn "$ti" derive_yaml
  derive_yaml "$ACCEPT_INST" <"$ACCEPT_APPS_ROOT/apps/$ACCEPT_APP/app.yaml" >"$ACCEPT_STATE/registry/$ACCEPT_INST/app.yaml" ||
    accept_die "cannot derive the registry entry"
  chmod 644 "$ACCEPT_STATE/registry/$ACCEPT_INST/app.yaml" || accept_die "cannot chmod the registry entry"
  if grep -Eq '^[ -]+(schedule|catch_up):' "$ACCEPT_STATE/registry/$ACCEPT_INST/app.yaml"; then
    accept_die "the derived registry entry still has a schedule or catch_up"
  fi
  accept_rand 'A-Za-z0-9' 40 js
  accept_put "$ACCEPT_STATE/job-secrets/$ACCEPT_INST/jobs-secret" "$js"
}

# accept_up_app: builds the app image and starts it on the run network and the hub network.
accept_up_app() {
  local cap img="$ACCEPT_ID-app"
  cap="$(accept_yaml_top "$ACCEPT_APPS_ROOT/apps/$ACCEPT_APP/app.yaml" memory_cap)"
  [[ "$cap" =~ ^[0-9]+[mg]$ ]] || accept_die "bad memory_cap '$cap' in apps/$ACCEPT_APP/app.yaml"
  accept_put "$ACCEPT_STATE/secrets/notifs-key" "$HUB_DAK_KEY"
  accept_put "$ACCEPT_STATE/secrets/notifs-base-url" "$HUB_HUB_URL_INTERNAL"
  accept_put "$ACCEPT_STATE/secrets/notifs-access-client-id" "accept-dummy-client-id"
  accept_put "$ACCEPT_STATE/secrets/notifs-access-client-secret" "accept-dummy-client-secret"
  accept_must build-app "$ACCEPT_BUILD_TIMEOUT" docker build --label "platform.accept=$ACCEPT_ID" -t "$img" "$ACCEPT_APPS_ROOT/apps/$ACCEPT_APP"
  accept_record container "$ACCEPT_APPCTR"
  accept_must app-create "$ACCEPT_EXEC_TIMEOUT" docker create --name "$ACCEPT_APPCTR" --label "platform.accept=$ACCEPT_ID" --network "$ACCEPT_NET" \
    --network-alias "$ACCEPT_INST" --cap-drop ALL --security-opt no-new-privileges:true --read-only --tmpfs /tmp \
    --memory "$cap" --memory-swap "$cap" --pids-limit 256 --restart no \
    -v "$ACCEPT_STATE/secrets:/run/platform/secrets:ro" -v "$ACCEPT_STATE/job-secrets/$ACCEPT_INST:/run/platform/job-secrets:ro" \
    -v "$ACCEPT_STATE/access/ca.pem:/run/platform/ca/ca.pem:ro" -e SSL_CERT_FILE=/run/platform/ca/ca.pem \
    -e "DB_HOST=$ACCEPT_PG" -e DB_PORT=5432 -e "DB_NAME=${ACCEPT_APP//-/_}" -e "DB_USER=${ACCEPT_APP//-/_}" \
    -e DB_PASSWORD_FILE=/run/platform/secrets/db-password \
    -e "REDIS_HOST=$ACCEPT_REDIS" -e REDIS_PORT=6379 -e "REDIS_USER=$ACCEPT_INST" \
    -e REDIS_PASSWORD_FILE=/run/platform/secrets/redis-password -e "REDIS_KEY_PREFIX=$ACCEPT_INST:" \
    -e JOBS_SECRET_FILE=/run/platform/job-secrets/jobs-secret \
    -e "ACCESS_TEAM_DOMAIN=$ACCEPT_TEAM" -e "ACCESS_AUD=$ACCEPT_AUD" -e PLATFORM_TEST_INSTANCE=1 \
    "$img"
  accept_must app-hub-network "$ACCEPT_EXEC_TIMEOUT" docker network connect "$HUB_HUB_NETWORK" "$ACCEPT_APPCTR"
  accept_must app-start "$ACCEPT_EXEC_TIMEOUT" docker start "$ACCEPT_APPCTR"
}

accept_app_ready() {
  accept_http_ok "$ACCEPT_NET" "http://$ACCEPT_INST:$ACCEPT_APP_PORT$ACCEPT_APP_HEALTH"
}

# accept_up_runner: builds and starts the real jobs runner (no schedules) and waits for its healthcheck.
accept_up_runner() {
  local img="$ACCEPT_ID-runner" r=/var/lib/platform
  accept_must build-runner "$ACCEPT_BUILD_TIMEOUT" docker build --label "platform.accept=$ACCEPT_ID" -t "$img" "$ACCEPT_APPS_ROOT/platform/jobs"
  accept_record container "$ACCEPT_RUNNER"
  # The runner env is explicit (never the production-path defaults). JOBS_NOTIFS_DIR is an EMPTY dir, so its own failure
  # alerts have no hub key to send with; no hub key, hub url or app secrets dir is passed to it in any form.
  accept_must runner-run "$ACCEPT_EXEC_TIMEOUT" docker run -d --name "$ACCEPT_RUNNER" --label "platform.accept=$ACCEPT_ID" --network "$ACCEPT_NET" \
    --user 65532:65532 --cap-drop ALL --security-opt no-new-privileges:true --read-only --tmpfs /tmp \
    --memory 64m --memory-swap 64m --pids-limit 100 --restart no \
    -e "JOBS_REGISTRY_DIR=$r/registry" -e "JOBS_STATUS_DIR=$r/jobs-status" -e "JOBS_STATE_DIR=$r/jobs-state" \
    -e "JOBS_SECRETS_DIR=$r/job-secrets" -e "JOBS_REDIS_ADDR=$ACCEPT_REDIS:6379" -e JOBS_REDIS_PASSWORD_FILE=/etc/platform/jobs-redis.password \
    -e JOBS_WINDOW_DIR=/opt/platform/backup -e "JOBS_NOTIFS_DIR=$r/notifs" -e GOMEMLIMIT=48MiB \
    -v "$ACCEPT_STATE/registry:$r/registry:ro" -v "$ACCEPT_STATE/job-secrets:$r/job-secrets:ro" \
    -v "$ACCEPT_STATE/window:/opt/platform/backup:ro" -v "$ACCEPT_STATE/notifs-empty:$r/notifs:ro" \
    -v "$ACCEPT_STATE/jobs-redis.password:/etc/platform/jobs-redis.password:ro" \
    -v "$ACCEPT_STATE/status:$r/jobs-status" -v "$ACCEPT_STATE/jobstate:$r/jobs-state" \
    "$img"
  accept_wait runner-ready "$ACCEPT_UP_WAIT" accept_runner_ready
  [ "$PHASE_RC" -eq 0 ] || accept_die "the runner did not pass its healthcheck within ${ACCEPT_UP_WAIT}s"
}

# A fresh heartbeat, not just State=running: a runner that exits on a bad mount can still be seen running at first.
accept_runner_ready() {
  timeout -k 5 20 docker exec "$ACCEPT_RUNNER" /runner healthcheck
}

# accept_up <app>: the whole local stack. Dies (rc 2) on any failed phase; teardown removes whatever exists by label.
accept_up() {
  local ti="${ACCEPT_TEST_INSTANCE_SH:-$ACCEPT_APPS_ROOT/platform/host/test-instance.sh}" yml="$ACCEPT_APPS_ROOT/apps/$1/app.yaml"
  ACCEPT_APP="$1"
  ACCEPT_INST="$1-test"
  [ -f "$yml" ] || accept_die "apps/$1/app.yaml not found"
  [ -n "${HUB_DAK_KEY:-}" ] || accept_die "accept_up needs the hub block (accept_hub_up first)"
  if grep -q '^volumes:' "$yml"; then accept_die "apps/$1 declares volumes, which the harness does not support yet"; fi
  ACCEPT_NET="$ACCEPT_ID-net"
  ACCEPT_PG="$ACCEPT_ID-pg"
  ACCEPT_REDIS="$ACCEPT_ID-redis"
  ACCEPT_APPCTR="$ACCEPT_ID-app"
  ACCEPT_RUNNER="$ACCEPT_ID-runner"
  ACCEPT_APP_PORT="$(accept_yaml_top "$yml" port)"
  ACCEPT_APP_HEALTH="$(accept_yaml_top "$yml" health_path)"
  [[ "$ACCEPT_APP_PORT" =~ ^[0-9]+$ ]] || accept_die "bad port in apps/$1/app.yaml"
  [[ "$ACCEPT_APP_HEALTH" =~ ^/[A-Za-z0-9._/-]*$ ]] || accept_die "bad health_path in apps/$1/app.yaml"
  ACCEPT_CURL_IMAGE="$(sed -n 's/^readonly CURL_IMAGE="\(.*\)"$/\1/p' "$ti")"
  [ -n "$ACCEPT_CURL_IMAGE" ] || accept_die "cannot read CURL_IMAGE from $ti"
  ACCEPT_FLAT="$(accept_mktemp)"
  ys_flatten <"$ACCEPT_APPS_ROOT/platform/data/compose.yaml" >"$ACCEPT_FLAT" || accept_die "platform/data/compose.yaml is outside the YAML subset"
  accept_up_dirs
  # Teardown's fallback removal of container-made subdirectories runs in this pinned image (it has find and rm).
  printf '%s\n' "$ACCEPT_CURL_IMAGE" >"$ACCEPT_STATE/cleanup-image" || accept_die "cannot write the cleanup image name"
  accept_up_net
  accept_up_postgres
  accept_up_redis
  accept_up_access
  accept_wait access-ready "$ACCEPT_UP_WAIT" accept_access_ready
  [ "$PHASE_RC" -eq 0 ] || accept_die "fakeaccess did not answer 200 on /cdn-cgi/access/certs within ${ACCEPT_UP_WAIT}s"
  accept_up_registry
  accept_up_app
  accept_wait app-ready "$ACCEPT_UP_WAIT" accept_app_ready
  [ "$PHASE_RC" -eq 0 ] || accept_die "the app did not answer 2xx on $ACCEPT_APP_HEALTH within ${ACCEPT_UP_WAIT}s"
  accept_up_runner
  accept_wait hub-probe-throwaway "$ACCEPT_PROBE_WAIT" accept_http_ok "$HUB_HUB_NETWORK" "$HUB_HUB_URL_INTERNAL/readyz"
  [ "$PHASE_RC" -eq 0 ] || accept_die "hub unreachable from throwaway on hub_network $HUB_HUB_NETWORK"
  accept_wait hub-probe-app "$ACCEPT_PROBE_WAIT" accept_http_ok "container:$ACCEPT_APPCTR" "$HUB_HUB_URL_INTERNAL/readyz"
  [ "$PHASE_RC" -eq 0 ] || accept_die "hub unreachable from app on hub_network $HUB_HUB_NETWORK"
  accept_log "up ok app=$ACCEPT_APP net=$ACCEPT_NET"
}
