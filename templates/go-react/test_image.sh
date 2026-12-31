#!/usr/bin/env bash
# test-class: docker
# test_image.sh: builds the final image and runs it the way platform/deploy/deploy.sh does, against a REAL Postgres and
# Redis (the pinned images from platform/data/compose.yaml, the Redis ACL rule from new-db.sh, the Postgres role with
# CONNECTION LIMIT 3).
#
# Proves: the image has exactly one exposed port equal to app.yaml `port`, no labels, a numeric non-root user and no
# `dev` build tag or dev-identity code; the container answers /healthz within deploy's 60 s window; `/` serves the built
# SPA with the CSP header; /api/me and /_jobs/add-note are 401 without credentials; the job runs once per queue_id; the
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

# TEST_IMAGE_SKIP_FLAG_ON=1 skips only the flag-on (`notifs: true`) second image build and its checks; anything but 0
# or 1 fails. Only platform/scaffold/test_template_*_live.sh sets it, on the nested run over a freshly scaffolded copy.
# Why that copy may skip it (the flag-on result is rename-invariant): the flag-on image is the default image plus one
# appended app.yaml line, and app-new changes only names and the notifs_id value (validate-app-yaml.sh checks the new
# id), never the notifs code. The flag-on checks (healthy with no notifs secrets, the notify routes' auth and presence)
# do not depend on the name or the id, so this file's own run in templates/<name>/ proves them for every scaffold, and
# the copy's default build already proves the renamed code builds and serves. A template's own run refuses the knob,
# so an exported value can never drop these checks from the template's test.
skip_flag_on=0
case "${TEST_IMAGE_SKIP_FLAG_ON:-0}" in
  0) ;;
  1) skip_flag_on=1 ;;
  *) echo "FAIL: TEST_IMAGE_SKIP_FLAG_ON must be 0 or 1 (got '$TEST_IMAGE_SKIP_FLAG_ON')"; exit 1 ;;
esac
if [ "$skip_flag_on" = 1 ] && [ "$(basename "$(dirname "$here")")" = templates ]; then
  echo "FAIL: TEST_IMAGE_SKIP_FLAG_ON=1 is only for a scaffolded copy; a template's own test_image.sh always builds the flag-on image"
  exit 1
fi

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
FLAGC="$rid-app-flag"
FLAGIMG="$rid-img-flag"
vol="$rid-redis-data"
sec="$(mktemp -d)"
flagdir="$(mktemp -d)"

