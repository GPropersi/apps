#!/usr/bin/env bash
# test-class: docker
# test_image.sh: builds the final image and runs it the way platform/deploy/deploy.sh does, against a REAL Postgres and
# Redis (the pinned images from platform/data/compose.yaml, the Redis ACL rule from new-db.sh, the Postgres role with
# CONNECTION LIMIT 3).
#
# Proves: the image has exactly one exposed port equal to app.yaml `port`, no labels, a numeric non-root user,
# PYTHONDONTWRITEBYTECODE=1, a precompiled .pyc for every .py under /app and /venv, no devserver.py, tests or
# ACCESS_DEV_EMAIL under /app, and the schedule zone; the container answers /healthz within deploy's 60 s window and
# never logs a query string; `GET /` is 401 without a JWT and 200 text/html with the app's display name for a valid one
# (a fake Access certs server, see platform/testinstance/fakeaccess, signs it: the image trusts its throwaway CA through SSL_CERT_FILE);
# /static/htmx.min.js is served behind Access with `Cache-Control: no-cache` and an ETag (a matching If-None-Match is
# 304); the htmx CSP is exact; a form POST /notes is 401 without a JWT, 403 cross-origin or with neither Origin nor
# Sec-Fetch-Site (and writes no row) and 303 same-origin; /_jobs is 401 without credentials and runs the job once per
# queue_id; a queued task reaches Redis; the members index and escapes hold against the shipped SQL text; the app role
# holds at most 2 connections; the live pytest suite (-m live) passes against that Redis with none skipped; a
# `notifs: true` image is healthy and serves GET /notify; and the container exits non-zero when ACCESS_AUD is unset.
#
# fakeaccess (platform/testinstance/fakeaccess) is built in docker with the pinned golang image whose reference is read
# from the `build` stage of platform/jobs/Dockerfile (one pin), so no host Go is needed.
#
# Needs docker; without a usable docker daemon it skips with a loud notice and exits 0. REQUIRE_DOCKER=1 turns a skip
# into a failure (a skip is not a pass):
#   REQUIRE_DOCKER=1 bash templates/flask/test_image.sh > /tmp/claude/image.txt 2>&1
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
TESTIMG="$rid-img-test"
FAKEC="$rid-fakeaccess"
vol="$rid-redis-data"
sec="$(mktemp -d)"
flagdir="$(mktemp -d)"

cleanup() {
  docker rm -fv "$APPC" "$FLAGC" "$NOAUDC" "$FAKEC" "$PGC" "$RDC" "$rid-live" "$rid-gobuild" "$rid-probe" > /dev/null 2>&1
  docker network rm "$NET" > /dev/null 2>&1
  docker volume rm -f "$vol" > /dev/null 2>&1
  docker image rm -f "$IMG" "$FLAGIMG" "$TESTIMG" > /dev/null 2>&1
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
expect_eq "app.yaml memory_cap is 128m (the cap the image must boot under)" "$memcap" 128m
pgrole="${app//-/_}"

dflat="$T_TMP/compose-flat"
ys_flatten < "$platform_dir/data/compose.yaml" > "$dflat" || { echo "FAIL: platform/data/compose.yaml is outside the YAML subset"; exit 1; }
pgimg="$(ys_get "$dflat" services/postgres/image)"
rdimg="$(ys_get "$dflat" services/redis/image)"
[ -n "$pgimg" ] && [ -n "$rdimg" ] || { echo "FAIL: cannot read the postgres and redis images from compose.yaml"; exit 1; }
mapfile -t flags < <(awk '/^  redis:/{r=1} r&&/^    command:/{c=1;next} c&&/^      - /{sub(/^      - /,""); gsub(/"/,""); print; next} c{exit}' "$platform_dir/data/compose.yaml")
[ "${#flags[@]}" -ge 8 ] || { echo "FAIL: cannot read the redis command flags from compose.yaml (got ${#flags[@]})"; exit 1; }

# The golang builder for fakeaccess: the reference of the `build` stage in platform/jobs/Dockerfile (never a second copy).
goimg="$(awk '/^FROM golang:[^ ]+ AS build$/ { print $2; exit }' "$platform_dir/jobs/Dockerfile")"
[[ "$goimg" =~ ^golang:[0-9.]+@sha256:[0-9a-f]{64}$ ]] || { echo "FAIL: cannot read the golang builder reference from platform/jobs/Dockerfile (got '$goimg')"; exit 1; }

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
pull_if_missing "$goimg"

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
imgenv="$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$IMG")"
if grep -qx 'PYTHONDONTWRITEBYTECODE=1' <<< "$imgenv"; then _pass; else _fail "the image env has PYTHONDONTWRITEBYTECODE=1" "$imgenv"; fi

