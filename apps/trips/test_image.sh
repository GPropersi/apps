#!/usr/bin/env bash
# test-class: docker
# test_image.sh: builds the final image and runs it the way platform/deploy/deploy.sh does, against a REAL Postgres and
# Redis (the pinned images from platform/data/compose.yaml, the Redis ACL rule from new-db.sh, the Postgres role with
# CONNECTION LIMIT 3).
#
# Proves: the image has exactly one exposed port equal to app.yaml `port`, no labels, a numeric non-root user and no
# `dev` build tag or dev-identity code; the container answers /healthz within deploy's 60 s window; `/` serves the built
# SPA with the CSP header; /api/me and /_jobs/anything are 401 without the bearer and 404 with it (an unknown job); the
# app role holds at most 2 connections; the Step 6 `-tags live` Go tests pass against that Redis; and the container exits
# non-zero when ACCESS_AUD is unset.
#
# Needs docker; without a usable docker daemon it skips with a loud notice and exits 0. REQUIRE_DOCKER=1 turns a skip
# into a failure (a skip is not a pass):
#   REQUIRE_DOCKER=1 bash templates/go-react/test_image.sh > /tmp/claude/image.txt 2>&1
#
# Isolation: every container, network, volume and image carries the unique prefix tmpl-<pid>-<random>; everything is
# removed on every exit path. Passwords are throwaway and never leave this run.
#   leftover resources after a killed run -> docker ps -a --filter name=tmpl-   (remove by prefix)
# shellcheck disable=SC1091
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../../platform/test/lib.sh
. "$here/../../platform/test/lib.sh"
# shellcheck source=../../platform/lib/yaml-subset.sh
. "$here/../../platform/lib/yaml-subset.sh"
# shellcheck source=../../platform/jobs/go-env.sh
. "$here/../../platform/jobs/go-env.sh" || { echo "test_image: FAIL: the pinned Go toolchain is not usable"; exit 1; }
platform_dir="$here/../../platform"

skip() {
  if [ "${REQUIRE_DOCKER:-0}" = 1 ]; then
    echo "FAIL: $(basename "$0"): $1 (REQUIRE_DOCKER=1 turns a skip into a failure)"
    exit 1
  fi
  echo "################################################################"
  echo "## $(basename "$0") SKIPPED: $1"
  echo "## The image run against real Postgres and Redis did NOT happen. Run it on a docker host before merge (REQUIRE_DOCKER=1)."
  echo "################################################################"
  exit 0
}

command -v docker > /dev/null 2>&1 || skip "docker is not installed"
docker info > /dev/null 2>&1 || skip "the docker daemon is not reachable by this user"
command -v curl > /dev/null 2>&1 || { echo "FAIL: test_image: curl is not installed"; exit 1; }

t_init

rid="tmpl-$$-$RANDOM"
NET="$rid-net"
PGC="$rid-pg"
RDC="$rid-redis"
APPC="$rid-app"
NOAUDC="$rid-noaud"
IMG="$rid-img"
vol="$rid-redis-data"
sec="$(mktemp -d)"

cleanup() {
  docker rm -fv "$APPC" "$NOAUDC" "$PGC" "$RDC" "$rid-extract" > /dev/null 2>&1
  docker network rm "$NET" > /dev/null 2>&1
  docker volume rm -f "$vol" > /dev/null 2>&1
  docker image rm -f "$IMG" > /dev/null 2>&1
  rm -rf -- "$sec"
  t_cleanup
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

rand() { LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c "$1"; }

# ---- app.yaml and the data stack definition ----

flat="$T_TMP/app-flat"
ys_flatten < "$here/app.yaml" > "$flat" || { echo "FAIL: app.yaml is outside the YAML subset the tests understand"; exit 1; }
app="$(ys_get "$flat" name)"
port="$(ys_get "$flat" port)"
memcap="$(ys_get "$flat" memory_cap)"
[[ "$app" =~ ^[a-z][a-z0-9-]{1,30}$ ]] || { echo "FAIL: cannot read a valid name from app.yaml (got '$app')"; exit 1; }
[[ "$port" =~ ^[0-9]+$ ]] || { echo "FAIL: cannot read port from app.yaml (got '$port')"; exit 1; }
[[ "$memcap" =~ ^[0-9]+m$ ]] || { echo "FAIL: cannot read memory_cap from app.yaml (got '$memcap')"; exit 1; }
pgrole="${app//-/_}"

dflat="$T_TMP/compose-flat"
ys_flatten < "$platform_dir/data/compose.yaml" > "$dflat" || { echo "FAIL: platform/data/compose.yaml is outside the YAML subset"; exit 1; }
pgimg="$(ys_get "$dflat" services/postgres/image)"
rdimg="$(ys_get "$dflat" services/redis/image)"
[ -n "$pgimg" ] && [ -n "$rdimg" ] || { echo "FAIL: cannot read the postgres and redis images from compose.yaml"; exit 1; }
mapfile -t flags < <(awk '/^  redis:/{r=1} r&&/^    command:/{c=1;next} c&&/^      - /{sub(/^      - /,""); gsub(/"/,""); print; next} c{exit}' "$platform_dir/data/compose.yaml")
[ "${#flags[@]}" -ge 8 ] || { echo "FAIL: cannot read the redis command flags from compose.yaml (got ${#flags[@]})"; exit 1; }

pull_if_missing() {
  if ! docker image inspect "$1" > /dev/null 2>&1; then
    if ! timeout 300 docker pull -q "$1" > /dev/null 2> "$T_TMP/pull-err"; then
      cat "$T_TMP/pull-err"
      skip "cannot pull $1 (image pull failure: offline or rate-limited, not a code failure)"
    fi
  fi
}
pull_if_missing "$pgimg"
pull_if_missing "$rdimg"

# ---- build the final image ----

echo "test_image: docker build (final stage)"
if timeout 900 docker build --tag "$IMG" "$here" > "$T_TMP/build.txt" 2>&1; then
  _pass
else
  echo "FAIL: docker build of the final image"
  tail -n 60 "$T_TMP/build.txt"
  exit 1
fi

# ---- the image passes deploy.sh's inspect rules, and carries no dev code ----

ports="$(docker image inspect --format '{{range $p, $_ := .Config.ExposedPorts}}{{$p}} {{end}}' "$IMG")"
expect_eq "exactly one exposed port, equal to app.yaml port" "${ports% }" "$port/tcp"
labels="$(docker image inspect --format '{{len .Config.Labels}}' "$IMG")"
expect_eq "the image has no labels" "$labels" 0
imguser="$(docker image inspect --format '{{.Config.User}}' "$IMG")"
if [[ "$imguser" =~ ^[0-9]+(:[0-9]+)?$ ]] && [[ ! "${imguser%%:*}" =~ ^0+$ ]]; then _pass; else _fail "the image user is numeric and non-root" "got '$imguser'"; fi
expect_eq "the image user is 65532:65532" "$imguser" "65532:65532"

docker create --name "$rid-extract" "$IMG" > /dev/null || { echo "FAIL: docker create for the binary extract"; exit 1; }
docker cp "$rid-extract:/server" "$T_TMP/server" > /dev/null || { echo "FAIL: cannot copy /server out of the image"; exit 1; }
docker rm -f "$rid-extract" > /dev/null 2>&1
modinfo="$(go version -m "$T_TMP/server" 2>&1)"
expect_out_has_text "$modinfo" "CGO_ENABLED=0" "go version -m reads the binary (build settings are listed)"
if grep -qE '^\s+build\s+-tags=' <<< "$modinfo"; then _fail "the binary was built with -tags" "$(grep -E 'build\s+-tags' <<< "$modinfo")"; else _pass; fi
if grep -aq 'ACCESS_DEV_EMAIL' "$T_TMP/server"; then _fail "the dev identity code (ACCESS_DEV_EMAIL) is compiled into the image"; else _pass; fi

# The binary carries its own zoneinfo (platform.ScheduleZone needs America/Los_Angeles). distroless/static ships zoneinfo
# and a dev host's go test passes either way, so neither proves the `time/tzdata` import is still there: the package
# must be in the server's dependency list, and the zone table it embeds (a zone name no other part of the binary
# carries) must be in the binary built above, which is the stripped Dockerfile output.
if deps="$(cd "$here" && go list -deps ./cmd/server 2> "$T_TMP/go-list-err")"; then
  if grep -qx 'time/tzdata' <<< "$deps"; then _pass; else _fail "the server does not import time/tzdata (go list -deps ./cmd/server)"; fi
else
  _fail "go list -deps ./cmd/server" "$(cat "$T_TMP/go-list-err")"
fi
if grep -aq 'Antarctica/Troll' "$T_TMP/server"; then _pass; else _fail "the built binary does not embed the time/tzdata zoneinfo (no zone-name table in it)"; fi

# ---- Postgres and Redis ----

docker network create "$NET" > /dev/null || { echo "FAIL: network create"; exit 1; }

pg_admin_pw="$(rand 24)"
db_pw="$(rand 40)"
redis_admin_pw="$(rand 24)"
redis_app_pw="$(rand 40)"
jobs_secret="$(rand 40)"

docker run -d --name "$PGC" --network "$NET" -e "POSTGRES_PASSWORD=$pg_admin_pw" "$pgimg" > /dev/null || { echo "FAIL: postgres start"; exit 1; }
docker volume create "$vol" > /dev/null || { echo "FAIL: volume create"; exit 1; }
hash="$(printf '%s' "$redis_admin_pw" | sha256sum | cut -d ' ' -f 1)"
{
  printf 'user default off\n'
  printf 'user admin on #%s ~* &* +@all\n' "$hash"
  printf 'user health on nopass -@all +ping\n'
} > "$T_TMP/users.acl"
docker run --rm -i -v "$vol:/data" --entrypoint sh "$rdimg" -c 'cat > /data/users.acl && chown 999:999 /data/users.acl && chmod 600 /data/users.acl' < "$T_TMP/users.acl" \
  || { echo "FAIL: seeding users.acl"; exit 1; }
docker run -d --name "$RDC" --network "$NET" -p 127.0.0.1::6379 -v "$vol:/data" "$rdimg" "${flags[@]}" > /dev/null || { echo "FAIL: redis start"; exit 1; }

pgsql() { docker exec -i "$PGC" psql -X -h 127.0.0.1 -U postgres -At -v ON_ERROR_STOP=1 "$@" 2>&1; }
rdadmin() { docker exec -i -e REDISCLI_AUTH="$redis_admin_pw" "$RDC" redis-cli --user admin --no-auth-warning "$@" 2>&1 < /dev/null; }

ready=0
for _ in $(seq 1 90); do
  if [ "$(pgsql -c 'select 1' < /dev/null)" = 1 ]; then ready=1; break; fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then echo "FAIL: postgres did not become ready"; docker logs "$PGC" 2>&1 | tail -n 15; exit 1; fi
ready=0
for _ in $(seq 1 60); do
  if [ "$(docker exec "$RDC" redis-cli --user health --pass x --no-auth-warning ping 2> /dev/null)" = PONG ]; then ready=1; break; fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then echo "FAIL: redis did not become ready"; docker logs "$RDC" 2>&1 | tail -n 15; exit 1; fi

# The app role and database, as new-db.sh creates them (CONNECTION LIMIT 3, owner of its own database).
out="$(pgsql <<< "CREATE ROLE \"$pgrole\" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 3 PASSWORD '$db_pw';
CREATE DATABASE \"$pgrole\" OWNER \"$pgrole\";")"
expect_out_has_text "$out" "CREATE DATABASE" "the app role and database were created"

# The app's Redis user: the rule new-db.sh builds, read from the real script.
# shellcheck disable=SC2016
app_rule="$(sed -n 's/^  rule="ACL SETUSER \$APP \(.*\)"$/\1/p' "$platform_dir/data/new-db.sh")"
[ -n "$app_rule" ] || { echo "FAIL: cannot read the app ACL rule from new-db.sh"; exit 1; }
r="${app_rule//\$REDIS_PW/$redis_app_pw}"
r="${r//\$APP/$app}"
set -f
# shellcheck disable=SC2086
out="$(rdadmin ACL SETUSER "$app" $r)"
set +f
expect_eq "applying the new-db.sh rule for the app user" "$out" OK

# ---- secret files (readable by uid 65532; throwaway values) ----

mkdir -p "$sec/secrets" "$sec/job-secrets"
printf '%s' "$db_pw" > "$sec/secrets/db-password"
printf '%s' "$redis_app_pw" > "$sec/secrets/redis-password"
printf '%s' "$jobs_secret" > "$sec/job-secrets/jobs-secret"
chmod 755 "$sec" "$sec/secrets" "$sec/job-secrets"
chmod 644 "$sec/secrets/"* "$sec/job-secrets/"*

fake_aud="$(printf '%064d' 0)"

# run_app <name> <publish: yes|no> [extra docker run args before the image]: deploy.sh's flags and environment.
run_app() {
  local name="$1" publish="$2" extra=()
  shift 2
  [ "$publish" = yes ] && extra+=(-p "127.0.0.1::$port")
  docker run -d --name "$name" --label "platform.app=$app" --network "$NET" \
    --group-add 64323 --group-add 64324 --cap-drop ALL --security-opt no-new-privileges:true --read-only --tmpfs /tmp \
    --memory "$memcap" --memory-swap "$memcap" --pids-limit 256 \
    -v "$sec/secrets:/run/platform/secrets:ro" -v "$sec/job-secrets:/run/platform/job-secrets:ro" \
    -e "DB_HOST=$PGC" -e "DB_PORT=5432" -e "DB_NAME=$pgrole" -e "DB_USER=$pgrole" \
    -e "DB_PASSWORD_FILE=/run/platform/secrets/db-password" \
    -e "REDIS_HOST=$RDC" -e "REDIS_PORT=6379" -e "REDIS_USER=$app" \
    -e "REDIS_PASSWORD_FILE=/run/platform/secrets/redis-password" -e "REDIS_KEY_PREFIX=$app:" \
    -e "JOBS_SECRET_FILE=/run/platform/job-secrets/jobs-secret" \
    -e "ACCESS_TEAM_DOMAIN=placeholder.cloudflareaccess.com" \
    -e "PLATFORM_DOMAIN=apps.example.test" -e "APP_HOSTNAME=$app" \
    "${extra[@]+"${extra[@]}"}" "$@" "$IMG"
}

# ---- run the app and wait for /healthz (deploy's health window is 60 s from container start) ----

if ! run_app "$APPC" yes -e "ACCESS_AUD=$fake_aud" > "$T_TMP/run-out" 2>&1; then
  echo "FAIL: docker run of the app"; cat "$T_TMP/run-out"; exit 1
fi
hostport="$(docker port "$APPC" "$port/tcp" | head -n 1)"
[ -n "$hostport" ] || { echo "FAIL: no published port for the app container"; exit 1; }
base="http://$hostport"

started=$SECONDS
healthy=0
while [ $((SECONDS - started)) -lt 60 ]; do
  if [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$base/healthz")" = 200 ]; then healthy=1; break; fi
  if [ "$(docker inspect --format '{{.State.Status}}' "$APPC" 2> /dev/null)" != running ]; then break; fi
  sleep 1