cleanup() {
  docker rm -fv "$APPC" "$FLAGC" "$NOAUDC" "$PGC" "$RDC" "$rid-extract" > /dev/null 2>&1
  docker network rm "$NET" > /dev/null 2>&1
  docker volume rm -f "$vol" > /dev/null 2>&1
  docker image rm -f "$IMG" "$FLAGIMG" > /dev/null 2>&1
  rm -rf -- "$sec" "$flagdir"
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
if grep -q '<link rel="apple-touch-icon" href="/apple-touch-icon.png">' "$body"; then _pass; else _fail "GET / carries the apple-touch-icon link" "$(head -c 600 "$body")"; fi
if grep -q '<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">' "$body"; then _pass; else _fail "GET / carries the manifest link with crossorigin=use-credentials" "$(head -c 600 "$body")"; fi
expect_eq "GET /favicon.svg is 200" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$base/favicon.svg")" 200

# ---- installable assets: service worker, manifest and every icon ----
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
if grep -qi '<!doctype html' "$T_TMP/manifest.json"; then _fail "GET /manifest.webmanifest is not the HTML shell" "$(head -c 200 "$T_TMP/manifest.json")"; else _pass; fi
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
# notifs absent in app.yaml and no notifs secret files mounted: the app is healthy (above) and Auth still gates the
# notify path with 401. Auth precedes routing, so this proves gating only; route absence is covered by TestWiredNotifyRoutesDoNotExistWithNotifsOff.
expect_eq "POST /api/notify/ntfy without a JWT is 401 (flag absent, no notifs secrets)" \
  "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'Content-Type: application/json' -d '{}' "$base/api/notify/ntfy")" 401
expect_eq "the phone-notifications migration ran (notifs_users and destinations exist)" \
  "$(pgsql -d "$pgrole" -c "select count(*) from information_schema.tables where table_schema = 'public' and table_name in ('notifs_users', 'destinations')" < /dev/null)" 2

job_body() { # <queue_id>
  printf '{"v":1,"run_id":"run-%s","job":"add-note","trigger":"queue","attempt":1,"scheduled_for":null,"queue_id":"%s","enqueued_at":null,"payload":{}}' "$1" "$1"
}
jobs_url="$base/_jobs/add-note"
expect_eq "POST /_jobs/add-note without a bearer is 401" \
  "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'Content-Type: application/json' -d "$(job_body q1)" "$jobs_url")" 401
expect_eq "POST /_jobs/add-note with a wrong bearer is 401" \
  "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'Content-Type: application/json' -H 'Authorization: Bearer wrong' -d "$(job_body q1)" "$jobs_url")" 401
expect_eq "no item exists before an authorized job call" "$(pgsql -d "$pgrole" -c 'select count(*) from items' < /dev/null)" 0

post_job() { # <queue_id>
  curl -s -o /dev/null -w '%{http_code}' --max-time 10 -X POST -H 'Content-Type: application/json' \
    -H "Authorization: Bearer $jobs_secret" -d "$(job_body "$1")" "$jobs_url"
}
expect_eq "POST /_jobs/add-note with the bearer is 200" "$(post_job 01TESTQUEUEID00000000000001)" 200
expect_eq "one items row after the first delivery" "$(pgsql -d "$pgrole" -c "select count(*) from items where source = 'task'" < /dev/null)" 1
expect_eq "the same queue_id again is 200" "$(post_job 01TESTQUEUEID00000000000001)" 200
expect_eq "still one items row after the redelivery" "$(pgsql -d "$pgrole" -c "select count(*) from items where source = 'task'" < /dev/null)" 1

# ---- members: the table, the idempotent record and the prefix search, against the real Postgres ----
# gen_query <const name in db/queries.sql.go> <$1> [<$2> ...]: the shipped SQL text with its positional parameters
# filled (extracted from the generated code, never retyped).
gen_query() {
  local n="$1" sql
  shift
  shopt -u patsub_replacement 2> /dev/null || true # bash 5.2: an & in a replacement would expand to the match (a% upper bound)
  sql="$(awk -v n="$n" '$0 ~ "^const " n " = `" { f = 1; next } f && /^`$/ { exit } f { print }' "$here/internal/app/db/queries.sql.go")"
  [ -n "$sql" ] || { echo "FAIL: cannot read $n from db/queries.sql.go"; exit 1; }
  local i=1 v
  for v in "$@"; do
    sql="${sql//\$$i/$v}"
    i=$((i + 1))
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

# ---- web push destinations (migration 00004): staged migration over existing rows, then every constraint and the
# compare-and-set queries against the real Postgres ----

# goose_up <migration file>: the file's Up section (between "-- +goose Up" and "-- +goose Down") on stdout.
goose_up() { awk '/^-- \+goose Up/ { f = 1; next } /^-- \+goose Down/ { f = 0 } f { print }' "$1"; }

# Staged: a scratch database at the 00003 schema holding a discord and a webhook row, then 00004's Up on top.
stage="${pgrole}_stage"
out="$(pgsql <<< "CREATE DATABASE \"$stage\";")"
expect_out_has_text "$out" "CREATE DATABASE" "the scratch database for the staged migration was created"
for f in 00001_init 00002_phone_notifications 00003_members; do
  out="$(goose_up "$here/migrations/$f.sql" | pgsql -d "$stage")"
  case "$out" in *ERROR*) _fail "staged $f applied in the scratch database" "$out" ;; *) _pass ;; esac