# One walk over /app and /venv inside the image: every .py has a matching precompiled .pyc (compileall ran in the final
# stage; nothing is compiled at runtime on a read-only rootfs).
pyc_script="$(cat << 'PY'
import os
import sys

tag = sys.implementation.cache_tag
total = 0
missing = []
for top in ("/app", "/venv"):
    for dirpath, _dirs, files in os.walk(top):
        for name in files:
            if name.endswith(".py"):
                total += 1
                pyc = os.path.join(dirpath, "__pycache__", name[:-3] + "." + tag + ".pyc")
                if not os.path.isfile(pyc):
                    missing.append(os.path.join(dirpath, name))
print("py_total=%d" % total)
print("py_missing=%d" % len(missing))
for path in missing[:5]:
    print("missing: " + path)
PY
)"
pyc_out="$(docker run --rm --name "$rid-probe" --network none --read-only --entrypoint python "$IMG" -c "$pyc_script" 2>&1)"
pyc_total="$(sed -n 's/^py_total=//p' <<< "$pyc_out")"
if [[ "$pyc_total" =~ ^[0-9]+$ ]] && [ "$pyc_total" -ge 100 ]; then _pass; else _fail "the walk of /app and /venv found .py files" "$pyc_out"; fi
expect_eq "every .py in /app and /venv has a precompiled .pyc" "$(sed -n 's/^py_missing=//p' <<< "$pyc_out")" 0
if grep -q '^missing: ' <<< "$pyc_out"; then _fail "no .py lacks its .pyc" "$(grep '^missing: ' <<< "$pyc_out")"; fi

# No dev entrypoint, no tests and no ACCESS_DEV_EMAIL byte string anywhere under /app.
dev_script="$(cat << 'PY'
import os

hits = []
for dirpath, dirs, files in os.walk("/app"):
    for name in dirs:
        if name in ("tests", "test"):
            hits.append("dir " + os.path.join(dirpath, name))
    for name in files:
        path = os.path.join(dirpath, name)
        if name.startswith("devserver"):
            hits.append("file " + path)
        with open(path, "rb") as handle:
            if b"ACCESS_DEV_EMAIL" in handle.read():
                hits.append("bytes " + path)
print("dev_hits=%d" % len(hits))
for hit in hits[:5]:
    print(hit)
PY
)"
dev_out="$(docker run --rm --name "$rid-probe" --network none --read-only --entrypoint python "$IMG" -c "$dev_script" 2>&1)"
out="$dev_out"
expect_eq "no devserver.py, tests or ACCESS_DEV_EMAIL byte string under /app" "$(sed -n 's/^dev_hits=//p' <<< "$dev_out")" 0
out=""

zone_out="$(docker run --rm --name "$rid-probe" --network none --read-only --entrypoint python "$IMG" -c 'from zoneinfo import ZoneInfo; print("zone=" + ZoneInfo("America/Los_Angeles").key)' 2>&1)"
expect_eq "ZoneInfo(America/Los_Angeles) loads inside the image" "$zone_out" "zone=America/Los_Angeles"