done
if [ "$healthy" -ne 1 ]; then
  echo "FAIL: /healthz was not 200 within 60 s of container start (state: $(docker inspect --format '{{.State.Status}} exit={{.State.ExitCode}}' "$APPC" 2>&1))"
  docker logs "$APPC" 2>&1 | tail -n 30
  exit 1
fi
_pass
echo "test_image: /healthz 200 after $((SECONDS - started)) s"

expect_eq "the container runs as 65532:65532" "$(docker inspect --format '{{.Config.User}}' "$APPC")" "65532:65532"
expect_eq "the root filesystem is read-only" "$(docker inspect --format '{{.HostConfig.ReadonlyRootfs}}' "$APPC")" true

# ---- HTTP probes ----

hdrs="$T_TMP/root-headers"
body="$T_TMP/root-body"
code="$(curl -s -D "$hdrs" -o "$body" -w '%{http_code}' --max-time 5 "$base/")"
expect_eq "GET / is 200" "$code" 200
if grep -qi '^content-security-policy: ' "$hdrs"; then _pass; else _fail "GET / carries the Content-Security-Policy header" "$(cat "$hdrs")"; fi
if grep -qi '^content-type: text/html' "$hdrs"; then _pass; else _fail "GET / is text/html" "$(cat "$hdrs")"; fi
if grep -qi '<!doctype html' "$body" && grep -q '/assets/' "$body"; then _pass; else _fail "GET / serves the built index.html (not the placeholder)" "$(head -c 400 "$body")"; fi
expect_eq "GET /favicon.svg is 200" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$base/favicon.svg")" 200

expect_eq "GET /api/me without a JWT is 401" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$base/api/me")" 401
# notifs: true in app.yaml and no notifs secret files mounted: the app is healthy (above) and Auth still gates the
# notify path with 401. The 500 notify_unavailable answer for an authenticated request is proved by the run.go unit test.
expect_eq "POST /api/notify/ntfy without a JWT is 401 (flag on, no notifs secrets)" \
  "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'Content-Type: application/json' -d '{}' "$base/api/notify/ntfy")" 401
expect_eq "the phone-notifications migration ran (notifs_users and destinations exist)" \
  "$(pgsql -d "$pgrole" -c "select count(*) from information_schema.tables where table_schema = 'public' and table_name in ('notifs_users', 'destinations')" < /dev/null)" 2
expect_eq "a fresh database has exactly the app's eighteen tables (goose's version table left out)" \
  "$(pgsql -d "$pgrole" -c "select string_agg(table_name, ',' order by table_name collate \"C\") from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' and table_name <> 'goose_db_version'" < /dev/null)" "choice_options,choices,custom_types,destinations,idea_conversions,ideas,items,marks,members,notifs_users,person_settings,todo_assignees,todo_reminders,todo_snoozes,todo_ticks,todos,trip_members,trips"

# Trips declares only reminder-scan and send-reminder, so an unknown job name is still guarded by the runner: no bearer and a
# wrong bearer are 401, the right one is 404.
jobs_url="$base/_jobs/anything"
job_body='{"v":1,"run_id":"run-1","job":"anything","trigger":"queue","attempt":1,"scheduled_for":null,"queue_id":"q1","enqueued_at":null,"payload":{}}'
expect_eq "POST /_jobs/anything without a bearer is 401" \
  "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'Content-Type: application/json' -d "$job_body" "$jobs_url")" 401
expect_eq "POST /_jobs/anything with a wrong bearer is 401" \
  "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'Content-Type: application/json' -H 'Authorization: Bearer wrong' -d "$job_body" "$jobs_url")" 401
expect_eq "POST /_jobs/anything with the bearer is 404 (unknown job)" \
  "$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -X POST -H 'Content-Type: application/json' -H "Authorization: Bearer $jobs_secret" -d "$job_body" "$jobs_url")" 404

# ---- members: the table, the idempotent record and the prefix search, against the real Postgres ----
# gen_query <const name in db/queries.sql.go> <$1> [<$2> ...]: the shipped SQL text with its positional parameters
# filled (extracted from the generated code, never retyped).
gen_query() {
  local n="$1" sql
  shift
  shopt -u patsub_replacement 2> /dev/null || true # bash 5.2: an & in a replacement would expand to the match (a% upper bound)
  sql="$(awk -v n="$n" '$0 ~ "^const " n " = `" { f = 1; next } f && /^`$/ { exit } f { print }' "$here/internal/app/db/queries.sql.go")"
  [ -n "$sql" ] || { echo "FAIL: cannot read $n from db/queries.sql.go"; exit 1; }
  local i=$# v # highest placeholder first, so $1 never rewrites the front of $10..$18
  while [ "$i" -ge 1 ]; do
    v="${!i}"
    sql="${sql//\$$i/$v}"
    i=$((i - 1))
  done
  printf '%s' "$sql"
}
# prepare_explain <const name> <PREPARE parameter types> <EXECUTE arguments>: one psql session that forces a generic
# plan over the shipped statement text with its $1..$n intact, then prints the EXPLAIN EXECUTE plan.
prepare_explain() {
  local sql
  sql="$(gen_query "$1")"
  printf 'SET enable_seqscan = off;\nSET plan_cache_mode = force_generic_plan;\nPREPARE stmt (%s) AS %s;\nEXPLAIN EXECUTE stmt(%s);\n' "$2" "$sql" "$3" \
    | pgsql -d "$pgrole"
}
mdb() { pgsql -d "$pgrole" "$@" < /dev/null; }
bs=$'\\'
up_us='a`'  # the successor of the prefix a_
up_pc='a&'  # the successor of the prefix a%
up_bs='a]'  # the successor of the prefix a\

expect_eq "the members migration ran (table and prefix index exist)" \
  "$(mdb -c "select count(*) from pg_indexes where schemaname = 'public' and tablename = 'members' and indexname = 'members_email_prefix_idx'")" 1
out="$(mdb -c "INSERT INTO members (email) VALUES ('Mixed@Case.test')")"
expect_out_has_text "$out" 'violates check constraint "members_email_check"' "a mixed-case email is rejected by the members CHECK"
mdb -c "$(gen_query recordMember "'rec@t.test'")" > /dev/null
mdb -c "$(gen_query recordMember "'rec@t.test'")" > /dev/null
expect_eq "RecordMember twice leaves one row" "$(mdb -c "select count(*) from members where email = 'rec@t.test'")" 1

expect_eq "the members table holds only the recorded row before the search seeds (the searches assume no other rows)" "$(mdb -c "select count(*) from members")" 1
mdb -c "INSERT INTO members (email) VALUES ('a_x@t.test'), ('a%x@t.test'), ('a${bs}x@t.test'), ('ab@t.test'), ('ac@t.test'), ('viewer@t.test'), ('vi@t.test')" > /dev/null
search_members() { # <prefix> <upper> <viewer> <max rows>
  mdb -c "$(gen_query searchMembers "'$1'" "'$2'" "'$3'" "$4")" | paste -sd ',' -
}
expect_eq "search a_ matches only the literal a_ (not ab)" "$(search_members 'a_' "$up_us" nobody@t.test 8)" "a_x@t.test"
expect_eq "search a% matches only the literal a%" "$(search_members 'a%' "$up_pc" nobody@t.test 8)" "a%x@t.test"
expect_eq "search a\\ matches only the literal backslash" "$(search_members "a${bs}" "$up_bs" nobody@t.test 8)" "a${bs}x@t.test"
expect_eq "search a: byte order (% 0x25, backslash 0x5c, _ 0x5f, b, c) and the viewer is excluded" \
  "$(search_members a b ac@t.test 8)" "a%x@t.test,a${bs}x@t.test,a_x@t.test,ab@t.test"
expect_eq "search vi excludes the viewer" "$(search_members vi vj viewer@t.test 8)" "vi@t.test"
mdb -c "INSERT INTO members (email) SELECT 'cap' || lpad(g::text, 2, '0') || '@t.test' FROM generate_series(1, 12) g" > /dev/null
expect_eq "the 8-row cap holds, lowest first" "$(search_members cap caq nobody@t.test 8 | tr ',' '\n' | wc -l | tr -d ' ')" 8
expect_eq "the capped rows are the first eight in order" "$(search_members cap caq nobody@t.test 8 | cut -d ',' -f 1,8)" "cap01@t.test,cap08@t.test"
plan="$(prepare_explain searchMembers 'text, text, text, int' "'ab', 'ac', 'nobody@t.test', 8")"
if grep -q members_email_prefix_idx <<< "$plan"; then _pass; else _fail "the prepared SearchMembers (generic plan) uses members_email_prefix_idx" "$plan"; fi

# ---- trips, trip members and person settings: the constraints and the shipped queries, against the real Postgres ----
# cte_of <const name> <$1> ...: the shipped statement wrapped as a data-modifying CTE so psql prints rows, not a command tag.
cte_of() {
  local sql
  sql="$(gen_query "$@")"
  printf 'WITH q AS (%s)' "${sql%;}"
}
d0="'2026-03-01'"
mdb -c "INSERT INTO trips (id, name, start_date, end_date, time_zone) VALUES (101, 'Alpha', $d0, '2026-03-05', 'UTC'), (102, 'Beta', '2026-02-01', '2026-02-03', 'UTC'), (103, 'Gamma', $d0, '2026-03-02', 'UTC'), (104, 'Draft', '2026-01-01', '2026-01-02', 'UTC')" > /dev/null
mdb -c "UPDATE trips SET status = 'draft' WHERE id = 104" > /dev/null
expect_eq "a trip's status defaults to active" "$(mdb -c "select status from trips where id = 101")" active
expect_eq "a trip's version defaults to 1" "$(mdb -c "select version from trips where id = 101")" 1
out="$(mdb -c "INSERT INTO trips (name, start_date, end_date, time_zone) VALUES ('Bad', '2026-03-05', '2026-03-01', 'UTC')")"
expect_out_has_text "$out" 'violates check constraint "trips_dates_check"' "end_date before start_date is refused"
out="$(mdb -c "INSERT INTO trips (name, start_date, end_date, time_zone) VALUES ('Long', '2026-01-01', '2027-01-02', 'UTC')")"
expect_out_has_text "$out" 'violates check constraint "trips_dates_check"' "a 366-day span is refused"
expect_eq "a 365-day span is accepted" "$(mdb -c "WITH i AS (INSERT INTO trips (id, name, start_date, end_date, time_zone) VALUES (110, 'Year', '2026-01-01', '2027-01-01', 'UTC') RETURNING id) SELECT id FROM i")" 110

mdb -c "INSERT INTO trip_members (trip_id, email, role) VALUES (101, 'o@t.test', 'owner'), (101, 'ed@t.test', 'editor'), (102, 'o@t.test', 'owner'), (103, 'o@t.test', 'owner'), (104, 'o@t.test', 'owner'), (110, 'o@t.test', 'owner')" > /dev/null
out="$(mdb -c "INSERT INTO trip_members (trip_id, email, role) VALUES (101, 'second@t.test', 'owner')")"
expect_out_has_text "$out" 'violates unique constraint "trip_members_one_owner_idx"' "a second owner for one trip is refused"
out="$(mdb -c "INSERT INTO trip_members (trip_id, email, role) VALUES (101, 'adm@t.test', 'admin')")"
expect_out_has_text "$out" 'violates check constraint "trip_members_role_check"' "role admin is refused"
out="$(mdb -c "INSERT INTO trip_members (trip_id, email, role) VALUES (101, 'Mixed@T.test', 'viewer')")"
expect_out_has_text "$out" 'violates check constraint "trip_members_email_check"' "a mixed-case member email is refused"

# The version check: stale changes nothing, current bumps by exactly one.
upd() { # <expected version>
  mdb -c "$(cte_of updateTripVersioned "'Alpha2'" "'2026-03-01'" "'2026-03-06'" "'UTC'" 101 "$1") SELECT count(*) FROM q"
}
expect_eq "UpdateTripVersioned with a stale version updates 0 rows" "$(upd 7)" 0
expect_eq "a stale update left the version at 1" "$(mdb -c "select version from trips where id = 101")" 1
expect_eq "UpdateTripVersioned with the current version updates 1 row" "$(upd 1)" 1
expect_eq "the update bumped the version to 2" "$(mdb -c "select version from trips where id = 101")" 2
expect_eq "the update stored the new name" "$(mdb -c "select name from trips where id = 101")" Alpha2

# Membership reads.
expect_eq "GetTripForMember returns the trip and the caller's role for a member" \
  "$(mdb -c "$(gen_query getTripForMember 101 "'ed@t.test'")" | awk -F'|' '{print $2 "/" $NF}')" "Alpha2/editor"
expect_eq "GetTripForMember returns no row for a non-member" "$(mdb -c "$(gen_query getTripForMember 101 "'nobody@t.test'")")" ""
expect_eq "ListActiveTripsForMember skips drafts and orders by start_date, id" \
  "$(mdb -c "$(gen_query listActiveTripsForMember "'o@t.test'")" | cut -d '|' -f 1 | paste -sd ',' -)" "110,102,101,103"
expect_eq "CountOwnedTrips counts only owner rows (an editor is not counted)" "$(mdb -c "$(gen_query countOwnedTrips "'ed@t.test'")")" 0
expect_eq "CountOwnedTrips counts every owned trip, drafts included" "$(mdb -c "$(gen_query countOwnedTrips "'o@t.test'")")" 5

# Delete cascades to the members.
expect_eq "DeleteTrip (the shipped statement) deletes one row" "$(mdb -c "$(gen_query deleteTrip 103)")" "DELETE 1"
expect_eq "deleting a trip removes its trip_members rows" "$(mdb -c "select count(*) from trip_members where trip_id = 103")" 0
expect_eq "DeleteTrip for a missing id deletes no row" "$(mdb -c "$(gen_query deleteTrip 999)")" "DELETE 0"

# The write path: InsertTrip, InsertTripMember and the row-locking read, as the service runs them.
new_id="$(mdb -c "$(cte_of insertTrip "'Fresh'" "'2026-06-01'" "'2026-06-03'" "'Europe/Lisbon'") SELECT id FROM q")"
if [[ "$new_id" =~ ^[0-9]+$ ]]; then _pass; else _fail "InsertTrip returns the new id" "got '$new_id'"; fi
expect_eq "InsertTrip stores the row with the active status and version 1" \
  "$(mdb -c "select name || '/' || start_date || '/' || end_date || '/' || time_zone || '/' || status || '/' || version from trips where id = $new_id")" \
  "Fresh/2026-06-01/2026-06-03/Europe/Lisbon/active/1"
expect_eq "InsertTripMember inserts the owner row" "$(mdb -c "$(gen_query insertTripMember "$new_id" "'o@t.test'" "'owner'")")" "INSERT 0 1"
out="$(mdb -c "$(gen_query insertTripMember "$new_id" "'second@t.test'" "'owner'")")"
expect_out_has_text "$out" 'violates unique constraint "trip_members_one_owner_idx"' "InsertTripMember refuses a second owner"
expect_eq "GetTripForMemberForUpdate returns the trip and the caller's role" \
  "$(mdb -c "$(gen_query getTripForMemberForUpdate "$new_id" "'o@t.test'")" | awk -F'|' '{print $2 "/" $NF}')" "Fresh/owner"