done
pgsql -d "$stage" -c "INSERT INTO destinations (email, notifs_id, kind, label, hint) VALUES ('old@t.test', 11, 'discord', 'd', 'abc'), ('old@t.test', 12, 'webhook', 'w', 'xyz')" < /dev/null > /dev/null
out="$(goose_up "$here/migrations/00004_webpush_destinations.sql" | pgsql -d "$stage")"
case "$out" in *ERROR*) _fail "00004 Up applied over existing destination rows" "$out" ;; *) _pass ;; esac
expect_eq "both pre-existing rows survive 00004 with a NULL fingerprint" \
  "$(pgsql -d "$stage" -c "select count(*) from destinations where fingerprint is null and kind in ('discord', 'webhook')" < /dev/null)" 2
expect_eq "00004 Up leaves the data of the pre-existing rows unchanged" \
  "$(pgsql -d "$stage" -c "select string_agg(kind || ':' || notifs_id || ':' || label || ':' || hint, ',' order by id) from destinations" < /dev/null)" \
  "discord:11:d:abc,webhook:12:w:xyz"
pgsql -c "DROP DATABASE \"$stage\"" < /dev/null > /dev/null

# The app's own migrated database.
expect_eq "the destinations kind CHECK keeps its name destinations_kind_check" \
  "$(mdb -c "select count(*) from pg_constraint where conrelid = 'destinations'::regclass and conname = 'destinations_kind_check'")" 1
fp_a="$(printf 'a%.0s' $(seq 1 32))"
fp_b="$(printf 'b%.0s' $(seq 1 32))"
dest_ins() { # <email> <notifs_id> <kind> <label> <fingerprint or NULL>: the INSERT's psql output
  mdb -c "INSERT INTO destinations (email, notifs_id, kind, label, hint, fingerprint) VALUES ('$1', $2, '$3', '$4', 'h', $5)"
}
out="$(mdb -c "INSERT INTO destinations (email, notifs_id, kind, label, hint) VALUES ('old@t.test', 1, 'discord', 'd', 'abc')")"
expect_out_has_text "$out" "INSERT 0 1" "the previous binary's 5-column discord insert succeeds"
expect_eq "the 5-column insert stored a NULL fingerprint" "$(mdb -c "select count(*) from destinations where notifs_id = 1 and fingerprint is null")" 1
out="$(dest_ins wp@t.test 2 webpush iPhone "'$fp_a'")"
expect_out_has_text "$out" "INSERT 0 1" "a webpush row with a 32-hex fingerprint is accepted"
out="$(dest_ins wp@t.test 3 sms x NULL)"
expect_out_has_text "$out" 'violates check constraint "destinations_kind_check"' "kind sms is rejected"
out="$(dest_ins wp@t.test 3 webpush x NULL)"
expect_out_has_text "$out" 'violates check constraint "destinations_webpush_fingerprint_check"' "a webpush row without a fingerprint is rejected"
out="$(dest_ins wp@t.test 3 discord x "'$fp_b'")"
expect_out_has_text "$out" 'violates check constraint "destinations_webpush_fingerprint_check"' "a discord row with a fingerprint is rejected"
out="$(dest_ins wp@t.test 3 webpush x "'${fp_b^^}'")"
expect_out_has_text "$out" 'violates check constraint "destinations_fingerprint_check"' "an uppercase fingerprint is rejected"
out="$(dest_ins wp@t.test 3 webpush x "'${fp_b:1}'")"
expect_out_has_text "$out" 'violates check constraint "destinations_fingerprint_check"' "a 31-char fingerprint is rejected"
out="$(dest_ins wp@t.test 3 webpush x "'$fp_a'")"
expect_out_has_text "$out" 'duplicate key value violates unique constraint "destinations_email_fingerprint_idx"' "a duplicate (email, fingerprint) webpush row is rejected"
out="$(dest_ins other@t.test 4 webpush iPhone "'$fp_a'")"
expect_out_has_text "$out" "INSERT 0 1" "the same fingerprint for another email is accepted"
expect_eq "only the two accepted webpush rows exist" "$(mdb -c "select count(*) from destinations where kind = 'webpush'")" 2