static_out="$(docker run --rm --name "$rid-probe" --network none --read-only --entrypoint ls "$IMG" /app/app/static 2>&1)"
for static_file in htmx.min.js app.js app.css; do
  if grep -qx "$static_file" <<< "$static_out"; then _pass; else _fail "the image carries /app/app/static/$static_file" "$static_out"; fi
done

# The shipped SQL text (extracted from the image, never retyped) for the members checks below.
shipped_sql() { docker run --rm --name "$rid-probe" --network none --read-only --entrypoint python "$IMG" -c "from app import store; print(store.$1)" 2>&1; }
sql_record="$(shipped_sql _RECORD_MEMBER)"
sql_search="$(shipped_sql _SEARCH_MEMBERS)"
[[ "$sql_record" == INSERT\ INTO\ members* ]] && [[ "$sql_search" == SELECT\ email\ FROM\ members* ]] || { echo "FAIL: cannot read the members SQL from the image"; echo "$sql_record"; echo "$sql_search"; exit 1; }

# ---- the fake Cloudflare Access binary, built in the pinned golang image (no host Go) ----
# The shared module is platform/testinstance/fakeaccess: its binary is stdlib only, so the build needs no module
# download (the go.mod requires serve its verifier test only); HOME and GOCACHE point at /tmp because the build runs as
# the invoking user, not root.

mkdir -p "$T_TMP/fa-src" "$T_TMP/fa-out"
fa_mod="$platform_dir/testinstance/fakeaccess"
cp "$fa_mod/go.mod" "$fa_mod/go.sum" "$fa_mod/main.go" "$fa_mod/fakeaccess.go" "$T_TMP/fa-src/"
chmod 755 "$T_TMP/fa-out"
if ! docker run --rm --name "$rid-gobuild" --network none --memory 1g --memory-swap 1g --pids-limit 512 --user "$(id -u):$(id -g)" \
  -e HOME=/tmp -e GOCACHE=/tmp/gocache -e CGO_ENABLED=0 -e GOTOOLCHAIN=local \
  -v "$T_TMP/fa-src:/src:ro" -v "$T_TMP/fa-out:/out" -w /src "$goimg" go build -trimpath -o /out/fakeaccess . > "$T_TMP/fake-build.txt" 2>&1; then
  echo "FAIL: building platform/testinstance/fakeaccess in $goimg"; cat "$T_TMP/fake-build.txt"; exit 1
fi
[ -x "$T_TMP/fa-out/fakeaccess" ] || { echo "FAIL: the fakeaccess build produced no binary"; exit 1; }
cp "$T_TMP/fa-out/fakeaccess" "$T_TMP/fakeaccess"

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
docker run -d --name "$RDC" --network "$NET" -v "$vol:/data" "$rdimg" "${flags[@]}" > /dev/null || { echo "FAIL: redis start"; exit 1; }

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
team_domain="placeholder.cloudflareaccess.com"
viewer_email="img-viewer@t.test"

# ---- a fake Cloudflare Access: certs over TLS for the team domain (its own throwaway CA) and one signed JWT ----
# It runs on the app network under the team domain's name, so the image resolves and verifies it like the real one; the
# app container trusts only that CA (SSL_CERT_FILE, below). Nothing here ever leaves the docker network.

mkdir -p "$sec/fake" "$sec/ca"
chmod 755 "$sec" "$sec/fake" "$sec/ca"
docker run -d --name "$FAKEC" --network "$NET" --network-alias "$team_domain" --user "$(id -u):$(id -g)" \
  -v "$T_TMP/fakeaccess:/fakeaccess:ro" -v "$sec/fake:/out" --entrypoint /fakeaccess "$pgimg" \
  standalone -team "$team_domain" -aud "$fake_aud" -email "$viewer_email" -out /out > /dev/null || { echo "FAIL: fakeaccess start"; exit 1; }
