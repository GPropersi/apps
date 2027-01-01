#!/usr/bin/env bash
# test-class: docker
# test_image.sh: builds the final image and runs it the way platform/deploy/deploy.sh does, against a REAL Postgres and
# Redis (the pinned images from platform/data/compose.yaml, the Redis ACL rule from new-db.sh, the Postgres role with
# CONNECTION LIMIT 3).
#
# Proves: the image has exactly one exposed port equal to app.yaml `port`, no labels, a numeric non-root user and no
# `dev` build tag or dev-identity code; the container answers /healthz within deploy's 60 s window; `/` serves the built
# SPA with the CSP header; /api/me and /_jobs/reminder-scan are 401 without credentials; the reminder jobs fail loudly
# (and record nothing) while notifs is unconfigured, then the scan queues one deduped send-reminder per seeded due
# reminder on the real Redis; the migrated schema's rules hold against the real Postgres (CHECKs reject Feb 30, Feb 29 in a common year,
# a bad year and bad offsets and accept Feb 29 with no year; deleting a birthday or a user cascades; the shipped
# access-rule queries return a viewer only their own and shared birthdays); the app role holds at most 2 connections;
# the Step 6 `-tags live` Go tests pass against that Redis; and the container exits non-zero when ACCESS_AUD is unset.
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
expect_eq "GET /manifest.webmanifest is 200" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$base/manifest.webmanifest")" 200
manifest_type="$(curl -s -o /dev/null -w '%{content_type}' --max-time 5 "$base/manifest.webmanifest")"
case "$manifest_type" in
  *json* | *manifest*) _pass ;;
  *) _fail "GET /manifest.webmanifest is json/manifest, not an HTML fallback" "$manifest_type" ;;
esac

# Service worker and icons: the real build must serve them with the right type, caching and PNG size.
asset_hdrs="$T_TMP/asset-headers"
asset_body="$T_TMP/asset-body"
png_dims() { # <file>: "<w>x<h>" from the IHDR (bytes 16-23)
  od -A n -t u1 -j 16 -N 8 "$1" | awk '{print ($1*16777216+$2*65536+$3*256+$4) "x" ($5*16777216+$6*65536+$7*256+$8)}'
}
png_color_type() { # <file>: IHDR color type (byte 25)
  od -A n -t u1 -j 25 -N 1 "$1" | tr -d ' '
}
check_asset() { # <path> <content-type prefix> [<WxH>]
  local c
  c="$(curl -s -D "$asset_hdrs" -o "$asset_body" -w '%{http_code}' --max-time 5 "$base$1")"
  expect_eq "GET $1 is 200" "$c" 200
  if grep -qi "^content-type: $2" "$asset_hdrs"; then _pass; else _fail "GET $1 is $2" "$(cat "$asset_hdrs")"; fi
  if grep -qi '^cache-control: no-cache' "$asset_hdrs"; then _pass; else _fail "GET $1 is Cache-Control: no-cache" "$(cat "$asset_hdrs")"; fi
  if [ -n "${3:-}" ]; then expect_eq "GET $1 PNG size matches $3" "$(png_dims "$asset_body")" "$3"; fi
}
check_asset /sw.js text/javascript
check_asset /apple-touch-icon.png image/png 180x180
curl -s --max-time 5 "$base/manifest.webmanifest" > "$T_TMP/manifest.json"
manifest_srcs="$(grep -o '"src": *"[^"]*"' "$T_TMP/manifest.json" | sed 's/.*: *"\(.*\)"/\1/')"
expect_eq "the manifest lists 5 icon sources" "$(printf '%s\n' "$manifest_srcs" | grep -c .)" 5
while IFS= read -r src; do
  [ -n "$src" ] || continue
  case "$src" in
    *.svg) check_asset "$src" image/svg+xml ;;
    *)
      # the declared size sits in the same one-line object as the src
      size="$(tr -d '\n' < "$T_TMP/manifest.json" | grep -o "\"src\": *\"$src\", *\"sizes\": *\"[0-9x]*\"" | sed 's/.*"sizes": *"\([0-9x]*\)"/\1/')"
      if [ -z "$size" ]; then _fail "manifest entry $src declares a sizes value" "(empty)"; fi
      check_asset "$src" image/png "$size"
      ;;
  esac
done <<< "$manifest_srcs"
check_asset /badge-96.png image/png 96x96
expect_eq "badge-96.png is RGBA (color type 6)" "$(png_color_type "$asset_body")" 6
curl -s -o "$asset_body" --max-time 5 "$base/icon-monochrome-192.png"
expect_eq "icon-monochrome-192.png is RGBA (color type 6)" "$(png_color_type "$asset_body")" 6

expect_eq "GET /api/me without a JWT is 401" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$base/api/me")" 401

job_body() { # <job> <queue_id>
  printf '{"v":1,"run_id":"run-%s","job":"%s","trigger":"queue","attempt":1,"scheduled_for":null,"queue_id":"%s","enqueued_at":null,"payload":{}}' "$2" "$1" "$2"
}
post_job() { # <job> <queue_id> [bearer]
  local auth=()
  [ -n "${3:-}" ] && auth=(-H "Authorization: Bearer $3")
  curl -s -o /dev/null -w '%{http_code}' --max-time 10 -X POST -H 'Content-Type: application/json' \
    "${auth[@]+"${auth[@]}"}" -d "$(job_body "$1" "$2")" "$base/_jobs/$1"
}
for job in reminder-scan send-reminder notify-batch expire-pending; do
  expect_eq "POST /_jobs/$job without a bearer is 401" "$(post_job "$job" q1)" 401
  expect_eq "POST /_jobs/$job with a wrong bearer is 401" "$(post_job "$job" q1 wrong)" 401
done
expect_eq "POST /_jobs/add-note (the removed template job) is not a job" \
  "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'Content-Type: application/json' -H "Authorization: Bearer $jobs_secret" -d "$(job_body add-note q1)" "$base/_jobs/add-note")" 404

# ---- the schema's rules against the real Postgres (the app ran the migration at startup) ----