# The shipped compare-and-set and replace queries (text read from the generated code, ids looked up, never retyped).
d_old="$(mdb -c "select id from destinations where notifs_id = 1")"
d_wp="$(mdb -c "select id from destinations where notifs_id = 2")"
cas_stale() { mdb -c "$(gen_query setOwnDestinationStale "$1" "$2" "'$3'" "$4")"; } # <stale> <id> <email> <notifs_id>
cas_delete() { mdb -c "$(gen_query deleteOwnDestination "$1" "'$2'" "$3")"; }       # <id> <email> <notifs_id>
expect_out_has_text "$(cas_stale true "$d_old" old@t.test 999)" "UPDATE 0" "SetOwnDestinationStale with a wrong notifs_id changes 0 rows"
expect_out_has_text "$(cas_stale true "$d_old" other@t.test 1)" "UPDATE 0" "SetOwnDestinationStale for another email changes 0 rows"
expect_eq "the row is still not stale after the refused writes" "$(mdb -c "select stale from destinations where id = $d_old")" f
expect_out_has_text "$(cas_stale true "$d_old" old@t.test 1)" "UPDATE 1" "SetOwnDestinationStale with the right notifs_id and email changes 1 row"
expect_eq "the row is stale after the accepted write" "$(mdb -c "select stale from destinations where id = $d_old")" t
expect_out_has_text "$(cas_delete "$d_old" old@t.test 999)" "DELETE 0" "DeleteOwnDestination with a wrong notifs_id deletes 0 rows"
expect_out_has_text "$(cas_delete "$d_old" other@t.test 1)" "DELETE 0" "DeleteOwnDestination for another email deletes 0 rows"
expect_out_has_text "$(cas_delete "$d_old" old@t.test 1)" "DELETE 1" "DeleteOwnDestination with the right notifs_id and email deletes 1 row"

upd_wp() { mdb -c "$(gen_query updateOwnWebPushDestination "$1" "'$2'" "'$3'" "'h2'" "$4" "'$5'")"; } # <notifs_id> <label> <fp> <id> <email>
mdb -c "INSERT INTO destinations (email, notifs_id, kind, label, hint) VALUES ('old@t.test', 5, 'discord', 'd', 'h')" > /dev/null
d_discord="$(mdb -c "select id from destinations where notifs_id = 5")"
out="$(upd_wp 50 renamed "$fp_b" "$d_discord" old@t.test)"
if grep -q "$fp_b" <<< "$out"; then _fail "UpdateOwnWebPushDestination on a discord row returned a row" "$out"; else _pass; fi
out="$(upd_wp 50 renamed "$fp_b" "$d_wp" other@t.test)"
if grep -q "$fp_b" <<< "$out"; then _fail "UpdateOwnWebPushDestination for another email's row returned a row" "$out"; else _pass; fi
expect_eq "the refused updates changed nothing" "$(mdb -c "select notifs_id || ':' || label from destinations where id = $d_wp")" "2:iPhone"
cas_stale true "$d_wp" wp@t.test 2 > /dev/null
expect_eq "the webpush row is stale (expired) before its replace" "$(mdb -c "select stale from destinations where id = $d_wp")" t
out="$(upd_wp 50 renamed "$fp_b" "$d_wp" wp@t.test)"
if grep -q "$fp_b" <<< "$out"; then _pass; else _fail "UpdateOwnWebPushDestination on the caller's own webpush row returned the row" "$out"; fi
expect_eq "the replace set notifs_id, label and fingerprint and cleared stale" \
  "$(mdb -c "select notifs_id || ':' || label || ':' || (fingerprint = '$fp_b')::text || ':' || stale::text from destinations where id = $d_wp")" "50:renamed:true:false"

fp_get() { mdb -c "$(gen_query getOwnWebPushByFingerprint "'$1'" "'$2'")"; } # <email> <fingerprint>
if grep -q "$d_wp|50|webpush" <<< "$(fp_get wp@t.test "$fp_b")"; then _pass; else _fail "GetOwnWebPushByFingerprint finds the caller's row" "$(fp_get wp@t.test "$fp_b")"; fi
expect_eq "GetOwnWebPushByFingerprint finds nothing for another email" "$(fp_get nobody@t.test "$fp_b")" ""
expect_eq "GetOwnWebPushByFingerprint finds nothing for an unknown fingerprint" "$(fp_get wp@t.test "$fp_a")" ""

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