expect_eq "GetTripForMemberForUpdate returns no row for a non-member" "$(mdb -c "$(gen_query getTripForMemberForUpdate "$new_id" "'nobody@t.test'")")" ""

# Person settings.
out="$(mdb -c "INSERT INTO person_settings (email, color_scheme) VALUES ('p@t.test', 'neon')")"
expect_out_has_text "$out" 'violates check constraint "person_settings_color_scheme_check"' "an unknown colour scheme is refused"
out="$(mdb -c "INSERT INTO person_settings (email) VALUES ('Mixed@T.test')")"
expect_out_has_text "$out" 'violates check constraint "person_settings_email_check"' "a mixed-case settings email is refused"
expect_eq "UpsertPersonSettings with a NULL colour on a new email inserts the default" \
  "$(mdb -c "$(cte_of upsertPersonSettings "'new@t.test'" 'NULL::text' 'NULL::text' 'NULL::smallint' 'NULL::text') SELECT color_scheme FROM q")" confetti
expect_eq "UpsertPersonSettings sets a colour" \
  "$(mdb -c "$(cte_of upsertPersonSettings "'new@t.test'" "'candle'" 'NULL::text' 'NULL::smallint' 'NULL::text') SELECT color_scheme FROM q")" candle
expect_eq "UpsertPersonSettings with a NULL colour keeps the stored one" \
  "$(mdb -c "$(cte_of upsertPersonSettings "'new@t.test'" 'NULL::text' 'NULL::text' 'NULL::smallint' 'NULL::text') SELECT color_scheme FROM q")" candle
expect_eq "UpsertPersonSettings with a NULL name on a new email inserts an empty name" \
  "$(mdb -c "$(cte_of upsertPersonSettings "'nm@t.test'" 'NULL::text' 'NULL::text' 'NULL::smallint' 'NULL::text') SELECT '[' || display_name || ']' FROM q")" '[]'
expect_eq "UpsertPersonSettings sets a name and keeps the colour" \
  "$(mdb -c "$(cte_of upsertPersonSettings "'new@t.test'" 'NULL::text' "'Ann'" 'NULL::smallint' 'NULL::text') SELECT color_scheme || '/' || display_name FROM q")" candle/Ann
expect_eq "UpsertPersonSettings sets a colour and keeps the name" \
  "$(mdb -c "$(cte_of upsertPersonSettings "'new@t.test'" "'frosting'" 'NULL::text' 'NULL::smallint' 'NULL::text') SELECT color_scheme || '/' || display_name FROM q")" frosting/Ann
expect_eq "UpsertPersonSettings with an empty name clears it" \
  "$(mdb -c "$(cte_of upsertPersonSettings "'new@t.test'" 'NULL::text' "''" 'NULL::smallint' 'NULL::text') SELECT '[' || display_name || ']' FROM q")" '[]'
# Send hour and time zone (migration 00008): arguments are email, colour, name, hour, zone.
mdb -c "INSERT INTO person_settings (email, color_scheme, display_name) VALUES ('old@t.test', 'confetti', '')" > /dev/null
expect_eq "a row written by the old three-column upsert reads back hour 7 and Pacific time" \
  "$(mdb -c "select send_hour || '/' || time_zone from person_settings where email = 'old@t.test'")" "7/America/Los_Angeles"
out="$(mdb -c "UPDATE person_settings SET send_hour = 24 WHERE email = 'old@t.test'")"
expect_out_has_text "$out" 'violates check constraint "person_settings_send_hour_check"' "send_hour 24 is refused"
out="$(mdb -c "UPDATE person_settings SET time_zone = '' WHERE email = 'old@t.test'")"
expect_out_has_text "$out" 'violates check constraint "person_settings_time_zone_check"' "an empty time_zone is refused"
out="$(mdb -c "UPDATE person_settings SET time_zone = repeat('a', 65) WHERE email = 'old@t.test'")"
expect_out_has_text "$out" 'violates check constraint "person_settings_time_zone_check"' "a 65-byte time_zone is refused"
expect_eq "UpsertPersonSettings with a NULL hour and zone on a new email inserts 7 and Pacific time" \
  "$(mdb -c "$(cte_of upsertPersonSettings "'st@t.test'" 'NULL::text' 'NULL::text' 'NULL::smallint' 'NULL::text') SELECT send_hour || '/' || time_zone FROM q")" "7/America/Los_Angeles"
expect_eq "UpsertPersonSettings sets both the hour and the zone" \
  "$(mdb -c "$(cte_of upsertPersonSettings "'st@t.test'" 'NULL::text' 'NULL::text' '21::smallint' "'Europe/Lisbon'") SELECT send_hour || '/' || time_zone FROM q")" "21/Europe/Lisbon"
expect_eq "UpsertPersonSettings with a NULL hour and zone keeps both" \
  "$(mdb -c "$(cte_of upsertPersonSettings "'st@t.test'" "'candle'" 'NULL::text' 'NULL::smallint' 'NULL::text') SELECT send_hour || '/' || time_zone FROM q")" "21/Europe/Lisbon"
expect_eq "UpsertPersonSettings setting only the hour keeps the zone" \
  "$(mdb -c "$(cte_of upsertPersonSettings "'st@t.test'" 'NULL::text' 'NULL::text' '0::smallint' 'NULL::text') SELECT send_hour || '/' || time_zone FROM q")" "0/Europe/Lisbon"
expect_eq "UpsertPersonSettings setting only the zone keeps the hour" \
  "$(mdb -c "$(cte_of upsertPersonSettings "'st@t.test'" 'NULL::text' 'NULL::text' 'NULL::smallint' "'Asia/Tokyo'") SELECT send_hour || '/' || time_zone FROM q")" "0/Asia/Tokyo"

# ---- custom types and items: the constraints and the shipped queries, against the real Postgres ----
mdb -c "INSERT INTO trips (id, name, start_date, end_date, time_zone) VALUES (201, 'Items', '2026-04-01', '2026-04-10', 'UTC'), (202, 'Other', '2026-04-01', '2026-04-10', 'UTC'), (203, 'Cascade', '2026-04-01', '2026-04-10', 'UTC'), (204, 'Order', '2026-04-01', '2026-05-10', 'UTC'), (205, 'Outside', '2026-04-01', '2026-04-10', 'UTC')" > /dev/null
new_type() { # <trip id> <quoted name> -> the new type's id
  mdb -c "$(cte_of insertCustomType "$1" "$2" "'star'" 1) SELECT id FROM q"
}
new_item() { # <trip id> <type> <title> <start_date> <start_time|NULL> <end_date|NULL> <custom_type_id|NULL> -> the new item's id (all quoted values)
  mdb -c "$(cte_of insertItem "$1" "'$2'" "$7" "'$3'" "'$4'" "$5" NULL "'UTC'" "$6" NULL NULL "''" "''" "''" "''" "''") SELECT id FROM q"
}
type_a="$(new_type 201 "'Spa'")"
if [[ "$type_a" =~ ^[0-9]+$ ]]; then _pass; else _fail "InsertCustomType returns the new id" "got '$type_a'"; fi
type_other="$(new_type 202 "'Other spa'")"
out="$(mdb -c "INSERT INTO custom_types (trip_id, name, icon, tint) VALUES (201, 'Bad icon', 'rocket', 0)")"
expect_out_has_text "$out" 'violates check constraint "custom_types_icon_check"' "an icon outside the list is refused"
out="$(mdb -c "INSERT INTO custom_types (trip_id, name, icon, tint) VALUES (201, 'Bad tint', 'star', 6)")"
expect_out_has_text "$out" 'violates check constraint "custom_types_tint_check"' "tint 6 is refused"
out="$(mdb -c "INSERT INTO custom_types (trip_id, name, icon, tint) VALUES (201, '   ', 'star', 0)")"
expect_out_has_text "$out" 'violates check constraint "custom_types_name_check"' "a blank type name is refused"
out="$(mdb -c "INSERT INTO custom_types (trip_id, name, icon, tint) VALUES (201, 'SPA', 'star', 0)")"
expect_out_has_text "$out" 'violates unique constraint "custom_types_trip_name_idx"' "a type name differing only in case is refused within a trip"
expect_eq "the same type name is allowed in another trip" "$(mdb -c "INSERT INTO custom_types (trip_id, name, icon, tint) VALUES (202, 'Spa', 'star', 0)")" "INSERT 0 1"