ready=0
for _ in $(seq 1 30); do
  if [ -s "$sec/fake/ca.pem" ] && [ -s "$sec/fake/jwt" ]; then ready=1; break; fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then echo "FAIL: fakeaccess did not become ready"; docker logs "$FAKEC" 2>&1 | tail -n 15; exit 1; fi
cp "$sec/fake/ca.pem" "$sec/ca/ca.pem"
chmod 644 "$sec/ca/ca.pem"
jwt="$(cat "$sec/fake/jwt")"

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
    -v "$sec/ca:/run/platform/ca:ro" -e "SSL_CERT_FILE=/run/platform/ca/ca.pem" \
    -e "ACCESS_TEAM_DOMAIN=$team_domain" \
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

# A query string must never reach the logs: gunicorn runs with no access log and the app's request log records the path
# only. (An unauthenticated /members request is answered 401 before the handler, so the signed-in one below is the proof.)
secret_q="qs$(rand 12)"
curl -s -o /dev/null --max-time 5 "$base/healthz?token=$secret_q"
curl -s -o /dev/null --max-time 5 "$base/members?q=$secret_q"

# ---- unauthenticated probes ----

hdrs="$T_TMP/root-headers"
body="$T_TMP/root-body"
expect_eq "GET / without a JWT is 401" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$base/")" 401
expect_eq "GET /static/htmx.min.js without a JWT is 401 (static files sit behind Access too)" \
  "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$base/static/htmx.min.js")" 401
# notifs absent in app.yaml and no notifs secret files mounted: the app is healthy (above) and Access still gates the
# notify path with 401. Access precedes routing, so this proves gating only; route absence is covered by the unit tests.
expect_eq "POST /notify/ntfy without a JWT is 401 (flag absent, no notifs secrets)" \
  "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'Content-Type: application/x-www-form-urlencoded' -d '' "$base/notify/ntfy")" 401
expect_eq "POST /notes without a JWT is 401" \
  "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'Content-Type: application/x-www-form-urlencoded' -d 'text=x' "$base/notes")" 401