# ---- flag-on mode: `notifs: true` with no notifs secret files ----
# A second image from a temp copy of the template whose app.yaml sets notifs: true (this adds a second docker build,
# up to the same 900 s timeout). Both containers use the app role (CONNECTION LIMIT 3), so the default-mode container
# is removed first and the two never share the role's connection budget. The 500 notify_unavailable answer for an
# authenticated request is proved by the run.go unit test; the image has no JWT minting, so only the 401 is asserted.

docker rm -fv "$APPC" > /dev/null 2>&1
if [ "$skip_flag_on" = 1 ]; then
  echo "test_image: flag-on build (notifs: true) SKIPPED: TEST_IMAGE_SKIP_FLAG_ON=1 (a live scaffold test's nested run)"
else
  mkdir -p "$flagdir"
  tar -C "$here" --exclude=node_modules --exclude=./web/dist -cf - . | tar -C "$flagdir" -xf - || { echo "FAIL: copying the template for the flag-on image"; exit 1; }
  printf '\nnotifs: true\n' >> "$flagdir/app.yaml"
  echo "test_image: docker build (flag-on, notifs: true)"
  if timeout 900 docker build --tag "$FLAGIMG" "$flagdir" > "$T_TMP/build-flag.txt" 2>&1; then
    _pass
  else
    echo "FAIL: docker build of the flag-on image"
    tail -n 60 "$T_TMP/build-flag.txt"
    exit 1
  fi
  IMG_DEFAULT="$IMG"
  IMG="$FLAGIMG"
  if ! run_app "$FLAGC" yes -e "ACCESS_AUD=$fake_aud" > "$T_TMP/run-flag-out" 2>&1; then
    IMG="$IMG_DEFAULT"
    echo "FAIL: docker run of the flag-on app"; cat "$T_TMP/run-flag-out"; exit 1
  fi
  IMG="$IMG_DEFAULT"
  flaghost="$(docker port "$FLAGC" "$port/tcp" | head -n 1)"
  [ -n "$flaghost" ] || { echo "FAIL: no published port for the flag-on container"; exit 1; }
  flagbase="http://$flaghost"
  started=$SECONDS
  healthy=0
  while [ $((SECONDS - started)) -lt 60 ]; do
    if [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$flagbase/healthz")" = 200 ]; then healthy=1; break; fi
    if [ "$(docker inspect --format '{{.State.Status}}' "$FLAGC" 2> /dev/null)" != running ]; then break; fi
    sleep 1
  done
  if [ "$healthy" -eq 1 ]; then
    _pass
  else
    _fail "the flag-on container (notifs: true, no secret files) is healthy within 60 s" "state: $(docker inspect --format '{{.State.Status}} exit={{.State.ExitCode}}' "$FLAGC" 2>&1); $(docker logs "$FLAGC" 2>&1 | tail -n 20)"
  fi
  expect_eq "POST /api/notify/ntfy without a JWT is 401 (flag on, no notifs secrets)" \
    "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'Content-Type: application/json' -d '{}' "$flagbase/api/notify/ntfy")" 401
  expect_eq "GET /api/me without a JWT is 401 (flag on)" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$flagbase/api/me")" 401
  docker rm -fv "$FLAGC" > /dev/null 2>&1
fi

# ---- missing Access settings make the container exit, not serve ----

if ! run_app "$NOAUDC" no > "$T_TMP/noaud-run" 2>&1; then
  echo "FAIL: docker run without ACCESS_AUD"; cat "$T_TMP/noaud-run"; exit 1
fi
exit_code="$(timeout 40 docker wait "$NOAUDC" 2> /dev/null)"
if [[ "$exit_code" =~ ^[0-9]+$ ]] && [ "$exit_code" -ne 0 ]; then _pass; else _fail "the container exits non-zero when ACCESS_AUD is unset" "docker wait gave '$exit_code'"; fi
if docker logs "$NOAUDC" 2>&1 | grep -q 'ACCESS_AUD'; then _pass; else _fail "the exit log names the missing ACCESS_AUD key" "$(docker logs "$NOAUDC" 2>&1 | tail -n 5)"; fi

t_finish