db() { pgsql -d "$pgrole" "$@"; }
dbq() { db -c "$1" < /dev/null; }
# gen_query <const name in db/queries.sql.go> <$1> [<$2> [<$3>]]: the shipped SQL text with its positional parameters filled.
gen_query() {
  local n="$1" sql
  shift
  shopt -u patsub_replacement 2> /dev/null || true # bash 5.2: an & in a replacement would expand to the match (a% upper bound)
  sql="$(awk -v n="$n" '$0 ~ "^const " n " = `" { f = 1; next } f && /^`$/ { exit } f { print }' "$here/internal/app/db/queries.sql.go")"
  [ -n "$sql" ] || { echo "FAIL: cannot read $n from db/queries.sql.go"; exit 1; }
  # Highest index first, so $10 is not clobbered by the replacement of $1.
  local i
  for ((i = $#; i >= 1; i--)); do
    sql="${sql//\$$i/${!i}}"
  done
  printf '%s' "$sql"
}
# rejects <what> <constraint name> <sql>: the statement fails and the error names the constraint.
rejects() {
  local out
  out="$(db -c "$3" < /dev/null)"
  if grep -q "violates check constraint \"$2\"" <<< "$out"; then _pass; else _fail "$1 is rejected by $2" "$out"; fi
}

if ! seed_out="$(db <<< "INSERT INTO users (email) VALUES ('owner@example.test'), ('friend@example.test'), ('other@example.test');")"; then
  echo "FAIL: seeding users"; echo "$seed_out"; exit 1
fi
owner_id="$(dbq "SELECT id FROM users WHERE email = 'owner@example.test'")"
friend_id="$(dbq "SELECT id FROM users WHERE email = 'friend@example.test'")"
other_id="$(dbq "SELECT id FROM users WHERE email = 'other@example.test'")"
[[ "$owner_id" =~ ^[0-9]+$ && "$friend_id" =~ ^[0-9]+$ && "$other_id" =~ ^[0-9]+$ ]] || { echo "FAIL: user ids ($owner_id/$friend_id/$other_id)"; exit 1; }

ins() { echo "INSERT INTO birthdays (owner_id, name, month, day, year) VALUES ($owner_id, 'T', $1, $2, $3)"; }
rejects "Feb 30" birthdays_day_valid "$(ins 2 30 NULL)"
rejects "Apr 31" birthdays_day_valid "$(ins 4 31 NULL)"
rejects "Feb 29 2023 (a common year)" birthdays_feb29_year_leap "$(ins 2 29 2023)"
rejects "Feb 29 1900 (not a leap year)" birthdays_feb29_year_leap "$(ins 2 29 1900)"
rejects "month 13" birthdays_month_check "$(ins 13 1 NULL)"
rejects "year 1899" birthdays_year_check "$(ins 1 1 1899)"
rejects "year 2201" birthdays_year_check "$(ins 1 1 2201)"
rejects "an upper-case user email" users_email_check "INSERT INTO users (email) VALUES ('Mixed@Example.test')"
# Send hour and zone (migration 00008): the seed above is the old binary's INSERT INTO users (email), so it gets the defaults.
expect_eq "an old-binary-shaped INSERT INTO users (email) gets send_hour 7 and time_zone America/Los_Angeles" "$(dbq "SELECT send_hour || '|' || time_zone FROM users WHERE id = $owner_id")" "7|America/Los_Angeles"
rejects "a send_hour of 24" users_send_hour_check "UPDATE users SET send_hour = 24 WHERE id = $owner_id"
rejects "a send_hour of -1" users_send_hour_check "UPDATE users SET send_hour = -1 WHERE id = $owner_id"
rejects "an empty time_zone" users_time_zone_check "UPDATE users SET time_zone = '' WHERE id = $owner_id"
expect_eq "Feb 29 with no year is accepted" "$(dbq "$(ins 2 29 NULL) RETURNING 'ok'" | head -n 1)" ok
expect_eq "Feb 29 2024 (a leap year) is accepted" "$(dbq "$(ins 2 29 2024) RETURNING 'ok'" | head -n 1)" ok
expect_eq "Feb 29 2000 (divisible by 400) is accepted" "$(dbq "$(ins 2 29 2000) RETURNING 'ok'" | head -n 1)" ok
dbq "DELETE FROM birthdays" > /dev/null

# Kinds (migration 00004). rejects_by <what> <error text> <sql>: the statement fails and the error names that index or constraint.
rejects_by() {
  local out
  out="$(db -c "$3" < /dev/null)"
  if grep -q "$2" <<< "$out"; then _pass; else _fail "$1 is rejected by $2" "$out"; fi
}
expect_eq "an old-binary-shaped INSERT (no kind_id) reads as Birthday" "$(dbq "$(ins 6 1 NULL) RETURNING kind_id" | head -n 1)" 1
dbq "DELETE FROM birthdays" > /dev/null

# Web push destinations (migration 00010): the kind CHECK is widened, fingerprint is a nullable column with its own CHECKs,
# and one user cannot hold two webpush rows with the same fingerprint.
wp_fp1="$(printf 'a%.0s' {1..32})"
wp_fp2="$(printf 'b%.0s' {1..32})"
expect_eq "the kind CHECK keeps its inline name destinations_kind_check" \
  "$(dbq "SELECT count(*) FROM pg_constraint WHERE conrelid = 'destinations'::regclass AND conname = 'destinations_kind_check'")" 1
expect_eq "an old-binary-shaped 5-column discord INSERT still works with a NULL fingerprint" \
  "$(dbq "INSERT INTO destinations (user_id, notifs_id, kind, label, hint) VALUES ($owner_id, 8001, 'discord', 'wp-old', 'abc') RETURNING fingerprint IS NULL" | head -n 1)" t
expect_eq "a webpush row with a fingerprint is accepted" \
  "$(dbq "INSERT INTO destinations (user_id, notifs_id, kind, label, hint, fingerprint) VALUES ($owner_id, 8002, 'webpush', 'wp-a', 'aaaa', '$wp_fp1') RETURNING kind" | head -n 1)" webpush
rejects "kind sms" destinations_kind_check "INSERT INTO destinations (user_id, notifs_id, kind, label, hint) VALUES ($owner_id, 8003, 'sms', 'wp-x', 'abc')"
rejects "a webpush row without a fingerprint" destinations_webpush_fingerprint_check "INSERT INTO destinations (user_id, notifs_id, kind, label, hint) VALUES ($owner_id, 8004, 'webpush', 'wp-x', 'abc')"
rejects "a discord row with a fingerprint" destinations_webpush_fingerprint_check "INSERT INTO destinations (user_id, notifs_id, kind, label, hint, fingerprint) VALUES ($owner_id, 8005, 'discord', 'wp-x', 'abc', '$wp_fp2')"
rejects "an upper-case fingerprint" destinations_fingerprint_check "INSERT INTO destinations (user_id, notifs_id, kind, label, hint, fingerprint) VALUES ($owner_id, 8006, 'webpush', 'wp-x', 'abc', '${wp_fp2^^}')"
rejects "a 31-char fingerprint" destinations_fingerprint_check "INSERT INTO destinations (user_id, notifs_id, kind, label, hint, fingerprint) VALUES ($owner_id, 8007, 'webpush', 'wp-x', 'abc', '${wp_fp2:1}')"
rejects_by "a duplicate (user, fingerprint) webpush row" destinations_user_fingerprint_idx "INSERT INTO destinations (user_id, notifs_id, kind, label, hint, fingerprint) VALUES ($owner_id, 8008, 'webpush', 'wp-dup', 'aaaa', '$wp_fp1')"
expect_eq "the same fingerprint under another user is accepted" \
  "$(dbq "INSERT INTO destinations (user_id, notifs_id, kind, label, hint, fingerprint) VALUES ($friend_id, 8009, 'webpush', 'wp-f', 'aaaa', '$wp_fp1') RETURNING kind" | head -n 1)" webpush
dbq "DELETE FROM destinations WHERE notifs_id BETWEEN 8001 AND 8009" > /dev/null

# Device naming (migration 00013): three nullable columns with no default, so the previous app version's INSERT still works
# (checked above and below with the old column lists). The backfill statements of the shipped migration run here against
# rows shaped like the old data: push rows get device_type = label, and a label ending " on <system>" becomes the system
# name. Discord and webhook rows, even one labelled "Alerts on iPhone", are untouched.
dn_fp1="$(printf '1%.0s' {1..32})"
dn_fp2="$(printf '2%.0s' {1..32})"
dn_fp3="$(printf '3%.0s' {1..32})"
dn_fp4="$(printf '4%.0s' {1..32})"
dbq "INSERT INTO destinations (user_id, notifs_id, kind, label, hint, fingerprint) VALUES
  ($owner_id, 8101, 'webpush', 'Safari on iPhone', 'aaaa', '$dn_fp1'),
  ($owner_id, 8102, 'webpush', 'Chrome on Windows', 'aaaa', '$dn_fp2'),
  ($owner_id, 8103, 'webpush', 'Safari on device', 'aaaa', '$dn_fp3'),
  ($owner_id, 8104, 'webpush', 'My phone', 'aaaa', '$dn_fp4')" > /dev/null
dbq "INSERT INTO destinations (user_id, notifs_id, kind, label, hint) VALUES ($owner_id, 8105, 'discord', 'Alerts on iPhone', 'abc'), ($owner_id, 8106, 'webhook', 'Hook on Linux', 'abc')" > /dev/null
expect_eq "a new push row has NULL device_type, standalone and last_sent_at" \
  "$(dbq "SELECT count(*) FROM destinations WHERE notifs_id BETWEEN 8101 AND 8106 AND device_type IS NULL AND standalone IS NULL AND last_sent_at IS NULL")" 6
backfill_sql="$(awk '/^-- Backfill/ { f = 1 } /^-- \+goose Down/ { f = 0 } f { print }' "$here/migrations/00013_device_naming.sql")"
[ -n "$backfill_sql" ] || { echo "FAIL: cannot read the backfill from migrations/00013_device_naming.sql"; exit 1; }
dbq "$backfill_sql" > /dev/null
expect_eq "the backfill names push rows by system and keeps the automatic text as the type; other kinds are untouched" \
  "$(dbq "SELECT string_agg(label || '/' || coalesce(device_type, 'NULL'), ',' ORDER BY notifs_id) FROM destinations WHERE notifs_id BETWEEN 8101 AND 8106")" \
  "iPhone/Safari on iPhone,Windows/Chrome on Windows,Safari on device/Safari on device,My phone/My phone,Alerts on iPhone/NULL,Hook on Linux/NULL"
rejects "a 33-character device_type" destinations_device_type_check "UPDATE destinations SET device_type = '$(printf 'x%.0s' {1..33})' WHERE notifs_id = 8101"
rejects "an empty device_type" destinations_device_type_check "UPDATE destinations SET device_type = '' WHERE notifs_id = 8101"
dbq "DELETE FROM destinations WHERE notifs_id BETWEEN 8101 AND 8106" > /dev/null
expect_eq "built-in kinds are ids 1,2,3 with a NULL owner" "$(dbq "SELECT string_agg(id || ':' || name, ',' ORDER BY id) FROM kinds WHERE user_id IS NULL")" "1:Birthday,2:Anniversary,3:Other kinds"
expect_eq "there are exactly three kinds before any custom one" "$(dbq "SELECT count(*) FROM kinds")" 3
k_a="$(dbq "INSERT INTO kinds (user_id, name) VALUES ($owner_id, 'Pet') RETURNING id" | head -n 1)"
if [[ "$k_a" =~ ^[0-9]+$ ]] && [ "$k_a" -gt 3 ]; then _pass; else _fail "a custom kind gets an id above 3 (got $k_a)"; fi
rejects_by "a custom name differing only in case for one user" kinds_user_name_idx "INSERT INTO kinds (user_id, name) VALUES ($owner_id, 'PET')"
expect_eq "the same custom name for a different user is allowed" "$(dbq "INSERT INTO kinds (user_id, name) VALUES ($friend_id, 'Pet') RETURNING 'ok'" | head -n 1)" ok
rejects_by "a second built-in named birthday" kinds_builtin_name_idx "INSERT INTO kinds (user_id, name) VALUES (NULL, 'birthday')"
rejects "a tint of 6" kinds_tint_check "INSERT INTO kinds (user_id, name, tint) VALUES ($owner_id, 'Tint', 6)"
rejects "a blank kind name" kinds_name_check "INSERT INTO kinds (user_id, name) VALUES ($owner_id, '')"
rejects "an untrimmed kind name" kinds_name_check "INSERT INTO kinds (user_id, name) VALUES ($owner_id, ' x')"
dbq "INSERT INTO birthdays (id, owner_id, name, month, day, kind_id) VALUES (150, $owner_id, 'K', 1, 1, $k_a)" > /dev/null
rejects_by "deleting a kind a date references" "violates foreign key constraint" "DELETE FROM kinds WHERE id = $k_a"
dbq "DELETE FROM birthdays WHERE id = 150" > /dev/null
dbq "DELETE FROM kinds WHERE user_id IN ($owner_id, $friend_id)" > /dev/null
k_u="$(dbq "INSERT INTO users (email) VALUES ('kinds-cascade@example.test') RETURNING id" | head -n 1)"
k_c="$(dbq "INSERT INTO kinds (user_id, name) VALUES ($k_u, 'Gone') RETURNING id" | head -n 1)"
dbq "INSERT INTO birthdays (id, owner_id, name, month, day, kind_id) VALUES (151, $k_u, 'K', 1, 1, $k_c)" > /dev/null
dbq "DELETE FROM users WHERE id = $k_u" > /dev/null
expect_eq "deleting a user cascades their kinds and dates; built-ins stay" "$(dbq "SELECT (SELECT count(*) FROM kinds WHERE id = $k_c) || ',' || (SELECT count(*) FROM birthdays WHERE id = 151) || ',' || (SELECT count(*) FROM kinds)")" "0,0,3"

# Kinds API queries (the shipped SQL text). kq_rows counts returned rows (a command tag has no '|'); kq_tag is the tag.
kq_rows() { grep -c '|' || true; }
kq_tag() { grep -E '^(INSERT|UPDATE|DELETE) ' | head -n 1; }
kq_first() { head -n 1 | cut -d '|' -f "$1"; }
kq_pet="$(dbq "$(gen_query insertKind "$owner_id" "'Pet'" 2 NULL NULL)" | kq_first 1)"
if [[ "$kq_pet" =~ ^[0-9]+$ ]] && [ "$kq_pet" -gt 3 ]; then _pass; else _fail "InsertKind creates a custom kind above id 3 (got $kq_pet)"; fi
for kq_n in "'PET'" "'pet'" "'Birthday'" "'ANNIVERSARY'" "'Other kinds'" "'other KINDS'"; do
  expect_eq "InsertKind: $kq_n clashes with a built-in or the caller's custom and returns no row" "$(dbq "$(gen_query insertKind "$owner_id" "$kq_n" 0 NULL NULL)" | kq_rows)" 0
done
expect_eq "InsertKind: another user may reuse a custom name" "$(dbq "$(gen_query insertKind "$friend_id" "'Pet'" 0 NULL NULL)" | kq_rows)" 1
kq_dog="$(dbq "$(gen_query insertKind "$owner_id" "'Dog'" 3 NULL NULL)" | kq_first 1)"
expect_eq "CountCustomKinds counts the caller's customs only (built-ins never count)" "$(dbq "$(gen_query countCustomKinds "$owner_id")" | kq_first 1)" 2
expect_eq "CountCustomKinds: another user has their own count" "$(dbq "$(gen_query countCustomKinds "$friend_id")" | kq_first 1)" 1
expect_eq "UpdateOwnedKind: a rename onto the caller's other custom (case-insensitive) returns no row" "$(dbq "$(gen_query updateOwnedKind "'pet'" NULL NULL NULL "$kq_dog" "$owner_id")" | kq_rows)" 0
expect_eq "UpdateOwnedKind: a rename onto a built-in name returns no row" "$(dbq "$(gen_query updateOwnedKind "'Other kinds'" NULL NULL NULL "$kq_dog" "$owner_id")" | kq_rows)" 0
expect_eq "UpdateOwnedKind: a case-only self-rename succeeds" "$(dbq "$(gen_query updateOwnedKind "'DOG'" NULL NULL NULL "$kq_dog" "$owner_id")" | kq_first 2)" DOG
expect_eq "UpdateOwnedKind: a NULL name and a tint changes only the tint" "$(dbq "$(gen_query updateOwnedKind NULL 4 NULL NULL "$kq_dog" "$owner_id")" | kq_first 2-3)" "DOG|4"
expect_eq "UpdateOwnedKind: another user's kind returns no row" "$(dbq "$(gen_query updateOwnedKind "'Mine now'" NULL NULL NULL "$kq_dog" "$friend_id")" | kq_rows)" 0
expect_eq "UpdateOwnedKind: a built-in returns no row" "$(dbq "$(gen_query updateOwnedKind "'Renamed'" NULL NULL NULL 1 "$owner_id")" | kq_rows)" 0
expect_eq "ListKinds: ids 1 and 2, never 3, then own customs by lower(name), never another user's" "$(dbq "$(gen_query listKinds "$owner_id")" | cut -d '|' -f 1 | paste -sd ',' -)" "1,2,$kq_dog,$kq_pet"
dbq "INSERT INTO birthdays (id, owner_id, name, month, day, kind_id) VALUES (160, $owner_id, 'K', 1, 1, 2), (161, $owner_id, 'K', 1, 1, $kq_pet), (162, $friend_id, 'K', 1, 1, 2)" > /dev/null
expect_eq "ListKinds: date_count counts only the caller's own dates of each kind" "$(dbq "$(gen_query listKinds "$owner_id")" | cut -d '|' -f 7 | paste -sd ',' -)" "0,1,0,1"
expect_eq "CountKindDates: the caller's own dates of the kind only" "$(dbq "$(gen_query countKindDates "$owner_id" 2)" | kq_first 1)" 1
expect_eq "GetKind: another user's custom kind returns no row" "$(dbq "$(gen_query getKind "$friend_id" "$kq_pet")" | kq_rows)" 0
expect_eq "GetKind: the caller's own custom kind has built_in false and its date_count" "$(dbq "$(gen_query getKind "$owner_id" "$kq_pet")" | kq_first 3,7)" "f|1"
expect_eq "ReassignKindDates: reports the one date it moved" "$(dbq "$(gen_query reassignKindDates 1 "$owner_id" 2)" | kq_tag)" "UPDATE 1"
expect_eq "ReassignKindDates: scoped to one owner (the friend's date keeps its kind)" "$(dbq "SELECT string_agg(id || ':' || kind_id, ',' ORDER BY id) FROM birthdays WHERE id IN (160, 161, 162)")" "160:1,161:$kq_pet,162:2"
expect_eq "DeleteOwnedKind: another user's kind deletes nothing" "$(dbq "$(gen_query deleteOwnedKind "$kq_dog" "$friend_id")" | kq_tag)" "DELETE 0"
expect_eq "DeleteOwnedKind: a built-in id deletes nothing" "$(dbq "$(gen_query deleteOwnedKind 1 "$owner_id")" | kq_tag)" "DELETE 0"
expect_eq "DeleteOwnedKind: the caller's unreferenced custom kind is deleted" "$(dbq "$(gen_query deleteOwnedKind "$kq_dog" "$owner_id")" | kq_tag)" "DELETE 1"
dbq "INSERT INTO birthdays (id, owner_id, name, month, day) VALUES (163, $friend_id, 'K', 1, 1)" > /dev/null
dbq "INSERT INTO birthday_shares (birthday_id, email) VALUES (162, 'owner@example.test')" > /dev/null
expect_eq "ListViewerAccessForIds: owned id is_mine true, shared id false, a no-access id and a missing id return no row" "$(dbq "$(gen_query listViewerAccessForIds "$owner_id" "'{160,161,162,163,999999}'::bigint[]" "'owner@example.test'")" | paste -sd ',' -)" "160|t,161|t,162|f"
expect_eq "ListViewerAccessForIds: the friend sees their own two dates, not the owner's" "$(dbq "$(gen_query listViewerAccessForIds "$friend_id" "'{160,161,162,163}'::bigint[]" "'friend@example.test'")" | paste -sd ',' -)" "162|t,163|t"
expect_eq "SetOwnedBirthdaysKind: moves only the caller's own rows (162 is the friend's, shared with the caller)" "$(dbq "$(gen_query setOwnedBirthdaysKind 1 "$owner_id" "'{160,161,162}'::bigint[]")" | kq_tag)" "UPDATE 2"
expect_eq "SetOwnedBirthdaysKind: 161 moved to Birthday, the friend's 162 keeps Anniversary" "$(dbq "SELECT string_agg(id || ':' || kind_id, ',' ORDER BY id) FROM birthdays WHERE id IN (160, 161, 162)")" "160:1,161:1,162:2"
expect_eq "SetOwnedBirthdaysKind: a date that is not the caller's matches nothing" "$(dbq "$(gen_query setOwnedBirthdaysKind 1 "$owner_id" "'{162}'::bigint[]")" | kq_tag)" "UPDATE 0"
expect_eq "SetOwnedBirthdaysKind: counts a row already at the target kind" "$(dbq "$(gen_query setOwnedBirthdaysKind 1 "$owner_id" "'{160}'::bigint[]")" | kq_tag)" "UPDATE 1"
dbq "DELETE FROM birthdays WHERE id IN (160, 161, 162, 163)" > /dev/null
# Toggles: InsertKind/UpdateOwnedKind with non-NULL args, and the effective gift_ideas/notes of ListKinds/GetKind.
kt_id="$(dbq "$(gen_query insertKind "$owner_id" "'Toggled'" 1 true false)" | kq_first 1)"
expect_eq "InsertKind: explicit toggles true/false are stored and returned" "$(dbq "$(gen_query getKind "$owner_id" "$kt_id")" | kq_first 5-6)" "t|f"
expect_eq "InsertKind: NULL toggles default to gift_ideas false, notes true" "$(dbq "$(gen_query getKind "$owner_id" "$kq_pet")" | kq_first 5-6)" "f|t"
expect_eq "UpdateOwnedKind: gift_ideas true with a NULL notes leaves notes as stored" "$(dbq "$(gen_query updateOwnedKind NULL NULL true NULL "$kt_id" "$owner_id")" | kq_first 4-5)" "t|f"
expect_eq "UpdateOwnedKind: NULL toggles leave the stored columns unchanged" "$(dbq "$(gen_query updateOwnedKind NULL 2 NULL NULL "$kt_id" "$owner_id")" | kq_first 4-5)" "t|f"
expect_eq "UpdateOwnedKind: notes can be flipped without touching gift_ideas" "$(dbq "$(gen_query updateOwnedKind NULL NULL NULL true "$kt_id" "$owner_id")" | kq_first 4-5)" "t|t"
kt_base1="$(dbq "$(gen_query getKind "$owner_id" 1)" | kq_first 5-6)"
kt_flip_g="f"
if [ "${kt_base1%%|*}" = f ]; then kt_flip_g="t"; fi
kt_flip_n="f"
if [ "${kt_base1##*|}" = f ]; then kt_flip_n="t"; fi
dbq "$(gen_query upsertKindSettings "$owner_id" 1 "'$kt_flip_g'" "'$kt_flip_n'")" > /dev/null
expect_eq "GetKind: a kind_settings row overrides the toggles for that viewer" "$(dbq "$(gen_query getKind "$owner_id" 1)" | kq_first 5-6)" "$kt_flip_g|$kt_flip_n"
expect_eq "GetKind: the override is invisible to another viewer" "$(dbq "$(gen_query getKind "$friend_id" 1)" | kq_first 5-6)" "$kt_base1"
expect_eq "ListKinds: the viewer's row for kind 1 carries the override" "$(dbq "$(gen_query listKinds "$owner_id")" | grep '^1|' | cut -d '|' -f 5-6)" "$kt_flip_g|$kt_flip_n"
expect_eq "ListKinds: another viewer's kind 1 row is not overridden" "$(dbq "$(gen_query listKinds "$friend_id")" | grep '^1|' | cut -d '|' -f 5-6)" "$kt_base1"
expect_eq "ListKinds: the viewer's own custom kind reads its own row, not the kind_settings of kind 1" "$(dbq "$(gen_query listKinds "$owner_id")" | grep "^$kt_id|" | cut -d '|' -f 5-6)" "t|t"
expect_eq "GetKind: kind 3 is not overridden by a kind_settings row for another kind" "$(dbq "$(gen_query getKind "$owner_id" 3)" | kq_first 5-6)" "$(dbq "SELECT gift_ideas, notes FROM kinds WHERE id = 3" | head -n 1)"
dbq "DELETE FROM kind_settings WHERE user_id IN ($owner_id, $friend_id)" > /dev/null
dbq "DELETE FROM kinds WHERE user_id IN ($owner_id, $friend_id)" > /dev/null

# The Go validator and the table CHECKs must agree on every date: the Go test emits the fixture's validDate rows plus a
# sweep (month -1..14, day -1..33, years around the century and leap rules) with ValidDate's answer, and each tuple is
# inserted for real; the insert is accepted exactly when Go says valid.
sweep="$T_TMP/date-sweep.sql"
if (cd "$here" && DATE_SWEEP_OUT="$sweep" go test -count=1 -run TestEmitValidDateSweepForTheDatabaseCheck ./internal/app/) > "$T_TMP/go-sweep.txt" 2>&1 && [ -s "$sweep" ]; then _pass; else _fail "emitting the date sweep from the Go validator" "$(tail -n 20 "$T_TMP/go-sweep.txt")"; fi
sweep_rows="$(grep -c '^(' "$sweep")"
if [ "$sweep_rows" -ge 1000 ]; then _pass; else _fail "the date sweep has at least 1000 rows (got $sweep_rows)"; fi
{
  printf 'CREATE TEMP TABLE vec (id serial PRIMARY KEY, m int, d int, y int, want boolean, got boolean);\n'
  printf 'INSERT INTO vec (m, d, y, want) VALUES\n'
  sed '$ s/,$//' "$sweep"
  printf ';\n'
  # shellcheck disable=SC2016
  printf 'DO $do$ DECLARE r record; BEGIN FOR r IN SELECT * FROM vec ORDER BY id LOOP BEGIN\n'
  printf "INSERT INTO birthdays (owner_id, name, month, day, year) VALUES (%s, 'sweep', r.m, r.d, r.y);\n" "$owner_id"
  printf 'UPDATE vec SET got = true WHERE id = r.id;\n'
  # shellcheck disable=SC2016
  printf 'EXCEPTION WHEN check_violation THEN UPDATE vec SET got = false WHERE id = r.id; END; END LOOP; END $do$;\n'
  printf 'SELECT count(*) FROM vec WHERE got IS DISTINCT FROM want;\n'
  printf "SELECT count(*) FROM vec WHERE got;\n"
  printf "DELETE FROM birthdays WHERE name = 'sweep';\n"
} > "$T_TMP/sweep-run.sql"
sweep_out="$(db < "$T_TMP/sweep-run.sql")"
sweep_counts="$(grep -E '^[0-9]+$' <<< "$sweep_out")" # the two SELECT counts; command tags are not bare numbers
expect_eq "the DB CHECKs disagree with the Go validator on 0 of $sweep_rows dates" "$(sed -n '1p' <<< "$sweep_counts")" 0
accepted="$(sed -n '2p' <<< "$sweep_counts")"
if [[ "$accepted" =~ ^[0-9]+$ ]] && [ "$accepted" -ge 100 ]; then _pass; else _fail "the sweep accepted at least 100 dates (the comparison really ran)" "$sweep_out"; fi

# Fixture: owner has a shared and an unshared birthday; other has one of their own.
if ! seed_out="$(db <<< "INSERT INTO birthdays (id, owner_id, name, month, day, year) VALUES
  (101, $owner_id, 'Shared with friend', 3, 1, 1990),
  (102, $owner_id, 'Owner private', 4, 2, NULL),
  (103, $other_id, 'Other private', 5, 3, NULL);
INSERT INTO birthday_shares (birthday_id, email) VALUES (101, 'friend@example.test');
INSERT INTO reminder_settings (birthday_id, user_id, offsets) VALUES (101, $friend_id, '{7,1}'), (101, $owner_id, '{0}');
INSERT INTO gift_ideas (birthday_id, author_id, text, shared) VALUES (101, $friend_id, 'a book', true), (101, $friend_id, 'secret', false), (101, $owner_id, 'owner idea', false);
INSERT INTO reminders_sent (birthday_id, user_id, occurrence, offset_days, outcome) VALUES (101, $friend_id, '2026-03-01', 1, 'skipped');")"; then
  echo "FAIL: seeding birthdays"; echo "$seed_out"; exit 1
fi

rejects "reminder offsets {2}" reminder_settings_offsets_check "UPDATE reminder_settings SET offsets = '{2}' WHERE birthday_id = 101 AND user_id = $owner_id"
rejects "empty reminder offsets" reminder_settings_offsets_check "UPDATE reminder_settings SET offsets = '{}' WHERE birthday_id = 101 AND user_id = $owner_id"
rejects "a share with an upper-case email" birthday_shares_email_check "INSERT INTO birthday_shares (birthday_id, email) VALUES (102, 'Friend@Example.test')"

# The access rule, run from the shipped query text: a viewer sees owned + shared birthdays and nothing else.
list_ids() { db -c "$(gen_query listViewerBirthdays "$1" "'$2'") " < /dev/null | cut -d '|' -f 1 | paste -sd ',' -; }
expect_eq "the owner's list is their two birthdays" "$(list_ids "$owner_id" owner@example.test)" "101,102"
expect_eq "a friend's list is only the shared birthday" "$(list_ids "$friend_id" friend@example.test)" "101"
expect_eq "an unrelated user's list is only their own" "$(list_ids "$other_id" other@example.test)" "103"
expect_eq "a share is matched by email, not by id" "$(list_ids "$other_id" friend@example.test)" "101,103"
get_ids() { db -c "$(gen_query getViewerBirthday "$1" "$2" "'$3'") " < /dev/null | cut -d '|' -f 1 | paste -sd ',' -; }
expect_eq "GetViewerBirthday: a friend gets the shared birthday" "$(get_ids "$friend_id" 101 friend@example.test)" "101"
expect_eq "GetViewerBirthday: a friend gets nothing for an unshared birthday" "$(get_ids "$friend_id" 102 friend@example.test)" ""
expect_eq "GetViewerBirthday: an unrelated user gets nothing for the owner's birthday" "$(get_ids "$other_id" 101 other@example.test)" ""
expect_eq "the friend's own reminder offsets come back" "$(db -c "$(gen_query listViewerBirthdays "$friend_id" "'friend@example.test'") " < /dev/null | cut -d '|' -f 9)" "{7,1}"

# The projected columns: is_mine, owner_email and the viewer's own offsets ({} when reminders are off).
list_row() { db -c "$(gen_query listViewerBirthdays "$1" "'$2'") " < /dev/null | grep "^$3|"; }
expect_eq "owner's row for the shared birthday" "$(list_row "$owner_id" owner@example.test 101)" "101|Shared with friend|3|1|1990|t|t|owner@example.test|{0}|1|Birthday|t|0|t|t|Birthday|owner|"
expect_eq "owner's row for the private birthday (no reminder row = {})" "$(list_row "$owner_id" owner@example.test 102)" "102|Owner private|4|2||t|t|owner@example.test|{}|1|Birthday|t|0|t|t|Birthday|owner|"
expect_eq "the friend's row for the shared birthday (not theirs)" "$(list_row "$friend_id" friend@example.test 101)" "101|Shared with friend|3|1|1990|t|f|owner@example.test|{7,1}|1|Birthday|t|0|t|t|Birthday|default|"

# The viewer-effective kind (trailing columns: kind_id|kind_name|kind_built_in|kind_tint|kind_gift_ideas|kind_notes|owner_kind_name|kind_source): the owner sees the
# stored kind; a recipient sees a built-in as itself, else their own same-named custom kind (case-insensitive), else
# Other kinds (3); owner_kind_name is the stored kind's name. The list and get queries must agree.
kv_owner="$(dbq "INSERT INTO kinds (user_id, name, tint) VALUES ($owner_id, 'Pet', 3) RETURNING id" | head -n 1)"
kv_friend="$(dbq "INSERT INTO kinds (user_id, name, tint) VALUES ($friend_id, 'pet', 4) RETURNING id" | head -n 1)"
dbq "INSERT INTO birthdays (id, owner_id, name, month, day, kind_id) VALUES (170, $owner_id, 'KV custom', 6, 1, $kv_owner), (171, $owner_id, 'KV builtin', 6, 2, 2)" > /dev/null
dbq "INSERT INTO birthday_shares (birthday_id, email) VALUES (170, 'friend@example.test'), (170, 'other@example.test'), (171, 'other@example.test')" > /dev/null
get_row() { db -c "$(gen_query getViewerBirthday "$1" "$3" "'$2'") " < /dev/null | grep "^$3|"; }
expect_eq "kind: the owner sees the stored custom kind" "$(list_row "$owner_id" owner@example.test 170)" "170|KV custom|6|1||t|t|owner@example.test|{}|$kv_owner|Pet|f|3|f|t|Pet|owner|"
expect_eq "kind: a recipient with a same-named custom kind (other case) sees their own id and tint" "$(list_row "$friend_id" friend@example.test 170)" "170|KV custom|6|1||t|f|owner@example.test|{}|$kv_friend|pet|f|4|f|t|Pet|default|"
expect_eq "kind: a recipient with no match sees Other kinds with its built-in tint" "$(list_row "$other_id" other@example.test 170)" "170|KV custom|6|1||t|f|owner@example.test|{}|3|Other kinds|t|2|t|t|Pet|default|"
expect_eq "kind: a built-in kind is itself for a recipient" "$(list_row "$other_id" other@example.test 171)" "171|KV builtin|6|2||t|f|owner@example.test|{}|2|Anniversary|t|1|t|t|Anniversary|default|"
for kv_case in "$owner_id owner@example.test 170" "$friend_id friend@example.test 170" "$other_id other@example.test 170" "$other_id other@example.test 171"; do
  read -r kv_v kv_e kv_d <<< "$kv_case"
  expect_eq "kind: GetViewerBirthday returns the same row as the list for viewer $kv_v, date $kv_d" "$(get_row "$kv_v" "$kv_e" "$kv_d")" "$(list_row "$kv_v" "$kv_e" "$kv_d")"
done
# GetReminderContext (the send job's re-read) carries the same viewer-effective kind (columns 6-7: kind_id|kind_name).
rc_kind() { dbq "$(gen_query getReminderContext "$1" "$2")" | cut -d '|' -f 6-7; } # <viewer id> <date>
expect_eq "GetReminderContext kind: the owner sees the stored custom kind" "$(rc_kind "$owner_id" 170)" "$kv_owner|Pet"
expect_eq "GetReminderContext kind: a name-matching recipient sees their own kind (id and name)" "$(rc_kind "$friend_id" 170)" "$kv_friend|pet"
expect_eq "GetReminderContext kind: a recipient with no match falls back to Other kinds" "$(rc_kind "$other_id" 170)" "3|Other kinds"
expect_eq "GetReminderContext kind: a recipient of a built-in date sees the built-in id and name" "$(rc_kind "$other_id" 171)" "2|Anniversary"

# Per-person section toggles (migration 00007). ef prints kind_gift_ideas|kind_notes (columns 14-15); the list and get queries must agree.
ef() { list_row "$1" "$2" "$3" | cut -d '|' -f 14,15; } # <viewer id> <email> <date>
ef_get() { get_row "$1" "$2" "$3" | cut -d '|' -f 14,15; }
ks_state() { dbq "SELECT coalesce(string_agg(user_id || ':' || kind_id || ':' || coalesce(gift_ideas::text, 'n') || ':' || coalesce(notes::text, 'n'), ',' ORDER BY user_id, kind_id), '') FROM kind_settings"; }
rejects "a kind_settings row for Other kinds (3)" kind_settings_builtin_only "INSERT INTO kind_settings (user_id, kind_id, gift_ideas) VALUES ($other_id, 3, false)"
rejects "a kind_settings row for a custom kind" kind_settings_builtin_only "INSERT INTO kind_settings (user_id, kind_id, notes) VALUES ($owner_id, $kv_owner, false)"
expect_eq "an old-binary-shaped INSERT INTO kinds (user_id, name) gets Gift ideas off and Notes on" "$(dbq "INSERT INTO kinds (user_id, name) VALUES ($other_id, 'OldBin') RETURNING gift_ideas::text || '|' || notes::text" | head -n 1)" "false|true"
dbq "DELETE FROM kinds WHERE user_id = $other_id AND name = 'OldBin'" > /dev/null
expect_eq "toggles with no kind_settings row: the built-in reads on/on, the custom kind reads its own row" "$(ef "$other_id" other@example.test 171)/$(ef "$owner_id" owner@example.test 170)" "t|t/f|t"
dbq "$(gen_query upsertKindSettings "$other_id" 2 false NULL)" > /dev/null
expect_eq "UpsertKindSettings: a first call stores the set column and leaves the other NULL" "$(ks_state)" "$other_id:2:false:n"
dbq "$(gen_query upsertKindSettings "$other_id" 2 NULL false)" > /dev/null
expect_eq "UpsertKindSettings: a NULL toggle keeps the stored column (column-wise merge)" "$(ks_state)" "$other_id:2:false:false"
dbq "$(gen_query upsertKindSettings "$other_id" 2 true NULL)" > /dev/null
expect_eq "UpsertKindSettings: a later value replaces only its own column" "$(ks_state)" "$other_id:2:true:false"
dbq "$(gen_query upsertKindSettings "$other_id" 2 false NULL)" > /dev/null
expect_eq "effective flags: the viewer's own override shows on a built-in date" "$(ef "$other_id" other@example.test 171)" "f|f"
expect_eq "effective flags: the owner (no row) does not see that override" "$(ef "$owner_id" owner@example.test 171)" "t|t"
expect_eq "effective flags: the get query agrees with the list for the overridden viewer" "$(ef_get "$other_id" other@example.test 171)" "f|f"
expect_eq "effective flags: Other kinds and a name-matched custom kind ignore a built-in override" "$(ef "$other_id" other@example.test 170)/$(ef "$friend_id" friend@example.test 170)" "t|t/f|t"
dbq "$(gen_query upsertKindSettings "$friend_id" 1 NULL false)" > /dev/null
dbq "INSERT INTO kind_overrides (user_id, birthday_id, kind_id) VALUES ($friend_id, 170, 1)" > /dev/null
expect_eq "effective flags: a re-file to Birthday reads the viewer's Birthday override (null gift_ideas inherits the kinds row)" "$(ef "$friend_id" friend@example.test 170)/$(ef_get "$friend_id" friend@example.test 170)" "t|f/t|f"
expect_eq "effective flags: the same re-file for the other viewer sharing the date is unaffected" "$(ef "$other_id" other@example.test 170)" "t|t"
dbq "DELETE FROM kind_overrides WHERE user_id = $friend_id AND birthday_id = 170" > /dev/null
rejects "the shipped UpsertKindSettings for Other kinds (3)" kind_settings_builtin_only "$(gen_query upsertKindSettings "$other_id" 3 false NULL)"
dbq "DELETE FROM kind_settings" > /dev/null
expect_eq "effective flags: with the rows gone the viewer reads on/on again" "$(ef "$other_id" other@example.test 171)" "t|t"

# Re-files and routing rules (migration 00006), every new query from its shipped SQL text. The fixtures are dates 170
# (owner's Pet, shared with friend and other) and 171 (owner's Anniversary, shared with other); the viewer row's last
# column is kind_source. Ids owner < friend < other, so the *_state orderings below follow user id.
ko_state() { dbq "SELECT coalesce(string_agg(user_id || ':' || birthday_id || ':' || kind_id, ',' ORDER BY user_id, birthday_id), '') FROM kind_overrides"; }
kr_state() { dbq "SELECT coalesce(string_agg(user_id || ':' || kind_id || ':' || ntfy || ':' || destination_ids::text, ',' ORDER BY user_id, kind_id), '') FROM kind_routes"; }
dr_state() { dbq "SELECT coalesce(string_agg(user_id || ':' || birthday_id || ':' || ntfy || ':' || destination_ids::text, ',' ORDER BY user_id, birthday_id), '') FROM date_routes"; }
vk_of() { list_row "$1" "$2" "$3" | cut -d '|' -f 10,17; } # <viewer id> <email> <date>: kind_id|kind_source
col1() { cut -d '|' -f 1 | paste -sd ',' -; }
fe_f=friend@example.test
fe_o=other@example.test
fe_w=owner@example.test
rejects "ntfy 'loud' on a kind route" kind_routes_ntfy_check "INSERT INTO kind_routes (user_id, kind_id, ntfy) VALUES ($owner_id, 1, 'loud')"
rejects "11 destination ids on a kind route" kind_routes_destinations_check "INSERT INTO kind_routes (user_id, kind_id, ntfy, destination_ids) VALUES ($owner_id, 1, 'main', '{1,2,3,4,5,6,7,8,9,10,11}')"
rejects "ntfy 'loud' on a date route" date_routes_ntfy_check "INSERT INTO date_routes (user_id, birthday_id, ntfy) VALUES ($owner_id, 170, 'loud')"
rejects "11 destination ids on a date route" date_routes_destinations_check "INSERT INTO date_routes (user_id, birthday_id, ntfy, destination_ids) VALUES ($owner_id, 170, 'main', '{1,2,3,4,5,6,7,8,9,10,11}')"
expect_eq "ten destination ids on a date route are accepted" "$(dbq "INSERT INTO date_routes (user_id, birthday_id, ntfy, destination_ids) VALUES ($owner_id, 170, 'main', '{1,2,3,4,5,6,7,8,9,10}') RETURNING cardinality(destination_ids)" | head -n 1)" 10
dbq "DELETE FROM date_routes" > /dev/null

expect_eq "re-file baseline: a same-named custom kind wins by name for the friend" "$(vk_of "$friend_id" $fe_f 170)" "$kv_friend|default"
expect_eq "re-file baseline: no match is Other kinds for other" "$(vk_of "$other_id" $fe_o 170)" "3|default"
expect_eq "re-file baseline: a built-in is itself for other" "$(vk_of "$other_id" $fe_o 171)" "2|default"
expect_eq "re-file baseline: the owner is owner" "$(vk_of "$owner_id" $fe_w 170)" "$kv_owner|owner"
dbq "$(gen_query upsertKindOverride "$friend_id" 170 1)" > /dev/null
dbq "$(gen_query upsertKindOverride "$other_id" 171 1)" > /dev/null
expect_eq "UpsertKindOverride: a re-file beats the name-match (refiled)" "$(vk_of "$friend_id" $fe_f 170)" "1|refiled"
expect_eq "UpsertKindOverride: a re-file beats a built-in identity (refiled)" "$(vk_of "$other_id" $fe_o 171)" "1|refiled"
expect_eq "a re-file is the viewer's own: the owner and another recipient are unchanged" "$(vk_of "$owner_id" $fe_w 170)/$(vk_of "$other_id" $fe_o 170)" "$kv_owner|owner/3|default"
for kv_case in "$friend_id $fe_f 170" "$other_id $fe_o 171"; do
  read -r kv_v kv_e kv_d <<< "$kv_case"
  expect_eq "re-file: GetViewerBirthday returns the same row as the list for viewer $kv_v, date $kv_d" "$(get_row "$kv_v" "$kv_e" "$kv_d")" "$(list_row "$kv_v" "$kv_e" "$kv_d")"
done
expect_eq "GetReminderContext kind: a re-file beats the name-match" "$(rc_kind "$friend_id" 170)" "1|Birthday"
expect_eq "GetReminderContext kind: a re-file beats a built-in identity" "$(rc_kind "$other_id" 171)" "1|Birthday"
expect_eq "GetReminderContext kind: the owner is unchanged by others' re-files" "$(rc_kind "$owner_id" 170)" "$kv_owner|Pet"
dbq "$(gen_query upsertKindOverride "$friend_id" 170 "$kv_friend")" > /dev/null
expect_eq "UpsertKindOverride: the conflict updates the one row" "$(ko_state)" "$friend_id:170:$kv_friend,$other_id:171:1"
dbq "INSERT INTO kind_overrides (user_id, birthday_id, kind_id) VALUES ($owner_id, 170, 1)" > /dev/null
expect_eq "an owner never sees refiled (an override row on their own date is ignored)" "$(vk_of "$owner_id" $fe_w 170)" "$kv_owner|owner"
dbq "DELETE FROM kind_overrides WHERE user_id = $owner_id" > /dev/null
dbq "$(gen_query deleteKindOverride "$friend_id" 170)" > /dev/null
expect_eq "DeleteKindOverride: removes that viewer's row only, and the date reads default again" "$(ko_state)/$(vk_of "$friend_id" $fe_f 170)" "$other_id:171:1/$kv_friend|default"
dbq "INSERT INTO kind_overrides (user_id, birthday_id, kind_id) VALUES ($friend_id, 170, 1), ($friend_id, 171, 1)" > /dev/null
dbq "$(gen_query repointKindOverrides 2 "$friend_id" 1)" > /dev/null
expect_eq "RepointKindOverrides: the user's rows move to the target kind, other users' rows are untouched" "$(ko_state)" "$friend_id:170:2,$friend_id:171:2,$other_id:171:1"
dbq "UPDATE kind_overrides SET kind_id = 1 WHERE user_id = $friend_id AND birthday_id = 171" > /dev/null
dbq "$(gen_query deleteKindOverridesForKind "$friend_id" 2)" > /dev/null
expect_eq "DeleteKindOverridesForKind: scoped to one user and one kind" "$(ko_state)" "$friend_id:171:1,$other_id:171:1"
dbq "DELETE FROM kind_overrides" > /dev/null

rt_d1="$(dbq "INSERT INTO destinations (user_id, notifs_id, kind, label, hint) VALUES ($owner_id, 901, 'discord', 'rt1', 'abc') RETURNING id" | head -n 1)"
rt_d2="$(dbq "INSERT INTO destinations (user_id, notifs_id, kind, label, hint) VALUES ($owner_id, 902, 'webhook', 'rt2', 'abc') RETURNING id" | head -n 1)"
rt_df="$(dbq "INSERT INTO destinations (user_id, notifs_id, kind, label, hint) VALUES ($friend_id, 903, 'discord', 'rt3', 'abc') RETURNING id" | head -n 1)"
expect_eq "CountOwnDestinationsByIds counts the caller's own rows and ignores another user's id" "$(dbq "$(gen_query countOwnDestinationsByIds "$owner_id" "'{$rt_d1,$rt_d2,$rt_df}'")" | head -n 1)" 2
expect_eq "CountOwnDestinationsByIds: an unknown id is not counted" "$(dbq "$(gen_query countOwnDestinationsByIds "$owner_id" "'{$rt_d1,999999}'")" | head -n 1)" 1

dbq "$(gen_query upsertKindRoute "$owner_id" 2 "'own'" "'{$rt_d1,$rt_d2}'")" > /dev/null
dbq "$(gen_query upsertKindRoute "$owner_id" 1 "'main'" "'{$rt_d1}'")" > /dev/null
expect_eq "UpsertKindRoute: inserts and stores the array; ListKindRoutes orders by kind_id" "$(dbq "$(gen_query listKindRoutes "$owner_id")" | paste -sd ',' -)" "1|main|{$rt_d1},2|own|{$rt_d1,$rt_d2}"
dbq "$(gen_query upsertKindRoute "$owner_id" 2 "'off'" "'{}'")" > /dev/null
expect_eq "UpsertKindRoute: the conflict updates ntfy and the array (an empty array is valid)" "$(kr_state)" "$owner_id:1:main:{$rt_d1},$owner_id:2:off:{}"
dbq "$(gen_query upsertKindRoute "$owner_id" 2 "'own'" "'{}'")" > /dev/null

dbq "$(gen_query upsertDateRoute "$owner_id" 171 "'main'" "'{}'")" > /dev/null
dbq "$(gen_query upsertDateRoute "$owner_id" 170 "'own'" "'{$rt_d2}'")" > /dev/null
dbq "$(gen_query upsertDateRoute "$friend_id" 170 "'own'" "'{$rt_df}'")" > /dev/null
expect_eq "UpsertDateRoute: stores the array; ListDateRoutes orders by birthday_id" "$(dbq "$(gen_query listDateRoutes "$owner_id" "'$fe_w'")" | paste -sd ',' -)" "170|own|{$rt_d2},171|main|{}"
dbq "$(gen_query upsertDateRoute "$owner_id" 171 "'off'" "'{$rt_d1,$rt_d2}'")" > /dev/null
expect_eq "UpsertDateRoute: the conflict updates the one row" "$(dr_state)" "$owner_id:170:own:{$rt_d2},$owner_id:171:off:{$rt_d1,$rt_d2},$friend_id:170:own:{$rt_df}"
expect_eq "ListDateRoutes: a recipient sees their own rule on a date they can view" "$(dbq "$(gen_query listDateRoutes "$friend_id" "'$fe_f'")" | paste -sd ',' -)" "170|own|{$rt_df}"
dbq "DELETE FROM birthday_shares WHERE birthday_id = 170 AND email = '$fe_f'" > /dev/null
expect_eq "ListDateRoutes: hides a date once the share is removed" "$(dbq "$(gen_query listDateRoutes "$friend_id" "'$fe_f'")" | paste -sd ',' -)" ""
expect_eq "ListOwnTopicKinds: a date rule on a date the viewer can no longer see names no kind" "$(dbq "$(gen_query listOwnTopicKinds "$friend_id" "'$fe_f'")" | paste -sd ',' -)" ""
dbq "INSERT INTO birthday_shares (birthday_id, email) VALUES (170, '$fe_f')" > /dev/null

# Own topics: a kind rule 'own' or a date rule 'own' (by the date's viewer-effective kind, override first), in the
# Birthday, Anniversary, custom (lower name), Other kinds order.
rt_apple="$(dbq "INSERT INTO kinds (user_id, name) VALUES ($owner_id, 'apple') RETURNING id" | head -n 1)"
topics() { dbq "$(gen_query listOwnTopicKinds "$1" "'$2'")" | col1; }
expect_eq "ListOwnTopicKinds: a date rule 'own' names the date's kind (Pet) and a kind rule 'own' names Anniversary" "$(topics "$owner_id" $fe_w)" "2,$kv_owner"
dbq "$(gen_query upsertKindRoute "$owner_id" 3 "'own'" "'{}'")" > /dev/null
dbq "$(gen_query upsertKindRoute "$owner_id" "$rt_apple" "'own'" "'{}'")" > /dev/null
expect_eq "ListOwnTopicKinds: Anniversary, customs by lower(name), Other kinds last" "$(topics "$owner_id" $fe_w)" "2,$rt_apple,$kv_owner,3"
dbq "$(gen_query upsertKindRoute "$owner_id" 1 "'own'" "'{}'")" > /dev/null
expect_eq "ListOwnTopicKinds: Birthday first" "$(topics "$owner_id" $fe_w)" "1,2,$rt_apple,$kv_owner,3"
expect_eq "ListOwnTopicKinds: a user with no rules names no kind" "$(dbq "$(gen_query listOwnTopicKinds "$other_id" "'$fe_o'")" | paste -sd ',' -)" ""
expect_eq "ListOwnTopicKinds: a date rule with no re-file uses the name-matched kind" "$(topics "$friend_id" $fe_f)" "$kv_friend"
dbq "$(gen_query upsertKindOverride "$friend_id" 170 1)" > /dev/null
expect_eq "ListOwnTopicKinds: a date rule uses the re-filed kind (override first)" "$(topics "$friend_id" $fe_f)" "1"
dbq "$(gen_query upsertDateRoute "$other_id" 170 "'own'" "'{}'")" > /dev/null
dbq "$(gen_query upsertDateRoute "$other_id" 171 "'main'" "'{}'")" > /dev/null
expect_eq "ListOwnTopicKinds: no match falls back to Other kinds, and a 'main' date rule adds nothing" "$(topics "$other_id" $fe_o)" "3"

dbq "$(gen_query upsertKindRoute "$owner_id" 2 "'main'" "'{$rt_d1}'")" > /dev/null
expect_eq "ListReminderRules: the date row and the kind row both come back with their source" "$(dbq "$(gen_query listReminderRules "$owner_id" 170 2)" | sort | paste -sd ',' -)" "date|own|{$rt_d2},kind|main|{$rt_d1}"
expect_eq "ListReminderRules: only the date row when no kind rule matches the kind" "$(dbq "$(gen_query listReminderRules "$owner_id" 170 "$kv_owner")" | paste -sd ',' -)" "date|own|{$rt_d2}"
expect_eq "ListReminderRules: only the kind row when the date has no rule" "$(dbq "$(gen_query listReminderRules "$owner_id" 999 2)" | paste -sd ',' -)" "kind|main|{$rt_d1}"
expect_eq "ListReminderRules: never another user's rows" "$(dbq "$(gen_query listReminderRules "$friend_id" 171 2)" | paste -sd ',' -)" ""
expect_eq "ListReminderRules: the date row is read back as stored" "$(dbq "$(gen_query listReminderRules "$owner_id" 171 "$kv_owner")" | paste -sd ',' -)" "date|off|{$rt_d1,$rt_d2}"
expect_eq "ListReminderRules: no rows when nothing is stored for the user and kind" "$(dbq "$(gen_query listReminderRules "$other_id" 999 2)" | paste -sd ',' -)" ""
dbq "$(gen_query upsertKindRoute "$owner_id" 2 "'own'" "'{}'")" > /dev/null

dbq "$(gen_query deleteDateRoute "$friend_id" 170)" > /dev/null
expect_eq "DeleteDateRoute: removes that user's rule only" "$(dr_state)" "$owner_id:170:own:{$rt_d2},$owner_id:171:off:{$rt_d1,$rt_d2},$other_id:170:own:{},$other_id:171:main:{}"
dbq "$(gen_query deleteKindRoute "$owner_id" 3)" > /dev/null
expect_eq "DeleteKindRoute: removes that rule only" "$(dbq "SELECT string_agg(kind_id::text, ',' ORDER BY kind_id) FROM kind_routes")" "1,2,$rt_apple"
dbq "INSERT INTO kind_routes (user_id, kind_id, ntfy) VALUES ($friend_id, 1, 'main')" > /dev/null
dbq "$(gen_query deleteKindRoute "$owner_id" 1)" > /dev/null
expect_eq "DeleteKindRoute: scoped to one user and one kind" "$(dbq "SELECT string_agg(user_id || ':' || kind_id, ',' ORDER BY user_id, kind_id) FROM kind_routes")" "$owner_id:2,$owner_id:$rt_apple,$friend_id:1"
dbq "DELETE FROM kind_routes" > /dev/null
dbq "DELETE FROM date_routes" > /dev/null
dbq "DELETE FROM kind_overrides" > /dev/null

# The kinds foreign keys are NO ACTION: a kind a re-file or a kind rule still points at cannot be deleted.
rt_tmp="$(dbq "INSERT INTO kinds (user_id, name) VALUES ($friend_id, 'rt-tmp') RETURNING id" | head -n 1)"
dbq "$(gen_query upsertKindRoute "$friend_id" "$rt_tmp" "'own'" "'{}'")" > /dev/null
rejects_by "DeleteOwnedKind while a kind_routes row references the kind" "violates foreign key constraint" "$(gen_query deleteOwnedKind "$rt_tmp" "$friend_id")"
dbq "$(gen_query deleteKindRoute "$friend_id" "$rt_tmp")" > /dev/null
dbq "$(gen_query upsertKindOverride "$friend_id" 170 "$rt_tmp")" > /dev/null
rejects_by "DeleteOwnedKind while a kind_overrides row references the kind" "violates foreign key constraint" "$(gen_query deleteOwnedKind "$rt_tmp" "$friend_id")"
dbq "$(gen_query deleteKindOverridesForKind "$friend_id" "$rt_tmp")" > /dev/null
expect_eq "DeleteOwnedKind: accepted once the *ForKind deletes ran" "$(dbq "$(gen_query deleteOwnedKind "$rt_tmp" "$friend_id")" | kq_tag)" "DELETE 1"
dbq "DELETE FROM destinations WHERE id IN ($rt_d1, $rt_d2, $rt_df)" > /dev/null
dbq "DELETE FROM kinds WHERE id = $rt_apple" > /dev/null

kv_ins="$(dbq "$(gen_query insertBirthday "$owner_id" "'KV ins'" 6 3 NULL NULL NULL)" | head -n 1 | cut -d '|' -f 1)"
expect_eq "InsertBirthday with a NULL kind_id stores Birthday" "$(dbq "SELECT kind_id FROM birthdays WHERE id = $kv_ins")" 1
dbq "$(gen_query updateOwnedBirthday "'KV ins'" 6 3 NULL "$kv_owner" NULL "$kv_ins" "$owner_id")" > /dev/null
expect_eq "UpdateOwnedBirthday with a kind_id sets it" "$(dbq "SELECT kind_id FROM birthdays WHERE id = $kv_ins")" "$kv_owner"
dbq "$(gen_query updateOwnedBirthday "'KV ins'" 6 3 NULL NULL NULL "$kv_ins" "$owner_id")" > /dev/null
expect_eq "UpdateOwnedBirthday with a NULL kind_id leaves the kind alone" "$(dbq "SELECT kind_id FROM birthdays WHERE id = $kv_ins")" "$kv_owner"
dbq "DELETE FROM birthdays WHERE id IN (170, 171, $kv_ins)" > /dev/null
dbq "DELETE FROM kinds WHERE user_id IN ($owner_id, $friend_id)" > /dev/null

# One-off dates: yearly defaults to true (an old-binary INSERT), and a one-off needs a year.
oo_old="$(dbq "$(ins 6 1 NULL) RETURNING id, yearly" | head -n 1)"
expect_eq "an old-binary-shaped INSERT (no yearly) reads yearly = t" "${oo_old#*|}" t
rejects "a year-less one-off" birthdays_one_off_needs_year "INSERT INTO birthdays (owner_id, name, month, day, year, yearly) VALUES ($owner_id, 'OO', 6, 2, NULL, false)"
expect_eq "a one-off with a year is accepted" "$(dbq "INSERT INTO birthdays (owner_id, name, month, day, year, yearly) VALUES ($owner_id, 'OO', 6, 2, 2030, false) RETURNING yearly" | head -n 1)" f
expect_eq "a Feb 29 one-off with a leap year is accepted" "$(dbq "INSERT INTO birthdays (owner_id, name, month, day, year, yearly) VALUES ($owner_id, 'OO', 2, 29, 2032, false) RETURNING yearly" | head -n 1)" f
oo_id="$(dbq "$(gen_query insertBirthday "$owner_id" "'OO q'" 6 3 2030 NULL false)" | head -n 1 | cut -d '|' -f 1)"
expect_eq "InsertBirthday with yearly false stores a one-off" "$(dbq "SELECT yearly FROM birthdays WHERE id = $oo_id")" f
expect_eq "a one-off projects yearly = f in the list row" "$(list_row "$owner_id" owner@example.test "$oo_id")" "$oo_id|OO q|6|3|2030|f|t|owner@example.test|{}|1|Birthday|t|0|t|t|Birthday|owner|"
expect_eq "a one-off projects yearly = f in the get row, same as the list" "$(get_row "$owner_id" owner@example.test "$oo_id")" "$(list_row "$owner_id" owner@example.test "$oo_id")"
rejects "UpdateOwnedBirthday clearing a one-off's year" birthdays_one_off_needs_year "$(gen_query updateOwnedBirthday "'OO q'" 6 3 NULL NULL NULL "$oo_id" "$owner_id")"
dbq "$(gen_query updateOwnedBirthday "'OO q'" 6 3 2031 NULL NULL "$oo_id" "$owner_id")" > /dev/null
expect_eq "UpdateOwnedBirthday with a NULL yearly leaves the flag alone" "$(dbq "SELECT yearly FROM birthdays WHERE id = $oo_id")" f
dbq "$(gen_query updateOwnedBirthday "'OO q'" 6 3 NULL NULL true "$oo_id" "$owner_id")" > /dev/null
expect_eq "UpdateOwnedBirthday with yearly true and no year succeeds" "$(dbq "SELECT yearly || ',' || coalesce(year::text, 'null') FROM birthdays WHERE id = $oo_id")" "true,null"
# The reminder queries carry the flag the scan and the send path read.
oo2_id="$(dbq "$(gen_query insertBirthday "$owner_id" "'OO rem'" 6 4 2030 NULL false)" | head -n 1 | cut -d '|' -f 1)"
dbq "INSERT INTO reminder_settings (birthday_id, user_id, offsets) VALUES ($oo2_id, $owner_id, '{1}')" > /dev/null
# The pre-filter keeps a candidate only when its viewer can receive something: the owner needs an ntfy id here.
dbq "UPDATE users SET ntfy_user_id = 'nu-owner' WHERE id = $owner_id" > /dev/null
expect_eq "ListReminderCandidates carries year and yearly = f for a one-off" "$(dbq "$(gen_query listReminderCandidates)" | grep "^$oo2_id|")" "$oo2_id|$owner_id|{1}|6|4|2030|f|America/Los_Angeles|7"
expect_eq "GetReminderContext ends with the user's zone and default hour" "$(dbq "$(gen_query getReminderContext "$owner_id" "$oo2_id")" | cut -d '|' -f 11-13)" "t|America/Los_Angeles|7"
# The per-date override wins over the user default in both queries, and only for its own viewer.
dbq "UPDATE users SET time_zone = 'Asia/Kolkata', send_hour = 9 WHERE id = $owner_id" > /dev/null
expect_eq "the candidate and context queries return the user's own zone and hour with no override" "$(dbq "$(gen_query listReminderCandidates)" | grep "^$oo2_id|" | cut -d '|' -f 8-9)/$(dbq "$(gen_query getReminderContext "$owner_id" "$oo2_id")" | cut -d '|' -f 12-13)" "Asia/Kolkata|9/Asia/Kolkata|9"
dbq "INSERT INTO date_send_hours (user_id, birthday_id, send_hour) VALUES ($owner_id, $oo2_id, 22)" > /dev/null
expect_eq "the candidate and context queries return the per-date override over the user default" "$(dbq "$(gen_query listReminderCandidates)" | grep "^$oo2_id|" | cut -d '|' -f 8-9)/$(dbq "$(gen_query getReminderContext "$owner_id" "$oo2_id")" | cut -d '|' -f 12-13)" "Asia/Kolkata|22/Asia/Kolkata|22"
dbq "INSERT INTO date_send_hours (user_id, birthday_id, send_hour) VALUES ($friend_id, $oo2_id, 3)" > /dev/null
expect_eq "another viewer's override does not change the owner's hour" "$(dbq "$(gen_query getReminderContext "$owner_id" "$oo2_id")" | cut -d '|' -f 13)" "22"
dbq "DELETE FROM date_send_hours" > /dev/null
dbq "UPDATE users SET time_zone = 'America/Los_Angeles', send_hour = 7 WHERE id = $owner_id" > /dev/null
expect_eq "GetReminderContext carries year and yearly = f for a one-off" "$(dbq "$(gen_query getReminderContext "$owner_id" "$oo2_id")" | cut -d '|' -f 1-5)" "OO rem|6|4|2030|f"
expect_eq "GetReminderContext carries the Birthday kind id and name by default" "$(dbq "$(gen_query getReminderContext "$owner_id" "$oo2_id")" | cut -d '|' -f 6-7)" "1|Birthday"
rk_kind="$(dbq "INSERT INTO kinds (user_id, name) VALUES ($owner_id, 'Gym day') RETURNING id" | head -n 1)"
dbq "UPDATE birthdays SET kind_id = $rk_kind WHERE id = $oo2_id" > /dev/null
expect_eq "GetReminderContext carries a custom kind's id and name" "$(dbq "$(gen_query getReminderContext "$owner_id" "$oo2_id")" | cut -d '|' -f 6-7)" "$rk_kind|Gym day"
dbq "DELETE FROM birthdays WHERE id = $oo2_id" > /dev/null # later cascade counts expect the earlier fixtures only
dbq "DELETE FROM birthdays WHERE name IN ('OO', 'OO q') OR id = ${oo_old%|*}" > /dev/null
dbq "DELETE FROM kinds WHERE id = $rk_kind" > /dev/null
dbq "UPDATE users SET ntfy_user_id = NULL WHERE id = $owner_id" > /dev/null

# Per-date send-hour overrides (migration 00008), from the shipped SQL text. Date 101 is the owner's, shared with friend (and
# with other for this block); date 102 is the owner's and private. The viewer rows' last column (field 18) is send_hour_override.
hz_list() { list_row "$1" "$2" "$3" | cut -d '|' -f 18; } # <viewer id> <email> <date>
hz_get() { get_row "$1" "$2" "$3" | cut -d '|' -f 18; }
dbq "INSERT INTO birthday_shares (birthday_id, email) VALUES (101, 'other@example.test')" > /dev/null # so a third viewer sees date 101 and a NULL is a real NULL
hz_rows() { grep -c -E '^[0-9]+$' || true; } # a one-column RETURNING row is a bare number (kq_rows counts '|')
hz_state() { dbq "SELECT coalesce(string_agg(user_id || ':' || birthday_id || ':' || send_hour, ',' ORDER BY user_id, birthday_id), '') FROM date_send_hours"; }
rejects "a date_send_hours row with hour 24" date_send_hours_hour_check "INSERT INTO date_send_hours (user_id, birthday_id, send_hour) VALUES ($owner_id, 101, 24)"
expect_eq "a viewer with no override reads NULL (an empty last column)" "$(hz_list "$owner_id" owner@example.test 101)|$(hz_get "$owner_id" owner@example.test 101)" "|"
expect_eq "UpsertViewerSendHour: the owner's first call stores and returns the hour" "$(dbq "$(gen_query upsertViewerSendHour "$owner_id" 5 101 "'owner@example.test'")" | kq_first 1)" 5
expect_eq "UpsertViewerSendHour: a shared recipient stores their own hour on the same date" "$(dbq "$(gen_query upsertViewerSendHour "$friend_id" 20 101 "'friend@example.test'")" | kq_first 1)" 20
expect_eq "UpsertViewerSendHour: a second call replaces, never adds a row" "$(dbq "$(gen_query upsertViewerSendHour "$owner_id" 6 101 "'owner@example.test'")" | kq_first 1)/$(hz_state)" "6/$owner_id:101:6,$friend_id:101:20"
expect_eq "UpsertViewerSendHour: no row for a date the user cannot see, and nothing is stored" "$(dbq "$(gen_query upsertViewerSendHour "$friend_id" 8 102 "'friend@example.test'")" | hz_rows)/$(hz_state)" "0/$owner_id:101:6,$friend_id:101:20"
expect_eq "UpsertViewerSendHour: a share is matched by the viewer's email, not by id" "$(dbq "$(gen_query upsertViewerSendHour "$other_id" 8 101 "'friend@example.test'")" | hz_rows)" 1
expect_eq "ListViewerBirthdays: a viewer holding the shared email reads their own override, not the friend's" "$(hz_list "$other_id" friend@example.test 101)" 8
dbq "DELETE FROM date_send_hours WHERE user_id = $other_id" > /dev/null
expect_eq "ListViewerBirthdays: the owner reads only their own override" "$(hz_list "$owner_id" owner@example.test 101)" 6
expect_eq "ListViewerBirthdays: the recipient reads only their own override" "$(hz_list "$friend_id" friend@example.test 101)" 20
expect_eq "ListViewerBirthdays: a third viewer with none reads NULL" "$(hz_list "$other_id" other@example.test 101)" ""
expect_eq "ListViewerBirthdays: one row per date even with several viewers' overrides" "$(list_row "$owner_id" owner@example.test 101 | wc -l)/$(list_row "$friend_id" friend@example.test 101 | wc -l)" "1/1"
expect_eq "GetViewerBirthday agrees with the list for each viewer" "$(hz_get "$owner_id" owner@example.test 101),$(hz_get "$friend_id" friend@example.test 101),$(hz_get "$other_id" other@example.test 101)" "6,20,"
# The override is not a reminder_settings column (migration 00008): clearing the viewer's reminders leaves it untouched.
dbq "INSERT INTO reminder_settings (birthday_id, user_id, offsets) VALUES (101, $owner_id, '{0}') ON CONFLICT DO NOTHING" > /dev/null
hz_before="$(hz_state)|$(hz_list "$owner_id" owner@example.test 101)"
expect_eq "DeleteViewerReminder: clearing the viewer's reminders deletes their reminder_settings row" "$(dbq "$(gen_query deleteViewerReminder 101 "$owner_id" "'owner@example.test'")" | kq_tag)/$(dbq "SELECT count(*) FROM reminder_settings WHERE birthday_id = 101 AND user_id = $owner_id")" "DELETE 1/0"
expect_eq "the per-date send-hour override survives clearing the viewer's reminders (rows and the list's send_hour_override unchanged)" "$(hz_state)|$(hz_list "$owner_id" owner@example.test 101)" "$hz_before"
dbq "INSERT INTO reminder_settings (birthday_id, user_id, offsets) VALUES (101, $owner_id, '{0}') ON CONFLICT DO NOTHING" > /dev/null # restore the seed row for the checks below
expect_eq "DeleteViewerSendHour removes only the named viewer's row for that date" "$(dbq "$(gen_query deleteViewerSendHour "$friend_id" 101)" | kq_tag)/$(hz_state)" "DELETE 1/$owner_id:101:6"
expect_eq "DeleteViewerSendHour removes the viewer's row" "$(dbq "$(gen_query deleteViewerSendHour "$owner_id" 101)" | kq_tag)/$(hz_state)" "DELETE 1/"
expect_eq "DeleteViewerSendHour with nothing stored deletes nothing" "$(dbq "$(gen_query deleteViewerSendHour "$owner_id" 101)" | kq_tag)" "DELETE 0"
dbq "DELETE FROM birthday_shares WHERE birthday_id = 101 AND email = 'other@example.test'" > /dev/null

# ListReminderCandidates pre-filter: a viewer stays only with a non-stale destination, a non-empty ntfy id, a date rule for that birthday or a kind
# rule for that candidate's viewer-effective kind (same CASE as GetViewerBirthday); a rule for anything else never keeps it.
pf_u="$(dbq "INSERT INTO users (email) VALUES ('pf@example.test') RETURNING id" | head -n 1)"
pf_b="$(dbq "$(gen_query insertBirthday "$owner_id" "'PF one'" 6 5 2030 NULL false)" | head -n 1 | cut -d '|' -f 1)"
pf_b2="$(dbq "$(gen_query insertBirthday "$owner_id" "'PF two'" 6 6 2030 NULL false)" | head -n 1 | cut -d '|' -f 1)"
dbq "INSERT INTO birthday_shares (birthday_id, email) VALUES ($pf_b, 'pf@example.test')" > /dev/null
dbq "INSERT INTO reminder_settings (birthday_id, user_id, offsets) VALUES ($pf_b, $pf_u, '{1}')" > /dev/null
pf_in() { dbq "$(gen_query listReminderCandidates)" | grep -c "^$pf_b|$pf_u|"; }
pf_reset() {
  dbq "DELETE FROM destinations WHERE user_id = $pf_u; DELETE FROM kind_routes WHERE user_id = $pf_u; DELETE FROM date_routes WHERE user_id = $pf_u; DELETE FROM kind_overrides WHERE user_id = $pf_u; UPDATE users SET ntfy_user_id = NULL WHERE id = $pf_u; UPDATE birthdays SET kind_id = 1 WHERE id = $pf_b; DELETE FROM kinds WHERE name IN ('pf gym', 'PF GYM')" > /dev/null
}
pf_reset
expect_eq "pre-filter: a viewer with no destination, ntfy id or rule is excluded" "$(pf_in)" 0
dbq "INSERT INTO destinations (user_id, notifs_id, kind, label, hint, stale) VALUES ($pf_u, 951, 'discord', 'pf', 'abc', true)" > /dev/null
expect_eq "pre-filter: a stale-only destination is excluded" "$(pf_in)" 0
dbq "UPDATE destinations SET stale = false WHERE user_id = $pf_u" > /dev/null
expect_eq "pre-filter: a non-stale destination keeps the viewer" "$(pf_in)" 1
pf_reset
dbq "UPDATE users SET ntfy_user_id = '' WHERE id = $pf_u" > /dev/null
expect_eq "pre-filter: an empty-string ntfy id is excluded" "$(pf_in)" 0
dbq "UPDATE users SET ntfy_user_id = 'nu-pf' WHERE id = $pf_u" > /dev/null
expect_eq "pre-filter: an ntfy id keeps the viewer" "$(pf_in)" 1
pf_reset
dbq "INSERT INTO date_routes (user_id, birthday_id, ntfy, destination_ids) VALUES ($pf_u, $pf_b2, 'off', '{}')" > /dev/null
expect_eq "pre-filter: a date rule for a different birthday is excluded" "$(pf_in)" 0
dbq "INSERT INTO date_routes (user_id, birthday_id, ntfy, destination_ids) VALUES ($pf_u, $pf_b, 'off', '{}')" > /dev/null
expect_eq "pre-filter: a date rule for this birthday keeps the viewer" "$(pf_in)" 1
pf_reset
dbq "INSERT INTO kind_routes (user_id, kind_id, ntfy, destination_ids) VALUES ($pf_u, 2, 'off', '{}'), ($pf_u, 3, 'off', '{}')" > /dev/null
expect_eq "pre-filter: a rule for another kind (and an Other kinds rule on a Birthday) is excluded" "$(pf_in)" 0
dbq "INSERT INTO kind_routes (user_id, kind_id, ntfy, destination_ids) VALUES ($pf_u, 1, 'own', '{}')" > /dev/null
expect_eq "pre-filter: a rule for this date's viewer-effective kind keeps the viewer" "$(pf_in)" 1
pf_reset
dbq "INSERT INTO kind_overrides (user_id, birthday_id, kind_id) VALUES ($pf_u, $pf_b, 2)" > /dev/null
dbq "INSERT INTO kind_routes (user_id, kind_id, ntfy, destination_ids) VALUES ($pf_u, 1, 'off', '{}')" > /dev/null
expect_eq "pre-filter: after a re-file the owner's stored kind rule is excluded" "$(pf_in)" 0
dbq "INSERT INTO kind_routes (user_id, kind_id, ntfy, destination_ids) VALUES ($pf_u, 2, 'off', '{}')" > /dev/null
expect_eq "pre-filter: after a re-file the re-filed kind's rule keeps the viewer" "$(pf_in)" 1
pf_reset
pf_ok="$(dbq "INSERT INTO kinds (user_id, name) VALUES ($owner_id, 'pf gym') RETURNING id" | head -n 1)"
pf_vk="$(dbq "INSERT INTO kinds (user_id, name) VALUES ($pf_u, 'PF GYM') RETURNING id" | head -n 1)"
dbq "UPDATE birthdays SET kind_id = $pf_ok WHERE id = $pf_b" > /dev/null
dbq "INSERT INTO kind_routes (user_id, kind_id, ntfy, destination_ids) VALUES ($pf_u, $pf_ok, 'off', '{}')" > /dev/null
expect_eq "pre-filter: after a name-match the owner's custom kind rule is excluded" "$(pf_in)" 0
dbq "INSERT INTO kind_routes (user_id, kind_id, ntfy, destination_ids) VALUES ($pf_u, $pf_vk, 'off', '{}')" > /dev/null
expect_eq "pre-filter: after a name-match the viewer's own same-name kind rule keeps the viewer" "$(pf_in)" 1
dbq "DELETE FROM kind_routes WHERE user_id = $pf_u AND kind_id = $pf_vk" > /dev/null
dbq "DELETE FROM kinds WHERE id = $pf_vk" > /dev/null
expect_eq "pre-filter: with no name-match the owner's custom kind rule is still excluded" "$(pf_in)" 0
dbq "INSERT INTO kind_routes (user_id, kind_id, ntfy, destination_ids) VALUES ($pf_u, 3, 'off', '{}')" > /dev/null
expect_eq "pre-filter: with no name-match the Other kinds rule keeps the viewer" "$(pf_in)" 1
pf_reset
dbq "DELETE FROM users WHERE id = $pf_u" > /dev/null # cascades the viewer's settings and rules
dbq "DELETE FROM birthdays WHERE id IN ($pf_b, $pf_b2)" > /dev/null
dbq "DELETE FROM kinds WHERE id = $pf_ok" > /dev/null

# Cascades. Deleting a user removes what hangs off the user FK (their settings, gifts, destinations, sent records) while
# the birthday they were shared on survives; deleting a birthday removes its shares, settings, gifts and sent records.
state() { dbq "SELECT (SELECT count(*) FROM birthday_shares) || ',' || (SELECT count(*) FROM reminder_settings) || ',' || (SELECT count(*) FROM gift_ideas) || ',' || (SELECT count(*) FROM reminders_sent) || ',' || (SELECT count(*) FROM destinations) || ',' || (SELECT count(*) FROM kind_overrides) || ',' || (SELECT count(*) FROM kind_routes) || ',' || (SELECT count(*) FROM date_routes) || ',' || (SELECT count(*) FROM date_notes) || ',' || (SELECT count(*) FROM kind_settings) || ',' || (SELECT count(*) FROM date_send_hours) || ',' || (SELECT count(*) FROM send_batches) || ',' || (SELECT count(*) FROM send_batch_items) || ',' || (SELECT count(*) FROM link_cuts)"; }
dbq "INSERT INTO destinations (user_id, notifs_id, kind, label, hint) VALUES ($other_id, 1, 'discord', 'x', 'abc')" > /dev/null
# Re-files and rules on the shared birthday 101 (friend and owner each) and on Birthday (kind 1): the user FKs and the birthday FKs cascade.
dbq "INSERT INTO kind_overrides (user_id, birthday_id, kind_id) VALUES ($friend_id, 101, 2), ($owner_id, 101, 2)" > /dev/null
dbq "INSERT INTO kind_routes (user_id, kind_id, ntfy) VALUES ($friend_id, 1, 'main'), ($owner_id, 1, 'main')" > /dev/null
dbq "INSERT INTO date_routes (user_id, birthday_id, ntfy) VALUES ($friend_id, 101, 'main'), ($owner_id, 101, 'main')" > /dev/null
dbq "INSERT INTO date_notes (birthday_id, author_id, text, shared) VALUES (101, $friend_id, 'f', true), (101, $owner_id, 'o', false)" > /dev/null
dbq "INSERT INTO kind_settings (user_id, kind_id, gift_ideas, notes) VALUES ($friend_id, 1, false, NULL), ($owner_id, 1, NULL, false)" > /dev/null
dbq "INSERT INTO date_send_hours (user_id, birthday_id, send_hour) VALUES ($friend_id, 101, 9), ($owner_id, 101, 10)" > /dev/null
dbq "INSERT INTO link_groups (id) VALUES (9001)" > /dev/null
dbq "INSERT INTO send_batches (id, sender_id, recipient_id, link) VALUES (9001, $owner_id, $friend_id, true)" > /dev/null
dbq "INSERT INTO send_batch_items (batch_id, source_birthday_id, link_group_id, name, month, day, yearly, kind_name) VALUES (9001, 101, 9001, 'S', 1, 1, true, 'Birthday')" > /dev/null
dbq "INSERT INTO link_cuts (group_id, cutter_id, target_id) VALUES (9001, $friend_id, $owner_id)" > /dev/null
expect_eq "the fixture rows exist before any delete (shares,settings,gifts,sent,destinations,overrides,kind rules,date rules,notes,kind settings,send hours,send batches,send items,link cuts)" "$(state)" "1,2,3,1,1,2,2,2,2,2,2,1,1,1"
dbq "DELETE FROM users WHERE id = $friend_id" > /dev/null
expect_eq "deleting a user cascades to their settings, gifts, sent records, re-files, rules, notes and kind settings but not to the shared birthday" "$(state)" "1,1,1,0,1,1,1,1,1,1,1,0,0,0"
expect_eq "the birthday the deleted user was shared on survives" "$(dbq "SELECT count(*) FROM birthdays WHERE id = 101")" 1
dbq "DELETE FROM birthdays WHERE id = 101" > /dev/null
expect_eq "deleting a birthday cascades to shares, settings, gifts, sent records, re-files, date rules and notes (kind rules and kind settings stay)" "$(state)" "0,0,0,0,1,0,1,0,0,1,0,0,0,0"
dbq "DELETE FROM link_groups WHERE id = 9001" > /dev/null
dbq "DELETE FROM kind_routes" > /dev/null
dbq "DELETE FROM kind_settings" > /dev/null
dbq "DELETE FROM users WHERE id = $other_id" > /dev/null
expect_eq "deleting a user cascades to their birthdays and destinations" \
  "$(dbq "SELECT (SELECT count(*) FROM birthdays WHERE owner_id = $other_id) || ',' || (SELECT count(*) FROM destinations)")" "0,0"
expect_eq "other users' birthdays survive" "$(dbq "SELECT count(*) FROM birthdays WHERE owner_id = $owner_id")" 1

# ---- sharing, gifts, reminders and settings: the shipped SQL against real Postgres (fakeStore cannot catch a wrong JOIN) ----

if ! seed_out="$(db <<< "INSERT INTO users (email) VALUES ('s5owner@example.test'), ('s5friend@example.test'), ('s5stranger@example.test');")"; then
  echo "FAIL: seeding the sharing fixture users"; echo "$seed_out"; exit 1
fi
o5="$(dbq "SELECT id FROM users WHERE email = 's5owner@example.test'")"
f5="$(dbq "SELECT id FROM users WHERE email = 's5friend@example.test'")"
x5="$(dbq "SELECT id FROM users WHERE email = 's5stranger@example.test'")"
[[ "$o5" =~ ^[0-9]+$ && "$f5" =~ ^[0-9]+$ && "$x5" =~ ^[0-9]+$ ]] || { echo "FAIL: sharing fixture user ids ($o5/$f5/$x5)"; exit 1; }
fe=s5friend@example.test

# Birthday 201 is the owner's, shared with the friend; the friend has reminders and two ideas, the owner one reminder and two ideas.
seed5() {
  if ! out="$(db <<< "DELETE FROM birthdays WHERE id = 201;
INSERT INTO birthdays (id, owner_id, name, month, day, year) VALUES (201, $o5, 'S5', 6, 7, NULL);
INSERT INTO birthday_shares (birthday_id, email) VALUES (201, '$fe');
INSERT INTO reminder_settings (birthday_id, user_id, offsets) VALUES (201, $f5, '{7,1}'), (201, $o5, '{1}');
INSERT INTO gift_ideas (birthday_id, author_id, text, shared) VALUES (201, $f5, 'f-private', false), (201, $f5, 'f-shared', true), (201, $o5, 'o-private', false), (201, $o5, 'o-shared', true);")"; then
    echo "FAIL: seeding birthday 201"; echo "$out"; exit 1
  fi
}
# state5: shares, friend reminders, friend ideas, owner reminders, owner ideas (all on birthday 201).
state5() {
  dbq "SELECT (SELECT count(*) FROM birthday_shares WHERE birthday_id = 201) || ',' || (SELECT count(*) FROM reminder_settings WHERE birthday_id = 201 AND user_id = $f5) || ',' || (SELECT count(*) FROM gift_ideas WHERE birthday_id = 201 AND author_id = $f5) || ',' || (SELECT count(*) FROM reminder_settings WHERE birthday_id = 201 AND user_id = $o5) || ',' || (SELECT count(*) FROM gift_ideas WHERE birthday_id = 201 AND author_id = $o5)"
}
# gifts_for <viewer id> <viewer email>: idea texts the viewer sees on birthday 201 (a SQL error yields text that fails every comparison).
gifts_for() {
  local out
  out="$(db -c "$(gen_query listViewerGifts "$1" 201 "'$2'") " < /dev/null)"
  if grep -q '^ERROR' <<< "$out"; then echo "SQL-ERROR: $out"; return; fi
  cut -d '|' -f 2 <<< "$out" | paste -sd ',' -
}
# dml <sql>: runs a write whose effect is checked afterwards; the statement itself must not error (a type or parameter
# mistake would otherwise make a "changes nothing" expectation pass vacuously).
dml() {
  local out
  out="$(dbq "$1")"
  if grep -q '^ERROR' <<< "$out"; then _fail "the statement ran without a SQL error" "$out"; else _pass; fi
}

seed5
expect_eq "the sharing fixture is seeded (shares,friend reminders,friend ideas,owner reminders,owner ideas)" "$(state5)" "1,1,2,1,2"
expect_eq "get-by-id: the owner reads their birthday" "$(get_ids "$o5" 201 s5owner@example.test)" "201"
expect_eq "get-by-id: the recipient reads the shared birthday" "$(get_ids "$f5" 201 "$fe")" "201"
expect_eq "get-by-id: a stranger gets nothing" "$(get_ids "$x5" 201 s5stranger@example.test)" ""
expect_eq "gift visibility: the owner sees their own and the shared idea of the recipient, not the private one" "$(gifts_for "$o5" s5owner@example.test)" "f-shared,o-private,o-shared"
expect_eq "gift visibility: the recipient sees their own and the owner's shared idea" "$(gifts_for "$f5" "$fe")" "f-private,f-shared,o-shared"
expect_eq "gift visibility: a stranger sees none" "$(gifts_for "$x5" s5stranger@example.test)" ""

# The owner-scoped delete: a non-owner cannot delete the birthday.
dml "$(gen_query deleteOwnedBirthday 201 "$x5")"
expect_eq "a non-owner cannot delete the birthday" "$(dbq "SELECT count(*) FROM birthdays WHERE id = 201")" "1"

# Viewer-scoped writes: a stranger cannot set a reminder or add an idea on a birthday they cannot see.
dml "$(gen_query upsertViewerReminder "$x5" "'{1}'" 201 "'s5stranger@example.test'")"
dml "$(gen_query insertViewerGift "$x5" "'sneaky'" false 201 "'s5stranger@example.test'")"
expect_eq "a stranger's reminder and idea writes insert nothing" \
  "$(dbq "SELECT (SELECT count(*) FROM reminder_settings WHERE user_id = $x5) || ',' || (SELECT count(*) FROM gift_ideas WHERE author_id = $x5)")" "0,0"
dml "$(gen_query upsertViewerReminder "$f5" "'{0}'" 201 "'$fe'")"
expect_eq "a recipient's reminder upsert replaces their offsets" "$(dbq "SELECT offsets FROM reminder_settings WHERE birthday_id = 201 AND user_id = $f5")" "{0}"

# Gift author scoping.
gid="$(dbq "SELECT id FROM gift_ideas WHERE text = 'f-private'")"
expect_eq "GetOwnGiftBirthday: the author gets the birthday id" "$(db -c "$(gen_query getOwnGiftBirthday "$gid" "$f5") " < /dev/null | head -n 1)" "201"
expect_eq "GetOwnGiftBirthday: another user gets nothing" "$(db -c "$(gen_query getOwnGiftBirthday "$gid" "$o5") " < /dev/null | head -n 1)" ""
dml "$(gen_query updateOwnGiftShared true "$gid" "$o5")"
expect_eq "a non-author cannot mark an idea shared" "$(dbq "SELECT shared FROM gift_ideas WHERE id = $gid")" "f"
dml "$(gen_query updateOwnGiftShared true "$gid" "$f5")"
expect_eq "the author can mark an idea shared" "$(dbq "SELECT shared FROM gift_ideas WHERE id = $gid")" "t"
expect_eq "a shared idea becomes visible to the owner" "$(gifts_for "$o5" s5owner@example.test)" "f-private,f-shared,o-private,o-shared"
dml "$(gen_query deleteOwnGift "$gid" "$o5")"
expect_eq "a non-author cannot delete an idea" "$(dbq "SELECT count(*) FROM gift_ideas WHERE id = $gid")" "1"

# Turning reminders off (viewer): only the viewer's own reminder row goes.
seed5
dml "$(gen_query deleteViewerReminder 201 "$f5" "'$fe'")"
expect_eq "turning reminders off deletes only the viewer's own row" "$(state5)" "1,0,2,1,2"

# Date notes: one per (birthday, author), the gift visibility rule, upsert semantics and the cleanup statements.
notes_for() {
  local out
  out="$(db -c "$(gen_query listViewerNotes "$1" 201 "'$2'") " < /dev/null)"
  if grep -q '^ERROR' <<< "$out"; then echo "SQL-ERROR: $out"; return; fi
  cut -d '|' -f 1 <<< "$out" | paste -sd ',' -
}
seed5
dml "$(gen_query upsertViewerNote "$x5" "'sneaky'" NULL 201 "'s5stranger@example.test'")"
expect_eq "a stranger's note upsert inserts nothing" "$(dbq "SELECT count(*) FROM date_notes")" "0"
dml "$(gen_query upsertViewerNote "$o5" "'o-note'" NULL 201 "'s5owner@example.test'")"
dml "$(gen_query upsertViewerNote "$f5" "'f-note'" true 201 "'$fe'")"
expect_eq "note visibility: the owner sees their own and the recipient's shared note" "$(notes_for "$o5" s5owner@example.test)" "o-note,f-note"
expect_eq "note visibility: the recipient sees their own, not the owner's private note" "$(notes_for "$f5" "$fe")" "f-note"
expect_eq "note visibility: a stranger sees none" "$(notes_for "$x5" s5stranger@example.test)" ""
dml "$(gen_query upsertViewerNote "$o5" "'o-note2'" true 201 "'s5owner@example.test'")"
dml "$(gen_query upsertViewerNote "$o5" "'o-note3'" NULL 201 "'s5owner@example.test'")"
expect_eq "a second upsert replaces the text, keeps shared when NULL, and never adds a row" \
  "$(dbq "SELECT count(*) || ',' || bool_and(shared)::text FROM date_notes WHERE author_id = $o5")" "1,true"
# Ordering: the viewer's own note first, then the others' shared notes by author email (owner, friend, stranger sort s5f < s5o < s5s).
dbq "INSERT INTO birthday_shares (birthday_id, email) VALUES (201, 's5stranger@example.test')" > /dev/null
dml "$(gen_query upsertViewerNote "$x5" "'x-note'" true 201 "'s5stranger@example.test'")"
expect_eq "note ordering: the owner's own first, then the others by email" "$(notes_for "$o5" s5owner@example.test)" "o-note3,f-note,x-note"
expect_eq "note ordering: the recipient's own first, then the others by email" "$(notes_for "$f5" "$fe")" "f-note,o-note3,x-note"
dml "$(gen_query upsertViewerNote "$f5" "'f-note'" false 201 "'$fe'")"
expect_eq "note visibility: a recipient's private note is hidden from the owner" "$(notes_for "$o5" s5owner@example.test)" "o-note3,x-note"
dml "$(gen_query upsertViewerNote "$f5" "'f-note'" true 201 "'$fe'")"
dbq "DELETE FROM date_notes WHERE author_id = $x5" > /dev/null
dbq "DELETE FROM birthday_shares WHERE email = 's5stranger@example.test'" > /dev/null
rejects_by "a second plain INSERT for the same (date, author)" date_notes_pkey "INSERT INTO date_notes (birthday_id, author_id, text) VALUES (201, $o5, 'dup')"
rejects "a blank note (direct INSERT)" date_notes_text_check "INSERT INTO date_notes (birthday_id, author_id, text) VALUES (201, $f5, '   ')"
rejects "a blank note" date_notes_text_check "$(gen_query upsertViewerNote "$o5" "'   '" NULL 201 "'s5owner@example.test'")"
dml "$(gen_query deleteOwnNote 201 "$x5")"
expect_eq "DeleteOwnNote: a non-author changes nothing" "$(dbq "SELECT count(*) FROM date_notes")" "2"
dml "$(gen_query deleteOwnNote 201 "$o5")"
expect_eq "DeleteOwnNote removes only the author's note" "$(dbq "SELECT count(*) || ',' || bool_and(author_id = $f5::bigint)::text FROM date_notes")" "1,true"
dml "$(gen_query deleteOwnNote 201 "$f5")"
expect_eq "DeleteOwnNote removes the author's note" "$(dbq "SELECT count(*) FROM date_notes")" "0"
dml "$(gen_query upsertViewerNote "$o5" "'cascade'" NULL 201 "'s5owner@example.test'")"
seed5 # re-seeding deletes birthday 201, which cascades to its notes
expect_eq "a birthday delete cascades to its notes" "$(dbq "SELECT count(*) FROM date_notes")" "0"

# Settings: a one-column UPDATE leaves the other columns unchanged; the enum CHECKs reject bad values.
settings_row() { dbq "SELECT auto_remind::text || '|' || default_offsets::text || '|' || start_tab || '|' || list_view || '|' || calendar_zoom || '|' || color_scheme FROM users WHERE id = $o5"; }
expect_eq "the settings defaults" "$(settings_row)" "false|{14,7,1}|auto|upcoming|month|confetti"
dml "$(gen_query updateSettings NULL NULL NULL "'name'" NULL NULL NULL NULL NULL "$o5")"
expect_eq "a one-column settings UPDATE leaves the other columns unchanged" "$(settings_row)" "false|{14,7,1}|auto|name|month|confetti"
dml "$(gen_query updateSettings true "'{0}'" NULL NULL "'week'" "'candle'" NULL NULL NULL "$o5")"
expect_eq "a multi-column settings UPDATE sets just those columns" "$(settings_row)" "true|{0}|auto|name|week|candle"
rejects "an unknown start_tab" users_start_tab_check "$(gen_query updateSettings NULL NULL "'bogus'" NULL NULL NULL NULL NULL NULL "$o5")"
rejects "an unknown list_view" users_list_view_check "$(gen_query updateSettings NULL NULL NULL "'bogus'" NULL NULL NULL NULL NULL "$o5")"
rejects "an unknown calendar_zoom" users_calendar_zoom_check "$(gen_query updateSettings NULL NULL NULL NULL "'bogus'" NULL NULL NULL NULL "$o5")"
rejects "an unknown color_scheme" users_color_scheme_check "$(gen_query updateSettings NULL NULL NULL NULL NULL "'bogus'" NULL NULL NULL "$o5")"
expect_eq "rejected settings UPDATEs changed nothing" "$(settings_row)" "true|{0}|auto|name|week|candle"
# send_hour / time_zone (migration 00008): each narg changes only its own column; both NULL change neither.
hz_row() { dbq "SELECT send_hour || '|' || time_zone FROM users WHERE id = $o5"; }
expect_eq "the send hour and zone defaults" "$(hz_row)" "7|America/Los_Angeles"
dml "$(gen_query updateSettings NULL NULL NULL NULL NULL NULL 21 NULL NULL "$o5")"
expect_eq "UpdateSettings with only an hour changes only the hour" "$(hz_row)" "21|America/Los_Angeles"
dml "$(gen_query updateSettings NULL NULL NULL NULL NULL NULL NULL "'Asia/Tokyo'" NULL "$o5")"
expect_eq "UpdateSettings with only a zone changes only the zone" "$(hz_row)" "21|Asia/Tokyo"
dml "$(gen_query updateSettings NULL NULL NULL NULL NULL NULL NULL NULL NULL "$o5")"
expect_eq "UpdateSettings with both NULL leaves the hour and zone unchanged" "$(hz_row)" "21|Asia/Tokyo"
dml "$(gen_query updateSettings NULL NULL NULL NULL NULL NULL 7 "'America/Los_Angeles'" NULL "$o5")"
expect_eq "UpdateSettings with both set changes both" "$(hz_row)" "7|America/Los_Angeles"
rejects "the shipped UpdateSettings with an hour of 24" users_send_hour_check "$(gen_query updateSettings NULL NULL NULL NULL NULL NULL 24 NULL NULL "$o5")"
rejects "the shipped UpdateSettings with an empty zone" users_time_zone_check "$(gen_query updateSettings NULL NULL NULL NULL NULL NULL NULL "''" NULL "$o5")"
expect_eq "rejected hour and zone UPDATEs changed nothing" "$(hz_row)" "7|America/Los_Angeles"
# default_ntfy (migration 00011): existing rows get 'main'; the CHECK rejects an unknown value; the narg changes only its column.
dn_row() { dbq "SELECT default_ntfy || '|' || send_hour FROM users WHERE id = $o5"; }
expect_eq "an existing user row has default_ntfy main with no backfill" "$(dbq "SELECT default_ntfy FROM users WHERE id = $owner_id")" "main"
rejects "an unknown default_ntfy" users_default_ntfy_check "UPDATE users SET default_ntfy = 'own' WHERE id = $owner_id"
expect_eq "the default_ntfy default" "$(dn_row)" "main|7"
dml "$(gen_query updateSettings NULL NULL NULL NULL NULL NULL NULL NULL "'off'" "$o5")"
expect_eq "UpdateSettings with only default_ntfy changes only that column" "$(dn_row)" "off|7"
dml "$(gen_query updateSettings NULL NULL NULL NULL NULL NULL NULL NULL NULL "$o5")"
expect_eq "UpdateSettings with default_ntfy NULL leaves it unchanged" "$(dn_row)" "off|7"
rejects "the shipped UpdateSettings with default_ntfy own" users_default_ntfy_check "$(gen_query updateSettings NULL NULL NULL NULL NULL NULL NULL NULL "'own'" "$o5")"
dml "$(gen_query updateSettings NULL NULL NULL NULL NULL NULL NULL NULL "'main'" "$o5")"
expect_eq "UpdateSettings can turn default_ntfy back to main" "$(dn_row)" "main|7"
rejects "reminder offsets with a value outside the allowed set" reminder_settings_offsets_check "$(gen_query upsertViewerReminder "$o5" "'{2}'" 201 "'s5owner@example.test'")"
rejects "reminder offsets {8} (not a whole week)" reminder_settings_offsets_check "$(gen_query upsertViewerReminder "$o5" "'{8}'" 201 "'s5owner@example.test'")"
rejects "reminder offsets {365} (past 52 weeks)" reminder_settings_offsets_check "$(gen_query upsertViewerReminder "$o5" "'{365}'" 201 "'s5owner@example.test'")"
rejects "empty reminder offsets through the upsert" reminder_settings_offsets_check "$(gen_query upsertViewerReminder "$o5" "'{}'" 201 "'s5owner@example.test'")"
dml "$(gen_query upsertViewerReminder "$o5" "'{14}'" 201 "'s5owner@example.test'")"
expect_eq "reminder offsets {14} are accepted" "$(dbq "SELECT offsets FROM reminder_settings WHERE birthday_id = 201 AND user_id = $o5")" "{14}"
dml "$(gen_query upsertViewerReminder "$o5" "'{364}'" 201 "'s5owner@example.test'")"
expect_eq "reminder offsets {364} are accepted" "$(dbq "SELECT offsets FROM reminder_settings WHERE birthday_id = 201 AND user_id = $o5")" "{364}"
dml "$(gen_query upsertViewerReminder "$o5" "'{364,0}'" 201 "'s5owner@example.test'")"
expect_eq "reminder offsets {364,0} are accepted" "$(dbq "SELECT offsets FROM reminder_settings WHERE birthday_id = 201 AND user_id = $o5")" "{364,0}"

# Migration 00002 moves only users still on the old {7,1} default. This script has no goose binary (the app applies
# migrations at startup), so it runs the shipped UPDATE statement text, extracted from the migration file, against rows
# seeded with an explicit default; it does not test goose ordering.
mig_stmt="$(sed -n 's/^\(UPDATE users SET default_offsets .*\)$/\1/p' "$here/migrations/00002_custom_reminder_offsets.sql")"
[ -n "$mig_stmt" ] && [ "$(wc -l <<< "$mig_stmt")" -eq 1 ] || { echo "FAIL: cannot extract the UPDATE statement from migrations/00002_custom_reminder_offsets.sql"; exit 1; }
dml "INSERT INTO users (email, default_offsets) VALUES ('mig-old@example.test', '{7,1}'), ('mig-custom@example.test', '{0}')"
dml "$mig_stmt"
expect_eq "the migration moves an untouched {7,1} default to {14,7,1}" "$(dbq "SELECT default_offsets FROM users WHERE email = 'mig-old@example.test'")" "{14,7,1}"
expect_eq "the migration leaves a custom default alone" "$(dbq "SELECT default_offsets FROM users WHERE email = 'mig-custom@example.test'")" "{0}"

# Migration 00007 backfills Gift ideas on for existing custom kinds only. Same approach as 00002: the shipped UPDATE text
# is extracted from the file and run against a seeded custom kind with the old default (off); built-ins must not change.
bf_stmt="$(sed -n 's/^\(UPDATE kinds SET gift_ideas = true .*\)$/\1/p' "$here/migrations/00007_notes_and_kind_settings.sql")"
[ -n "$bf_stmt" ] && [ "$(wc -l <<< "$bf_stmt")" -eq 1 ] || { echo "FAIL: cannot extract the UPDATE statement from migrations/00007_notes_and_kind_settings.sql"; exit 1; }
dml "INSERT INTO users (email) VALUES ('mig-kind@example.test')"
bf_uid="$(dbq "SELECT id FROM users WHERE email = 'mig-kind@example.test'")"
dml "INSERT INTO kinds (user_id, name, tint, gift_ideas, notes) VALUES ($bf_uid, 'mig-backfill', 0, false, true)"
bf_builtin_before="$(dbq "SELECT string_agg(id || ':' || gift_ideas, ',' ORDER BY id) FROM kinds WHERE id IN (1, 2, 3)")"
dml "$bf_stmt"
expect_eq "the 00007 backfill turns Gift ideas on for an existing custom kind" "$(dbq "SELECT gift_ideas FROM kinds WHERE user_id = $bf_uid AND name = 'mig-backfill'")" "t"
expect_eq "the 00007 backfill leaves built-in kinds 1-3 untouched" "$(dbq "SELECT string_agg(id || ':' || gift_ideas, ',' ORDER BY id) FROM kinds WHERE id IN (1, 2, 3)")" "$bf_builtin_before"

# Identity: the upsert is keyed by the (already lowercase) email, so a repeat returns the same row, and a share matches by that email.
expect_eq "UpsertUser returns the existing row for a repeated email" "$(db -c "$(gen_query upsertUser "'$fe'") " < /dev/null | head -n 1 | cut -d '|' -f 1)" "$f5"
rejects "a mixed-case identity reaching the users table" users_email_check "$(gen_query upsertUser "'S5Friend@Example.test'")"
expect_eq "a share matches the lowercase identity email" "$(get_ids "$f5" 201 "$fe")" "201"

# Notification destinations are owner-scoped: the shipped get / set-stale / delete SQL with another user's id matches
# nothing, with the owner's id it acts, and the list is ordered by id.
dbq "INSERT INTO destinations (user_id, notifs_id, kind, label, hint) VALUES ($o5, 9001, 'webhook', 'first', 'aaa'), ($o5, 5001, 'discord', 'second', 'bbb'), ($x5, 7001, 'webhook', 'foreign', 'ccc')" > /dev/null
d_own="$(dbq "SELECT id FROM destinations WHERE label = 'first'")"
d_foreign="$(dbq "SELECT id FROM destinations WHERE label = 'foreign'")"
dest_state() { dbq "SELECT string_agg(label || ':' || stale::text, ',' ORDER BY id) FROM destinations WHERE user_id IN ($o5, $x5)"; }
expect_eq "ListDestinations: the owner's rows in id order, not another user's" \
  "$(db -c "$(gen_query listDestinations "$o5") " < /dev/null | cut -d '|' -f 4 | paste -sd ',' -)" "first,second"
expect_eq "GetOwnDestination: the owner reads their row" "$(db -c "$(gen_query getOwnDestination "$d_own" "$o5") " < /dev/null | head -n 1 | cut -d '|' -f 1)" "$d_own"
expect_eq "GetOwnDestination: another user's id gets nothing" "$(db -c "$(gen_query getOwnDestination "$d_own" "$x5") " < /dev/null | head -n 1)" ""
dml "$(gen_query setOwnDestinationStale true "$d_own" "$x5" 9001)"
expect_eq "SetOwnDestinationStale: another user changes nothing" "$(dest_state)" "first:false,second:false,foreign:false"
dml "$(gen_query setOwnDestinationStale true "$d_own" "$o5" 9999)"
expect_eq "SetOwnDestinationStale: a wrong notifs_id changes nothing" "$(dest_state)" "first:false,second:false,foreign:false"
dml "$(gen_query setOwnDestinationStale true "$d_own" "$o5" 9001)"
expect_eq "SetOwnDestinationStale: the owner marks their row" "$(dest_state)" "first:true,second:false,foreign:false"
dml "$(gen_query deleteOwnDestination "$d_own" "$x5" 9001)"
expect_eq "DeleteOwnDestination: another user deletes nothing" "$(dest_state)" "first:true,second:false,foreign:false"
dml "$(gen_query deleteOwnDestination "$d_own" "$o5" 9999)"
expect_eq "DeleteOwnDestination: a wrong notifs_id deletes nothing" "$(dest_state)" "first:true,second:false,foreign:false"
dml "$(gen_query deleteOwnDestination "$d_own" "$o5" 9001)"
expect_eq "DeleteOwnDestination: the owner deletes their row" "$(dest_state)" "second:false,foreign:false"
# UpdateOwnWebPushDestination replaces a device in place: only the caller's own webpush row matches.
wp_fp3="$(printf 'c%.0s' {1..32})"
wp_fp4="$(printf 'd%.0s' {1..32})"
dbq "INSERT INTO destinations (user_id, notifs_id, kind, label, hint, fingerprint, stale, device_type, standalone) VALUES ($o5, 6001, 'webpush', 'phone', 'cccc', '$wp_fp3', true, 'Safari on iPhone', true)" > /dev/null
d_wp="$(dbq "SELECT id FROM destinations WHERE label = 'phone'")"
d_second="$(dbq "SELECT id FROM destinations WHERE label = 'second'")"
# Parameters: notifs_id, fingerprint, hint, standalone (NULL keeps the stored value), destination id, user id.
expect_eq "UpdateOwnWebPushDestination: another user's id matches nothing" "$(db -c "$(gen_query updateOwnWebPushDestination 6002 "'$wp_fp4'" "'dddd'" NULL "$d_wp" "$x5")" < /dev/null | head -n 1)" "UPDATE 0"
expect_eq "UpdateOwnWebPushDestination: a discord row matches nothing" "$(db -c "$(gen_query updateOwnWebPushDestination 6002 "'$wp_fp4'" "'dddd'" NULL "$d_second" "$o5")" < /dev/null | head -n 1)" "UPDATE 0"
expect_eq "UpdateOwnWebPushDestination: the owner's webpush row is replaced in place and un-staled; label, device_type and a NULL standalone are kept" \
  "$(db -c "$(gen_query updateOwnWebPushDestination 6002 "'$wp_fp4'" "'dddd'" NULL "$d_wp" "$o5")" < /dev/null | head -n 1 | cut -d '|' -f 1-9)" "$d_wp|6002|webpush|phone|dddd|f|$wp_fp4|Safari on iPhone|t"
expect_eq "UpdateOwnWebPushDestination: a non-NULL standalone replaces the stored value" \
  "$(db -c "$(gen_query updateOwnWebPushDestination 6002 "'$wp_fp4'" "'dddd'" false "$d_wp" "$o5")" < /dev/null | head -n 1 | cut -d '|' -f 4,8,9)" "phone|Safari on iPhone|f"
# RenameOwnWebPushDestination: the owner's webpush row only; label changes, device_type and the dates do not.
expect_eq "RenameOwnWebPushDestination: another user's id matches nothing" "$(db -c "$(gen_query renameOwnWebPushDestination "'Mine'" "$d_wp" "$x5")" < /dev/null | head -n 1)" "UPDATE 0"
expect_eq "RenameOwnWebPushDestination: a discord row matches nothing" "$(db -c "$(gen_query renameOwnWebPushDestination "'Mine'" "$d_second" "$o5")" < /dev/null | head -n 1)" "UPDATE 0"
expect_eq "RenameOwnWebPushDestination: the owner renames; type and standalone stay" \
  "$(db -c "$(gen_query renameOwnWebPushDestination "'Kitchen'" "$d_wp" "$o5")" < /dev/null | head -n 1 | cut -d '|' -f 4,8,9)" "Kitchen|Safari on iPhone|f"
expect_eq "the discord row kept its name through the rename attempts" "$(dbq "SELECT label FROM destinations WHERE id = $d_second")" "second"
# MarkWebPushSent: only the listed notifs ids, only this user, only webpush rows; the row count is returned.
dbq "INSERT INTO destinations (user_id, notifs_id, kind, label, hint, fingerprint) VALUES ($o5, 6010, 'webpush', 'other phone', 'eeee', '$(printf 'e%.0s' {1..32})'), ($x5, 6011, 'webpush', 'foreign phone', 'ffff', '$(printf 'f%.0s' {1..32})')" > /dev/null
sent_state() { dbq "SELECT string_agg(label || ':' || (last_sent_at IS NOT NULL)::text, ',' ORDER BY id) FROM destinations WHERE kind = 'webpush' AND user_id IN ($o5, $x5)"; }
expect_eq "MarkWebPushSent: nothing is marked before a send" "$(sent_state)" "Kitchen:false,other phone:false,foreign phone:false"
expect_eq "MarkWebPushSent: marks the listed push row, ignores a discord id and another user's id, and returns the count" \
  "$(db -c "$(gen_query markWebPushSent "$o5" "'{6002,5001,6011}'")" < /dev/null | head -n 1)" "UPDATE 1"
expect_eq "MarkWebPushSent: only the listed owner row is marked" "$(sent_state)" "Kitchen:true,other phone:false,foreign phone:false"
expect_eq "MarkWebPushSent: an empty list marks nothing" "$(db -c "$(gen_query markWebPushSent "$o5" "'{}'")" < /dev/null | head -n 1)" "UPDATE 0"
dbq "DELETE FROM destinations WHERE notifs_id IN (6010, 6011)" > /dev/null
expect_eq "GetOwnWebPushByFingerprint: finds the replaced row by its new fingerprint" "$(db -c "$(gen_query getOwnWebPushByFingerprint "$o5" "'$wp_fp4'")" < /dev/null | head -n 1 | cut -d '|' -f 1)" "$d_wp"
expect_eq "GetOwnWebPushByFingerprint: another user finds nothing" "$(db -c "$(gen_query getOwnWebPushByFingerprint "$x5" "'$wp_fp4'")" < /dev/null | head -n 1)" ""
dbq "DELETE FROM destinations WHERE id = $d_wp" > /dev/null
expect_eq "a foreign id is untouched by the owner's delete" "$(dbq "SELECT count(*) FROM destinations WHERE id = $d_foreign")" "1"
dbq "DELETE FROM destinations WHERE user_id IN ($o5, $x5)" > /dev/null

# Notification settings: the per-user advisory lock that serializes the first ntfy provision. The exact shipped SQL
# (extracted from the generated code, never retyped) runs in two overlapping sessions on one user id: the second must
# block until the first commits. Only locks on this user id count, so another advisory lock cannot upset the counts.
lock_sql="$(gen_query lockUserNtfy "$o5")"
now_ms="SELECT (extract(epoch from clock_timestamp()) * 1000)::bigint;"
advisory() { pgsql -At -c "SELECT count(*) FILTER (WHERE granted) || ',' || count(*) FILTER (WHERE NOT granted) FROM pg_locks WHERE locktype = 'advisory' AND classid::bigint = 0 AND objid::bigint = $o5" < /dev/null; }
lockA="$T_TMP/ntfy-lock-a.txt"
lockB="$T_TMP/ntfy-lock-b.txt"
printf 'BEGIN;\n%s;\nSELECT pg_sleep(8);\n%s\nCOMMIT;\n' "$lock_sql" "$now_ms" | db > "$lockA" &
pidA=$!
holder=""
for _ in $(seq 1 50); do
  holder="$(advisory)"
  [ "$holder" = "1,0" ] && break
  sleep 0.2
done
expect_eq "the first session holds the per-user advisory lock" "$holder" "1,0"
printf 'BEGIN;\n%s;\n%s\nCOMMIT;\n' "$lock_sql" "$now_ms" | db > "$lockB" &
pidB=$!
waiter=""
for _ in $(seq 1 50); do
  waiter="$(advisory)"
  [ "$waiter" = "1,1" ] && break
  sleep 0.2
done
expect_eq "the second session waits on the lock while the first holds it" "$waiter" "1,1"
wait "$pidA" "$pidB"
a_commit="$(grep -E '^[0-9]{10,}$' "$lockA" | tail -n 1)"
b_got="$(grep -E '^[0-9]{10,}$' "$lockB" | tail -n 1)"
if [[ "$a_commit" =~ ^[0-9]+$ && "$b_got" =~ ^[0-9]+$ && "$b_got" -ge "$a_commit" ]]; then
  _pass
else
  _fail "the second session got the advisory lock only after the first finished" "first=$a_commit second=$b_got $(cat "$lockA" "$lockB")"
fi
expect_eq "no advisory lock is left held" "$(advisory)" "0,0"

# ---- send copies schema (migration 00009): CHECKs, cascades and FK rules against the real Postgres ----
dml "INSERT INTO users (email) VALUES ('sc_a@t.test'), ('sc_b@t.test')"
sc_a="$(dbq "SELECT id FROM users WHERE email = 'sc_a@t.test'")"
sc_b="$(dbq "SELECT id FROM users WHERE email = 'sc_b@t.test'")"
[[ "$sc_a" =~ ^[0-9]+$ && "$sc_b" =~ ^[0-9]+$ ]] || { echo "FAIL: send schema fixture ids ($sc_a/$sc_b)"; exit 1; }
sc_item() { echo "INSERT INTO send_batch_items (batch_id, name, month, day, year, yearly, kind_name) VALUES ($1, 'I', $2, $3, $4, $5, 'Birthday')"; }
rejects "a send batch to oneself" send_batches_not_self "INSERT INTO send_batches (sender_id, recipient_id, link) VALUES ($sc_a, $sc_a, false)"
sc_batch="$(dbq "INSERT INTO send_batches (sender_id, recipient_id, link) VALUES ($sc_a, $sc_b, false) RETURNING id" | head -n 1)"
[[ "$sc_batch" =~ ^[0-9]+$ ]] || { echo "FAIL: send batch fixture id ($sc_batch)"; exit 1; }
rejects "an item on Feb 30" send_batch_items_day_valid "$(sc_item "$sc_batch" 2 30 NULL true)"
rejects "an item on Feb 29 of a non-leap year" send_batch_items_feb29_year_leap "$(sc_item "$sc_batch" 2 29 2023 true)"
rejects "a one-off item without a year" send_batch_items_one_off_needs_year "$(sc_item "$sc_batch" 6 2 NULL false)"
dml "INSERT INTO link_groups (id) VALUES (9101)"
rejects "a link cut on oneself" link_cuts_not_self "INSERT INTO link_cuts (group_id, cutter_id, target_id) VALUES (9101, $sc_a, $sc_a)"
dml "INSERT INTO link_cuts (group_id, cutter_id, target_id) VALUES (9101, $sc_a, $sc_b)"
rejects_by "a duplicate link cut key" link_cuts_pkey "INSERT INTO link_cuts (group_id, cutter_id, target_id) VALUES (9101, $sc_a, $sc_b)"
# An old-binary birthdays insert (no link_group_id) still works and reads NULL.
sc_src="$(dbq "INSERT INTO birthdays (owner_id, name, month, day) VALUES ($sc_a, 'SC', 3, 4) RETURNING id" | head -n 1)"
expect_eq "a birthdays insert without link_group_id succeeds with NULL" "$(dbq "SELECT coalesce(link_group_id::text, 'null') FROM birthdays WHERE id = $sc_src")" null
dml "UPDATE birthdays SET link_group_id = 9101 WHERE id = $sc_src"
dml "$(sc_item "$sc_batch" 3 4 NULL true)"
rejects_by "deleting a link group a birthday still references" "birthdays_link_group_id_fkey" "DELETE FROM link_groups WHERE id = 9101"
dml "UPDATE send_batch_items SET source_birthday_id = $sc_src, link_group_id = 9101 WHERE batch_id = $sc_batch"
dml "DELETE FROM birthdays WHERE id = $sc_src"
expect_eq "deleting a source birthday keeps the item and nulls its source" "$(dbq "SELECT count(*) || ',' || count(source_birthday_id) FROM send_batch_items WHERE batch_id = $sc_batch")" "1,0"
rejects_by "deleting a link group an item still references" "send_batch_items_link_group_id_fkey" "DELETE FROM link_groups WHERE id = 9101"
dml "DELETE FROM send_batches WHERE id = $sc_batch"
expect_eq "deleting a batch cascades its items" "$(dbq "SELECT count(*) FROM send_batch_items WHERE batch_id = $sc_batch")" 0
dml "DELETE FROM link_groups WHERE id = 9101"
expect_eq "deleting a link group cascades its link_cuts rows" "$(dbq "SELECT count(*) FROM link_cuts WHERE group_id = 9101")" 0
# A user delete cascades batches (as sender and as recipient) and cuts.
dml "INSERT INTO link_groups (id) VALUES (9102)"
dml "INSERT INTO send_batches (sender_id, recipient_id, link) VALUES ($sc_a, $sc_b, false), ($sc_b, $sc_a, false)"
dml "INSERT INTO link_cuts (group_id, cutter_id, target_id) VALUES (9102, $sc_a, $sc_b), (9102, $sc_b, $sc_a)"
dml "DELETE FROM users WHERE id = $sc_a"
expect_eq "deleting a user cascades their batches (sender and recipient side) and cuts" \
  "$(dbq "SELECT (SELECT count(*) FROM send_batches WHERE sender_id IN ($sc_a, $sc_b) OR recipient_id IN ($sc_a, $sc_b)) || ',' || (SELECT count(*) FROM link_cuts WHERE group_id = 9102)")" "0,0"
dml "DELETE FROM link_groups WHERE id = 9102"
dml "DELETE FROM users WHERE id = $sc_b"

# ---- send copies queries: the shipped SQL against the real Postgres, then the two-session lock cases ----
# The Go lock order itself is pinned by the Step 2/3 lock-log tests. The other four reordered paths (the delete, kind PUT
# and date-route PUT recipient branches, and bulk set-kind) are proven by those fake lock-order assertions only, not by a
# two-session case here; their behaviour does not change.
# Observation: pg_locks cannot show a held row lock, so every two-session case sets a distinct application_name per session
# and polls pg_stat_activity keyed by it (A is ready on wait_event PgSleep, B waits on wait_event_type Lock). That B holds
# no date lock is proven by a third session's FOR UPDATE NOWAIT probe on the date row (it conflicts with every row-lock
# mode, so it fails if B holds the date in any mode). Every session sets a lock_timeout so a missed wait fails fast.
sdq() { printf '%s;\n' "$(gen_query "$@")"; }
dml "INSERT INTO users (email) VALUES ('sdr1@t.test'), ('sdr2@t.test'), ('sdr3@t.test')"
sd1="$(dbq "SELECT id FROM users WHERE email = 'sdr1@t.test'")"
sd2="$(dbq "SELECT id FROM users WHERE email = 'sdr2@t.test'")"
sd3="$(dbq "SELECT id FROM users WHERE email = 'sdr3@t.test'")"
[[ "$sd1" =~ ^[0-9]+$ && "$sd2" =~ ^[0-9]+$ && "$sd3" =~ ^[0-9]+$ && "$sd1" -lt "$sd2" ]] || { echo "FAIL: send query fixture ids ($sd1/$sd2/$sd3)"; exit 1; }
sd_kind="$(dbq "$(gen_query insertKind "$sd1" "'sdkind'" 0 NULL NULL)" | head -n 1 | cut -d '|' -f 1)"
sd_d1="$(dbq "INSERT INTO birthdays (owner_id, name, month, day, yearly, kind_id) VALUES ($sd1, 'D1', 3, 4, true, 1) RETURNING id" | head -n 1)"
sd_d2="$(dbq "INSERT INTO birthdays (owner_id, name, month, day, year, yearly, kind_id) VALUES ($sd1, 'D2', 6, 7, 1990, false, $sd_kind) RETURNING id" | head -n 1)"
sd_d3="$(dbq "INSERT INTO birthdays (owner_id, name, month, day, yearly, kind_id) VALUES ($sd2, 'D3', 1, 2, true, 1) RETURNING id" | head -n 1)"
sd_g="$(dbq "$(gen_query insertLinkGroup)" | head -n 1)"
[[ "$sd_kind" =~ ^[0-9]+$ && "$sd_d1" =~ ^[0-9]+$ && "$sd_d2" =~ ^[0-9]+$ && "$sd_d3" =~ ^[0-9]+$ && "$sd_g" =~ ^[0-9]+$ ]] || { echo "FAIL: send query fixture rows ($sd_kind/$sd_d1/$sd_d2/$sd_d3/$sd_g)"; exit 1; }

expect_eq "GetUserIDByEmail: a known email returns its id" "$(dbq "$(gen_query getUserIDByEmail "'sdr2@t.test'")" | head -n 1)" "$sd2"
expect_eq "GetUserIDByEmail: an unknown email returns no row and creates none" \
  "$(dbq "$(gen_query getUserIDByEmail "'sdr-nobody@t.test'")" | head -n 1)|$(dbq "SELECT count(*) FROM users WHERE email = 'sdr-nobody@t.test'")" "|0"

# SetBirthdayLinkGroup: owner-scoped, only an ungrouped row, and joining a group is not an edit (updated_at unchanged).
sd_upd="$(dbq "SELECT updated_at FROM birthdays WHERE id = $sd_d1")"
expect_eq "SetBirthdayLinkGroup: another owner's id changes nothing" "$(dbq "$(gen_query setBirthdayLinkGroup "$sd_g" "$sd_d1" "$sd2")")" "UPDATE 0"
expect_eq "SetBirthdayLinkGroup: the owner's ungrouped date joins the group" "$(dbq "$(gen_query setBirthdayLinkGroup "$sd_g" "$sd_d1" "$sd1")")" "UPDATE 1"
expect_eq "SetBirthdayLinkGroup: an already grouped date is left alone" "$(dbq "$(gen_query setBirthdayLinkGroup "$sd_g" "$sd_d1" "$sd1")")" "UPDATE 0"
expect_eq "SetBirthdayLinkGroup leaves updated_at unchanged" "$(dbq "SELECT updated_at FROM birthdays WHERE id = $sd_d1")" "$sd_upd"
expect_eq "SetBirthdayLinkGroup set the group" "$(dbq "SELECT link_group_id FROM birthdays WHERE id = $sd_d1")" "$sd_g"
dml "UPDATE birthdays SET link_group_id = $sd_g WHERE id = $sd_d3"

# ListUserLinkGroups: the groups among the candidates that the user owns a date in.
expect_eq "ListUserLinkGroups: the recipient in the group gets it back once" \
  "$(db -c "$(gen_query listUserLinkGroups "$sd2" "ARRAY[$sd_g, $((sd_g + 1))]")" < /dev/null | paste -sd ',' -)" "$sd_g"
expect_eq "ListUserLinkGroups: a user in no group gets nothing" \
  "$(db -c "$(gen_query listUserLinkGroups "$sd3" "ARRAY[$sd_g]")" < /dev/null | paste -sd ',' -)" ""

# InsertSendBatchItems: snapshots the owner's kind name; link_group_id only when link is true; another owner's id is ignored.
sd_ids="ARRAY[$sd_d1, $sd_d2, $sd_d3]"
sd_x1="$(dbq "$(gen_query insertSendBatch "$sd1" "$sd2" true)" | head -n 1)"
expect_eq "InsertSendBatchItems (link true): the owner's two dates, not the foreign one" "$(dbq "$(gen_query insertSendBatchItems "$sd_x1" true "$sd1" "$sd_ids")")" "INSERT 0 2"
sd_items() { dbq "SELECT string_agg(name || ':' || kind_name || ':' || coalesce(link_group_id::text, '-') || ':' || coalesce(source_birthday_id::text, '-'), ',' ORDER BY name) FROM send_batch_items WHERE batch_id = $1"; }
expect_eq "InsertSendBatchItems (link true) snapshots kind names and the group" "$(sd_items "$sd_x1")" "D1:Birthday:$sd_g:$sd_d1,D2:sdkind:-:$sd_d2"
sd_x2="$(dbq "$(gen_query insertSendBatch "$sd1" "$sd2" false)" | head -n 1)"
dml "$(gen_query insertSendBatchItems "$sd_x2" false "$sd1" "$sd_ids")"
expect_eq "InsertSendBatchItems (link false) keeps no group" "$(sd_items "$sd_x2")" "D1:Birthday:-:$sd_d1,D2:sdkind:-:$sd_d2"

# ListSentBatches / CountPendingSent: newest first with ties by id DESC, item counts, and the pair/total split.
sd_y="$(dbq "$(gen_query insertSendBatch "$sd1" "$sd3" false)" | head -n 1)"
sd_t1="$(dbq "INSERT INTO send_batches (sender_id, recipient_id, link, created_at) VALUES ($sd1, $sd2, false, '2000-01-01 00:00:00+00') RETURNING id" | head -n 1)"
sd_t2="$(dbq "INSERT INTO send_batches (sender_id, recipient_id, link, created_at) VALUES ($sd1, $sd2, false, '2000-01-01 00:00:00+00') RETURNING id" | head -n 1)"
expect_eq "ListSentBatches: newest first, ties by id descending" \
  "$(db -c "$(gen_query listSentBatches "$sd1")" < /dev/null | cut -d '|' -f 1 | paste -sd ',' -)" "$sd_y,$sd_x2,$sd_x1,$sd_t2,$sd_t1"
expect_eq "ListSentBatches: each row's recipient email and item count" \
  "$(db -c "$(gen_query listSentBatches "$sd1")" < /dev/null | cut -d '|' -f 2,5 | paste -sd ',' -)" \
  "sdr3@t.test|0,sdr2@t.test|2,sdr2@t.test|2,sdr2@t.test|0,sdr2@t.test|0"
expect_eq "ListSentBatches: another sender sees none of them" "$(db -c "$(gen_query listSentBatches "$sd3")" < /dev/null | paste -sd ',' -)" ""
expect_eq "CountPendingSent: pair and total for one recipient" "$(dbq "$(gen_query countPendingSent "$sd2" "$sd1")")" "4|5"
expect_eq "CountPendingSent: another recipient's pair" "$(dbq "$(gen_query countPendingSent "$sd3" "$sd1")")" "1|5"
expect_eq "CountPendingSent: a sender with nothing pending" "$(dbq "$(gen_query countPendingSent "$sd1" "$sd2")")" "0|0"

# DeleteSentBatch: only its own sender; the items cascade.
expect_eq "DeleteSentBatch: another sender deletes nothing" "$(dbq "$(gen_query deleteSentBatch "$sd_x1" "$sd2")")" "DELETE 0"
expect_eq "DeleteSentBatch: the batch and its items survive that" "$(dbq "SELECT count(*) FROM send_batch_items WHERE batch_id = $sd_x1")" 2
expect_eq "DeleteSentBatch: the sender deletes their batch" "$(dbq "$(gen_query deleteSentBatch "$sd_x1" "$sd1")")" "DELETE 1"
expect_eq "DeleteSentBatch: its items cascade" "$(dbq "SELECT count(*) FROM send_batch_items WHERE batch_id = $sd_x1")" 0

# -- two-session helpers --
# sd_wait <application_name> <pg_stat_activity column> <value>: polls up to 6 s and echoes the last value seen.
sd_wait() {
  local i got=""
  for i in $(seq 1 60); do
    got="$(dbq "SELECT coalesce(max($2), '') FROM pg_stat_activity WHERE application_name = '$1' AND state <> 'idle'")"
    [ "$got" = "$3" ] && break
    sleep 0.1
  done
  echo "$got"
}
sd_open() { printf "SET application_name = '%s';\nSET lock_timeout = '30s';\nBEGIN;\n" "$1"; }
sd_close() { printf 'COMMIT;\n'; }
sd_sleep() { printf 'SELECT pg_sleep(8);\n'; }

# DeleteExpiredSendBatches (the expire-pending sweep): table-wide, so first drop this block's leftover batches (the 2000-01-01
# sd_t* rows would match), then use a fixed past cutoff, earlier than any real run date, so other blocks' now() batches survive.
dml "DELETE FROM send_batches WHERE sender_id IN ($sd1, $sd2, $sd3)"
ex_cut='2001-06-01 00:00:00+00'
ex_others="$(dbq "SELECT coalesce(string_agg(id::text, ',' ORDER BY id), '') FROM send_batches")"
ex_mk() { # <interval relative to the cutoff, e.g. "- interval '1 day'">: inserts one sd1 -> sd2 batch and echoes its id
  dbq "INSERT INTO send_batches (sender_id, recipient_id, link, created_at) VALUES ($sd1, $sd2, false, '$ex_cut'::timestamptz $1) RETURNING id" | head -n 1
}
ex_ids() { dbq "SELECT coalesce(string_agg(id::text, ',' ORDER BY id), '') FROM send_batches"; }
ex_join() { # the others' ids, then these (ids ascend); either may be empty
  if [ -n "$ex_others" ] && [ -n "$1" ]; then echo "$ex_others,$1"; else echo "$ex_others$1"; fi
}
ex_b1="$(ex_mk '')"
ex_b2="$(ex_mk "- interval '1 day'")"
ex_b3="$(ex_mk "+ interval '1 hour'")"
dml "$(gen_query insertSendBatchItems "$ex_b1" true "$sd1" "$sd_ids")"
dml "$(gen_query insertSendBatchItems "$ex_b2" false "$sd1" "$sd_ids")"
dml "$(gen_query insertSendBatchItems "$ex_b3" false "$sd1" "$sd_ids")"
ex_linked="$(dbq "SELECT count(*) FROM send_batch_items WHERE batch_id = $ex_b1 AND link_group_id = $sd_g")"
[[ "$ex_linked" -ge 1 ]] || { echo "FAIL: the expire fixture's linked batch has no grouped item ($ex_linked)"; exit 1; }
ex_group_state() { dbq "SELECT (SELECT count(*) FROM link_groups WHERE id = $sd_g) || '|' || (SELECT link_group_id FROM birthdays WHERE id = $sd_d1)"; }
ex_before="$(ex_group_state)"
expect_eq "DeleteExpiredSendBatches: exactly 30 days (the cutoff) and 31 days are removed" "$(dbq "$(gen_query deleteExpiredSendBatches "'$ex_cut'")")" "DELETE 2"
expect_eq "DeleteExpiredSendBatches: only the 29d23h batch survives, with the other blocks' batches" "$(ex_ids)" "$(ex_join "$ex_b3")"
expect_eq "DeleteExpiredSendBatches: removed batches' items are gone, the kept batch's intact" \
  "$(dbq "SELECT (SELECT count(*) FROM send_batch_items WHERE batch_id IN ($ex_b1, $ex_b2)) || ',' || (SELECT count(*) FROM send_batch_items WHERE batch_id = $ex_b3)")" "0,2"
expect_eq "DeleteExpiredSendBatches: an expired linked batch leaves the link group and the date's group alone" "$(ex_group_state)" "$ex_before"
expect_eq "DeleteExpiredSendBatches: a second run with the same cutoff deletes nothing" "$(dbq "$(gen_query deleteExpiredSendBatches "'$ex_cut'")")" "DELETE 0"
dml "DELETE FROM send_batches WHERE id = $ex_b3"

# Two sessions: A holds LockIncomingBatch on an expired batch; the sweep must not wait for it (lock_timeout 2s would error).
ex_l1="$(ex_mk "- interval '1 day'")"
ex_l2="$(ex_mk "- interval '2 days'")"
dml "$(gen_query insertSendBatchItems "$ex_l1" false "$sd1" "$sd_ids")"
{ sd_open sdA; sdq lockIncomingBatch "$ex_l1" "$sd2"; sd_sleep; sd_close; } > "$T_TMP/sd-a.sql"
db < "$T_TMP/sd-a.sql" > "$T_TMP/sd-a.out" &
ex_pa=$!
expect_eq "expire vs accept: session A holds the batch row and sleeps" "$(sd_wait sdA wait_event PgSleep)" PgSleep
{ printf "SET lock_timeout = '2s';\n"; sdq deleteExpiredSendBatches "'$ex_cut'"; } > "$T_TMP/sd-b.sql"
db < "$T_TMP/sd-b.sql" > "$T_TMP/sd-b.out" 2>&1
expect_eq "expire vs accept: the sweep skipped the locked batch without waiting and deleted the other" "$(grep -c -x 'DELETE 1' "$T_TMP/sd-b.out")|$(grep -c 'lock timeout' "$T_TMP/sd-b.out")" "1|0"
expect_eq "expire vs accept: the locked batch is still there, the other is gone" "$(ex_ids)" "$(ex_join "$ex_l1")"
wait "$ex_pa"
expect_eq "expire vs accept: after A's transaction ends, a rerun removes the batch" "$(dbq "$(gen_query deleteExpiredSendBatches "'$ex_cut'")")" "DELETE 1"
expect_eq "expire vs accept: nothing of it is left" "$(ex_ids)|$(dbq "SELECT count(*) FROM send_batch_items WHERE batch_id IN ($ex_l1, $ex_l2)")" "$(ex_join "")|0"

# An accept just before the sweep: the batch is already gone, the sweep deletes 0, and the recipient's copy stays.
ex_c="$(ex_mk "- interval '1 day'")"
dml "INSERT INTO birthdays (owner_id, name, month, day, yearly, kind_id) VALUES ($sd2, 'EXCOPY', 3, 4, true, 1)"
expect_eq "expire after accept: the accept's delete removes the batch" "$(dbq "$(gen_query deleteIncomingBatch "$ex_c" "$sd2")")" "DELETE 1"
expect_eq "expire after accept: the sweep has nothing to delete" "$(dbq "$(gen_query deleteExpiredSendBatches "'$ex_cut'")")" "DELETE 0"
expect_eq "expire after accept: the recipient's copy is untouched" "$(dbq "SELECT count(*) FROM birthdays WHERE owner_id = $sd2 AND name = 'EXCOPY'")" 1
dml "DELETE FROM birthdays WHERE owner_id = $sd2 AND name = 'EXCOPY'"

# SearchRecipientsByEmailPrefix: the viewer is excluded, a share-holder is NOT excluded, byte order, literal prefix characters, index.
# prepare_explain <const name> <PREPARE parameter types> <EXECUTE arguments>: one psql session that forces a generic
# plan over the shipped statement text with its $1..$n intact, then prints the EXPLAIN EXECUTE plan (gen_query's literals
# cannot prove a generic plan).
prepare_explain() {
  local sql
  sql="$(gen_query "$1")"
  printf 'SET enable_seqscan = off;\nSET plan_cache_mode = force_generic_plan;\nPREPARE stmt (%s) AS %s;\nEXPLAIN EXECUTE stmt(%s);\n' "$2" "$sql" "$3" \
    | db
}
bs=$'\\'
expect_eq "the prefix index migration ran" \
  "$(dbq "select count(*) from pg_indexes where schemaname = 'public' and tablename = 'users' and indexname = 'users_email_prefix_idx'")" 1
dml "INSERT INTO birthday_shares (birthday_id, email) VALUES ($sd_d1, 'sdr2@t.test')"
search_rcp() { # <prefix> <upper> <viewer id> <max rows>
  db -c "$(gen_query searchRecipientsByEmailPrefix "'$1'" "'$2'" "$3" "$4")" < /dev/null | paste -sd ',' -
}
dml "INSERT INTO users (email) VALUES ('sq_x@t.test'), ('sq%x@t.test'), ('sq${bs}x@t.test'), ('sqab@t.test'), ('sqac@t.test'), ('sqviewer@t.test')"
sq_viewer="$(dbq "SELECT id FROM users WHERE email = 'sqviewer@t.test'")"
[[ "$sq_viewer" =~ ^[0-9]+$ ]] || { echo "FAIL: search fixture id ($sq_viewer)"; exit 1; }
expect_eq "search sq_ matches only the literal sq_ (not sqab)" "$(search_rcp 'sq_' 'sq`' 0 8)" "sq_x@t.test"
expect_eq "search sq% matches only the literal sq%" "$(search_rcp 'sq%' 'sq&' 0 8)" "sq%x@t.test"
expect_eq "search sq\\ matches only the literal backslash" "$(search_rcp "sq${bs}" 'sq]' 0 8)" "sq${bs}x@t.test"
expect_eq "search sq: byte order, the viewer excluded" \
  "$(search_rcp sq sr "$sq_viewer" 8)" "sq%x@t.test,sq${bs}x@t.test,sq_x@t.test,sqab@t.test,sqac@t.test"
dml "INSERT INTO users (email) SELECT 'scp' || lpad(g::text, 2, '0') || '@t.test' FROM generate_series(1, 12) g"
expect_eq "the 8-row cap holds" "$(search_rcp scp scq 0 8 | tr ',' '\n' | wc -l | tr -d ' ')" 8
expect_eq "the capped rows are the first eight in order" "$(search_rcp scp scq 0 8 | cut -d ',' -f 1,8)" "scp01@t.test,scp08@t.test"
expect_eq "SearchRecipientsByEmailPrefix: the viewer excluded, a share-holder included" "$(search_rcp sdr sds "$sd1" 8)" "sdr2@t.test,sdr3@t.test"
expect_eq "SearchRecipientsByEmailPrefix: no viewer excluded, byte order" "$(search_rcp sdr sds 0 8)" "sdr1@t.test,sdr2@t.test,sdr3@t.test"
expect_eq "SearchRecipientsByEmailPrefix: the row cap holds" "$(search_rcp sdr sds 0 2)" "sdr1@t.test,sdr2@t.test"
rcp_plan="$(prepare_explain searchRecipientsByEmailPrefix 'text, text, bigint, int' "'sdr', 'sds', 0, 8")"
if grep -q users_email_prefix_idx <<< "$rcp_plan"; then _pass; else _fail "the prepared SearchRecipientsByEmailPrefix (generic plan) uses users_email_prefix_idx" "$rcp_plan"; fi
dml "DELETE FROM birthday_shares WHERE birthday_id = $sd_d1"
# LockOwnedBirthdaysForSend: another owner's id in the list is ignored; the owner's rows come back in ascending id order.
# (A no-op UPDATE of the first row moves its tuple, so a scan without ORDER BY would return the rows out of id order.)
dml "UPDATE birthdays SET name = name WHERE id = $sd_d1"
expect_eq "LockOwnedBirthdaysForSend: another owner's id is ignored and the rows are in ascending id order" \
  "$(db -c "$(gen_query lockOwnedBirthdaysForSend "$sd1" "ARRAY[$sd_d3, $sd_d2, $sd_d1]")" < /dev/null | cut -d '|' -f 1 | paste -sd ',' -)" "$sd_d1,$sd_d2"
dml "DELETE FROM send_batches WHERE sender_id IN ($sd1, $sd2, $sd3)"

sd_lockuser() { sdq lockUserNoKey "$1"; }
sd_lock_asc() { # the send's order: both users, ascending id
  if [ "$1" -lt "$2" ]; then sd_lockuser "$1"; sd_lockuser "$2"; else sd_lockuser "$2"; sd_lockuser "$1"; fi
}
sd_send_rest() { # <sender> <recipient> <date id>: the send's date lock, batch insert and snapshot
  sdq lockOwnedBirthdaysForSend "$1" "ARRAY[$3]"
  printf '%s\n\\gset sdb_\n' "$(gen_query insertSendBatch "$1" "$2" false)"
  sdq insertSendBatchItems ":sdb_id" false "$1" "ARRAY[$3]"
}
sd_run() { # <label> <date id to probe, or ->: runs sd-a.sql (session sdA) then sd-b.sql (session sdB) and waits for both
  local lbl="$1" probe="$2" pa pb
  db < "$T_TMP/sd-a.sql" > "$T_TMP/sd-a.out" &
  pa=$!
  expect_eq "$lbl: session A holds its first lock and sleeps" "$(sd_wait sdA wait_event PgSleep)" PgSleep
  db < "$T_TMP/sd-b.sql" > "$T_TMP/sd-b.out" &
  pb=$!
  expect_eq "$lbl: session B is waiting on a lock" "$(sd_wait sdB wait_event_type Lock)" Lock
  if [ "$probe" = - ]; then
    :
  elif [[ "$probe" == held:* ]]; then # positive control: in the old order B holds the date, so the probe must fail
    expect_eq "$lbl: the probe sees B's date lock (FOR UPDATE NOWAIT fails)" \
      "$(dbq "DO \$\$ BEGIN PERFORM id FROM birthdays WHERE id = ${probe#held:} FOR UPDATE NOWAIT; END \$\$" | grep -c 'could not obtain lock')" 1
  else
    expect_eq "$lbl: B holds no lock on the date (FOR UPDATE NOWAIT succeeds)" \
      "$(dbq "DO \$\$ BEGIN PERFORM id FROM birthdays WHERE id = $probe FOR UPDATE NOWAIT; END \$\$")" DO
  fi
  wait "$pa" "$pb"
}
sd_out() { cat "$T_TMP/sd-a.out" "$T_TMP/sd-b.out"; }
sd_dead() { sd_out | grep -c 'deadlock detected'; }
sd_expect_clean() {
  expect_eq "$1: no deadlock detected" "$(sd_dead)" 0
  expect_eq "$1: neither session errored" "$(sd_out | grep -c 'ERROR:')" 0
  expect_eq "$1: both sessions committed" "$(sd_out | grep -c -x COMMIT)" 2
  dml "DELETE FROM send_batches WHERE sender_id IN ($sd1, $sd2, $sd3)"
}
sd_expect_deadlock() {
  local n
  n="$(sd_dead)"
  expect_eq "$1: the old order reports deadlock detected" "$([ "$n" -ge 1 ] && echo yes || echo "no ($n)")" yes
  dml "DELETE FROM send_batches WHERE sender_id IN ($sd1, $sd2, $sd3)"
}

# lk_leave <session> <user> <copy> <lock yes|no> <sleep none|mid|end> <delete|unlink>: the shipped leave sequence of the
# owner delete (deleteOwnedBirthday) or Unlink (clearBirthdayLinkGroup), built from the shipped query text:
# lockUserNoKey, lockOwnedBirthdayGroup (the group comes from the locked row), the delete or clear, the listUserLinkGroups
# last-copy check and deleteUserGroupCuts only when the user has no copy left. mid = sleep after the date lock, end = before COMMIT.
# Valid for grouped dates only (it omits the Go handler's ungrouped skip and Unlink's rows-affected check).
lk_leave() {
  local s="$1" u="$2" c="$3" lock="$4" slp="$5" act="$6"
  sd_open "$s"
  if [ "$lock" = yes ]; then sd_lockuser "$u"; fi
  printf '%s\n\\gset lk_\n' "$(gen_query lockOwnedBirthdayGroup "$c" "$u")"
  if [ "$slp" = mid ]; then sd_sleep; fi
  if [ "$act" = unlink ]; then sdq clearBirthdayLinkGroup "$c" "$u"; else sdq deleteOwnedBirthday "$c" "$u"; fi
  printf 'SELECT count(*) = 0 AS last FROM (\n%s\n) q \\gset lk_\n\\if :lk_last\n' "$(gen_query listUserLinkGroups "$u" "ARRAY[:lk_link_group_id]")"
  sdq deleteUserGroupCuts :lk_link_group_id "$u"
  printf '\\endif\n'
  if [ "$slp" = end ]; then sd_sleep; fi
  sd_close
}
# lk_put <session> <viewer> <target> <viewer's date> <asc|viewer lock order> <none|between|end sleep> <check yes|no>: the shipped
# PUT linked-with cut sequence: both user locks, getOwnedBirthdayLinkGroup, the target's membership re-check (listUserLinkGroups,
# skipped when check is no) and insertLinkCut.
lk_put() {
  local s="$1" v="$2" t="$3" d="$4" order="$5" slp="$6" chk="$7" first second
  if [ "$order" = viewer ]; then first="$v" second="$t"
  elif [ "$v" -lt "$t" ]; then first="$v" second="$t"
  else first="$t" second="$v"; fi
  sd_open "$s"
  sd_lockuser "$first"
  if [ "$slp" = between ]; then sd_sleep; fi
  sd_lockuser "$second"
  printf '%s\n\\gset lk_\n' "$(gen_query getOwnedBirthdayLinkGroup "$d" "$v")"
  if [ "$chk" = yes ]; then
    printf 'SELECT count(*) > 0 AS member FROM (\n%s\n) q \\gset lk_\n\\if :lk_member\n' "$(gen_query listUserLinkGroups "$t" "ARRAY[:lk_link_group_id]")"
  fi
  sdq insertLinkCut :lk_link_group_id "$v" "$t"
  if [ "$chk" = yes ]; then printf '\\endif\n'; fi
  if [ "$slp" = end ]; then sd_sleep; fi
  sd_close
}

# Case 1, sender's own date (inDateLock vs send): A is inDateLock's order (user, sleep, then the date), B is the send.
{ sd_open sdA; sdq lockUser "$sd1"; sd_sleep; sdq lockBirthdayShared "$sd_d1"; sd_close; } > "$T_TMP/sd-a.sql"
{ sd_open sdB; sd_lock_asc "$sd1" "$sd2"; sd_send_rest "$sd1" "$sd2" "$sd_d1"; sd_close; } > "$T_TMP/sd-b.sql"
sd_run "inDateLock vs send" "$sd_d1"
sd_expect_clean "inDateLock vs send"
{ sd_open sdB; sdq lockOwnedBirthdaysForSend "$sd1" "ARRAY[$sd_d1]"; sdq lockUserNoKey "$sd1"; sd_close; } > "$T_TMP/sd-b.sql"
sd_run "inDateLock vs send, old date-then-user order" -
sd_expect_deadlock "inDateLock vs send"

# Case 2, recipient write (the deadlock this plan fixes): A is the recipient's reordered path (user, sleep, then the
# sender's date), B is the send through InsertSendBatch. Once with the sender's id lower, once higher.
sd_recipient_case() { # <sender> <recipient> <sender's date> <label>
  { sd_open sdA; sdq lockUser "$2"; sd_sleep; sdq lockBirthdayShared "$3"; sd_close; } > "$T_TMP/sd-a.sql"
  { sd_open sdB; sd_lock_asc "$1" "$2"; sd_send_rest "$1" "$2" "$3"; sd_close; } > "$T_TMP/sd-b.sql"
  sd_run "$4" "$3"
  sd_expect_clean "$4"
  { sd_open sdB; sdq lockOwnedBirthdaysForSend "$1" "ARRAY[$3]"; sd_lock_asc "$1" "$2"; sd_close; } > "$T_TMP/sd-b.sql"
  sd_run "$4, old date-first order" "held:$3"
  sd_expect_deadlock "$4"
}
sd_recipient_case "$sd1" "$sd2" "$sd_d1" "recipient write, sender id lower"
sd_recipient_case "$sd2" "$sd1" "$sd_d3" "recipient write, sender id higher"

# Case 3, opposite directions: U1->U2 (A) and U2->U1 (B) with U1 created first, so U1 has the lower id.
{ sd_open sdA; sd_lockuser "$sd1"; sd_sleep; sd_lockuser "$sd2"; sd_send_rest "$sd1" "$sd2" "$sd_d1"; sd_close; } > "$T_TMP/sd-a.sql"
{ sd_open sdB; sd_lock_asc "$sd2" "$sd1"; sd_send_rest "$sd2" "$sd1" "$sd_d3"; sd_close; } > "$T_TMP/sd-b.sql"
sd_run "opposite sends" -
sd_expect_clean "opposite sends"
{ sd_open sdB; sd_lockuser "$sd2"; sd_lockuser "$sd1"; sd_send_rest "$sd2" "$sd1" "$sd_d3"; sd_close; } > "$T_TMP/sd-b.sql"
sd_run "opposite sends, sender-first order" -
sd_expect_deadlock "opposite sends"

# Case 4, the cap race. The pair cap is 5 (maxPendingPerPair), so four batches are seeded and each session counts then
# inserts only while under the cap, exactly as the send does (5 mirrors maxPendingPerPair in internal/app/send.go). Locked: B waits at LockUserNoKey and counts after A commits.
sd_cap_script() { # <session name> <lock sender: yes|no> <sleep: yes|no>
  local n="${1#sd}"
  sd_open "$1"
  if [ "$2" = yes ]; then sd_lockuser "$sd1"; fi
  printf '%s\n\\gset\n' "$(gen_query countPendingSent "$sd2" "$sd1")"
  printf 'SELECT (:pair < 5) AS under \\gset\n\\echo %s_COUNT :pair\n\\echo %s_UNDER :under\n\\if :under\n' "$n" "$n"
  sdq insertSendBatch "$sd1" "$sd2" false
  printf '\\endif\n'
  if [ "$3" = yes ]; then sd_sleep; fi
  sd_close
}
sd_seed_cap() { dml "INSERT INTO send_batches (sender_id, recipient_id, link) SELECT $sd1, $sd2, false FROM generate_series(1, 4)"; }
sd_pair_total() { dbq "SELECT count(*) FROM send_batches WHERE sender_id = $sd1 AND recipient_id = $sd2"; }
sd_seed_cap
sd_cap_script sdA yes yes > "$T_TMP/sd-a.sql"
sd_cap_script sdB yes no > "$T_TMP/sd-b.sql"
sd_run "cap race" -
expect_eq "cap race: A counted cap minus one" "$(grep -c -x 'A_COUNT 4' "$T_TMP/sd-a.out")" 1
expect_eq "cap race: B counted the cap after A committed" "$(grep -c -x 'B_COUNT 5' "$T_TMP/sd-b.out")" 1
expect_eq "cap race: B did not insert" "$(grep -c -x 'B_UNDER f' "$T_TMP/sd-b.out")" 1
expect_eq "cap race: exactly the cap's worth of batches exist" "$(sd_pair_total)" 5
dml "DELETE FROM send_batches WHERE sender_id IN ($sd1, $sd2, $sd3)"
# Negative control: B skips its LockUserNoKey, so it counts cap minus one while A's insert is uncommitted and the cap is exceeded.
sd_seed_cap
sd_cap_script sdA yes yes > "$T_TMP/sd-a.sql"
sd_cap_script sdB no no > "$T_TMP/sd-b.sql"
db < "$T_TMP/sd-a.sql" > "$T_TMP/sd-a.out" &
sd_pa=$!
expect_eq "cap race control: session A holds the lock and sleeps" "$(sd_wait sdA wait_event PgSleep)" PgSleep
db < "$T_TMP/sd-b.sql" > "$T_TMP/sd-b.out"
expect_eq "cap race control: A is still asleep while B's count and insert complete" "$(sd_wait sdA wait_event PgSleep)" PgSleep
wait "$sd_pa"
expect_eq "cap race control: B counted cap minus one" "$(grep -c -x 'B_COUNT 4' "$T_TMP/sd-b.out")" 1
expect_eq "cap race control: B inserted" "$(grep -c -x 'B_UNDER t' "$T_TMP/sd-b.out")" 1
expect_eq "cap race control: without the lock the cap is exceeded" "$(sd_pair_total)" 6

# Clean up every seeded row so later blocks' counts hold.
dml "DELETE FROM send_batches WHERE sender_id IN ($sd1, $sd2, $sd3)"
dml "DELETE FROM birthdays WHERE id IN ($sd_d1, $sd_d2, $sd_d3)"
dml "DELETE FROM link_groups WHERE id = $sd_g"
dml "DELETE FROM kinds WHERE id = $sd_kind"
dml "DELETE FROM users WHERE id IN ($sd1, $sd2, $sd3)"
expect_eq "the send queries block left no rows behind" \
  "$(dbq "SELECT (SELECT count(*) FROM link_groups WHERE id = $sd_g) || ',' || (SELECT count(*) FROM users WHERE email LIKE 'sdr%') || ',' || (SELECT count(*) FROM kinds WHERE id = $sd_kind) || ',' || (SELECT count(*) FROM birthdays WHERE id IN ($sd_d1, $sd_d2, $sd_d3))")" "0,0,0,0"

# ---- send copies recipient queries ----
# The recipient side's shipped SQL: acr1 sends to acr2 (link batch), acr3 sends to acr2 (older, no link) and acr1 sends to acr3.
dml "INSERT INTO users (email) VALUES ('acr1@t.test'), ('acr2@t.test'), ('acr3@t.test')"
ac1="$(dbq "SELECT id FROM users WHERE email = 'acr1@t.test'")"
ac2="$(dbq "SELECT id FROM users WHERE email = 'acr2@t.test'")"
ac3="$(dbq "SELECT id FROM users WHERE email = 'acr3@t.test'")"
[[ "$ac1" =~ ^[0-9]+$ && "$ac2" =~ ^[0-9]+$ && "$ac3" =~ ^[0-9]+$ ]] || { echo "FAIL: recipient query user ids ($ac1/$ac2/$ac3)"; exit 1; }
dml "UPDATE users SET ntfy_user_id = 'nu-acr2' WHERE id = $ac2"
ac_g="$(dbq "$(gen_query insertLinkGroup)" | head -n 1)"
ac_kind2="$(dbq "INSERT INTO kinds (user_id, name) VALUES ($ac2, 'AcKind') RETURNING id" | head -n 1)"
ac_kind3="$(dbq "INSERT INTO kinds (user_id, name) VALUES ($ac3, 'AcOther') RETURNING id" | head -n 1)"
ac_d1="$(dbq "INSERT INTO birthdays (owner_id, name, month, day, yearly, kind_id) VALUES ($ac1, 'ACD1', 3, 4, true, 1) RETURNING id" | head -n 1)"
ab1="$(dbq "INSERT INTO send_batches (sender_id, recipient_id, link, created_at) VALUES ($ac1, $ac2, true, '2000-01-02 00:00:00+00') RETURNING id" | head -n 1)"
ab2="$(dbq "INSERT INTO send_batches (sender_id, recipient_id, link, created_at) VALUES ($ac3, $ac2, false, '2000-01-03 00:00:00+00') RETURNING id" | head -n 1)"
ab3="$(dbq "INSERT INTO send_batches (sender_id, recipient_id, link, created_at) VALUES ($ac1, $ac3, false, '2000-01-04 00:00:00+00') RETURNING id" | head -n 1)"
[[ "$ac_g" =~ ^[0-9]+$ && "$ac_kind2" =~ ^[0-9]+$ && "$ac_kind3" =~ ^[0-9]+$ && "$ac_d1" =~ ^[0-9]+$ && "$ab1" =~ ^[0-9]+$ && "$ab2" =~ ^[0-9]+$ && "$ab3" =~ ^[0-9]+$ ]] || { echo "FAIL: recipient query fixture rows ($ac_g/$ac_kind2/$ac_kind3/$ac_d1/$ab1/$ab2/$ab3)"; exit 1; }
ac_item() { # <batch> <name> <kind name> <month> <day> <year or NULL> <yearly> <group or NULL>: prints the new item id
  dbq "INSERT INTO send_batch_items (batch_id, name, month, day, year, yearly, kind_name, link_group_id) VALUES ($1, '$2', $4, $5, $6, $7, '$3', $8) RETURNING id" | head -n 1
}
ai1="$(ac_item "$ab1" Anniv anniversary 5 6 NULL true "$ac_g")"
ai2="$(ac_item "$ab1" Cust ACKIND 7 8 NULL true NULL)"
ai3="$(ac_item "$ab1" Unk nope 9 10 1999 false NULL)"
ai4="$(ac_item "$ab1" Oth 'Other kinds' 11 12 NULL true NULL)"
ai5="$(ac_item "$ab1" Foreign acother 1 2 NULL true NULL)"
aj1="$(ac_item "$ab2" J1 Birthday 2 3 NULL true NULL)"
ak1="$(ac_item "$ab3" K1 Birthday 4 5 NULL true NULL)"
[[ "$ai1" =~ ^[0-9]+$ && "$ai2" =~ ^[0-9]+$ && "$ai3" =~ ^[0-9]+$ && "$ai4" =~ ^[0-9]+$ && "$ai5" =~ ^[0-9]+$ && "$aj1" =~ ^[0-9]+$ && "$ak1" =~ ^[0-9]+$ ]] || { echo "FAIL: recipient query item ids ($ai1/$ai2/$ai3/$ai4/$ai5/$aj1/$ak1)"; exit 1; }

# A no-op UPDATE moves the first rows' tuples, so a scan without ORDER BY would no longer return ascending ids.
dml "UPDATE send_batch_items SET name = name WHERE id IN ($ai1, $ai2)"
expect_eq "ListIncomingBatches: only the recipient's batches, newest first, with the sender email" \
  "$(db -c "$(gen_query listIncomingBatches "$ac2")" < /dev/null | cut -d '|' -f 1,2 | paste -sd ',' -)" "$ab2|acr3@t.test,$ab1|acr1@t.test"
expect_eq "ListIncomingBatches: the sender sees no incoming batch" "$(db -c "$(gen_query listIncomingBatches "$ac1")" < /dev/null | paste -sd ',' -)" ""
expect_eq "ListIncomingItems: the recipient's items grouped by batch, ascending id" \
  "$(db -c "$(gen_query listIncomingItems "$ac2")" < /dev/null | cut -d '|' -f 2,3 | paste -sd ',' -)" \
  "$ab1|Anniv,$ab1|Cust,$ab1|Unk,$ab1|Oth,$ab1|Foreign,$ab2|J1"
expect_eq "LockIncomingBatch: the recipient gets id, sender and link" \
  "$(db -c "$(gen_query lockIncomingBatch "$ab1" "$ac2")" < /dev/null)" "$ab1|$ac1|t"
expect_eq "LockIncomingBatch: another recipient gets no row" "$(db -c "$(gen_query lockIncomingBatch "$ab1" "$ac3")" < /dev/null)" ""
expect_eq "LockIncomingBatch: a missing id gets no row" "$(db -c "$(gen_query lockIncomingBatch 0 "$ac2")" < /dev/null)" ""
expect_eq "ListBatchItems: the batch's item ids in ascending order" \
  "$(db -c "$(gen_query listBatchItems "$ab1")" < /dev/null | cut -d '|' -f 1 | paste -sd ',' -)" "$ai1,$ai2,$ai3,$ai4,$ai5"
expect_eq "ListBatchItems: the snapshot group of the first item" \
  "$(db -c "$(gen_query listBatchItems "$ab1")" < /dev/null | head -n 1 | cut -d '|' -f 2)" "$ac_g"

ac_copy_rows() { dbq "SELECT string_agg(name || ':' || kind_id || ':' || coalesce(link_group_id::text, '-') || ':' || coalesce(year::text, '-') || ':' || yearly, ',' ORDER BY name) FROM birthdays WHERE owner_id = $ac2"; }
ac_copy_ids() { dbq "SELECT string_agg(id::text, ',' ORDER BY id) FROM birthdays WHERE owner_id = $ac2"; }
# InsertBirthdayCopies: an empty joinable keeps no group.
expect_eq "InsertBirthdayCopies: one id returned for one selected item" \
  "$(dbq "$(gen_query insertBirthdayCopies "$ac2" "ARRAY[]::bigint[]" "$ab1" "ARRAY[$ai1]")" | grep -c '^[0-9]')" 1
expect_eq "InsertBirthdayCopies: a group not in joinable is dropped; a built-in name maps case-insensitively to 2" "$(ac_copy_rows)" "Anniv:2:-:-:true"
dml "DELETE FROM birthdays WHERE owner_id = $ac2"
expect_eq "InsertBirthdayCopies: an item of another batch is not copied" \
  "$(dbq "$(gen_query insertBirthdayCopies "$ac2" "ARRAY[]::bigint[]" "$ab1" "ARRAY[$aj1]")" | grep -c '^[0-9]')" 0
expect_eq "InsertBirthdayCopies: all five selected items return one id each" \
  "$(dbq "$(gen_query insertBirthdayCopies "$ac2" "ARRAY[$ac_g]" "$ab1" "ARRAY[$ai1, $ai2, $ai3, $ai4, $ai5]")" | grep -c '^[0-9]')" 5
expect_eq "InsertBirthdayCopies: kinds (built-in 2, the recipient's custom by name in another case, unknown and Other kinds and a stranger's custom 3), the joinable group, year and yearly copied" \
  "$(ac_copy_rows)" "Anniv:2:$ac_g:-:true,Cust:$ac_kind2:-:-:true,Foreign:3:-:-:true,Oth:3:-:-:true,Unk:3:-:1999:false"
expect_eq "CountOwnedBirthdays: the copies count toward the cap room" "$(dbq "$(gen_query countOwnedBirthdays "$ac2")")" 5

# InsertCopyReminders: one row per owned id, none for another owner's id.
ac_ids="$(ac_copy_ids)"
[[ "$ac_ids" =~ ^[0-9]+(,[0-9]+){4}$ ]] || { echo "FAIL: recipient query copy ids ($ac_ids)"; exit 1; }
expect_eq "InsertCopyReminders: one row per owned copy, none for another owner's id" \
  "$(dbq "$(gen_query insertCopyReminders "$ac2" "ARRAY[1, 7]" "ARRAY[$ac_ids, $ac_d1]")")" "INSERT 0 5"
expect_eq "InsertCopyReminders: the offsets were stored on every copy" \
  "$(dbq "SELECT count(*) FROM reminder_settings WHERE user_id = $ac2 AND offsets = ARRAY[1, 7]::smallint[]")" 5
expect_eq "InsertCopyReminders: none for the other owner's date" "$(dbq "SELECT count(*) FROM reminder_settings WHERE birthday_id = $ac_d1")" 0

expect_eq "GetNotifyBatchContext: recipient, emails, ntfy id and item count" \
  "$(db -c "$(gen_query getNotifyBatchContext "$ab1")" < /dev/null)" "$ac2|acr2@t.test|nu-acr2|main|acr1@t.test|5"
expect_eq "GetNotifyBatchContext: a missing batch gets no row" "$(db -c "$(gen_query getNotifyBatchContext 0)" < /dev/null)" ""

# DeleteIncomingBatch: only its recipient; the items cascade.
expect_eq "DeleteIncomingBatch: another recipient deletes nothing" "$(dbq "$(gen_query deleteIncomingBatch "$ab1" "$ac3")")" "DELETE 0"
expect_eq "DeleteIncomingBatch: the batch's items survive that" "$(dbq "SELECT count(*) FROM send_batch_items WHERE batch_id = $ab1")" 5
expect_eq "DeleteIncomingBatch: the sender is not the recipient" "$(dbq "$(gen_query deleteIncomingBatch "$ab1" "$ac1")")" "DELETE 0"
expect_eq "DeleteIncomingBatch: the recipient deletes the batch" "$(dbq "$(gen_query deleteIncomingBatch "$ab1" "$ac2")")" "DELETE 1"
expect_eq "DeleteIncomingBatch: its items cascade" "$(dbq "SELECT count(*) FROM send_batch_items WHERE batch_id = $ab1")" 0
expect_eq "DeleteIncomingBatch: the other batches' items are untouched" "$(dbq "SELECT count(*) FROM send_batch_items WHERE batch_id IN ($ab2, $ab3)")" 2

# Clean up every seeded row and assert none is left.
dml "DELETE FROM send_batches WHERE id IN ($ab1, $ab2, $ab3)"
dml "DELETE FROM birthdays WHERE owner_id IN ($ac1, $ac2, $ac3)"
dml "DELETE FROM kinds WHERE id IN ($ac_kind2, $ac_kind3)"
dml "DELETE FROM link_groups WHERE id = $ac_g"
dml "DELETE FROM users WHERE id IN ($ac1, $ac2, $ac3)"
expect_eq "the send copies recipient queries block left no rows behind" \
  "$(dbq "SELECT (SELECT count(*) FROM send_batches WHERE id IN ($ab1, $ab2, $ab3)) || ',' || (SELECT count(*) FROM send_batch_items WHERE batch_id IN ($ab1, $ab2, $ab3)) || ',' || (SELECT count(*) FROM birthdays WHERE owner_id IN ($ac1, $ac2, $ac3)) || ',' || (SELECT count(*) FROM kinds WHERE id IN ($ac_kind2, $ac_kind3)) || ',' || (SELECT count(*) FROM link_groups WHERE id = $ac_g) || ',' || (SELECT count(*) FROM users WHERE email IN ('acr1@t.test', 'acr2@t.test', 'acr3@t.test')) || ',' || (SELECT count(*) FROM reminder_settings WHERE user_id IN ($ac1, $ac2, $ac3))")" "0,0,0,0,0,0,0"

# ---- send copies accept locks: the accept script built from the shipped query text, run against cancel, a sender delete and a send ----
# Reuses the sd_* helpers above (distinct application_name per session, pg_sleep 8 s, lock_timeout 30s, a "B is waiting"
# assertion in every sd_run). ax1 < ax2 by id. A batch always goes from <sender> to <recipient>; the accept script is the
# shipped sequence: LockIncomingBatch, the user locks (ascending id, sender only for a linked batch), ListBatchItems,
# CountOwnedBirthdays, InsertBirthdayCopies with joinable = the sender's still-held groups, DeleteIncomingBatch.
dml "INSERT INTO users (email) VALUES ('axr1@t.test'), ('axr2@t.test')"
ax1="$(dbq "SELECT id FROM users WHERE email = 'axr1@t.test'")"
ax2="$(dbq "SELECT id FROM users WHERE email = 'axr2@t.test'")"
[[ "$ax1" =~ ^[0-9]+$ && "$ax2" =~ ^[0-9]+$ && "$ax1" -lt "$ax2" ]] || { echo "FAIL: accept lock fixture user ids ($ax1/$ax2)"; exit 1; }
ax_seed() { # <sender> <recipient>: a group, the sender's only copy in it, the recipient's own date, a linked batch with one item
  ax_g="$(dbq "$(gen_query insertLinkGroup)" | head -n 1)"
  ax_ds="$(dbq "INSERT INTO birthdays (owner_id, name, month, day, yearly, kind_id, link_group_id) VALUES ($1, 'AXS', 3, 4, true, 1, $ax_g) RETURNING id" | head -n 1)"
  ax_dr="$(dbq "INSERT INTO birthdays (owner_id, name, month, day, yearly, kind_id) VALUES ($2, 'AXR', 5, 6, true, 1) RETURNING id" | head -n 1)"
  ax_b="$(dbq "INSERT INTO send_batches (sender_id, recipient_id, link) VALUES ($1, $2, true) RETURNING id" | head -n 1)"
  ax_i="$(ac_item "$ax_b" AXI Birthday 1 2 NULL true "$ax_g")"
  [[ "$ax_g" =~ ^[0-9]+$ && "$ax_ds" =~ ^[0-9]+$ && "$ax_dr" =~ ^[0-9]+$ && "$ax_b" =~ ^[0-9]+$ && "$ax_i" =~ ^[0-9]+$ ]] || { echo "FAIL: accept lock fixture rows ($ax_g/$ax_ds/$ax_dr/$ax_b/$ax_i)"; exit 1; }
}
ax_reset() {
  dml "DELETE FROM send_batches WHERE sender_id IN ($ax1, $ax2) OR recipient_id IN ($ax1, $ax2)"
  dml "DELETE FROM birthdays WHERE owner_id IN ($ax1, $ax2)"
  dml "DELETE FROM link_groups WHERE id = $ax_g"
}
ax_accept() { # <session> <batch> <recipient> <sender or -: unlinked> <group> <asc|viewer> <batch|between|none: where it sleeps>
  local s="$1" b="$2" r="$3" snd="$4" g="$5" order="$6" slp="$7" first second joinable="ARRAY[]::bigint[]"
  sd_open "$s"
  sdq lockIncomingBatch "$b" "$r"
  if [ "$slp" = batch ]; then sd_sleep; fi
  if [ "$snd" = - ]; then
    sd_lockuser "$r"
  else
    if [ "$order" = viewer ]; then first="$r" second="$snd"
    elif [ "$r" -lt "$snd" ]; then first="$r" second="$snd"
    else first="$snd" second="$r"; fi
    sd_lockuser "$first"
    if [ "$slp" = between ]; then sd_sleep; fi
    sd_lockuser "$second"
    joinable="ARRAY($(gen_query listUserLinkGroups "$snd" "ARRAY[$g]"))::bigint[]"
  fi
  sdq listBatchItems "$b"
  sdq countOwnedBirthdays "$r"
  sdq insertBirthdayCopies "$r" "$joinable" "$b" "ARRAY[$ax_i]"
  sdq deleteIncomingBatch "$b" "$r"
  sd_close
}
ax_expect_clean() {
  expect_eq "$1: no deadlock detected" "$(sd_dead)" 0
  expect_eq "$1: neither session errored" "$(sd_out | grep -c 'ERROR:')" 0
  expect_eq "$1: both sessions committed" "$(sd_out | grep -c -x COMMIT)" 2
}
ax_copies() { dbq "SELECT count(*) FROM birthdays WHERE owner_id = $1 AND name = 'AXI'"; }

# Case 1: accept vs cancel. A (accept) holds the batch row; B (cancel) waits, then deletes 0 rows.
ax_seed "$ax1" "$ax2"
ax_accept sdA "$ax_b" "$ax2" "$ax1" "$ax_g" asc batch >"$T_TMP/sd-a.sql"
{ sd_open sdB; sdq deleteSentBatch "$ax_b" "$ax1"; sd_close; } > "$T_TMP/sd-b.sql"
sd_run "accept vs cancel, accept first" -
ax_expect_clean "accept vs cancel, accept first"
expect_eq "accept vs cancel, accept first: the cancel deleted 0 rows" "$(grep -c -x 'DELETE 0' "$T_TMP/sd-b.out")" 1
expect_eq "accept vs cancel, accept first: the accept took effect (one copy, batch gone)" "$(ax_copies "$ax2")|$(dbq "SELECT count(*) FROM send_batches WHERE id = $ax_b")" "1|0"
expect_eq "accept vs cancel, accept first: the linked copy joined the sender's group, and the lock row format matched (positive control for the next case's regex)" \
  "$(dbq "SELECT max(link_group_id::text) FROM birthdays WHERE owner_id = $ax2 AND name = 'AXI'")|$(grep -c -E '^[0-9]+\|[0-9]+\|t$' "$T_TMP/sd-a.out")" "$ax_g|1"
ax_reset
# Reverse: the cancel holds the row, so the accept's lock returns no row and the accept would stop there.
ax_seed "$ax1" "$ax2"
{ sd_open sdA; sdq deleteSentBatch "$ax_b" "$ax1"; sd_sleep; sd_close; } > "$T_TMP/sd-a.sql"
{ sd_open sdB; sdq lockIncomingBatch "$ax_b" "$ax2"; sd_close; } > "$T_TMP/sd-b.sql"
sd_run "accept vs cancel, cancel first" -
ax_expect_clean "accept vs cancel, cancel first"
expect_eq "accept vs cancel, cancel first: the cancel deleted 1 row" "$(grep -c -x 'DELETE 1' "$T_TMP/sd-a.out")" 1
expect_eq "accept vs cancel, cancel first: the accept's lock returned no row" "$(grep -c -E '^[0-9]+\|[0-9]+\|t$' "$T_TMP/sd-b.out")" 0
expect_eq "accept vs cancel, cancel first: no copy was made" "$(ax_copies "$ax2")" 0
ax_reset

# Case 2: the sender deletes their only copy in the group, or Unlinks it (the shipped sequence, lk_leave: user lock, date
# lock, the delete or clear, the last-copy check), while a linked accept runs. B waits at LockUserNoKey(sender); after A
# commits the group is no longer joinable and the copy lands unlinked. A delete removes the sender's date; an Unlink keeps
# it with a NULL group.
ax_sender_case() { # <sender> <recipient> <label> <delete|unlink>
  local want="0,-,0"
  [ "$4" = unlink ] && want="1,-,0"
  ax_seed "$1" "$2"
  dml "INSERT INTO link_cuts (group_id, cutter_id, target_id) VALUES ($ax_g, $1, $2), ($ax_g, $2, $1)" # the leave must drop these
  lk_leave sdA "$1" "$ax_ds" yes mid "$4" > "$T_TMP/sd-a.sql"
  ax_accept sdB "$ax_b" "$2" "$1" "$ax_g" asc none > "$T_TMP/sd-b.sql"
  sd_run "$3" -
  ax_expect_clean "$3"
  expect_eq "$3: the copy exists and has no link group" \
    "$(dbq "SELECT count(*) || ',' || coalesce(max(link_group_id::text), '-') FROM birthdays WHERE owner_id = $2 AND name = 'AXI'")" "1,-"
  expect_eq "$3: the sender's date (count, group) and the answered batch (count)" \
    "$(dbq "SELECT (SELECT count(*) || ',' || coalesce(max(link_group_id::text), '-') FROM birthdays WHERE id = $ax_ds) || ',' || (SELECT count(*) FROM send_batches WHERE id = $ax_b)")" "$want"
  expect_eq "$3: the sender's last-copy leave dropped the cuts between the two users" "$(dbq "SELECT count(*) FROM link_cuts WHERE group_id = $ax_g")" 0
  ax_reset
}
ax_sender_case "$ax1" "$ax2" "accept vs sender delete, sender id lower" delete
ax_sender_case "$ax2" "$ax1" "accept vs sender delete, sender id higher" delete
ax_sender_case "$ax1" "$ax2" "accept vs sender unlink, sender id lower" unlink
ax_sender_case "$ax2" "$ax1" "accept vs sender unlink, sender id higher" unlink

# Case 3: an accept of an older linked batch x1 -> x2 (by x2) against x2's send to x1. A holds its first user lock and sleeps
# before the second; B starts during the sleep. Both ascending: no deadlock. Control: the accept locks viewer-first
# (x2 then x1, descending), which crosses B's ascending order.
ax_send_vs_accept() { # <accept order asc|viewer> <label>
  ax_seed "$ax1" "$ax2"
  ax_accept sdA "$ax_b" "$ax2" "$ax1" "$ax_g" "$1" between > "$T_TMP/sd-a.sql"
  { sd_open sdB; sd_lock_asc "$ax2" "$ax1"; sd_send_rest "$ax2" "$ax1" "$ax_dr"; sd_close; } > "$T_TMP/sd-b.sql"
  sd_run "$2" -
}
ax_send_vs_accept asc "send vs accept"
ax_expect_clean "send vs accept"
expect_eq "send vs accept: the accept made its copy and the send made its batch" \
  "$(ax_copies "$ax2")|$(dbq "SELECT count(*) FROM send_batches WHERE sender_id = $ax2 AND recipient_id = $ax1")" "1|1"
ax_reset
ax_send_vs_accept viewer "send vs accept, viewer-first accept"
n="$(sd_dead)"
expect_eq "send vs accept: the viewer-first accept order reports deadlock detected" "$([ "$n" -ge 1 ] && echo yes || echo "no ($n)")" yes
ax_reset

# Clean up the users and assert nothing is left.
dml "DELETE FROM users WHERE id IN ($ax1, $ax2)"
expect_eq "the accept locks block left no rows behind" \
  "$(dbq "SELECT (SELECT count(*) FROM users WHERE email LIKE 'axr%') || ',' || (SELECT count(*) FROM send_batches WHERE sender_id IN ($ax1, $ax2) OR recipient_id IN ($ax1, $ax2)) || ',' || (SELECT count(*) FROM birthdays WHERE owner_id IN ($ax1, $ax2)) || ',' || (SELECT count(*) FROM link_groups WHERE id = $ax_g)")" "0,0,0,0"
# ---- link-group visibility: the shipped ListLinkedNotes / ListLinkedGifts / ListLinkedWith against the real Postgres ----
# Fixture (users lv1..lv4): lv1 d1, lv2 d2 and d2b (two copies), lv3 d3 all in one group; lv4 d4 and lv1 d5 ungrouped.
# One cut, lv1 -> lv3, hides that pair in both directions.
lv_notes() { dbq "SELECT coalesce(string_agg(text || '@' || author_email, ',' ORDER BY author_email), '-') FROM ($(gen_query listLinkedNotes "$2" "$1")) q"; }
lv_gifts() { dbq "SELECT coalesce(string_agg(text || '@' || author_email, ',' ORDER BY id), '-') FROM ($(gen_query listLinkedGifts "$2" "$1")) q"; }
lv_with() { dbq "SELECT coalesce(string_agg(email || '|' || i_cut::text || '|' || sharing::text, ',' ORDER BY email), '-') FROM ($(gen_query listLinkedWith "$1" "$2")) q"; }
# each helper takes <viewer id> <birthday id>
dml "INSERT INTO users (email) VALUES ('lv1@t.test'), ('lv2@t.test'), ('lv3@t.test'), ('lv4@t.test')"
lv1="$(dbq "SELECT id FROM users WHERE email = 'lv1@t.test'")"
lv2="$(dbq "SELECT id FROM users WHERE email = 'lv2@t.test'")"
lv3="$(dbq "SELECT id FROM users WHERE email = 'lv3@t.test'")"
lv4="$(dbq "SELECT id FROM users WHERE email = 'lv4@t.test'")"
[[ "$lv1" =~ ^[0-9]+$ && "$lv2" =~ ^[0-9]+$ && "$lv3" =~ ^[0-9]+$ && "$lv4" =~ ^[0-9]+$ && "$lv1" -lt "$lv2" && "$lv2" -lt "$lv3" && "$lv3" -lt "$lv4" ]] || { echo "FAIL: link visibility fixture ids ($lv1/$lv2/$lv3/$lv4)"; exit 1; }
lv_g="$(dbq "$(gen_query insertLinkGroup)" | head -n 1)"
lv_date() { dbq "INSERT INTO birthdays (owner_id, name, month, day, yearly, kind_id, link_group_id) VALUES ($1, '$2', 5, 6, true, 1, $3) RETURNING id" | head -n 1; }
lv_d1="$(lv_date "$lv1" d1 "$lv_g")"
lv_d2="$(lv_date "$lv2" d2 "$lv_g")"
lv_d2b="$(lv_date "$lv2" d2b "$lv_g")"
lv_d3="$(lv_date "$lv3" d3 "$lv_g")"
lv_d3b="$(lv_date "$lv3" d3b "$lv_g")"
lv_d4="$(lv_date "$lv4" d4 NULL)"
lv_d5="$(lv_date "$lv1" d5 NULL)"
dml "INSERT INTO date_notes (birthday_id, author_id, text, shared, updated_at) VALUES
  ($lv_d1, $lv1, 'n1', true, '2022-01-01'), ($lv_d2, $lv2, 'n2old', true, '2020-01-01'), ($lv_d2b, $lv2, 'n2new', true, '2021-01-01'),
  ($lv_d3, $lv3, 'n3', true, '2022-01-01'), ($lv_d4, $lv4, 'n4', true, '2022-01-01'), ($lv_d5, $lv1, 'n5', true, '2022-01-01'),
  ($lv_d3b, $lv3, 'n3private', false, '2023-01-01'), ($lv_d2, $lv1, 'n1ond2', true, '2024-01-01')"
dml "INSERT INTO gift_ideas (birthday_id, author_id, text, shared) VALUES
  ($lv_d1, $lv1, 'g1', true), ($lv_d2, $lv2, 'g2a', true), ($lv_d2, $lv2, 'g2x', false), ($lv_d2b, $lv2, 'g2b', true),
  ($lv_d3, $lv3, 'g3', true), ($lv_d4, $lv4, 'g4', true), ($lv_d5, $lv1, 'g5', true), ($lv_d2, $lv1, 'g1ond2', true)"
dml "INSERT INTO link_cuts (group_id, cutter_id, target_id) VALUES ($lv_g, $lv1, $lv3)"
e1=lv1@t.test e2=lv2@t.test e3=lv3@t.test
expect_eq "linked notes: lv1 sees lv2's newest copy note only (lv3 cut)" "$(lv_notes "$lv1" "$lv_d1")" "n2new@$e2"
expect_eq "linked notes: lv2 sees lv1 and lv3" "$(lv_notes "$lv2" "$lv_d2")" "n1@$e1,n3@$e3"
expect_eq "linked notes: lv2 on its second copy sees the same" "$(lv_notes "$lv2" "$lv_d2b")" "n1@$e1,n3@$e3"
expect_eq "linked notes: lv3 sees lv2 only (lv1 cut, both directions)" "$(lv_notes "$lv3" "$lv_d3")" "n2new@$e2"
expect_eq "linked notes: an ungrouped date yields nothing, NULL never matches NULL" "$(lv_notes "$lv4" "$lv_d4")|$(lv_notes "$lv1" "$lv_d5")" "-|-"
expect_eq "linked notes: a non-owner of the date yields nothing" "$(lv_notes "$lv2" "$lv_d1")" "-"
expect_eq "linked gifts: lv1 sees lv2's shared gifts on both copies, never the private one" "$(lv_gifts "$lv1" "$lv_d1")" "g2a@$e2,g2b@$e2"
expect_eq "linked gifts: lv2 sees lv1 and lv3 by id" "$(lv_gifts "$lv2" "$lv_d2")" "g1@$e1,g3@$e3"
expect_eq "linked gifts: lv3 sees lv2 only (lv1 cut)" "$(lv_gifts "$lv3" "$lv_d3")" "g2a@$e2,g2b@$e2"
expect_eq "linked gifts: ungrouped and non-owner yield nothing" "$(lv_gifts "$lv4" "$lv_d4")|$(lv_gifts "$lv1" "$lv_d5")|$(lv_gifts "$lv2" "$lv_d1")" "-|-|-"
expect_eq "linked_with: lv1 (i_cut on lv3, no sharing)" "$(lv_with "$lv1" "$lv_d1")" "$e2|false|true,$e3|true|false"
expect_eq "linked_with: lv2 (one row per user, both sharing)" "$(lv_with "$lv2" "$lv_d2")|$(lv_with "$lv2" "$lv_d2b")" "$e1|false|true,$e3|false|true|$e1|false|true,$e3|false|true"
expect_eq "linked_with: lv3 (lv1 cut it: i_cut false, sharing false)" "$(lv_with "$lv3" "$lv_d3")" "$e1|false|false,$e2|false|true"
expect_eq "linked_with: ungrouped and non-owner yield nothing" "$(lv_with "$lv4" "$lv_d4")|$(lv_with "$lv1" "$lv_d5")|$(lv_with "$lv2" "$lv_d1")" "-|-|-"
# Tie: one author on two copies with the same updated_at, the higher birthday_id's text wins (lv3's d3 and d3b notes).
dml "UPDATE date_notes SET shared = true, text = 'n3tie', updated_at = '2022-01-01' WHERE birthday_id = $lv_d3b AND author_id = $lv3"
expect_eq "linked notes: same updated_at on two copies, the higher birthday_id's text wins" "$(lv_notes "$lv2" "$lv_d2")" "n1@$e1,n3tie@$e3"
dml "UPDATE date_notes SET shared = false, text = 'n3private', updated_at = '2023-01-01' WHERE birthday_id = $lv_d3b AND author_id = $lv3"
# The shipped write statements, one session: the same text the cut, Unlink and leave paths run.
lv_g2="$(dbq "$(gen_query insertLinkGroup)" | head -n 1)"
[[ "$lv_g2" =~ ^[0-9]+$ ]] || { echo "FAIL: link write fixture group ($lv_g2)"; exit 1; }
lv_cuts() { dbq "SELECT coalesce(string_agg(cutter_id || '>' || target_id, ',' ORDER BY cutter_id, target_id), '-') FROM link_cuts WHERE group_id = $1"; }
expect_eq "InsertLinkCut: the first insert adds the row" "$(dbq "$(gen_query insertLinkCut "$lv_g" "$lv2" "$lv3")")" "INSERT 0 1"
expect_eq "InsertLinkCut: the same cut again is a no-op (ON CONFLICT DO NOTHING)" "$(dbq "$(gen_query insertLinkCut "$lv_g" "$lv2" "$lv3")")" "INSERT 0 0"
expect_eq "InsertLinkCut: one row for that pair" "$(dbq "SELECT count(*) FROM link_cuts WHERE group_id = $lv_g AND cutter_id = $lv2 AND target_id = $lv3")" 1
expect_eq "DeleteLinkCut: removes the cut (1 row)" "$(dbq "$(gen_query deleteLinkCut "$lv_g" "$lv2" "$lv3")")" "DELETE 1"
expect_eq "DeleteLinkCut: a second delete removes nothing" "$(dbq "$(gen_query deleteLinkCut "$lv_g" "$lv2" "$lv3")")" "DELETE 0"
dml "UPDATE birthdays SET updated_at = '2001-01-01 00:00:00+00' WHERE id = $lv_d2b"
expect_eq "ClearBirthdayLinkGroup: another owner clears nothing" "$(dbq "$(gen_query clearBirthdayLinkGroup "$lv_d2b" "$lv1")")" "UPDATE 0"
expect_eq "ClearBirthdayLinkGroup: the owner clears the group (1 row)" "$(dbq "$(gen_query clearBirthdayLinkGroup "$lv_d2b" "$lv2")")" "UPDATE 1"
expect_eq "ClearBirthdayLinkGroup: an already ungrouped date clears nothing" "$(dbq "$(gen_query clearBirthdayLinkGroup "$lv_d2b" "$lv2")")" "UPDATE 0"
expect_eq "ClearBirthdayLinkGroup: the group is NULL and updated_at is untouched (leaving a group is not an edit)" \
  "$(dbq "SELECT coalesce(link_group_id::text, '-') || '|' || (updated_at = '2001-01-01 00:00:00+00'::timestamptz)::text FROM birthdays WHERE id = $lv_d2b")" "-|true"
# lv_g now holds lv1>lv3 (the fixture's cut); add lv3>lv2 and lv2>lv1, and in the other group lv3>lv1 and lv1>lv3.
dml "INSERT INTO link_cuts (group_id, cutter_id, target_id) VALUES ($lv_g, $lv3, $lv2), ($lv_g, $lv2, $lv1), ($lv_g2, $lv3, $lv1), ($lv_g2, $lv1, $lv3)"
expect_eq "DeleteUserGroupCuts: drops the user's cuts as cutter and as target in that group" "$(dbq "$(gen_query deleteUserGroupCuts "$lv_g" "$lv3")")" "DELETE 2"
expect_eq "DeleteUserGroupCuts: the others' cut in that group and the user's cuts in another group survive" \
  "$(lv_cuts "$lv_g")|$(lv_cuts "$lv_g2")" "$lv2>$lv1|$lv1>$lv3,$lv3>$lv1"
expect_eq "LockOwnedBirthdayGroup: the owner gets the date id and its group" "$(dbq "$(gen_query lockOwnedBirthdayGroup "$lv_d2" "$lv2")")" "$lv_d2|$lv_g"
expect_eq "LockOwnedBirthdayGroup: a non-owner gets no row" "$(dbq "$(gen_query lockOwnedBirthdayGroup "$lv_d2" "$lv1")")" ""
expect_eq "LockOwnedBirthdayGroup: an ungrouped date returns a NULL group" "$(dbq "$(gen_query lockOwnedBirthdayGroup "$lv_d5" "$lv1")")" "$lv_d5|"
# Clean up and assert nothing is left.
dml "DELETE FROM users WHERE id IN ($lv1, $lv2, $lv3, $lv4)"
dml "DELETE FROM link_groups WHERE id IN ($lv_g, $lv_g2)"
expect_eq "the link visibility block left no rows behind" \
  "$(dbq "SELECT (SELECT count(*) FROM users WHERE email LIKE 'lv%@t.test') || ',' || (SELECT count(*) FROM birthdays WHERE id IN ($lv_d1, $lv_d2, $lv_d2b, $lv_d3, $lv_d3b, $lv_d4, $lv_d5)) || ',' || (SELECT count(*) FROM link_cuts WHERE group_id IN ($lv_g, $lv_g2) OR cutter_id IN ($lv1, $lv2, $lv3, $lv4) OR target_id IN ($lv1, $lv2, $lv3, $lv4)) || ',' || (SELECT count(*) FROM link_groups WHERE id IN ($lv_g, $lv_g2)) || ',' || (SELECT count(*) FROM date_notes WHERE author_id IN ($lv1, $lv2, $lv3, $lv4) OR birthday_id IN ($lv_d1, $lv_d2, $lv_d2b, $lv_d3, $lv_d3b, $lv_d4, $lv_d5)) || ',' || (SELECT count(*) FROM gift_ideas WHERE author_id IN ($lv1, $lv2, $lv3, $lv4) OR birthday_id IN ($lv_d1, $lv_d2, $lv_d2b, $lv_d3, $lv_d3b, $lv_d4, $lv_d5))")" "0,0,0,0,0,0"
# ---- link-group writes: the shipped cut, Unlink and leave sequences under two sessions (lk_leave and lk_put above) ----
# lk1 < lk2 < lk3 by id. Every guarded case asserts B waited on a lock (sd_run), no deadlock, both COMMIT (ax_expect_clean) and the
# final cut state; every control removes the lock or the re-check the case guards and asserts the failure it prevents.
dml "INSERT INTO users (email) VALUES ('lkw1@t.test'), ('lkw2@t.test'), ('lkw3@t.test')"
lk1="$(dbq "SELECT id FROM users WHERE email = 'lkw1@t.test'")"
lk2="$(dbq "SELECT id FROM users WHERE email = 'lkw2@t.test'")"
lk3="$(dbq "SELECT id FROM users WHERE email = 'lkw3@t.test'")"
[[ "$lk1" =~ ^[0-9]+$ && "$lk2" =~ ^[0-9]+$ && "$lk3" =~ ^[0-9]+$ && "$lk1" -lt "$lk2" && "$lk2" -lt "$lk3" ]] || { echo "FAIL: link write fixture ids ($lk1/$lk2/$lk3)"; exit 1; }
lk_g=0
lk_state() { dbq "SELECT coalesce(string_agg(cutter_id || '>' || target_id, ',' ORDER BY cutter_id, target_id), '-') FROM link_cuts WHERE group_id = $lk_g"; }
lk_reset() {
  dml "DELETE FROM birthdays WHERE owner_id IN ($lk1, $lk2, $lk3)"
  dml "DELETE FROM link_groups WHERE id = $lk_g"
}
lk_seed_vt() { # <viewer> <target>: a fresh group with one copy each
  lk_g="$(dbq "$(gen_query insertLinkGroup)" | head -n 1)"
  lk_dv="$(lv_date "$1" v "$lk_g")"
  lk_dt="$(lv_date "$2" t "$lk_g")"
  [[ "$lk_g" =~ ^[0-9]+$ && "$lk_dv" =~ ^[0-9]+$ && "$lk_dt" =~ ^[0-9]+$ ]] || { echo "FAIL: link write fixture rows ($lk_g/$lk_dv/$lk_dt)"; exit 1; }
}
lk_inserted() { grep -c -x 'INSERT 0 1' "$1"; }

# T1: two concurrent last-copy leaves. lk2 holds two copies (a1, a2) in the group, lk1 has cuts to and from lk2 and one to lk3.
lk_seed_t1() {
  lk_g="$(dbq "$(gen_query insertLinkGroup)" | head -n 1)"
  lk_m="$(lv_date "$lk1" m "$lk_g")"
  lk_a1="$(lv_date "$lk2" a1 "$lk_g")"
  lk_a2="$(lv_date "$lk2" a2 "$lk_g")"
  lk_x="$(lv_date "$lk3" x "$lk_g")"
  [[ "$lk_g" =~ ^[0-9]+$ && "$lk_m" =~ ^[0-9]+$ && "$lk_a1" =~ ^[0-9]+$ && "$lk_a2" =~ ^[0-9]+$ && "$lk_x" =~ ^[0-9]+$ ]] || { echo "FAIL: leave fixture rows ($lk_g/$lk_m/$lk_a1/$lk_a2/$lk_x)"; exit 1; }
  dml "INSERT INTO link_cuts (group_id, cutter_id, target_id) VALUES ($lk_g, $lk1, $lk2), ($lk_g, $lk2, $lk1), ($lk_g, $lk1, $lk3)"
}
lk_seed_t1
lk_leave sdA "$lk2" "$lk_a1" yes end delete > "$T_TMP/sd-a.sql"
lk_leave sdB "$lk2" "$lk_a2" yes none delete > "$T_TMP/sd-b.sql"
sd_run "two last-copy leaves" -
ax_expect_clean "two last-copy leaves"
expect_eq "two last-copy leaves: no cut mentions the user, the others' cut is intact" "$(lk_state)" "$lk1>$lk3"
expect_eq "two last-copy leaves: both copies are gone" "$(dbq "SELECT count(*) FROM birthdays WHERE owner_id = $lk2")" 0
lk_reset
# Negative control: neither leave takes the user lock, so each sees the other's copy still present, neither drops the cuts.
lk_seed_t1
lk_leave sdA "$lk2" "$lk_a1" no end delete > "$T_TMP/sd-a.sql"
lk_leave sdB "$lk2" "$lk_a2" no none delete > "$T_TMP/sd-b.sql"
db < "$T_TMP/sd-a.sql" > "$T_TMP/sd-a.out" 2>&1 &
lk_pa=$!
expect_eq "two last-copy leaves control: session A has left its copy and sleeps" "$(sd_wait sdA wait_event PgSleep)" PgSleep
db < "$T_TMP/sd-b.sql" > "$T_TMP/sd-b.out" 2>&1
wait "$lk_pa"
expect_eq "two last-copy leaves control: both committed without error" "$(sd_out | grep -c -x COMMIT)|$(sd_out | grep -c 'ERROR:')" "2|0"
expect_eq "two last-copy leaves control: without the user lock the user's cuts stay (stale)" "$(lk_state)" "$lk1>$lk2,$lk1>$lk3,$lk2>$lk1"
lk_reset

# T2: a cut against the target's last-copy leave, both id orders and both arrival orders, then a control without the re-check.
lk_cut_vs_leave() { # <viewer> <target> <label>
  lk_seed_vt "$1" "$2"
  lk_leave sdA "$2" "$lk_dt" yes end delete > "$T_TMP/sd-a.sql"
  lk_put sdB "$1" "$2" "$lk_dv" asc none yes > "$T_TMP/sd-b.sql"
  sd_run "$3, leave first" -
  ax_expect_clean "$3, leave first"
  expect_eq "$3, leave first: the cut found the target gone and inserted nothing" "$(lk_state)|$(lk_inserted "$T_TMP/sd-b.out")" "-|0"
  lk_reset
  lk_seed_vt "$1" "$2"
  lk_put sdA "$1" "$2" "$lk_dv" asc end yes > "$T_TMP/sd-a.sql"
  lk_leave sdB "$2" "$lk_dt" yes none delete > "$T_TMP/sd-b.sql"
  sd_run "$3, cut first" -
  ax_expect_clean "$3, cut first"
  expect_eq "$3, cut first: the cut was inserted, then the leave dropped it" "$(lk_inserted "$T_TMP/sd-a.out")|$(lk_state)" "1|-"
  lk_reset
}
lk_cut_vs_leave "$lk1" "$lk2" "cut vs target leave, viewer id lower"
lk_cut_vs_leave "$lk2" "$lk1" "cut vs target leave, viewer id higher"
lk_seed_vt "$lk1" "$lk2"
lk_leave sdA "$lk2" "$lk_dt" yes end delete > "$T_TMP/sd-a.sql"
lk_put sdB "$lk1" "$lk2" "$lk_dv" asc none no > "$T_TMP/sd-b.sql"
sd_run "cut vs target leave control, no re-check" -
ax_expect_clean "cut vs target leave control, no re-check"
expect_eq "cut vs target leave control: without the re-check the cut of a departed target is stale" "$(lk_state)|$(lk_inserted "$T_TMP/sd-b.out")" "$lk1>$lk2|1"
lk_reset

# T3: opposite cuts (lk1 cuts lk2 while lk2 cuts lk1). A sleeps between its two user locks. Ascending locks: no deadlock.
lk_seed_vt "$lk1" "$lk2"
lk_put sdA "$lk1" "$lk2" "$lk_dv" asc between yes > "$T_TMP/sd-a.sql"
lk_put sdB "$lk2" "$lk1" "$lk_dt" asc none yes > "$T_TMP/sd-b.sql"
sd_run "opposite cuts" -
ax_expect_clean "opposite cuts"
expect_eq "opposite cuts: both cuts landed" "$(lk_state)" "$lk1>$lk2,$lk2>$lk1"
lk_reset
# Control: B locks viewer-first (lk2 then lk1), which crosses A's ascending order.
lk_seed_vt "$lk1" "$lk2"
lk_put sdA "$lk1" "$lk2" "$lk_dv" asc between yes > "$T_TMP/sd-a.sql"
lk_put sdB "$lk2" "$lk1" "$lk_dt" viewer none yes > "$T_TMP/sd-b.sql"
sd_run "opposite cuts, viewer-first order" -
n="$(sd_dead)"
expect_eq "opposite cuts: the viewer-first order reports deadlock detected" "$([ "$n" -ge 1 ] && echo yes || echo "no ($n)")" yes
lk_reset

# Clean up the users and assert nothing is left.
dml "DELETE FROM users WHERE id IN ($lk1, $lk2, $lk3)"
expect_eq "the link write block left no rows behind" \
  "$(dbq "SELECT (SELECT count(*) FROM users WHERE email LIKE 'lkw%@t.test') || ',' || (SELECT count(*) FROM birthdays WHERE owner_id IN ($lk1, $lk2, $lk3)) || ',' || (SELECT count(*) FROM link_cuts WHERE group_id = $lk_g OR cutter_id IN ($lk1, $lk2, $lk3) OR target_id IN ($lk1, $lk2, $lk3)) || ',' || (SELECT count(*) FROM link_groups WHERE id = $lk_g)")" "0,0,0,0"
# ---- reminder jobs against the real database and Redis ----
# The container's clock cannot be injected, so every seed date derives from the real Los Angeles date in SQL: a birthday
# whose occurrence is tomorrow with offset 1 is due today.
la_today="(now() at time zone 'America/Los_Angeles')::date"
# send_hour 0 keeps the seeded reminder due at any real time of day (the scan waits for the viewer's send hour).
dbq "INSERT INTO users (email, ntfy_user_id, send_hour) VALUES ('jobs@example.test', 'nu-jobs', 0)" > /dev/null
j_uid="$(dbq "SELECT id FROM users WHERE email = 'jobs@example.test'")"
dbq "INSERT INTO birthdays (owner_id, name, month, day) SELECT $j_uid, 'Jobs Person', extract(month FROM d), extract(day FROM d) FROM (SELECT $la_today + 1 AS d) x" > /dev/null
j_bid="$(dbq "SELECT id FROM birthdays WHERE owner_id = $j_uid")"
# Earlier blocks seeded reminder settings at fixed dates, and the Step 6 flow may have left queue items: clear both so the
# exact counts below do not depend on the real calendar day.
dbq "DELETE FROM reminder_settings" > /dev/null
rdadmin DEL "$app:jobs:queue" > /dev/null
dbq "INSERT INTO reminder_settings (birthday_id, user_id, offsets) VALUES ($j_bid, $j_uid, '{1}')" > /dev/null
j_occ="$(dbq "SELECT $la_today + 1")"
jobs_payload() { printf '{"birthday_id":%s,"user_id":%s,"occurrence":"%s","offset_days":1}' "$j_bid" "$j_uid" "$j_occ"; }
post_body() { # <job> <body> -> http code
  curl -s -o /dev/null -w '%{http_code}' --max-time 20 -X POST -H 'Content-Type: application/json' \
    -H "Authorization: Bearer $jobs_secret" -d "$2" "$base/_jobs/$1"
}
scan_body() { printf '{"v":1,"run_id":"%s","job":"reminder-scan","trigger":"schedule","attempt":1,"scheduled_for":null,"queue_id":null,"enqueued_at":null,"payload":{}}' "$1"; }
send_body() { printf '{"v":1,"run_id":"run-send","job":"send-reminder","trigger":"queue","attempt":1,"scheduled_for":null,"queue_id":"01JOBSQUEUEID0000000000001","enqueued_at":null,"payload":%s}' "$(jobs_payload)"; }
queue_len() { rdadmin LLEN "$app:jobs:queue"; }
job_runs_count() { dbq "SELECT count(*) FROM job_runs"; }

# Without the four notifs-* files the scan fails before queueing anything, and a send errors (a skip would be a 200 and
# a skipped row): both are runner-visible errors with nothing recorded.
runs_before="$(job_runs_count)"
log_lines_before="$(docker logs "$APPC" 2>&1 | wc -l)"
expect_eq "reminder-scan with notifs unconfigured is a runner-visible error" "$(post_body reminder-scan "$(scan_body run-scan-0)")" 500
expect_eq "the unconfigured scan queued nothing" "$(queue_len)" 0
expect_eq "send-reminder with notifs unconfigured is an error" "$(post_body send-reminder "$(send_body)")" 500
expect_eq "send-reminder with notifs unconfigured errors again on the retry (same queue id)" "$(post_body send-reminder "$(send_body)")" 500
expect_eq "no reminders_sent row was recorded for the unconfigured send" "$(dbq "SELECT count(*) FROM reminders_sent WHERE user_id = $j_uid")" 0
expect_eq "no job_runs row was recorded for the unconfigured send" "$(job_runs_count)" "$runs_before"
if docker logs "$APPC" 2>&1 | tail -n +"$((log_lines_before + 1))" | grep -q 'unconfigured'; then _pass; else _fail "the container log names the unconfigured notifs client" "$(docker logs "$APPC" 2>&1 | tail -n 8)"; fi

# Dummy notifs-* files (the scan only checks they exist and the base URL parses; it makes no notifs call).
printf 'dummy-key' > "$sec/secrets/notifs-key"
printf 'dummy-id' > "$sec/secrets/notifs-access-client-id"
printf 'dummy-secret' > "$sec/secrets/notifs-access-client-secret"
printf 'http://127.0.0.1:9' > "$sec/secrets/notifs-base-url"
chmod 644 "$sec/secrets/"notifs-*
scan1_code="$(post_body reminder-scan "$(scan_body run-scan-1)")"
if [ "$scan1_code" != 200 ]; then echo "test_image: scan answered $scan1_code; container log tail:"; docker logs "$APPC" 2>&1 | tail -n 15; fi
expect_eq "reminder-scan with the notifs files present succeeds" "$scan1_code" 200
expect_eq "the scan queued exactly one send-reminder for the seeded due reminder" "$(queue_len)" 1
queued="$(rdadmin LRANGE "$app:jobs:queue" 0 -1)"
if grep -q '"job":"send-reminder"' <<< "$queued" && grep -q "\"birthday_id\":$j_bid" <<< "$queued" && grep -q "\"occurrence\":\"$j_occ\"" <<< "$queued"; then
  _pass
else
  _fail "the queued envelope is a send-reminder for the seeded reminder" "$queued"
fi
expect_eq "a second scan inside the dedupe window queues nothing more" "$(post_body reminder-scan "$(scan_body run-scan-2)")" 200
expect_eq "still exactly one queued send-reminder (real Redis dedupe)" "$(queue_len)" 1

conns="$(pgsql -c "select count(*) from pg_stat_activity where usename = '$pgrole'" < /dev/null)"
if [[ "$conns" =~ ^[0-9]+$ ]] && [ "$conns" -ge 1 ] && [ "$conns" -le 2 ]; then _pass; else _fail "the app role holds 1 or 2 connections (at most 2)" "got '$conns'"; fi

# ---- share cutover (migration 00012): the conversion block, run on its own against seeded rows ----
# The block between the marker lines of the shipped file is one DO statement, re-runnable on a migrated database (the DDL
# above the markers is not part of it). Every fixture user is cut-*@t.test; assertions are scoped to them.
cu_file="$here/migrations/00012_share_cutover.sql"
cu_block="$T_TMP/cutover-block.sql"
if [ "$(grep -c -x -e '-- cutover:begin' -e '-- cutover:end' "$cu_file")" -ne 2 ]; then
  echo "FAIL: $cu_file lacks exactly one '-- cutover:begin' and one '-- cutover:end' marker line"; exit 1
fi
awk '/^-- cutover:begin$/ { f = 1; next } /^-- cutover:end$/ { f = 0 } f' "$cu_file" > "$cu_block"
[ -s "$cu_block" ] || { echo "FAIL: the text between the cutover markers is empty"; exit 1; }

cu_u() { dbq "INSERT INTO users (email) VALUES ('$1') RETURNING id" | head -n 1; }
cu_d() { dbq "INSERT INTO birthdays (owner_id, name, month, day, yearly, kind_id) VALUES ($1, '$2', 5, 6, true, $3) RETURNING id" | head -n 1; }
cu_share() { dml "INSERT INTO birthday_shares (birthday_id, email) VALUES ($1, '$2')"; }
cu_seed_rows() { # <birthday> <user>: one row in each table the cutover moves, two reminders_sent rows (inside and outside the catch-up window)
  dml "INSERT INTO reminder_settings (birthday_id, user_id, offsets) VALUES ($1, $2, '{7,1}');
INSERT INTO gift_ideas (birthday_id, author_id, text, shared) VALUES ($1, $2, 'cu-private', false), ($1, $2, 'cu-shared', true);
INSERT INTO date_notes (birthday_id, author_id, text) VALUES ($1, $2, 'cu-note');
INSERT INTO date_routes (user_id, birthday_id, ntfy) VALUES ($2, $1, 'main');
INSERT INTO date_send_hours (user_id, birthday_id, send_hour) VALUES ($2, $1, 9);
INSERT INTO reminders_sent (birthday_id, user_id, occurrence, offset_days, outcome, at) VALUES ($1, $2, current_date, 7, 'sent', now()), ($1, $2, current_date - 30, 1, 'sent', now())"
}
# cu_rows <birthday> <user>: reminder_settings|reminders_sent|gift_ideas|date_notes|date_routes|date_send_hours|kind_overrides row counts.
cu_rows() {
  dbq "SELECT (SELECT count(*) FROM reminder_settings WHERE birthday_id = $1 AND user_id = $2) || '|' || (SELECT count(*) FROM reminders_sent WHERE birthday_id = $1 AND user_id = $2) || '|' || (SELECT count(*) FROM gift_ideas WHERE birthday_id = $1 AND author_id = $2) || '|' || (SELECT count(*) FROM date_notes WHERE birthday_id = $1 AND author_id = $2) || '|' || (SELECT count(*) FROM date_routes WHERE birthday_id = $1 AND user_id = $2) || '|' || (SELECT count(*) FROM date_send_hours WHERE birthday_id = $1 AND user_id = $2) || '|' || (SELECT count(*) FROM kind_overrides WHERE birthday_id = $1 AND user_id = $2)"
}
cu_copy() { dbq "SELECT id FROM birthdays WHERE owner_id = $1 AND name = '$2' ORDER BY id DESC LIMIT 1"; } # <owner> <name>: the newest date of that name
cu_ek() { dbq "$(gen_query getViewerBirthday "$1" "$2" "'$3'")" | head -n 1 | cut -d '|' -f 10; } # <viewer> <birthday> <email>: the viewer-effective kind
cu_tables_count() { dbq "SELECT (SELECT count(*) FROM reminder_settings) || ',' || (SELECT count(*) FROM reminders_sent) || ',' || (SELECT count(*) FROM gift_ideas) || ',' || (SELECT count(*) FROM date_notes) || ',' || (SELECT count(*) FROM date_routes) || ',' || (SELECT count(*) FROM date_send_hours)"; }
cu_snapshot() { # one md5 per table the block touches
  local t out=""
  for t in users birthdays link_groups link_cuts reminder_settings reminders_sent gift_ideas date_notes date_routes date_send_hours kind_overrides birthday_shares; do
    out="$out$(dbq "SELECT md5(coalesce(string_agg(t::text, ',' ORDER BY t::text), '')) FROM $t t"),"
  done
  echo "$out"
}

dml "DELETE FROM birthday_shares"
cu_o1="$(cu_u cut-o1@t.test)"; cu_o2="$(cu_u cut-o2@t.test)"; cu_o3="$(cu_u cut-o3@t.test)"; cu_o4="$(cu_u cut-o4@t.test)"
cu_both="$(cu_u cut-both@t.test)"; cu_big="$(cu_u cut-big@t.test)"
cu_r1="$(cu_u cut-r1@t.test)"; cu_r2="$(cu_u cut-r2@t.test)"; cu_r3="$(cu_u cut-r3@t.test)"; cu_r4="$(cu_u cut-r4@t.test)"
cu_ck="$(dbq "$(gen_query insertKind "$cu_o1" "'cuk'" 0 NULL NULL)" | head -n 1 | cut -d '|' -f 1)"
dml "$(gen_query insertKind "$cu_r2" "'CUK'" 0 NULL NULL)"
cu_d1="$(cu_d "$cu_o1" CU-D1 "$cu_ck")"       # custom kind: r1 has no match (gets 3), r2 has a same-named kind
cu_d2="$(cu_d "$cu_o1" CU-D2 1)"              # already grouped; r4 already holds a linked copy
cu_d11="$(cu_d "$cu_o1" CU-D11 1)"            # r1 re-filed it to Anniversary (2)
cu_d12="$(cu_d "$cu_o1" CU-D12 2)"            # built-in kind, no re-file
cu_d9="$(cu_d "$cu_o1" CU-D9 1)"              # shared with a user who is also an owner
cu_dbig="$(cu_d "$cu_o1" CU-DBIG 1)"
cu_d8="$(cu_d "$cu_both" CU-D8 1)"
cu_d6="$(cu_d "$cu_o3" CU-D6 1)"
cu_d7="$(cu_d "$cu_o3" CU-D7 1)"
cu_d5="$(cu_d "$cu_o2" CU-D5 1)"
cu_d10="$(cu_d "$cu_o4" CU-D10 1)"
cu_g2="$(dbq "INSERT INTO link_groups DEFAULT VALUES RETURNING id" | head -n 1)"
dml "UPDATE birthdays SET link_group_id = $cu_g2 WHERE id = $cu_d2"
cu_d2c="$(dbq "INSERT INTO birthdays (owner_id, name, month, day, yearly, kind_id, link_group_id) VALUES ($cu_r4, 'CU-D2', 5, 6, true, 1, $cu_g2) RETURNING id" | head -n 1)"
dml "INSERT INTO reminder_settings (birthday_id, user_id, offsets) VALUES ($cu_d2c, $cu_r4, '{1}')"
dml "INSERT INTO birthdays (owner_id, name, month, day, yearly, kind_id) SELECT $cu_big, 'CU-FILL-' || g, 1, 1, true, 1 FROM generate_series(1, 500) g"
dml "INSERT INTO kind_overrides (user_id, birthday_id, kind_id) VALUES ($cu_r1, $cu_d11, 2)"
cu_share "$cu_d1" cut-r1@t.test; cu_share "$cu_d1" cut-r2@t.test
cu_share "$cu_d2" cut-r3@t.test; cu_share "$cu_d2" cut-r4@t.test
cu_share "$cu_d11" cut-r1@t.test; cu_share "$cu_d12" cut-r2@t.test
cu_share "$cu_d8" cut-r1@t.test; cu_share "$cu_d9" cut-both@t.test
cu_share "$cu_dbig" cut-big@t.test; cu_share "$cu_d6" cut-r1@t.test
cu_share "$cu_d7" cut-never2@t.test; cu_share "$cu_d5" cut-never1@t.test
cu_share "$cu_d10" cut-o4@t.test
cu_seed_rows "$cu_d1" "$cu_r1"; cu_seed_rows "$cu_d1" "$cu_o1"; cu_seed_rows "$cu_d11" "$cu_r1"
cu_seed_rows "$cu_d2" "$cu_r3"; cu_seed_rows "$cu_d12" "$cu_r2"

# Pre-conversion state: the viewer-effective kind (the shipped GetViewerBirthday), the row counts and the table totals.
declare -A cu_kind=() cu_before=()
cu_pairs=("$cu_d1:$cu_r1:CU-D1:cut-r1@t.test" "$cu_d1:$cu_r2:CU-D1:cut-r2@t.test" "$cu_d2:$cu_r3:CU-D2:cut-r3@t.test" "$cu_d2:$cu_r4:CU-D2:cut-r4@t.test"
  "$cu_d11:$cu_r1:CU-D11:cut-r1@t.test" "$cu_d12:$cu_r2:CU-D12:cut-r2@t.test" "$cu_d8:$cu_r1:CU-D8:cut-r1@t.test" "$cu_d9:$cu_both:CU-D9:cut-both@t.test"
  "$cu_dbig:$cu_big:CU-DBIG:cut-big@t.test" "$cu_d6:$cu_r1:CU-D6:cut-r1@t.test")
for cu_p in "${cu_pairs[@]}"; do
  IFS=: read -r cu_b cu_v cu_n cu_e <<< "$cu_p"
  cu_kind[$cu_b:$cu_v]="$(cu_ek "$cu_v" "$cu_b" "$cu_e")"
  cu_before[$cu_b:$cu_v]="$(cu_rows "$cu_b" "$cu_v")"
done
expect_eq "cutover fixture: r1's effective kind of the custom-kind date is Other kinds (3), r2's is their same-named kind, the re-file wins" \
  "${cu_kind[$cu_d1:$cu_r1]}|$([ "${cu_kind[$cu_d1:$cu_r2]}" != 3 ] && echo own)|${cu_kind[$cu_d11:$cu_r1]}|${cu_kind[$cu_d12:$cu_r2]}" "3|own|2|2"
cu_owner_before="$(cu_rows "$cu_d1" "$cu_o1")"
cu_tables_before="$(cu_tables_count)"
cu_birthdays_before="$(dbq "SELECT count(*) FROM birthdays")"
cu_groups_before="$(dbq "SELECT count(*) FROM link_groups")"
cu_cuts_before="$(dbq "SELECT count(*) FROM link_cuts")"
cu_over_before="$(dbq "SELECT count(*) FROM (SELECT owner_id FROM birthdays GROUP BY owner_id HAVING count(*) > 500) o")"
cu_d2_before="$(dbq "SELECT name || '|' || owner_id || '|' || link_group_id FROM birthdays WHERE id = $cu_d2c")"
cu_d2c_rows_before="$(cu_rows "$cu_d2c" "$cu_r4")"

db < "$cu_block" > "$T_TMP/cu-run1.out" 2>&1
expect_eq "cutover: the block ran without an error" "$(grep -c -E 'ERROR|FATAL' "$T_TMP/cu-run1.out")" 0
expect_eq "cutover: the block's RAISE NOTICE line carries the fixture counts" \
  "$(grep -c "share cutover: converted=10 dropped_never_signed_in=2 dropped_self=1 users_over_500=$((cu_over_before + 1))" "$T_TMP/cu-run1.out")" 1
expect_eq "cutover: no share row is left" "$(dbq "SELECT count(*) FROM birthday_shares")" 0
expect_eq "cutover: ten copies were added" "$(( $(dbq "SELECT count(*) FROM birthdays") - cu_birthdays_before ))" 10
expect_eq "cutover: seven originals without a group got one new group each (the grouped original kept its own)" "$(( $(dbq "SELECT count(*) FROM link_groups") - cu_groups_before ))" 7
expect_eq "cutover: no link_cuts row was written" "$(dbq "SELECT count(*) FROM link_cuts")" "$cu_cuts_before"
expect_eq "cutover: every moved table keeps its row count, none lost" "$(cu_tables_count)" "$cu_tables_before"
expect_eq "cutover: the re-file row is gone (folded into the copy's kind)" "$(dbq "SELECT count(*) FROM kind_overrides WHERE user_id = $cu_r1 AND birthday_id = $cu_d11")" 0
expect_eq "cutover: the owner's own rows on the original are unchanged" "$(cu_rows "$cu_d1" "$cu_o1")" "$cu_owner_before"
for cu_p in "${cu_pairs[@]}"; do
  IFS=: read -r cu_b cu_v cu_n cu_e <<< "$cu_p"
  cu_c="$(cu_copy "$cu_v" "$cu_n")"
  expect_eq "cutover: $cu_n for $cu_e: a new copy owned by the recipient" "$([ "$cu_c" != "$cu_d2c" ] && [ -n "$cu_c" ] && echo yes)" yes
  expect_eq "cutover: $cu_n for $cu_e: the copy's kind equals the pre-conversion effective kind" "$(dbq "SELECT kind_id FROM birthdays WHERE id = $cu_c")" "${cu_kind[$cu_b:$cu_v]}"
  expect_eq "cutover: $cu_n for $cu_e: the copy is in the original's link group" "$(dbq "SELECT (c.link_group_id = o.link_group_id AND c.link_group_id IS NOT NULL) FROM birthdays c, birthdays o WHERE c.id = $cu_c AND o.id = $cu_b")" t
  if [ "$cu_b" = "$cu_d11" ]; then
    expect_eq "cutover: $cu_n: the rows moved to the copy and the original has none" "$(cu_rows "$cu_c" "$cu_v")|$(cu_rows "$cu_b" "$cu_v")" "${cu_before[$cu_b:$cu_v]%|1}|0|0|0|0|0|0|0|0"
  else
    expect_eq "cutover: $cu_n for $cu_e: the rows moved to the copy and the original has none" "$(cu_rows "$cu_c" "$cu_v")|$(cu_rows "$cu_b" "$cu_v")" "${cu_before[$cu_b:$cu_v]}|0|0|0|0|0|0|0"
  fi
done
expect_eq "cutover: both copies of one original share its one new group" \
  "$(dbq "SELECT count(DISTINCT link_group_id) || '|' || count(*) FROM birthdays WHERE name = 'CU-D1' AND link_group_id IS NOT NULL")" "1|3"
expect_eq "cutover: the grouped original kept its group and r3's copy joined it" "$(dbq "SELECT (SELECT link_group_id FROM birthdays WHERE id = $cu_d2) || '|' || (SELECT link_group_id FROM birthdays WHERE owner_id = $cu_r3 AND name = 'CU-D2')")" "$cu_g2|$cu_g2"
expect_eq "cutover: the recipient with a linked copy now owns two dates in that group" "$(dbq "SELECT count(*) FROM birthdays WHERE owner_id = $cu_r4 AND name = 'CU-D2' AND link_group_id = $cu_g2")" 2
expect_eq "cutover: the earlier copy and its reminder row are unchanged" "$(dbq "SELECT name || '|' || owner_id || '|' || link_group_id FROM birthdays WHERE id = $cu_d2c")|$(cu_rows "$cu_d2c" "$cu_r4")" "$cu_d2_before|$cu_d2c_rows_before"
expect_eq "cutover: the originals changed only by the new group (names, owners, dates)" \
  "$(dbq "SELECT count(*) FROM birthdays WHERE id IN ($cu_d1, $cu_d11, $cu_d12, $cu_d9, $cu_dbig, $cu_d8, $cu_d6) AND link_group_id IS NULL")" 0
expect_eq "cutover: the unconverted originals (dropped and self shares) are untouched" \
  "$(dbq "SELECT count(*) FROM birthdays WHERE id IN ($cu_d7, $cu_d5, $cu_d10) AND link_group_id IS NULL")" 3
expect_eq "cutover: the flags are exactly the specified ones" \
  "$(dbq "SELECT string_agg(substr(email, 5, length(email) - 11) || ':' || coalesce(cutover_notice, '-') || ':' || cutover_dropped, ',' ORDER BY email) FROM users WHERE email LIKE 'cut-%'")" \
  "big:recipient:false,both:both:false,o1:owner:false,o2:owner:true,o3:owner:true,o4:-:false,r1:recipient:false,r2:recipient:false,r3:recipient:false,r4:recipient:false"
expect_eq "cutover: every other user is unflagged" "$(dbq "SELECT count(*) FROM users WHERE email NOT LIKE 'cut-%' AND (cutover_notice IS NOT NULL OR cutover_dropped)")" 0
# The shipped ClearCutoverNotice statement (sql/queries.sql), run for one flagged user: that user is cleared, another stays flagged.
cu_clear_sql="$(awk '/^-- name: ClearCutoverNotice :exec$/ { f = 1; next } f { print; exit }' "$here/sql/queries.sql")"
[ -n "$cu_clear_sql" ] || { echo "FAIL: ClearCutoverNotice not found in sql/queries.sql"; exit 1; }
cu_o2_id="$(dbq "SELECT id FROM users WHERE email = 'cut-o2@t.test'")"
cu_o3_id="$(dbq "SELECT id FROM users WHERE email = 'cut-o3@t.test'")"
dml "${cu_clear_sql//\$1/$cu_o2_id}"
expect_eq "cutover: ClearCutoverNotice clears the notice and the dropped flag of that user" \
  "$(dbq "SELECT coalesce(cutover_notice, '-') || ':' || cutover_dropped FROM users WHERE id = $cu_o2_id")" "-:false"
expect_eq "cutover: ClearCutoverNotice leaves another flagged user unchanged" \
  "$(dbq "SELECT cutover_notice || ':' || cutover_dropped FROM users WHERE id = $cu_o3_id")" "owner:true"
expect_eq "cutover: users_cutover_notice_check rejects a value outside owner, recipient, both" \
  "$(dbq "UPDATE users SET cutover_notice = 'everyone' WHERE id = $cu_o3_id" | grep -c 'users_cutover_notice_check')" 1
expect_eq "cutover: the rejected update left the row unchanged" \
  "$(dbq "SELECT cutover_notice FROM users WHERE id = $cu_o3_id")" "owner"
dml "UPDATE users SET cutover_notice = 'owner', cutover_dropped = true WHERE id = $cu_o2_id"
cu_snap1="$(cu_snapshot)"
db < "$cu_block" > "$T_TMP/cu-run2.out" 2>&1
expect_eq "cutover: a second run changes nothing" "$(cu_snapshot)" "$cu_snap1"
expect_eq "cutover: a second run still raises the notice line, with 0 converted" \
  "$(grep -c "share cutover: converted=0 dropped_never_signed_in=0 dropped_self=0 users_over_500=$((cu_over_before + 1))" "$T_TMP/cu-run2.out")" 1
dml "DELETE FROM users WHERE email LIKE 'cut-%'"

# Two sessions: while the block runs (session A sleeps inside its transaction), old-app-style writers must wait for the
# commit: (a) a share insert on an unshared date (lock 3, the table), (b) a FOR KEY SHARE on a converted user (lock 1; the
# flag UPDATE alone would not block this mode), (c) a FOR SHARE on a date that only a never-signed-in share points at (lock 2).
dml "DELETE FROM birthday_shares"
lk_o="$(cu_u cut-lko@t.test)"; lk_r="$(cu_u cut-lkr@t.test)"
lk_da="$(cu_d "$lk_o" LK-A 1)"; lk_db="$(cu_d "$lk_o" LK-B 1)"; lk_dc="$(cu_d "$lk_o" LK-C 1)"
cu_share "$lk_da" cut-lkr@t.test; cu_share "$lk_db" cut-lknever@t.test
{ sd_open sdA; cat "$cu_block"; sd_sleep; sd_close; } > "$T_TMP/sd-a.sql"
db < "$T_TMP/sd-a.sql" > "$T_TMP/sd-a.out" 2>&1 &
lk_pa=$!
expect_eq "cutover lock: session A ran the block and sleeps inside its transaction" "$(sd_wait sdA wait_event PgSleep)" PgSleep
lk_w=0
lk_pids=()
for lk_sql in "INSERT INTO birthday_shares (birthday_id, email) VALUES ($lk_dc, 'cut-lknew@t.test')" \
  "SELECT id FROM users WHERE id = $lk_r FOR KEY SHARE" "SELECT id FROM birthdays WHERE id = $lk_db FOR SHARE"; do
  lk_w=$((lk_w + 1))
  { sd_open "sdW$lk_w"; printf '%s;\n' "$lk_sql"; sd_close; } > "$T_TMP/sd-w$lk_w.sql"
  db < "$T_TMP/sd-w$lk_w.sql" > "$T_TMP/sd-w$lk_w.out" 2>&1 &
  lk_pids+=("$!")
done
expect_eq "cutover lock: (a) the share insert waits on the table lock" "$(sd_wait sdW1 wait_event_type Lock)" Lock
expect_eq "cutover lock: (b) the users-row locker waits" "$(sd_wait sdW2 wait_event_type Lock)" Lock
expect_eq "cutover lock: (c) the date-row locker waits" "$(sd_wait sdW3 wait_event_type Lock)" Lock
wait "$lk_pa" "${lk_pids[@]}"
expect_eq "cutover lock: no session errored" "$(cat "$T_TMP"/sd-a.out "$T_TMP"/sd-w1.out "$T_TMP"/sd-w2.out "$T_TMP"/sd-w3.out | grep -c 'ERROR')" 0
expect_eq "cutover lock: the waiting insert survived, unconverted" "$(dbq "SELECT count(*) FROM birthday_shares WHERE birthday_id = $lk_dc AND email = 'cut-lknew@t.test'")" 1
expect_eq "cutover lock: the converted share made the recipient's copy" "$(dbq "SELECT count(*) FROM birthdays WHERE owner_id = $lk_r AND name = 'LK-A'")" 1
dml "DELETE FROM birthday_shares"
dml "DELETE FROM users WHERE email LIKE 'cut-lk%'"

# Lock order: the old share handler holds the date row, then writes birthday_shares. The block locks users, date rows, then
# the table, so it waits for that handler's date row without holding the table and the pair never deadlocks. (Locking the
# table before the date rows makes this case report "deadlock detected".)
dml "DELETE FROM birthday_shares"
lo_o="$(cu_u cut-loo@t.test)"; lo_r="$(cu_u cut-lor@t.test)"; lo_x="$(cu_u cut-lox@t.test)"
lo_d="$(cu_d "$lo_o" LO-A 1)"
cu_share "$lo_d" cut-lor@t.test
{ sd_open sdA
  printf 'SELECT id FROM birthdays WHERE id = %s AND owner_id = %s FOR UPDATE;\n' "$lo_d" "$lo_o"
  sd_sleep
  printf "INSERT INTO birthday_shares (birthday_id, email) VALUES (%s, 'cut-lox@t.test');\n" "$lo_d"
  sd_close; } > "$T_TMP/sd-a.sql"
{ sd_open sdB; cat "$cu_block"; sd_close; } > "$T_TMP/sd-b.sql"
db < "$T_TMP/sd-a.sql" > "$T_TMP/sd-a.out" 2>&1 &
lo_pa=$!
expect_eq "cutover lock order: session A holds the date row and sleeps" "$(sd_wait sdA wait_event PgSleep)" PgSleep
db < "$T_TMP/sd-b.sql" > "$T_TMP/sd-b.out" 2>&1 &
lo_pb=$!
expect_eq "cutover lock order: the block waits for the date row" "$(sd_wait sdB wait_event_type Lock)" Lock
wait "$lo_pa" "$lo_pb"
expect_eq "cutover lock order: no deadlock detected" "$(sd_dead)" 0
expect_eq "cutover lock order: no session errored" "$(sd_out | grep -c 'ERROR:')" 0
expect_eq "cutover lock order: both sessions committed" "$(sd_out | grep -c -x COMMIT)" 2
expect_eq "cutover lock order: both recipients have a copy, and no share is left" \
  "$(dbq "SELECT (SELECT count(*) FROM birthdays WHERE owner_id IN ($lo_r, $lo_x) AND name = 'LO-A') || '|' || (SELECT count(*) FROM birthday_shares)")" "2|0"
dml "DELETE FROM users WHERE email LIKE 'cut-lo%'"

# Startup path end to end: the app container applied every migration with goose on an empty database, and the block's
# notice reached its log through the pool's OnNotice handler (the handler is also unit-tested).
expect_eq "cutover startup: one app log line carries the notice with zero counts" \
  "$(docker logs "$APPC" 2>&1 | grep 'postgres notice' | grep -c 'share cutover: converted=0 dropped_never_signed_in=0 dropped_self=0 users_over_500=0')" 1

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

# ---- missing Access settings make the container exit, not serve ----

if ! run_app "$NOAUDC" no > "$T_TMP/noaud-run" 2>&1; then
  echo "FAIL: docker run without ACCESS_AUD"; cat "$T_TMP/noaud-run"; exit 1
fi
exit_code="$(timeout 40 docker wait "$NOAUDC" 2> /dev/null)"
if [[ "$exit_code" =~ ^[0-9]+$ ]] && [ "$exit_code" -ne 0 ]; then _pass; else _fail "the container exits non-zero when ACCESS_AUD is unset" "docker wait gave '$exit_code'"; fi
if docker logs "$NOAUDC" 2>&1 | grep -q 'ACCESS_AUD'; then _pass; else _fail "the exit log names the missing ACCESS_AUD key" "$(docker logs "$NOAUDC" 2>&1 | tail -n 5)"; fi

t_finish