expect_eq "no note exists after the unauthenticated post" "$(pgsql -d "$pgrole" -c "select count(*) from items where source = 'user'" < /dev/null)" 0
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
# gen_query <sql text with %s placeholders> <arg> [<arg> ...]: the shipped SQL (read from the image above) with its
# placeholders filled in order.
gen_query() {
  local sql="$1" v
  shift
  shopt -u patsub_replacement 2> /dev/null || true # bash 5.2: an & in a replacement would expand to the match (a& upper bound)
  for v in "$@"; do
    sql="${sql/'%s'/$v}"
  done
  printf '%s' "$sql"
}
# prepare_explain <PREPARE parameter types> <EXECUTE arguments>: one psql session that forces a generic plan over the
# shipped search statement with its parameters intact ($1..$4), then prints the EXPLAIN EXECUTE plan.
prepare_explain() {
  local sql="$sql_search" i ph
  shopt -u patsub_replacement 2> /dev/null || true
  for i in 1 2 3 4; do
    ph="\$$i"
    sql="${sql/'%s'/$ph}"
  done
  printf 'SET enable_seqscan = off;\nSET plan_cache_mode = force_generic_plan;\nPREPARE stmt (%s) AS %s;\nEXPLAIN EXECUTE stmt(%s);\n' "$1" "$sql" "$2" \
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
out=""
mdb -c "$(gen_query "$sql_record" "'rec@t.test'")" > /dev/null
mdb -c "$(gen_query "$sql_record" "'rec@t.test'")" > /dev/null
expect_eq "record_member twice leaves one row" "$(mdb -c "select count(*) from members where email = 'rec@t.test'")" 1

expect_eq "the members table holds only the recorded row before the search seeds (the searches assume no other rows)" "$(mdb -c "select count(*) from members")" 1
mdb -c "INSERT INTO members (email) VALUES ('a_x@t.test'), ('a%x@t.test'), ('a${bs}x@t.test'), ('ab@t.test'), ('ac@t.test'), ('viewer@t.test'), ('vi@t.test')" > /dev/null
search_members() { # <prefix> <upper> <viewer> <max rows>
  mdb -c "$(gen_query "$sql_search" "'$1'" "'$2'" "'$3'" "$4")" | paste -sd ',' -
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
plan="$(prepare_explain 'text, text, text, int' "'ab', 'ac', 'nobody@t.test', 8")"
if grep -q members_email_prefix_idx <<< "$plan"; then _pass; else _fail "the prepared search (generic plan) uses members_email_prefix_idx" "$plan"; fi

# ---- signed-in probes: the fake Access JWT against the real image, strict headers and the form guard ----

jwt_h="Cf-Access-Jwt-Assertion: $jwt"
form_ct='Content-Type: application/x-www-form-urlencoded'
code="$(curl -s -D "$hdrs" -o "$body" -w '%{http_code}' --max-time 10 -H "$jwt_h" "$base/")"
expect_eq "GET / with a JWT is 200" "$code" 200
if grep -qi '^content-type: text/html' "$hdrs"; then _pass; else _fail "GET / is text/html" "$(cat "$hdrs")"; fi
expect_out_has_text "$(cat "$body")" "$app" "GET / names the app (display name from app.yaml)"
expect_out_has_text "$(cat "$body")" '/static/htmx.min.js' "GET / loads the vendored htmx"
csp="default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'"
if grep -qixF "content-security-policy: $csp" <(tr -d '\r' < "$hdrs"); then _pass; else _fail "GET / carries the exact Content-Security-Policy" "$(cat "$hdrs")"; fi
if grep -qi '^x-content-type-options: nosniff' "$hdrs"; then _pass; else _fail "GET / carries X-Content-Type-Options: nosniff" "$(cat "$hdrs")"; fi
if grep -qi '^referrer-policy: same-origin' "$hdrs"; then _pass; else _fail "GET / carries Referrer-Policy: same-origin" "$(cat "$hdrs")"; fi
if grep -qi '^cache-control: no-store' "$hdrs"; then _pass; else _fail "GET / is Cache-Control: no-store" "$(cat "$hdrs")"; fi
expect_eq "the signed-in call recorded the viewer as a member" "$(mdb -c "select count(*) from members where email = '$viewer_email'")" 1

# The committed static files: served from /app/app/static in the image (a package-relative path, so the cwd does not
# matter), no-cache with a strong ETag, and a matching If-None-Match is a 304.
code="$(curl -s -D "$hdrs" -o /dev/null -w '%{http_code}' --max-time 5 -H "$jwt_h" "$base/static/htmx.min.js")"
expect_eq "GET /static/htmx.min.js with a JWT is 200" "$code" 200
if grep -qix 'cache-control: no-cache' <(tr -d '\r' < "$hdrs"); then _pass; else _fail "GET /static/htmx.min.js is Cache-Control: no-cache" "$(cat "$hdrs")"; fi
etag="$(tr -d '\r' < "$hdrs" | sed -n 's/^[Ee][Tt][Aa][Gg]: //p' | head -n 1)"
if [[ "$etag" =~ ^\"[0-9a-f]{64}\"$ ]]; then _pass; else _fail "GET /static/htmx.min.js carries a strong sha256 ETag" "got '$etag'"; fi
expect_eq "GET /static/htmx.min.js with a matching If-None-Match is 304" \
  "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H "$jwt_h" -H "If-None-Match: $etag" "$base/static/htmx.min.js")" 304
expect_eq "GET /static/app.js with a JWT is 200" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H "$jwt_h" "$base/static/app.js")" 200
expect_eq "GET /static/none-missing.js with a JWT is 404" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H "$jwt_h" "$base/static/none-missing.js")" 404

host="${base#http://}"
expect_eq "a cross-origin POST /notes with a JWT is 403" \
  "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H "$jwt_h" -H "$form_ct" -H 'Origin: https://evil.example.test' -H 'Sec-Fetch-Site: cross-site' -d 'text=evil' "$base/notes")" 403
expect_eq "a POST /notes with a JWT and neither Origin nor Sec-Fetch-Site is 403 (fail closed)" \
  "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H "$jwt_h" -H "$form_ct" -d 'text=evil' "$base/notes")" 403
expect_eq "no note was written by the refused posts" "$(pgsql -d "$pgrole" -c "select count(*) from items where source = 'user'" < /dev/null)" 0
expect_eq "a same-origin POST /notes with a JWT is 303" \
  "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H "$jwt_h" -H "$form_ct" -H "Origin: https://$host" -H 'Sec-Fetch-Site: same-origin' -d 'text=from-the-image-test' "$base/notes")" 303
expect_eq "the same-origin post wrote exactly one note" "$(pgsql -d "$pgrole" -c "select count(*) from items where source = 'user' and text = 'from-the-image-test' and created_by = '$viewer_email'" < /dev/null)" 1
expect_eq "POST /tasks with a JWT (no JavaScript) is 303" \
  "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H "$jwt_h" -H "$form_ct" -H "Origin: https://$host" -H 'Sec-Fetch-Site: same-origin' -d '' "$base/tasks")" 303
expect_eq "the queued task reached the app's Redis queue" "$(rdadmin LLEN "${app}:jobs:queue")" 1

conns="$(pgsql -c "select count(*) from pg_stat_activity where usename = '$pgrole'" < /dev/null)"
if [[ "$conns" =~ ^[0-9]+$ ]] && [ "$conns" -ge 1 ] && [ "$conns" -le 2 ]; then _pass; else _fail "the app role holds 1 or 2 connections (at most 2)" "got '$conns'"; fi

# An authenticated request that reaches the members handler with a query string, then the logs: the term must not appear.
expect_eq "GET /members?q= with a JWT is 200" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H "$jwt_h" "$base/members?q=$secret_q")" 200
app_logs="$(docker logs "$APPC" 2>&1)"
if grep -qF "$secret_q" <<< "$app_logs"; then _fail "a request's query string reached the container logs"; else _pass; fi
expect_out_has_text "$app_logs" "server ready" "the startup log reports the server ready"
expect_out_has_text "$app_logs" "path='/members'" "the request log records the path (so the absence of the query is meaningful)"

# ---- the live pytest suite against the same Redis, in the py-test image on the test network ----
# The tests FLUSHALL the throwaway Redis, so they run after every probe above that reads Redis. A skip is not a pass.

echo "test_image: docker build --target py-test"
if timeout 900 docker build --target py-test --tag "$TESTIMG" "$here" > "$T_TMP/build-pytest.txt" 2>&1; then
  _pass
else
  echo "FAIL: docker build of the py-test stage"
  tail -n 60 "$T_TMP/build-pytest.txt"
  exit 1
fi
echo "test_image: pytest -m live against $rdimg"
if timeout 600 docker run --rm --name "$rid-live" --network "$NET" --memory 512m --memory-swap 512m --pids-limit 256 \
  --read-only --tmpfs /tmp:mode=1777 --user "$(id -u):$(id -g)" -v "$here:/src:ro" -w /src \
  -e PYTHONDONTWRITEBYTECODE=1 -e HOME=/tmp \
  -e "TLIVE_ADDR=$RDC:6379" -e "TLIVE_ADMIN_PW=$redis_admin_pw" -e "TLIVE_APP=$app" -e "TLIVE_APP_PW=$redis_app_pw" -e TLIVE_ALLOW_FLUSH=1 \
  "$TESTIMG" /venv/bin/python -m pytest -p no:cacheprovider -rs -m live appplatform/tests > "$T_TMP/pytest-live.txt" 2>&1; then
  _pass
else
  _fail "pytest -m live (a test failed or the run broke)" "$(grep -E '^(E  |FAILED|ERROR|[a-z_/]+\.py:[0-9]+: )' "$T_TMP/pytest-live.txt" | head -n 30; echo '--- tail ---'; tail -n 5 "$T_TMP/pytest-live.txt")"
fi
if grep -qiE '(^SKIPPED|[0-9]+ skipped)' "$T_TMP/pytest-live.txt"; then _fail "a live test was skipped (a skip is not a pass)" "$(grep -iE 'SKIPPED|skipped' "$T_TMP/pytest-live.txt")"; fi
live_passed="$(sed -n 's/.* \([0-9][0-9]*\) passed.*/\1/p' "$T_TMP/pytest-live.txt" | tail -n 1)"
echo "test_image: ${live_passed:-0} live tests passed"
if [[ "$live_passed" =~ ^[0-9]+$ ]] && [ "$live_passed" -ge 4 ]; then _pass; else _fail "fewer than 4 live tests passed (${live_passed:-0}): the live tests did not really run" "$(tail -n 15 "$T_TMP/pytest-live.txt")"; fi

# ---- flag-on mode: `notifs: true` with no notifs secret files ----
# A second image from a temp copy of the template whose app.yaml sets notifs: true (this adds a second docker build,
# up to the same 900 s timeout). Both containers use the app role (CONNECTION LIMIT 3), so the default-mode container
# is removed first and the two never share the role's connection budget. The image has no way to mint a JWT for an
# arbitrary route beyond the fake Access one, so the notify answer for an authenticated request is left to the unit tests;
# here only the 401, the healthy start and the 200 of the phone page GET /notify are asserted.

docker rm -fv "$APPC" > /dev/null 2>&1
if [ "$skip_flag_on" = 1 ]; then
  echo "test_image: flag-on build (notifs: true) SKIPPED: TEST_IMAGE_SKIP_FLAG_ON=1 (a live scaffold test's nested run)"
else
  mkdir -p "$flagdir"
  tar -C "$here" -cf - . | tar -C "$flagdir" -xf - || { echo "FAIL: copying the template for the flag-on image"; exit 1; }
  # The copy is made under the caller's umask (the suite runner may use 077); the files are baked into the image with these
  # modes and the container runs as 65532, so make them world-readable like a checkout.
  chmod -R a+rX "$flagdir" || { echo "FAIL: chmod of the flag-on copy"; exit 1; }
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
  expect_eq "POST /notify/ntfy without a JWT is 401 (flag on, no notifs secrets)" \
    "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H "$form_ct" -d '' "$flagbase/notify/ntfy")" 401
  expect_eq "GET / without a JWT is 401 (flag on)" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$flagbase/")" 401
  # With a JWT the notify page exists (an unknown path with the flag off). Reading the phone state needs no notifier, so
  # GET /notify answers 200 even with no notifs secret files.
  expect_eq "GET /notify with a JWT is 200 (flag on, no notifs secrets)" \
    "$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -H "$jwt_h" "$flagbase/notify")" 200
  docker rm -fv "$FLAGC" > /dev/null 2>&1
fi

# ---- missing Access settings make the container exit, not serve ----

if ! run_app "$NOAUDC" no > "$T_TMP/noaud-run" 2>&1; then
  echo "FAIL: docker run without ACCESS_AUD"; cat "$T_TMP/noaud-run"; exit 1
fi
exit_code="$(timeout 40 docker wait "$NOAUDC" 2> /dev/null)"
if [[ "$exit_code" =~ ^[0-9]+$ ]] && [ "$exit_code" -ne 0 ]; then _pass; else _fail "the container exits non-zero when ACCESS_AUD is unset" "docker wait gave '$exit_code'"; fi
noaud_logs="$(docker logs "$NOAUDC" 2>&1)"
if grep -qF 'ACCESS_AUD' <<< "$noaud_logs"; then _pass; else _fail "the exit log names the missing ACCESS_AUD key" "$(tail -n 5 <<< "$noaud_logs")"; fi

t_finish