out="$(mdb -c "INSERT INTO items (trip_id, type, title, start_date, time_zone) VALUES (201, 'custom', 'x', '2026-04-02', 'UTC')")"
expect_out_has_text "$out" 'violates check constraint "items_custom_type_check"' "type custom without custom_type_id is refused"
out="$(mdb -c "INSERT INTO items (trip_id, type, custom_type_id, title, start_date, time_zone) VALUES (201, 'food', $type_a, 'x', '2026-04-02', 'UTC')")"
expect_out_has_text "$out" 'violates check constraint "items_custom_type_check"' "a built-in type with a custom_type_id is refused"
out="$(mdb -c "INSERT INTO items (trip_id, type, custom_type_id, title, start_date, time_zone) VALUES (201, 'custom', $type_other, 'x', '2026-04-02', 'UTC')")"
expect_out_has_text "$out" 'violates foreign key constraint "items_custom_type_fkey"' "an item naming another trip's custom type is refused by the composite FK"
out="$(mdb -c "INSERT INTO items (trip_id, type, title, start_date, start_time, slot, time_zone) VALUES (201, 'food', 'x', '2026-04-02', '09:00', 'morning', 'UTC')")"
expect_out_has_text "$out" 'violates check constraint "items_slot_time_check"' "a slot together with a start time is refused"
out="$(mdb -c "INSERT INTO items (trip_id, type, title, start_date, end_time, slot, time_zone) VALUES (201, 'food', 'x', '2026-04-02', '09:00', 'morning', 'UTC')")"
expect_out_has_text "$out" 'violates check constraint "items_slot_time_check"' "a slot together with an end time is refused"
out="$(mdb -c "INSERT INTO items (trip_id, type, title, start_date, slot, time_zone) VALUES (201, 'food', 'x', '2026-04-02', 'night', 'UTC')")"
expect_out_has_text "$out" 'violates check constraint "items_slot_check"' "an unknown slot is refused"
out="$(mdb -c "INSERT INTO items (trip_id, type, title, start_date, end_date, time_zone) VALUES (201, 'food', 'x', '2026-04-02', '2026-04-01', 'UTC')")"
expect_out_has_text "$out" 'violates check constraint "items_end_date_check"' "end_date before start_date is refused"
out="$(mdb -c "INSERT INTO items (trip_id, type, title, start_date, time_zone, end_time_zone) VALUES (201, 'food', 'x', '2026-04-02', 'UTC', 'Asia/Tokyo')")"
expect_out_has_text "$out" 'violates check constraint "items_end_time_zone_check"' "end_time_zone on a non-travel item is refused"
expect_eq "end_time_zone on a travel item is accepted" "$(mdb -c "INSERT INTO items (trip_id, type, title, start_date, time_zone, end_time_zone) VALUES (201, 'travel', 'Flight', '2026-04-02', 'UTC', 'Asia/Tokyo')")" "INSERT 0 1"
out="$(mdb -c "INSERT INTO items (trip_id, type, title, start_date, time_zone) VALUES (201, 'food', '   ', '2026-04-02', 'UTC')")"
expect_out_has_text "$out" 'violates check constraint "items_title_check"' "a blank item title is refused"
out="$(mdb -c "INSERT INTO items (trip_id, type, title, start_date, time_zone) VALUES (201, 'food', repeat('a', 121), '2026-04-02', 'UTC')")"
expect_out_has_text "$out" 'value too long for type character varying(120)' "a 121-character item title is refused (the varchar(120) bound fires before items_title_check)"
out="$(mdb -c "INSERT INTO items (trip_id, type, title, start_date, time_zone, version) VALUES (201, 'food', 'x', '2026-04-02', 'UTC', 0)")"
expect_out_has_text "$out" 'violates check constraint "items_version_check"' "item version 0 is refused"
out="$(mdb -c "INSERT INTO custom_types (trip_id, name, icon, tint, version) VALUES (201, 'Zero', 'star', 0, 0)")"
expect_out_has_text "$out" 'violates check constraint "custom_types_version_check"' "custom type version 0 is refused"
out="$(mdb -c "INSERT INTO items (trip_id, type, title, start_date, time_zone) VALUES (201, 'food', 'x', '2026-04-02', '')")"
expect_out_has_text "$out" 'violates check constraint "items_time_zone_check"' "an empty time zone is refused"
out="$(mdb -c "INSERT INTO items (trip_id, type, title, start_date, time_zone) VALUES (201, 'food', 'x', '2026-04-02', repeat('z', 65))")"
expect_out_has_text "$out" 'violates check constraint "items_time_zone_check"' "a 65-character time zone is refused"
for probe in confirmation_number:101 address:301 link:2001 cost:51 notes:2001; do
  out="$(mdb -c "INSERT INTO items (trip_id, type, title, start_date, time_zone, ${probe%%:*}) VALUES (201, 'food', 'x', '2026-04-02', 'UTC', repeat('a', ${probe##*:}))")"
  expect_out_has_text "$out" "violates check constraint \"items_${probe%%:*}_check\"" "${probe%%:*} over its length limit is refused"
done
expect_eq "custom_types has the (id, trip_id) unique key the items FK references" \
  "$(mdb -c "select count(*) from pg_constraint where conname = 'custom_types_id_trip_id_key' and contype = 'u'")" 1

item_a="$(new_item 201 custom 'Massage' 2026-04-03 NULL NULL "$type_a")"
if [[ "$item_a" =~ ^[0-9]+$ ]]; then _pass; else _fail "InsertItem returns the new id" "got '$item_a'"; fi
expect_eq "InsertItem stores the defaults (version 1, empty booking fields)" \
  "$(mdb -c "select version || '/' || link || '/' || notes || '/' || time_zone from items where id = $item_a")" "1///UTC"
# A used type cannot be deleted: the composite FK is deferred, so the refusal comes at COMMIT.
out="$(mdb -c "BEGIN; $(gen_query deleteCustomType "$type_a" 201); COMMIT;")"
expect_out_has_text "$out" 'violates foreign key constraint "items_custom_type_fkey"' "deleting a used custom type is refused at COMMIT"
expect_eq "the refused delete left the type row" "$(mdb -c "select count(*) from custom_types where id = $type_a")" 1
expect_eq "DeleteCustomType for a type of another trip deletes no row" "$(mdb -c "$(gen_query deleteCustomType "$type_a" 202)")" "DELETE 0"
expect_eq "ListItemsUsingType names the items using the type" \
  "$(mdb -c "$(gen_query listItemsUsingType 201 "$type_a")" | cut -d '|' -f 2 | paste -sd ',' -)" "Massage"

# A trip delete cascades items and types even when an item uses a type.
type_c="$(new_type 203 "'Cascade type'")"
new_item 203 custom 'Cascade item' 2026-04-02 NULL NULL "$type_c" > /dev/null
expect_eq "DeleteTrip succeeds for a trip whose item uses its custom type" "$(mdb -c "$(gen_query deleteTrip 203)")" "DELETE 1"
expect_eq "the trip delete removed its items and custom types" \
  "$(mdb -c "select (select count(*) from items where trip_id = 203) || '/' || (select count(*) from custom_types where trip_id = 203)")" "0/0"

# The version check on items and types: stale changes nothing, current bumps by exactly one.
upd_item() { # <expected version>
  mdb -c "$(cte_of updateItemVersioned "'food'" NULL "'Renamed'" "'2026-04-03'" NULL NULL "'UTC'" NULL NULL NULL "''" "''" "''" "''" "''" "$item_a" 201 "$1") SELECT count(*) FROM q"
}
expect_eq "UpdateItemVersioned with a stale version updates 0 rows" "$(upd_item 7)" 0
expect_eq "a stale item update left the version at 1" "$(mdb -c "select version from items where id = $item_a")" 1
expect_eq "UpdateItemVersioned with the current version updates 1 row" "$(upd_item 1)" 1
expect_eq "the item update bumped the version to 2 and stored the change" \
  "$(mdb -c "select version || '/' || title || '/' || type || '/' || coalesce(custom_type_id::text, 'null') from items where id = $item_a")" "2/Renamed/food/null"
expect_eq "UpdateItemVersioned for another trip's id updates 0 rows" \
  "$(mdb -c "$(cte_of updateItemVersioned "'food'" NULL "'x'" "'2026-04-03'" NULL NULL "'UTC'" NULL NULL NULL "''" "''" "''" "''" "''" "$item_a" 202 2) SELECT count(*) FROM q")" 0
upd_type() { # <expected version>
  mdb -c "$(cte_of updateCustomTypeVersioned "'Spa2'" "'sun'" 2 "$type_a" 201 "$1") SELECT count(*) FROM q"
}
expect_eq "UpdateCustomTypeVersioned with a stale version updates 0 rows" "$(upd_type 7)" 0
expect_eq "UpdateCustomTypeVersioned with the current version updates 1 row" "$(upd_type 1)" 1
expect_eq "the type update bumped the version and stored the change" \
  "$(mdb -c "select version || '/' || name || '/' || icon || '/' || tint from custom_types where id = $type_a")" "2/Spa2/sun/2"
expect_eq "GetItem is scoped by trip" "$(mdb -c "$(gen_query getItem 202 "$item_a")")" ""
expect_eq "GetCustomType is scoped by trip" "$(mdb -c "$(gen_query getCustomType 202 "$type_a")")" ""
expect_eq "GetCustomType returns the trip's own type" "$(mdb -c "$(gen_query getCustomType 201 "$type_a")" | cut -d '|' -f 3)" "Spa2"
expect_eq "DeleteItem (the shipped statement) deletes one row" "$(mdb -c "$(gen_query deleteItem "$item_a" 201)")" "DELETE 1"
expect_eq "DeleteItem for a missing id deletes no row" "$(mdb -c "$(gen_query deleteItem "$item_a" 201)")" "DELETE 0"

# ListItems order: start_date, start_time nulls last, id.
new_item 204 food 'e' 2026-05-01 NULL NULL NULL > /dev/null
new_item 204 food 'a' 2026-05-02 NULL NULL NULL > /dev/null
new_item 204 food 'b' 2026-05-02 "'10:00'" NULL NULL > /dev/null
new_item 204 food 'c' 2026-05-02 "'09:00'" NULL NULL > /dev/null
new_item 204 food 'd' 2026-05-02 NULL NULL NULL > /dev/null
expect_eq "ListItems orders by date, time with nulls last, then id" \
  "$(mdb -c "$(gen_query listItems 204)" | cut -d '|' -f 5 | paste -sd ',' -)" "e,c,b,a,d"
# ListCustomTypes order: lower(name) COLLATE "C", id (bytes, so 'a b' < 'ab' and a non-ASCII name sorts last).
for n in "ab" "a b" "B" "é" "Z"; do new_type 204 "'$n'" > /dev/null; done
expect_eq "ListCustomTypes orders by lower(name) in byte order" \
  "$(mdb -c "$(gen_query listCustomTypes 204)" | cut -d '|' -f 3 | paste -sd ',' -)" "a b,ab,B,Z,é"
expect_eq "CountItems counts the trip's items" "$(mdb -c "$(gen_query countItems 204)")" 5

# ListItemsOutsideDates against the range 2026-04-01..2026-04-10.
new_item 205 food 'inside' 2026-04-02 NULL "'2026-04-03'" NULL > /dev/null
new_item 205 food 'edge' 2026-04-01 NULL "'2026-04-10'" NULL > /dev/null
new_item 205 food 'before' 2026-03-31 NULL NULL NULL > /dev/null
new_item 205 food 'ends-after' 2026-04-09 NULL "'2026-04-12'" NULL > /dev/null
new_item 205 food 'starts-after' 2026-04-11 NULL NULL NULL > /dev/null
expect_eq "ListItemsOutsideDates returns exactly the items outside the range, in list order" \
  "$(mdb -c "$(gen_query listItemsOutsideDates 205 "'2026-04-01'" "'2026-04-10'")" | cut -d '|' -f 2 | paste -sd ',' -)" "before,ends-after,starts-after"

# ---- ideas, conversion records and display names: the constraints and the shipped queries, against the real Postgres ----
mdb -c "INSERT INTO trips (id, name, start_date, end_date, time_zone) VALUES (301, 'Ideas', '2026-05-01', '2026-05-10', 'UTC'), (302, 'Other ideas', '2026-05-01', '2026-05-10', 'UTC'), (303, 'Ideas cascade', '2026-05-01', '2026-05-10', 'UTC'), (304, 'Ideas list', '2026-05-01', '2026-05-10', 'UTC'), (305, 'Ideas range', '2026-05-01', '2026-05-10', 'UTC'), (306, 'Ideas names', '2026-05-01', '2026-05-10', 'UTC'), (307, 'Ideas authors', '2026-05-01', '2026-05-10', 'UTC'), (308, 'Ideas authors 2', '2026-05-01', '2026-05-10', 'UTC')" > /dev/null
itype_a="$(new_type 301 "'Idea type'")"
itype_other="$(new_type 302 "'Other idea type'")"
iitem_a="$(new_item 301 activity 'Idea anchor' 2026-05-03 NULL NULL NULL)"
iitem_other="$(new_item 302 activity 'Other anchor' 2026-05-03 NULL NULL NULL)"
idea_cols="trip_id, type, custom_type_id, title, item_id, day"
expect_eq "the idea tables and the unique key their item FK references exist" \
  "$(mdb -c "select (select count(*) from pg_constraint where conname = 'items_id_trip_key' and contype = 'u') || '/' || (select count(*) from information_schema.tables where table_schema = 'public' and table_name in ('ideas', 'idea_conversions'))")" "1/2"

out="$(mdb -c "INSERT INTO ideas ($idea_cols) VALUES (301, 'explore', NULL, 'x', $iitem_a, '2026-05-03')")"
expect_out_has_text "$out" 'violates check constraint "ideas_attachment_check"' "an idea attached to both an item and a day is refused"
out="$(mdb -c "INSERT INTO ideas ($idea_cols) VALUES (301, 'custom', NULL, 'x', NULL, NULL)")"
expect_out_has_text "$out" 'violates check constraint "ideas_custom_type_check"' "idea type custom without custom_type_id is refused"
out="$(mdb -c "INSERT INTO ideas ($idea_cols) VALUES (301, 'food', $itype_a, 'x', NULL, NULL)")"
expect_out_has_text "$out" 'violates check constraint "ideas_custom_type_check"' "an idea of a built-in type with a custom_type_id is refused"
for bad_type in travel stay trip; do
  out="$(mdb -c "INSERT INTO ideas ($idea_cols) VALUES (301, '$bad_type', NULL, 'x', NULL, NULL)")"
  expect_out_has_text "$out" 'violates check constraint "ideas_type_check"' "idea type $bad_type is outside the list and refused"
done
out="$(mdb -c "INSERT INTO ideas ($idea_cols) VALUES (301, 'custom', $itype_other, 'x', NULL, NULL)")"
expect_out_has_text "$out" 'violates foreign key constraint "ideas_custom_type_fkey"' "an idea naming another trip's custom type is refused by the composite FK"
out="$(mdb -c "INSERT INTO ideas ($idea_cols) VALUES (301, 'explore', NULL, '   ', NULL, NULL)")"
expect_out_has_text "$out" 'violates check constraint "ideas_title_check"' "a blank idea title is refused"
out="$(mdb -c "INSERT INTO ideas ($idea_cols) VALUES (301, 'explore', NULL, repeat('a', 121), NULL, NULL)")"
expect_out_has_text "$out" 'value too long for type character varying(120)' "a 121-character idea title is refused (the varchar(120) bound fires before ideas_title_check)"
out="$(mdb -c "INSERT INTO ideas (trip_id, type, title, note) VALUES (301, 'explore', 'x', repeat('n', 501))")"
expect_out_has_text "$out" 'violates check constraint "ideas_note_check"' "a 501-character idea note is refused"
expect_eq "a 500-character note and a 120-character title are accepted" \
  "$(mdb -c "INSERT INTO ideas (trip_id, type, title, note) VALUES (301, 'explore', repeat('t', 120), repeat('n', 500))")" "INSERT 0 1"
out="$(mdb -c "INSERT INTO ideas (trip_id, type, title, version) VALUES (301, 'explore', 'x', 0)")"
expect_out_has_text "$out" 'violates check constraint "ideas_version_check"' "idea version 0 is refused"
out="$(mdb -c "INSERT INTO ideas ($idea_cols) VALUES (301, 'explore', NULL, 'x', $iitem_other, NULL)")"
expect_out_has_text "$out" 'violates foreign key constraint "ideas_item_fkey"' "an idea on an item of another trip is refused by the composite FK"
out="$(mdb -c "INSERT INTO idea_conversions (item_id, trip_id, item_version, idea_id, idea_version, type, title, note, was_anytime) VALUES ($iitem_other, 301, 1, 1, 1, 'explore', 'x', '', false)")"
expect_out_has_text "$out" 'violates foreign key constraint "idea_conversions_item_fkey"' "a conversion record naming an item of another trip is refused"

# NO ACTION on the item FK: an item that still has ideas cannot be deleted, until ReattachItemIdeas moves them.
mdb -c "INSERT INTO ideas ($idea_cols) VALUES (301, 'explore', NULL, 'On the anchor', $iitem_a, NULL)" > /dev/null
out="$(mdb -c "$(gen_query deleteItem "$iitem_a" 301)")"
expect_out_has_text "$out" 'violates foreign key constraint "ideas_item_fkey"' "deleting an item that has ideas is refused"
expect_eq "the refused delete left the item" "$(mdb -c "select count(*) from items where id = $iitem_a")" 1
expect_eq "ReattachItemIdeas for another trip's id moves nothing" \
  "$(mdb -c "$(cte_of reattachItemIdeas "'2026-05-03'" 302 "$iitem_a") SELECT count(*) FROM q")" 0
expect_eq "ReattachItemIdeas moves the item's ideas to the day, bumps their versions and returns them" \
  "$(mdb -c "$(cte_of reattachItemIdeas "'2026-05-03'" 301 "$iitem_a") SELECT title || '/' || coalesce(item_id::text, 'none') || '/' || day || '/' || version FROM q")" "On the anchor/none/2026-05-03/2"
expect_eq "DeleteItem succeeds once its ideas are re-attached" "$(mdb -c "$(gen_query deleteItem "$iitem_a" 301)")" "DELETE 1"

# A conversion record goes with its item.
iitem_conv="$(new_item 301 food 'Converted' 2026-05-04 NULL NULL NULL)"
mdb -c "INSERT INTO idea_conversions (item_id, trip_id, item_version, idea_id, idea_version, type, title, note, was_anytime) VALUES ($iitem_conv, 301, 1, 5, 1, 'food', 'Converted', '', true)" > /dev/null
expect_eq "DeleteItem deletes an item that has a conversion record" "$(mdb -c "$(gen_query deleteItem "$iitem_conv" 301)")" "DELETE 1"
expect_eq "deleting an item removes its conversion row" "$(mdb -c "select count(*) from idea_conversions where item_id = $iitem_conv")" 0

# A trip delete cascades items, types, ideas on items, ideas using a custom type (the deferred FK) and conversion rows.
itype_c="$(new_type 303 "'Idea cascade type'")"
iitem_c="$(new_item 303 activity 'Cascade anchor' 2026-05-03 NULL NULL NULL)"
iitem_c2="$(new_item 303 food 'Cascade converted' 2026-05-03 NULL NULL NULL)"
mdb -c "INSERT INTO ideas ($idea_cols) VALUES (303, 'explore', NULL, 'on item', $iitem_c, NULL), (303, 'custom', $itype_c, 'typed', NULL, '2026-05-02'), (303, 'rest', NULL, 'anytime', NULL, NULL)" > /dev/null
mdb -c "INSERT INTO idea_conversions (item_id, trip_id, item_version, idea_id, idea_version, type, title, note, was_anytime) VALUES ($iitem_c2, 303, 1, 6, 1, 'food', 'x', '', true)" > /dev/null
expect_eq "DeleteTrip succeeds for a trip with item-attached ideas, a custom-type idea and a conversion row" "$(mdb -c "$(gen_query deleteTrip 303)")" "DELETE 1"
expect_eq "the trip delete left no ideas, conversion rows, items or types" \
  "$(mdb -c "select (select count(*) from ideas where trip_id = 303) || '/' || (select count(*) from idea_conversions where trip_id = 303) || '/' || (select count(*) from items where trip_id = 303) || '/' || (select count(*) from custom_types where trip_id = 303)")" "0/0/0/0"
mdb -c "INSERT INTO ideas ($idea_cols) VALUES (301, 'custom', $itype_a, 'uses the type', NULL, NULL)" > /dev/null
out="$(mdb -c "BEGIN; $(gen_query deleteCustomType "$itype_a" 301); COMMIT;")"
expect_out_has_text "$out" 'violates foreign key constraint "ideas_custom_type_fkey"' "deleting a custom type that only an idea uses is refused at COMMIT"

# Display names: the person's own column, trimmed and at most 40 characters.
expect_eq "person_settings.display_name defaults to the empty string" \
  "$(mdb -c "INSERT INTO person_settings (email) VALUES ('dn0@t.test')" > /dev/null; mdb -c "select '[' || display_name || ']' from person_settings where email = 'dn0@t.test'")" "[]"
out="$(mdb -c "INSERT INTO person_settings (email, display_name) VALUES ('dn1@t.test', ' Ann ')")"
expect_out_has_text "$out" 'violates check constraint "person_settings_display_name_check"' "a display name with surrounding spaces is refused"
out="$(mdb -c "INSERT INTO person_settings (email, display_name) VALUES ('dn2@t.test', repeat('n', 41))")"
expect_out_has_text "$out" 'value too long for type character varying(40)' "a 41-character display name is refused"
expect_eq "a 40-character display name is accepted" "$(mdb -c "INSERT INTO person_settings (email, display_name) VALUES ('dn3@t.test', repeat('n', 40))")" "INSERT 0 1"

# Every idea query as shipped. InsertIdea and InsertIdeaWithID.
iid="$(mdb -c "$(cte_of insertIdea 301 "'explore'" NULL "'Walk'" "'a note'" NULL NULL "'a@t.test'") SELECT id FROM q")"
if [[ "$iid" =~ ^[0-9]+$ ]]; then _pass; else _fail "InsertIdea returns the new id" "got '$iid'"; fi
expect_eq "InsertIdea stores the row with version 1 and the given fields" \
  "$(mdb -c "select version || '/' || type || '/' || title || '/' || note || '/' || coalesce(item_id::text, 'n') || '/' || coalesce(day::text, 'n') || '/' || author_email from ideas where id = $iid")" "1/explore/Walk/a note/n/n/a@t.test"
expect_eq "InsertIdeaWithID stores the given id and version" \
  "$(mdb -c "$(cte_of insertIdeaWithID 9900 301 "'food'" NULL "'Restored'" "''" NULL "'2026-05-02'" NULL 4) SELECT id || '/' || version || '/' || day || '/' || coalesce(author_email, 'null') FROM q")" "9900/4/2026-05-02/null"
out="$(mdb -c "$(gen_query insertIdeaWithID 9900 301 "'food'" NULL "'Again'" "''" NULL NULL NULL 1)")"
expect_out_has_text "$out" 'violates unique constraint "ideas_pkey"' "InsertIdeaWithID for a taken id is refused"

# GetIdea is scoped by trip.
expect_eq "GetIdea returns the trip's own idea" "$(mdb -c "$(gen_query getIdea 301 "$iid")" | cut -d '|' -f 5)" "Walk"
expect_eq "GetIdea for another trip returns no row" "$(mdb -c "$(gen_query getIdea 302 "$iid")")" ""

# ListIdeas: only the trip's rows, ordered by created_at then id.
mdb -c "INSERT INTO ideas (id, trip_id, type, title, created_at) VALUES (9101, 304, 'explore', 'c', '2026-01-02'), (9102, 304, 'explore', 'a', '2026-01-01'), (9103, 304, 'explore', 'b', '2026-01-01'), (9104, 302, 'explore', 'other trip', '2026-01-01')" > /dev/null
expect_eq "ListIdeas returns only its trip's rows ordered by created_at, id" \
  "$(mdb -c "$(gen_query listIdeas 304)" | cut -d '|' -f 5 | paste -sd ',' -)" "a,b,c"
expect_eq "CountIdeas counts only its trip" "$(mdb -c "$(gen_query countIdeas 304)")" 3

# UpdateIdeaVersioned: stale or another trip changes nothing, the current version bumps by one.
upd_idea() { # <expected version> <trip id>
  mdb -c "$(gen_query updateIdeaVersioned "'food'" NULL "'Renamed'" "'new note'" NULL "'2026-05-04'" "$iid" "$2" "$1")"
}
expect_eq "UpdateIdeaVersioned with a stale version changes 0 rows" "$(upd_idea 7 301)" "UPDATE 0"
expect_eq "UpdateIdeaVersioned for another trip changes 0 rows" "$(upd_idea 1 302)" "UPDATE 0"
expect_eq "a refused update left the idea at version 1" "$(mdb -c "select version || '/' || title from ideas where id = $iid")" "1/Walk"
expect_eq "UpdateIdeaVersioned with the current version changes 1 row" "$(upd_idea 1 301)" "UPDATE 1"
expect_eq "the update bumped the version and stored the change" \
  "$(mdb -c "select version || '/' || type || '/' || title || '/' || note || '/' || day from ideas where id = $iid")" "2/food/Renamed/new note/2026-05-04"
expect_eq "DeleteIdea for another trip deletes no row" "$(mdb -c "$(gen_query deleteIdea "$iid" 302)")" "DELETE 0"
expect_eq "DeleteIdea deletes its row" "$(mdb -c "$(gen_query deleteIdea "$iid" 301)")" "DELETE 1"
expect_eq "DeleteIdea for a missing id deletes no row" "$(mdb -c "$(gen_query deleteIdea "$iid" 301)")" "DELETE 0"

# ListIdeasOutsideDates against 2026-05-01..2026-05-10: day ideas only, ordered by day then id.
iitem_r="$(new_item 305 activity 'Range anchor' 2026-05-03 NULL NULL NULL)"
mdb -c "INSERT INTO ideas (id, trip_id, type, title, item_id, day) VALUES (9201, 305, 'explore', 'after', NULL, '2026-05-11'), (9202, 305, 'explore', 'before', NULL, '2026-04-30'), (9203, 305, 'explore', 'before2', NULL, '2026-04-30'), (9204, 305, 'explore', 'inside', NULL, '2026-05-10'), (9205, 305, 'explore', 'edge', NULL, '2026-05-01'), (9206, 305, 'explore', 'on item', $iitem_r, NULL), (9207, 305, 'explore', 'anytime', NULL, NULL), (9208, 302, 'explore', 'other trip', NULL, '2026-04-01')" > /dev/null
expect_eq "ListIdeasOutsideDates returns the day ideas before and after the range in day, id order, and no item or Anytime idea" \
  "$(mdb -c "$(gen_query listIdeasOutsideDates 305 "'2026-05-01'" "'2026-05-10'")" | cut -d '|' -f 2 | paste -sd ',' -)" "before,before2,after"

# ListIdeasUsingType returns only the ideas using that type (of this trip).
mdb -c "INSERT INTO ideas ($idea_cols) VALUES (301, 'custom', $itype_a, 'Typed again', NULL, '2026-05-02'), (301, 'explore', NULL, 'Untyped', NULL, NULL), (302, 'custom', $itype_other, 'Other trip typed', NULL, NULL)" > /dev/null
expect_eq "ListIdeasUsingType returns only the ideas using the type" \
  "$(mdb -c "$(gen_query listIdeasUsingType 301 "$itype_a")" | cut -d '|' -f 2 | paste -sd ',' -)" "uses the type,Typed again"

# ListIdeaAuthorNames: each named author once (any email case), no empty names, former members or other trips' authors.
mdb -c "INSERT INTO person_settings (email, display_name) VALUES ('ann@t.test', 'Ann'), ('bob@t.test', ''), ('eve@t.test', 'Eve'), ('dee@t.test', 'Dee')" > /dev/null
mdb -c "INSERT INTO ideas (trip_id, type, title, author_email) VALUES (306, 'explore', '1', 'ann@t.test'), (306, 'explore', '2', 'Ann@T.test'), (306, 'explore', '3', 'bob@t.test'), (306, 'explore', '4', NULL), (306, 'explore', '5', 'cy@t.test'), (306, 'explore', '6', 'EVE@t.test'), (302, 'explore', '7', 'dee@t.test')" > /dev/null
expect_eq "ListIdeaAuthorNames returns each named author once" \
  "$(mdb -c "$(gen_query listIdeaAuthorNames 306)" | paste -sd ',' -)" "ann@t.test|Ann,eve@t.test|Eve"

# ClearIdeaAuthor clears both tables for that trip and email, ignoring case, and nothing else.
iitem_z1="$(new_item 307 food 'Z1' 2026-05-02 NULL NULL NULL)"
iitem_z2="$(new_item 307 food 'Z2' 2026-05-02 NULL NULL NULL)"
mdb -c "INSERT INTO ideas (id, trip_id, type, title, author_email) VALUES (9301, 307, 'explore', 'z1', 'zed@t.test'), (9302, 307, 'explore', 'z2', 'ZED@t.test'), (9303, 307, 'explore', 'y', 'yan@t.test'), (9304, 308, 'explore', 'z other trip', 'zed@t.test')" > /dev/null
mdb -c "INSERT INTO idea_conversions (item_id, trip_id, item_version, idea_id, idea_version, type, title, note, was_anytime, author_email) VALUES ($iitem_z1, 307, 1, 1, 1, 'food', 'c1', '', false, 'Zed@t.test'), ($iitem_z2, 307, 1, 2, 1, 'food', 'c2', '', false, 'yan@t.test')" > /dev/null
expect_eq "ClearIdeaAuthor reports the rows it cleared" "$(mdb -c "$(gen_query clearIdeaAuthor 307 "'zed@T.test'")")" 3
expect_eq "ClearIdeaAuthor cleared that person's ideas and nobody else's, in this trip only" \
  "$(mdb -c "select string_agg(coalesce(author_email, '-'), ',' order by id) from ideas where trip_id in (307, 308)")" "-,-,yan@t.test,zed@t.test"
expect_eq "ClearIdeaAuthor cleared that person's conversion record and not the other author's" \
  "$(mdb -c "select string_agg(coalesce(author_email, '-'), ',' order by item_id) from idea_conversions where trip_id = 307")" "-,yan@t.test"
expect_eq "the cleared ideas stay" "$(mdb -c "select count(*) from ideas where trip_id = 307")" 3

# InsertIdeaConversion then GetIdeaConversion returns the stored snapshot, scoped by trip.
iitem_s="$(new_item 301 food 'Snap' 2026-05-04 NULL NULL NULL)"
expect_eq "InsertIdeaConversion inserts the snapshot" \
  "$(mdb -c "$(gen_query insertIdeaConversion "$iitem_s" 301 2 77 4 "'food'" NULL "'Snap'" "'n'" NULL "'2026-05-04'" true "'a@t.test'")")" "INSERT 0 1"
expect_eq "GetIdeaConversion returns the stored snapshot" \
  "$(mdb -c "$(gen_query getIdeaConversion 301 "$iitem_s")" | cut -d '|' -f 1,3,4,5,8,10,11,12,13)" "$iitem_s|2|77|4|Snap||2026-05-04|t|a@t.test"
expect_eq "GetIdeaConversion is scoped by trip" "$(mdb -c "$(gen_query getIdeaConversion 302 "$iitem_s")")" ""
out="$(mdb -c "$(gen_query insertIdeaConversion "$iitem_s" 301 2 78 1 "'food'" NULL "'Again'" "''" NULL NULL false NULL)")"
expect_out_has_text "$out" 'violates unique constraint "idea_conversions_pkey"' "a second conversion record for one item is refused"

# ---- choices, options and marks (trips-choices Step 1): the constraints, the cascades and the shipped queries ----
mdb -c "INSERT INTO trips (id, name, start_date, end_date, time_zone) VALUES (401, 'Choices', '2026-05-01', '2026-05-10', 'UTC'), (402, 'Choices other', '2026-05-01', '2026-05-10', 'UTC'), (403, 'Choices cascade', '2026-05-01', '2026-05-10', 'UTC')" > /dev/null
mdb -c "INSERT INTO trip_members (trip_id, email, role) VALUES (401, 'o@t.test', 'owner'), (401, 'ann@t.test', 'viewer'), (401, 'bob@t.test', 'viewer'), (402, 'o@t.test', 'owner'), (403, 'o@t.test', 'owner')" > /dev/null
c_a="$(new_item 401 activity 'Choice a' 2026-05-03 NULL NULL NULL)"
c_b="$(new_item 401 activity 'Choice b' 2026-05-03 NULL NULL NULL)"
c_c="$(new_item 401 activity 'Choice c' 2026-05-03 NULL NULL NULL)"
c_other="$(new_item 402 activity 'Other trip plan' 2026-05-03 NULL NULL NULL)"
new_idea() { mdb -c "WITH i AS (INSERT INTO ideas (trip_id, type, title) VALUES ($1, 'explore', '$2') RETURNING id) SELECT id FROM i"; }
c_idea="$(new_idea 401 'Choice idea')"
c_idea_other="$(new_idea 402 'Other trip idea')"
expect_eq "the choice tables and the unique key marks reference on ideas exist" \
  "$(mdb -c "select (select count(*) from pg_constraint where conname = 'ideas_id_trip_key' and contype = 'u') || '/' || (select count(*) from information_schema.tables where table_schema = 'public' and table_name in ('choices', 'choice_options', 'marks'))")" "1/3"

choice_a="$(mdb -c "$(cte_of insertChoice 401) SELECT id FROM q")"
choice_b="$(mdb -c "$(cte_of insertChoice 401) SELECT id FROM q")"
choice_x="$(mdb -c "$(cte_of insertChoice 402) SELECT id FROM q")"
expect_eq "InsertChoice starts a choice at version 1" "$(mdb -c "select version from choices where id = $choice_a")" 1
out="$(mdb -c "INSERT INTO choices (trip_id, version) VALUES (401, 0)")"
expect_out_has_text "$out" 'violates check constraint "choices_version_check"' "choice version 0 is refused"
expect_eq "InsertChoiceOption adds a plan to a choice" "$(mdb -c "$(gen_query insertChoiceOption "$c_a" "$choice_a" 401)")" "INSERT 0 1"
mdb -c "$(gen_query insertChoiceOption "$c_b" "$choice_a" 401)" > /dev/null
out="$(mdb -c "$(gen_query insertChoiceOption "$c_a" "$choice_b" 401)")"
expect_out_has_text "$out" 'violates unique constraint "choice_options_pkey"' "a plan in two choices is refused"
out="$(mdb -c "$(gen_query insertChoiceOption "$c_other" "$choice_a" 401)")"
expect_out_has_text "$out" 'violates foreign key constraint "choice_options_item_fkey"' "an option on a plan of another trip is refused"
out="$(mdb -c "$(gen_query insertChoiceOption "$c_c" "$choice_x" 401)")"
expect_out_has_text "$out" 'violates foreign key constraint "choice_options_choice_fkey"' "an option in a choice of another trip is refused"

out="$(mdb -c "INSERT INTO marks (trip_id, email, item_id, idea_id) VALUES (401, 'ann@t.test', $c_a, $c_idea)")"
expect_out_has_text "$out" 'violates check constraint "marks_target_check"' "a mark with both targets is refused"
out="$(mdb -c "INSERT INTO marks (trip_id, email) VALUES (401, 'ann@t.test')")"
expect_out_has_text "$out" 'violates check constraint "marks_target_check"' "a mark with no target is refused"
out="$(mdb -c "INSERT INTO marks (trip_id, email, item_id) VALUES (401, 'Ann@T.test', $c_a)")"
expect_out_has_text "$out" 'violates check constraint "marks_email_check"' "an uppercase mark email is refused"
out="$(mdb -c "INSERT INTO marks (trip_id, email, item_id) VALUES (401, '', $c_a)")"
expect_out_has_text "$out" 'violates check constraint "marks_email_check"' "an empty mark email is refused"
out="$(mdb -c "INSERT INTO marks (trip_id, email, idea_id) VALUES (401, 'ann@t.test', $c_idea_other)")"
expect_out_has_text "$out" 'violates foreign key constraint "marks_idea_fkey"' "a mark on an idea of another trip is refused"
out="$(mdb -c "INSERT INTO marks (trip_id, email, item_id) VALUES (401, 'ann@t.test', $c_other)")"
expect_out_has_text "$out" 'violates foreign key constraint "marks_item_fkey"' "a mark on a plan of another trip is refused"

expect_eq "InsertMark marks a plan" "$(mdb -c "$(gen_query insertMark 401 "'ann@t.test'" "$c_a" NULL)")" "INSERT 0 1"
expect_eq "InsertMark twice for one person and plan leaves one row (ON CONFLICT DO NOTHING)" "$(mdb -c "$(gen_query insertMark 401 "'ann@t.test'" "$c_a" NULL)")" "INSERT 0 0"
expect_eq "the repeated InsertMark left one row" "$(mdb -c "select count(*) from marks where item_id = $c_a and email = 'ann@t.test'")" 1
out="$(mdb -c "INSERT INTO marks (trip_id, email, item_id) VALUES (401, 'ann@t.test', $c_a)")"
expect_out_has_text "$out" 'violates unique constraint "marks_item_email_key"' "a duplicate plan mark is refused by the unique index"
mdb -c "$(gen_query insertMark 401 "'bob@t.test'" "$c_a" NULL)" > /dev/null
mdb -c "$(gen_query insertMark 401 "'ann@t.test'" NULL "$c_idea")" > /dev/null
expect_eq "InsertMark twice on an idea leaves one row" "$(mdb -c "$(gen_query insertMark 401 "'ann@t.test'" NULL "$c_idea")")" "INSERT 0 0"
out="$(mdb -c "INSERT INTO marks (trip_id, email, idea_id) VALUES (401, 'ann@t.test', $c_idea)")"
expect_out_has_text "$out" 'violates unique constraint "marks_idea_email_key"' "a duplicate idea mark is refused by the unique index"
mdb -c "$(gen_query insertMark 401 "'carol@t.test'" NULL "$c_idea")" > /dev/null
mdb -c "$(gen_query insertMark 402 "'ann@t.test'" "$c_other" NULL)" > /dev/null
expect_eq "ListMarks returns current members' marks in order, with the display name ('' when none)" \
  "$(mdb -c "$(gen_query listMarks 401)" | cut -d '|' -f 2,5 | paste -sd ',' -)" "ann@t.test|Ann,bob@t.test|,ann@t.test|Ann"
expect_eq "ListTargetMarks returns one plan's member marks" \
  "$(mdb -c "$(gen_query listTargetMarks 401 "$c_a" NULL)" | cut -d '|' -f 2,5 | paste -sd ',' -)" "ann@t.test|Ann,bob@t.test|"
expect_eq "ListTargetMarks leaves out a mark whose email is not a member (carol)" \
  "$(mdb -c "$(gen_query listTargetMarks 401 NULL "$c_idea")" | cut -d '|' -f 2,5 | paste -sd ',' -)" "ann@t.test|Ann"
expect_eq "ListTargetMarks is scoped by trip" "$(mdb -c "$(gen_query listTargetMarks 402 "$c_a" NULL)")" ""
expect_eq "CountIdeaMarks counts only current members' marks" "$(mdb -c "$(gen_query countIdeaMarks 401 "$c_idea")")" 1
expect_eq "the non-member's mark is still stored" "$(mdb -c "select count(*) from marks where idea_id = $c_idea")" 2
expect_eq "CountIdeaMarks is scoped by trip" "$(mdb -c "$(gen_query countIdeaMarks 402 "$c_idea")")" 0

expect_eq "GetChoice returns the trip's own choice" "$(mdb -c "$(gen_query getChoice 401 "$choice_a")" | cut -d '|' -f 1,3)" "$choice_a|1"
expect_eq "GetChoice is scoped by trip" "$(mdb -c "$(gen_query getChoice 402 "$choice_a")")" ""
expect_eq "ListChoices lists only the trip's choices, by id" "$(mdb -c "$(gen_query listChoices 401)" | cut -d '|' -f 1 | paste -sd ',' -)" "$choice_a,$choice_b"
expect_eq "ListChoiceOptions lists the trip's options" "$(mdb -c "$(gen_query listChoiceOptions 401)" | paste -sd ',' -)" "$choice_a|$c_a,$choice_a|$c_b"
expect_eq "ListChoiceOptions is scoped by trip" "$(mdb -c "$(gen_query listChoiceOptions 402)")" ""
expect_eq "ListChoiceItems lists one choice's plans" "$(mdb -c "$(gen_query listChoiceItems 401 "$choice_a")" | paste -sd ',' -)" "$c_a,$c_b"
expect_eq "GetChoiceOfItem names the plan's choice" "$(mdb -c "$(gen_query getChoiceOfItem 401 "$c_a")")" "$choice_a"
expect_eq "GetChoiceOfItem returns no row for a plan in no choice" "$(mdb -c "$(gen_query getChoiceOfItem 401 "$c_c")")" ""
expect_eq "GetChoiceOfItem is scoped by trip" "$(mdb -c "$(gen_query getChoiceOfItem 402 "$c_a")")" ""
expect_eq "BumpChoiceVersioned bumps one row at the expected version" "$(mdb -c "$(gen_query bumpChoiceVersioned "$choice_a" 401 1)")" "UPDATE 1"
expect_eq "BumpChoiceVersioned changes 0 rows when the version is stale" "$(mdb -c "$(gen_query bumpChoiceVersioned "$choice_a" 401 1)")" "UPDATE 0"
expect_eq "BumpChoiceVersioned is scoped by trip" "$(mdb -c "$(gen_query bumpChoiceVersioned "$choice_a" 402 2)")" "UPDATE 0"
expect_eq "the choice is at version 2 after one bump" "$(mdb -c "select version from choices where id = $choice_a")" 2
expect_eq "DeleteMark is scoped by trip" "$(mdb -c "$(gen_query deleteMark 402 "'bob@t.test'" "$c_a" NULL)")" "DELETE 0"
expect_eq "DeleteMark deletes one person's mark on a plan" "$(mdb -c "$(gen_query deleteMark 401 "'bob@t.test'" "$c_a" NULL)")" "DELETE 1"
expect_eq "DeleteMark for a missing mark deletes no row" "$(mdb -c "$(gen_query deleteMark 401 "'bob@t.test'" "$c_a" NULL)")" "DELETE 0"
expect_eq "DeleteMark leaves the person's mark on the idea" "$(mdb -c "select count(*) from marks where email = 'ann@t.test' and idea_id = $c_idea")" 1

# Cascades: a plan takes its option row and marks, an idea its marks, a choice its options (plans and marks stay).
mdb -c "$(gen_query insertMark 401 "'ann@t.test'" "$c_b" NULL)" > /dev/null
expect_eq "DeleteItem deletes a plan that is in a choice and has marks" "$(mdb -c "$(gen_query deleteItem "$c_b" 401)")" "DELETE 1"
expect_eq "deleting a plan cascades its option row and marks, and keeps the choice and the other option" \
  "$(mdb -c "select (select count(*) from choice_options where item_id = $c_b) || '/' || (select count(*) from marks where item_id = $c_b) || '/' || (select count(*) from choices where id = $choice_a) || '/' || (select count(*) from choice_options where item_id = $c_a)")" "0/0/1/1"
expect_eq "DeleteIdea deletes an idea that has marks" "$(mdb -c "$(gen_query deleteIdea "$c_idea" 401)")" "DELETE 1"
expect_eq "deleting an idea cascades its marks (members' and not)" "$(mdb -c "select count(*) from marks where idea_id = $c_idea")" 0
expect_eq "DeleteChoice is scoped by trip" "$(mdb -c "$(gen_query deleteChoice "$choice_a" 402)")" "DELETE 0"
expect_eq "DeleteChoice deletes the choice" "$(mdb -c "$(gen_query deleteChoice "$choice_a" 401)")" "DELETE 1"
expect_eq "deleting a choice cascades its options and leaves the plans and their marks" \
  "$(mdb -c "select (select count(*) from choice_options where choice_id = $choice_a) || '/' || (select count(*) from items where id = $c_a) || '/' || (select count(*) from marks where item_id = $c_a)")" "0/1/1"
mdb -c "$(gen_query insertChoiceOption "$c_c" "$choice_b" 401)" > /dev/null
expect_eq "DeleteChoiceOption is scoped by trip" "$(mdb -c "$(gen_query deleteChoiceOption "$c_c" 402)")" "DELETE 0"
expect_eq "DeleteChoiceOption removes the option row" "$(mdb -c "$(gen_query deleteChoiceOption "$c_c" 401)")" "DELETE 1"
expect_eq "DeleteChoiceOption for a missing row deletes no row" "$(mdb -c "$(gen_query deleteChoiceOption "$c_c" 401)")" "DELETE 0"
expect_eq "DeleteItemMarks is scoped by trip" "$(mdb -c "$(gen_query deleteItemMarks 402 "$c_a")")" "DELETE 0"
expect_eq "DeleteItemMarks deletes a plan's marks" "$(mdb -c "$(gen_query deleteItemMarks 401 "$c_a")")" "DELETE 1"
mdb -c "$(gen_query insertMark 401 "'ann@t.test'" "$c_a" NULL)" > /dev/null
mdb -c "$(gen_query insertMark 401 "'ann@t.test'" "$c_c" NULL)" > /dev/null
mdb -c "$(gen_query insertMark 401 "'bob@t.test'" "$c_c" NULL)" > /dev/null
expect_eq "DeleteMemberMarks ignores case and deletes the person's marks in that trip" "$(mdb -c "$(gen_query deleteMemberMarks 401 "'Ann@T.test'")")" "DELETE 2"
expect_eq "DeleteMemberMarks left other people's marks and the same person's marks in another trip" \
  "$(mdb -c "select (select count(*) from marks where trip_id = 401) || '/' || (select count(*) from marks where trip_id = 402)")" "1/1"

# A trip delete takes its choices, options and both kinds of marks.
d_a="$(new_item 403 activity 'Cascade a' 2026-05-03 NULL NULL NULL)"
d_b="$(new_item 403 activity 'Cascade b' 2026-05-03 NULL NULL NULL)"
d_idea="$(new_idea 403 'Cascade idea')"
d_choice="$(mdb -c "$(cte_of insertChoice 403) SELECT id FROM q")"
mdb -c "$(gen_query insertChoiceOption "$d_a" "$d_choice" 403)" > /dev/null
mdb -c "$(gen_query insertChoiceOption "$d_b" "$d_choice" 403)" > /dev/null
mdb -c "$(gen_query insertMark 403 "'ann@t.test'" "$d_a" NULL)" > /dev/null
mdb -c "$(gen_query insertMark 403 "'ann@t.test'" NULL "$d_idea")" > /dev/null
expect_eq "DeleteTrip succeeds for a trip with choices, options and both kinds of marks" "$(mdb -c "$(gen_query deleteTrip 403)")" "DELETE 1"
expect_eq "the trip delete left no choices, options or marks" \
  "$(mdb -c "select (select count(*) from choices where trip_id = 403) || '/' || (select count(*) from choice_options where trip_id = 403) || '/' || (select count(*) from marks where trip_id = 403) || '/' || (select count(*) from items where trip_id = 403)")" "0/0/0/0"

# Member statements (trips-sharing Step 1): the owner row is guarded in SQL, the primary key refuses a duplicate.
mdb -c "$(gen_query insertTripMember 101 "'a@t.test'" "'viewer'")" > /dev/null
out="$(mdb -c "$(gen_query insertTripMember 101 "'a@t.test'" "'editor'")")"
expect_out_has_text "$out" 'violates unique constraint "trip_members_pkey"' "a duplicate (trip, email) member insert is refused by the primary key"
expect_eq "ListTripMembers puts the owner first, then the rest by email" \
  "$(mdb -c "$(gen_query listTripMembers 101)" | cut -d '|' -f 1 | paste -sd ',' -)" "o@t.test,a@t.test,ed@t.test"
expect_eq "UpdateTripMemberRole never updates the owner row" "$(mdb -c "$(gen_query updateTripMemberRole "'editor'" 101 "'o@t.test'")")" "UPDATE 0"
expect_eq "the owner row kept its role" "$(mdb -c "select role from trip_members where trip_id = 101 and email = 'o@t.test'")" owner
expect_eq "UpdateTripMemberRole changes a member's role" "$(mdb -c "$(gen_query updateTripMemberRole "'editor'" 101 "'a@t.test'")")" "UPDATE 1"
expect_eq "UpdateTripMemberRole for a missing email updates no row" "$(mdb -c "$(gen_query updateTripMemberRole "'editor'" 101 "'ghost@t.test'")")" "UPDATE 0"
expect_eq "DeleteTripMember never deletes the owner row" "$(mdb -c "$(gen_query deleteTripMember 101 "'o@t.test'")")" "DELETE 0"
expect_eq "the owner row is still there" "$(mdb -c "select count(*) from trip_members where trip_id = 101 and email = 'o@t.test'")" 1
expect_eq "DeleteTripMember deletes a member" "$(mdb -c "$(gen_query deleteTripMember 101 "'a@t.test'")")" "DELETE 1"
expect_eq "DeleteTripMember for a missing email deletes no row" "$(mdb -c "$(gen_query deleteTripMember 101 "'a@t.test'")")" "DELETE 0"
# Every column named email or ending _email, so a later table keyed by a person fails here until it is classified:
# trip_members is the one table deleteMemberData deletes from on removal (its row is deleted by DeleteTripMember itself);
# the idea tables are cleared by it instead.
expect_eq "the email-bearing columns are exactly the classified set (a new one must be listed with why it stays or goes)" \
  "$(mdb -c "select string_agg(table_name || '.' || column_name, ',' order by table_name collate \"C\", column_name collate \"C\") from information_schema.columns where table_schema = 'public' and (column_name = 'email' or column_name like '%\_email')")" \
  "destinations.email,idea_conversions.author_email,ideas.author_email,marks.email,members.email,notifs_users.email,person_settings.email,todo_assignees.email,todo_reminders.email,todo_snoozes.email,todo_ticks.email,trip_members.email"
# todo_assignees.email: cleared by deleteMemberData when the person is removed.
# todo_snoozes.email, todo_reminders.email: cleared by deleteMemberData (DeleteMemberSnoozes, DeleteMemberReminders) when the person is removed.
# todo_ticks.email: kept: the tick history shows the ticker as "former member" (todos.done_by and todo_ticks.done_by/prev_by likewise).
# destinations.email, notifs_users.email: kept: the person's own phone notification setup, not trip data.
# ideas.author_email, idea_conversions.author_email: cleared by deleteMemberData (the rows stay, shown as "former member").
# marks.email: cleared by deleteMemberData (DeleteMemberMarks deletes the person's marks in the trip).
# members.email: kept: the sign-in record the member search reads, unrelated to any trip.
# person_settings.email: kept: the person's own colour scheme and display name (the person's, not the trip's).
# trip_members.email: removed by DeleteTripMember (the member row), then by deleteMemberData for later per-member data.

# ---- to-dos, assignees and ticks: the constraints, the shipped queries and the delete cascades, against the real Postgres ----
mdb -c "INSERT INTO trips (id, name, start_date, end_date, time_zone) VALUES (951, 'Todo A', '2027-04-01', '2027-04-10', 'UTC'), (952, 'Todo B', '2027-04-01', '2027-04-10', 'UTC')" > /dev/null
mdb -c "INSERT INTO trip_members (trip_id, email, role) VALUES (951, 'todo-o@t.test', 'owner'), (951, 'todo-m@t.test', 'viewer'), (952, 'todo-o@t.test', 'owner')" > /dev/null
mdb -c "INSERT INTO person_settings (email, display_name) VALUES ('todo-o@t.test', 'Olive')" > /dev/null
mdb -c "INSERT INTO items (id, trip_id, type, title, start_date, time_zone) VALUES (9501, 951, 'food', 'Todo plan', '2027-04-02', 'UTC'), (9502, 952, 'food', 'Other trip plan', '2027-04-02', 'UTC')" > /dev/null
expect_eq "the to-do migration ran (three tables and the unique key their foreign keys reference)" \
  "$(mdb -c "select (select count(*) from pg_constraint where conname = 'todos_id_trip_key' and contype = 'u') || '/' || (select count(*) from information_schema.tables where table_schema = 'public' and table_name in ('todos', 'todo_assignees', 'todo_ticks'))")" "1/3"
out="$(mdb -c "INSERT INTO todos (trip_id, title, start_date) VALUES (951, '', '2027-04-01')")"
expect_out_has_text "$out" 'violates check constraint "todos_title_check"' "an empty to-do title is refused"
out="$(mdb -c "INSERT INTO todos (trip_id, title, start_date) VALUES (951, repeat('t', 121), '2027-04-01')")"
expect_out_has_text "$out" 'value too long for type character varying(120)' "a 121-character to-do title is refused"
expect_eq "a 120-character title, no due date and the default cadence are accepted" \
  "$(mdb -c "WITH i AS (INSERT INTO todos (trip_id, title, start_date) VALUES (951, repeat('t', 120), '2027-04-01') RETURNING cadence || '/' || done || '/' || version) SELECT * FROM i")" "daily/false/1"
out="$(mdb -c "INSERT INTO todos (trip_id, title, start_date, due_date) VALUES (951, 't', '2027-04-05', '2027-04-04')")"
expect_out_has_text "$out" 'violates check constraint "todos_due_check"' "a due date before the start date is refused"
out="$(mdb -c "INSERT INTO todos (trip_id, title, start_date, cadence) VALUES (951, 't', '2027-04-05', 'hourly')")"
expect_out_has_text "$out" 'violates check constraint "todos_cadence_check"' "an unknown cadence is refused"
out="$(mdb -c "INSERT INTO todos (trip_id, title, start_date, done_by) VALUES (951, 't', '2027-04-05', 'todo-o@t.test')")"
expect_out_has_text "$out" 'violates check constraint "todos_done_pair_check"' "done_by without done_at is refused"
out="$(mdb -c "INSERT INTO todos (trip_id, item_id, title, start_date) VALUES (951, 9502, 't', '2027-04-05')")"
expect_out_has_text "$out" 'violates foreign key constraint "todos_item_fkey"' "a to-do tied to a plan of another trip is refused"
t_a="$(mdb -c "$(cte_of insertTodo 951 9501 "'Book'" "'2027-04-05'" "'2027-04-09'" "'weekly'" NULL) SELECT id FROM q")"
t_b="$(mdb -c "$(cte_of insertTodo 951 NULL "'Pack'" "'2027-04-05'" NULL "'daily'" NULL) SELECT id FROM q")"
t_c="$(mdb -c "$(cte_of insertTodo 952 NULL "'Other'" "'2027-04-05'" NULL "'daily'" NULL) SELECT id FROM q")"
expect_eq "CountTodos counts one trip's to-dos only (the 120-character row and the two inserted by InsertTodo)" \
  "$(mdb -c "$(gen_query countTodos 951)")" 3
mdb -c "INSERT INTO todo_assignees (todo_id, trip_id, email) VALUES ($t_a, 951, 'todo-o@t.test'), ($t_a, 951, 'todo-m@t.test'), ($t_a, 951, 'todo-gone@t.test')" > /dev/null
out="$(mdb -c "INSERT INTO todo_assignees (todo_id, trip_id, email) VALUES ($t_a, 951, 'todo-o@t.test')")"
expect_out_has_text "$out" 'violates unique constraint "todo_assignees_pkey"' "a repeated assignee is refused"
out="$(mdb -c "INSERT INTO todo_assignees (todo_id, trip_id, email) VALUES ($t_a, 951, 'Todo-X@t.test')")"
expect_out_has_text "$out" 'violates check constraint "todo_assignees_email_check"' "an uppercase assignee email is refused"
out="$(mdb -c "INSERT INTO todo_assignees (todo_id, trip_id, email) VALUES ($t_c, 951, 'todo-o@t.test')")"
expect_out_has_text "$out" 'violates foreign key constraint "todo_assignees_todo_fkey"' "an assignee row naming another trip's to-do is refused"
expect_eq "ListTodoAssignees shows current members only, with the display name or an empty name" \
  "$(mdb -c "$(gen_query listTodoAssignees 951)" | paste -sd ',' -)" "$t_a|todo-m@t.test|,$t_a|todo-o@t.test|Olive"
expect_eq "ListTripMembers carries the display name, empty for a member with no settings row" \
  "$(mdb -c "$(gen_query listTripMembers 951)" | paste -sd ',' -)" "todo-o@t.test|owner|Olive,todo-m@t.test|viewer|"
expect_eq "UpdateTodoVersioned with a stale version changes nothing" \
  "$(mdb -c "$(cte_of updateTodoVersioned NULL "'Changed'" "'2027-04-05'" NULL "'daily'" NULL "$t_b" 951 7) SELECT count(*) FROM q")" 0
expect_eq "the stale update left the title and version alone" "$(mdb -c "select title || '/' || version from todos where id = $t_b")" "Pack/1"
expect_eq "UpdateTodoVersioned with the current version bumps it by one" \
  "$(mdb -c "$(cte_of updateTodoVersioned NULL "'Changed'" "'2027-04-05'" NULL "'daily'" NULL "$t_b" 951 1) SELECT version || '/' || title FROM q")" "2/Changed"
expect_eq "UpdateTodoVersioned scoped to another trip changes nothing" \
  "$(mdb -c "$(cte_of updateTodoVersioned NULL "'X'" "'2027-04-05'" NULL "'daily'" NULL "$t_b" 952 2) SELECT count(*) FROM q")" 0
expect_eq "SetTodoDone marks done without touching the version" \
  "$(mdb -c "$(gen_query setTodoDone true "'todo-o@t.test'" "now()" "$t_b" 951)" > /dev/null; mdb -c "select done || '/' || done_by || '/' || version from todos where id = $t_b")" "true/todo-o@t.test/2"
mdb -c "INSERT INTO todo_ticks (trip_id, todo_id, email, op_id, want_done, at, applied, done, prev_done) VALUES (951, $t_b, 'todo-o@t.test', 'op1', true, now(), true, true, false)" > /dev/null
out="$(mdb -c "INSERT INTO todo_ticks (trip_id, todo_id, email, op_id, want_done, at, applied, done, prev_done) VALUES (951, $t_b, 'todo-o@t.test', 'op1', true, now(), true, true, false)")"
expect_out_has_text "$out" 'violates unique constraint "todo_ticks_key"' "a repeated (to-do, person, op id) tick is refused"
out="$(mdb -c "INSERT INTO todo_ticks (trip_id, todo_id, email, op_id, want_done, at, applied, done, prev_done) VALUES (951, $t_b, 'todo-o@t.test', '', true, now(), true, true, false)")"
expect_out_has_text "$out" 'violates check constraint "todo_ticks_op_id_check"' "an empty tick op id is refused"
out="$(mdb -c "INSERT INTO todo_ticks (trip_id, todo_id, email, op_id, want_done, at, applied, done, prev_done) VALUES (952, $t_b, 'todo-o@t.test', 'op2', true, now(), true, true, false)")"
expect_out_has_text "$out" 'violates foreign key constraint "todo_ticks_todo_fkey"' "a tick naming another trip's to-do is refused"
expect_eq "ListTodos returns the trip's to-dos only, by id" "$(mdb -c "$(gen_query listTodos 951)" | wc -l)" 3
expect_eq "GetTodo returns the to-do in its own trip" "$(mdb -c "$(gen_query getTodo 951 "$t_b")" | cut -d '|' -f 4)" Changed
expect_eq "GetTodo returns no row for another trip" "$(mdb -c "$(gen_query getTodo 952 "$t_b")")" ""
# UnlinkItemTodos clears item_id and bumps the version of that plan's to-dos only.
mdb -c "INSERT INTO items (id, trip_id, type, title, start_date, time_zone) VALUES (9503, 951, 'food', 'Unlink plan', '2027-04-03', 'UTC')" > /dev/null
t_d="$(mdb -c "$(cte_of insertTodo 951 9503 "'Linked'" "'2027-04-05'" NULL "'daily'" NULL) SELECT id FROM q")"
expect_eq "UnlinkItemTodos updates the one to-do tied to the plan" "$(mdb -c "$(gen_query unlinkItemTodos 951 9503)")" "UPDATE 1"
expect_eq "the unlinked to-do has a null item_id and version 2" "$(mdb -c "select coalesce(item_id::text, 'null') || '/' || version from todos where id = $t_d")" "null/2"
expect_eq "a to-do tied to another plan was left alone" "$(mdb -c "select item_id || '/' || version from todos where id = $t_a")" "9501/1"
# Assignee and tick queries.
expect_eq "InsertTodoAssignee adds a row" "$(mdb -c "$(gen_query insertTodoAssignee "$t_b" 951 "'todo-m@t.test'")")" "INSERT 0 1"
expect_eq "DeleteMemberAssignees ignores the case of the email and spans the trip's to-dos" \
  "$(mdb -c "$(gen_query deleteMemberAssignees 951 "'TODO-M@t.test'")")" "DELETE 2"
expect_eq "DeleteTodoAssignees removes one to-do's remaining assignees" "$(mdb -c "$(gen_query deleteTodoAssignees "$t_a" 951)")" "DELETE 2"
expect_eq "InsertTodoTick stores a tick with null done_by, done_at, prev_by and prev_at" \
  "$(mdb -c "$(gen_query insertTodoTick 951 "$t_b" "'todo-m@t.test'" "'op9'" true "now()" true true NULL NULL false NULL NULL)")" "INSERT 0 1"
expect_eq "GetTodoTick finds the tick by (to-do, person, op id)" \
  "$(mdb -c "$(gen_query getTodoTick "$t_b" "'todo-m@t.test'" "'op9'")" | cut -d '|' -f 5)" op9
expect_eq "GetTodoTick finds nothing for another person's op id" "$(mdb -c "$(gen_query getTodoTick "$t_b" "'todo-o@t.test'" "'op9'")")" ""
expect_eq "DeleteTodo deletes one row in its own trip" "$(mdb -c "$(gen_query deleteTodo "$t_b" 951)")" "DELETE 1"
expect_eq "DeleteTodo took the to-do's ticks" "$(mdb -c "select count(*) from todo_ticks where todo_id = $t_b")" 0
# Deleting a plan alone keeps the to-do and its trip, with item_id cleared (the foreign key's SET NULL).
expect_eq "DeleteItem on a linked plan deletes one row" "$(mdb -c "$(gen_query deleteItem 9501 951)")" "DELETE 1"
expect_eq "the to-do survives its plan's delete with its trip and a null item_id" \
  "$(mdb -c "select trip_id || '/' || coalesce(item_id::text, 'null') from todos where id = $t_a")" "951/null"
# Deleting a trip with a to-do still linked to a plan succeeds and removes all three tables' rows.
mdb -c "INSERT INTO items (id, trip_id, type, title, start_date, time_zone) VALUES (9504, 951, 'food', 'Still linked', '2027-04-03', 'UTC')" > /dev/null
t_e="$(mdb -c "$(cte_of insertTodo 951 9504 "'Still linked'" "'2027-04-05'" NULL "'daily'" NULL) SELECT id FROM q")"
mdb -c "INSERT INTO todo_assignees (todo_id, trip_id, email) VALUES ($t_e, 951, 'todo-o@t.test')" > /dev/null
mdb -c "INSERT INTO todo_ticks (trip_id, todo_id, email, op_id, want_done, at, applied, done, prev_done) VALUES (951, $t_e, 'todo-o@t.test', 'op5', true, now(), true, true, false)" > /dev/null
expect_eq "a to-do is linked to a plan of the trip when the trip is deleted" "$(mdb -c "select item_id from todos where id = $t_e")" 9504
expect_eq "DeleteTrip with linked to-dos succeeds" "$(mdb -c "$(gen_query deleteTrip 951)")" "DELETE 1"
expect_eq "the deleted trip's to-dos, assignees and ticks are gone" \
  "$(mdb -c "select (select count(*) from todos where trip_id = 951) || '/' || (select count(*) from todo_assignees where trip_id = 951) || '/' || (select count(*) from todo_ticks where trip_id = 951)")" "0/0/0"
expect_eq "another trip's to-do is untouched" "$(mdb -c "select count(*) from todos where trip_id = 952")" 1

# ---- reminders: the cadence day count, snoozes, the sent record and the scan/send reads, against the real Postgres ----
mdb -c "INSERT INTO trips (id, name, start_date, end_date, time_zone, status) VALUES (961, 'Rem Active', '2027-05-01', '2027-05-20', 'UTC', 'active'), (962, 'Rem Draft', '2027-05-01', '2027-05-20', 'UTC', 'draft')" > /dev/null
mdb -c "INSERT INTO trip_members (trip_id, email, role) VALUES (961, 'r-o@t.test', 'owner'), (961, 'r-m@t.test', 'viewer'), (961, 'r-x@t.test', 'viewer'), (962, 'r-do@t.test', 'owner'), (962, 'r-de@t.test', 'editor')" > /dev/null
mdb -c "INSERT INTO person_settings (email, time_zone, send_hour) VALUES ('r-o@t.test', 'UTC', 9)" > /dev/null
expect_eq "the reminders migration ran (the count column and both tables)" \
  "$(mdb -c "select (select count(*) from information_schema.columns where table_name = 'todos' and column_name = 'cadence_days') || '/' || (select count(*) from information_schema.tables where table_schema = 'public' and table_name in ('todo_snoozes', 'todo_reminders'))")" "1/2"
for bad in 1 7 0; do
  out="$(mdb -c "INSERT INTO todos (trip_id, title, start_date, cadence, cadence_days) VALUES (961, 't', '2027-05-01', 'every_few_days', $bad)")"
  expect_out_has_text "$out" 'violates check constraint "todos_cadence_days_check"' "a cadence day count of $bad is refused"
done
expect_eq "counts 2 and 6 and a NULL count are accepted" \
  "$(mdb -c "WITH i AS (INSERT INTO todos (trip_id, title, start_date, cadence, cadence_days) VALUES (961, 'lo', '2027-05-01', 'every_few_days', 2), (961, 'hi', '2027-05-01', 'every_few_days', 6), (961, 'nul', '2027-05-01', 'every_few_days', NULL) RETURNING id) SELECT count(*) FROM i")" 3
mdb -c "DELETE FROM todos WHERE trip_id = 961" > /dev/null
r_a="$(mdb -c "$(cte_of insertTodo 961 NULL "'Open'" "'2027-05-01'" NULL "'every_few_days'" 4) SELECT id FROM q")"
r_done="$(mdb -c "$(cte_of insertTodo 961 NULL "'Done'" "'2027-05-01'" NULL "'daily'" NULL) SELECT id FROM q")"
r_draft="$(mdb -c "$(cte_of insertTodo 962 NULL "'Draft'" "'2027-05-01'" NULL "'weekly'" NULL) SELECT id FROM q")"
expect_eq "InsertTodo stores the count and returns it" "$(mdb -c "select cadence_days from todos where id = $r_a")" 4
expect_eq "UpdateTodoVersioned writes the count" \
  "$(mdb -c "$(cte_of updateTodoVersioned NULL "'Open'" "'2027-05-01'" NULL "'every_few_days'" 5 "$r_a" 961 1) SELECT cadence_days FROM q")" 5
mdb -c "UPDATE todos SET done = true, done_by = 'r-o@t.test', done_at = now() WHERE id = $r_done" > /dev/null
mdb -c "INSERT INTO todo_assignees (todo_id, trip_id, email) VALUES ($r_a, 961, 'r-o@t.test'), ($r_a, 961, 'r-m@t.test'), ($r_a, 961, 'r-gone@t.test'), ($r_done, 961, 'r-o@t.test'), ($r_draft, 962, 'r-do@t.test'), ($r_draft, 962, 'r-de@t.test')" > /dev/null
mdb -c "INSERT INTO notifs_users (email, ntfy_user_id) VALUES ('r-o@t.test', 'u1')" > /dev/null
mdb -c "INSERT INTO destinations (email, notifs_id, kind, label, hint, stale) VALUES ('r-m@t.test', 77, 'discord', 'L', 'h', true)" > /dev/null

# Snoozes: the table's rules, then each query.
out="$(mdb -c "INSERT INTO todo_snoozes (todo_id, trip_id, email, until) VALUES ($r_a, 961, 'R-M@t.test', '2027-05-09')")"
expect_out_has_text "$out" 'violates check constraint "todo_snoozes_email_check"' "an uppercase snooze email is refused"
out="$(mdb -c "INSERT INTO todo_snoozes (todo_id, trip_id, email, until) VALUES ($r_a, 962, 'r-m@t.test', '2027-05-09')")"
expect_out_has_text "$out" 'violates foreign key constraint "todo_snoozes_todo_fkey"' "a snooze naming another trip's to-do is refused"
mdb -c "$(gen_query upsertOwnSnooze "$r_a" 961 "'r-m@t.test'" "'2027-05-08'")" > /dev/null
mdb -c "$(gen_query upsertOwnSnooze "$r_a" 961 "'r-m@t.test'" "'2027-05-09'")" > /dev/null
mdb -c "$(gen_query upsertOwnSnooze "$r_a" 961 "'r-x@t.test'" "'2027-05-09'")" > /dev/null
expect_eq "UpsertOwnSnooze twice for one person leaves one row with the later date" \
  "$(mdb -c "select count(*) || '/' || max(until) from todo_snoozes where todo_id = $r_a and email = 'r-m@t.test'")" "1/2027-05-09"
expect_eq "ListOwnSnoozes lists only the person's own snoozes in the trip" \
  "$(mdb -c "$(gen_query listOwnSnoozes 961 "'r-m@t.test'")" | paste -sd ',' -)" "$r_a|2027-05-09"
expect_eq "DeleteUnassignedSnoozes removes only the snooze of a person not assigned (r-x)" \
  "$(mdb -c "$(gen_query deleteUnassignedSnoozes "$r_a" 961)")" "DELETE 1"
expect_eq "the assigned person's snooze stayed" "$(mdb -c "select count(*) from todo_snoozes where todo_id = $r_a and email = 'r-m@t.test'")" 1

# The sent record: the table's rules, the insert-only-if-member statement, then the scan and send reads.
out="$(mdb -c "INSERT INTO todo_reminders (todo_id, trip_id, email, local_date, outcome, at) VALUES ($r_a, 961, 'r-m@t.test', '2027-05-01', 'maybe', now())")"
expect_out_has_text "$out" 'violates check constraint "todo_reminders_outcome_check"' "an unknown reminder outcome is refused"
out="$(mdb -c "INSERT INTO todo_reminders (todo_id, trip_id, email, local_date, outcome, at) VALUES ($r_a, 961, 'R-M@t.test', '2027-05-01', 'sent', now())")"
expect_out_has_text "$out" 'violates check constraint "todo_reminders_email_check"' "an uppercase reminder email is refused"
out="$(mdb -c "INSERT INTO todo_reminders (todo_id, trip_id, email, local_date, outcome, at) VALUES ($r_a, 962, 'r-m@t.test', '2027-05-01', 'sent', now())")"
expect_out_has_text "$out" 'violates foreign key constraint "todo_reminders_todo_fkey"' "a reminder naming another trip's to-do is refused"
expect_eq "InsertTodoReminderIfMember records a member's reminder" \
  "$(mdb -c "$(gen_query insertTodoReminderIfMember "'2027-05-02'" "'sent'" "now()" "$r_a" 961 "'r-m@t.test'")")" "INSERT 0 1"
expect_eq "a second insert for the same (to-do, person, day) changes 0 rows" \
  "$(mdb -c "$(gen_query insertTodoReminderIfMember "'2027-05-02'" "'failed'" "now()" "$r_a" 961 "'r-m@t.test'")")" "INSERT 0 0"
expect_eq "the first outcome was kept" "$(mdb -c "select outcome from todo_reminders where todo_id = $r_a and email = 'r-m@t.test' and local_date = '2027-05-02'")" sent
expect_eq "an insert for a person who is not a member changes 0 rows" \
  "$(mdb -c "$(gen_query insertTodoReminderIfMember "'2027-05-02'" "'sent'" "now()" "$r_a" 961 "'r-gone@t.test'")")" "INSERT 0 0"
expect_eq "an insert naming another trip for the to-do changes 0 rows" \
  "$(mdb -c "$(gen_query insertTodoReminderIfMember "'2027-05-02'" "'sent'" "now()" "$r_a" 962 "'r-m@t.test'")")" "INSERT 0 0"
mdb -c "$(gen_query insertTodoReminderIfMember "'2027-05-04'" "'failed'" "now()" "$r_a" 961 "'r-m@t.test'")" > /dev/null
mdb -c "$(gen_query insertTodoReminderIfMember "'2027-05-04'" "'sent'" "now()" "$r_a" 961 "'r-o@t.test'")" > /dev/null

# cut fields of the scan rows: 4 email, 5 title, 9 count, 12 time zone, 13 hour, 14 snooze until, 15 last reminded, 16 ntfy, 17 destination.
expect_eq "ListReminderCandidates: open to-dos of current members, the draft trip's owner only; no done to-do, no removed member" \
  "$(mdb -c "$(gen_query listReminderCandidates)" | cut -d '|' -f 4,5 | paste -sd ',' -)" "r-m@t.test|Open,r-o@t.test|Open,r-do@t.test|Draft"
expect_eq "a person with no settings row gets the defaults; the snooze, last reminder and a stale-only destination show" \
  "$(mdb -c "$(gen_query listReminderCandidates)" | grep 'r-m@t.test' | cut -d '|' -f 9,12,13,14,15,16,17)" "5|America/Los_Angeles|7|2027-05-09|2027-05-04|f|f"
expect_eq "a person with settings and a notifs user: their zone and hour, no snooze, the ntfy flag" \
  "$(mdb -c "$(gen_query listReminderCandidates)" | grep 'r-o@t.test' | cut -d '|' -f 12,13,14,15,16,17)" "UTC|9||2027-05-04|t|f"
expect_eq "GetReminderFacts returns the same facts for one pair" \
  "$(mdb -c "$(gen_query getReminderFacts "$r_a" "'r-m@t.test'")" | cut -d '|' -f 4,5,14,15)" "r-m@t.test|Open|2027-05-09|2027-05-04"
expect_eq "GetReminderFacts returns no row for a done to-do" "$(mdb -c "$(gen_query getReminderFacts "$r_done" "'r-o@t.test'")")" ""
expect_eq "GetReminderFacts returns no row for a draft trip's editor" "$(mdb -c "$(gen_query getReminderFacts "$r_draft" "'r-de@t.test'")")" ""
expect_eq "GetReminderFacts returns no row for an assignee who is no longer a member" "$(mdb -c "$(gen_query getReminderFacts "$r_a" "'r-gone@t.test'")")" ""
expect_eq "ListMemberReachability: a notifs user or a non-stale destination counts; a stale-only one does not" \
  "$(mdb -c "$(gen_query listMemberReachability 961)" | paste -sd ',' -)" "r-m@t.test|f,r-o@t.test|t,r-x@t.test|f"

# The destination compare-and-set writes.
dest="$(mdb -c "select id from destinations where email = 'r-m@t.test'")"
expect_eq "SetDestinationStaleIfNotifs with another notifs id changes 0 rows" \
  "$(mdb -c "$(gen_query setDestinationStaleIfNotifs false "$dest" "'r-m@t.test'" 78)")" "UPDATE 0"
expect_eq "the destination stayed stale" "$(mdb -c "select stale from destinations where id = $dest")" t
expect_eq "SetDestinationStaleIfNotifs with the matching notifs id changes 1 row" \
  "$(mdb -c "$(gen_query setDestinationStaleIfNotifs false "$dest" "'r-m@t.test'" 77)")" "UPDATE 1"
expect_eq "the destination is live now" "$(mdb -c "select stale from destinations where id = $dest")" f
expect_eq "DeleteDestinationIfNotifs with another notifs id deletes 0 rows" \
  "$(mdb -c "$(gen_query deleteDestinationIfNotifs "$dest" "'r-m@t.test'" 78)")" "DELETE 0"
expect_eq "DeleteDestinationIfNotifs with the matching notifs id deletes 1 row" \
  "$(mdb -c "$(gen_query deleteDestinationIfNotifs "$dest" "'r-m@t.test'" 77)")" "DELETE 1"

# The owner of a snooze can delete it; removing a member clears that person's rows in that trip only.
expect_eq "DeleteOwnSnooze deletes only the asker's row" "$(mdb -c "$(gen_query deleteOwnSnooze "$r_a" 961 "'r-o@t.test'")")" "DELETE 0"
mdb -c "$(gen_query upsertOwnSnooze "$r_a" 961 "'r-o@t.test'" "'2027-05-12'")" > /dev/null
expect_eq "DeleteMemberSnoozes ignores the case of the email and removes that person's snoozes in the trip" \
  "$(mdb -c "$(gen_query deleteMemberSnoozes 961 "'R-M@t.test'")")" "DELETE 1"
expect_eq "DeleteMemberReminders ignores the case of the email and removes that person's reminders in the trip" \
  "$(mdb -c "$(gen_query deleteMemberReminders 961 "'R-M@t.test'")")" "DELETE 2"
expect_eq "the other person's snooze and reminder are untouched" \
  "$(mdb -c "select (select count(*) from todo_snoozes where email = 'r-o@t.test') || '/' || (select count(*) from todo_reminders where email = 'r-o@t.test')")" "1/1"
expect_eq "DeleteOwnSnooze deletes the asker's own row" "$(mdb -c "$(gen_query deleteOwnSnooze "$r_a" 961 "'r-o@t.test'")")" "DELETE 1"
expect_eq "deleting the to-do takes its snoozes and reminders" \
  "$(mdb -c "$(gen_query deleteTodo "$r_a" 961)" > /dev/null; mdb -c "select (select count(*) from todo_snoozes where todo_id = $r_a) || '/' || (select count(*) from todo_reminders where todo_id = $r_a)")" "0/0"

conns="$(pgsql -c "select count(*) from pg_stat_activity where usename = '$pgrole'" < /dev/null)"
if [[ "$conns" =~ ^[0-9]+$ ]] && [ "$conns" -ge 1 ] && [ "$conns" -le 2 ]; then _pass; else _fail "the app role holds 1 or 2 connections (at most 2)" "got '$conns'"; fi

# ---- the Step 6 live Go tests against the same Redis ----

rdport="$(docker port "$RDC" 6379/tcp | head -n 1)"
[ -n "$rdport" ] || { echo "FAIL: no published port for $RDC"; exit 1; }
export CGO_ENABLED=1
export TLIVE_ADDR="$rdport" TLIVE_ADMIN_PW="$redis_admin_pw" TLIVE_APP="$app" TLIVE_APP_PW="$redis_app_pw" TLIVE_ALLOW_FLUSH=1
echo "test_image: go$GO_VERSION, go test -tags live against $rdimg"
if (cd "$here" && go test -tags live -race -count=1 -timeout 4m ./internal/platform/ -run Live -v) > "$T_TMP/go-live.txt" 2>&1; then
  _pass
else
  _fail "go test -tags live (build or test failure)" "$(grep -E '^(\s*--- FAIL|panic:|FAIL|\s+[a-z_]+_test\.go:[0-9]+:)' "$T_TMP/go-live.txt" | tail -n 30; echo '--- tail ---'; tail -n 25 "$T_TMP/go-live.txt")"
fi
if grep -q -- '--- SKIP' "$T_TMP/go-live.txt"; then _fail "a live test was skipped (a skip is not a pass)" "$(grep -- '--- SKIP' "$T_TMP/go-live.txt")"; fi
live_passed="$(grep -c -E '^--- PASS: TestLive' "$T_TMP/go-live.txt")"
echo "test_image: $live_passed live tests passed"
if [ "$live_passed" -ge 4 ]; then _pass; else _fail "fewer than 4 live tests passed ($live_passed): the live tests did not really run"; fi

# The default container is removed first so it never shares the app role's connection budget (CONNECTION LIMIT 3)
# with the missing-ACCESS_AUD container below.
docker rm -fv "$APPC" > /dev/null 2>&1

# ---- missing Access settings make the container exit, not serve ----

if ! run_app "$NOAUDC" no > "$T_TMP/noaud-run" 2>&1; then
  echo "FAIL: docker run without ACCESS_AUD"; cat "$T_TMP/noaud-run"; exit 1
fi
exit_code="$(timeout 40 docker wait "$NOAUDC" 2> /dev/null)"
if [[ "$exit_code" =~ ^[0-9]+$ ]] && [ "$exit_code" -ne 0 ]; then _pass; else _fail "the container exits non-zero when ACCESS_AUD is unset" "docker wait gave '$exit_code'"; fi
if docker logs "$NOAUDC" 2>&1 | grep -q 'ACCESS_AUD'; then _pass; else _fail "the exit log names the missing ACCESS_AUD key" "$(docker logs "$NOAUDC" 2>&1 | tail -n 5)"; fi

t_finish
