#!/usr/bin/env bash
# test-class: docker
# The status image as deployed (Docker-gated): builds platform/status/Dockerfile, then runs the page the way compose.yaml
# does (uid 65532, read-only root, every capability dropped, no-new-privileges, 48m, inputs as read-only directories)
# with a fake Access audience, and asserts:
#   - the page exits non-zero when its copy of access.env is absent (and the error names the file);
#   - no JWT is 401 with the "Sign-in required" body, /healthz is 200, the CSP header is set;
#   - the process runs as uid 65532 and the root filesystem is read-only;
#   - the alerter image run as uid 65532 with --group-add 64324 reads a hub key directory that is 0750 and group-owned by
#     64324, and the same run without the group logs "no key" (so the group is what grants the access).
# No real Access certs are fetched: the verifier is lazy, and a request without a JWT never reaches it.
#
# Without Docker the test skips loudly (exit 0) unless REQUIRE_DOCKER=1, which makes a missing Docker a failure.
#   REQUIRE_DOCKER=1 bash platform/status/test_status_image.sh > /tmp/claude/status-image.txt 2>&1
# A registry pull error or `go mod download` failure is a network problem, not an image bug.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
name="$(basename "$0")"
tag_prefix="psimg-$$-$RANDOM"
image_tag="$tag_prefix-status"
builder_tag="$tag_prefix-builder"
page_ctr="$tag_prefix-page"
alerter_ctr="$tag_prefix-alerter"
noaccess_ctr="$tag_prefix-noaccess"
badgroup_ctr="$tag_prefix-badgroup"
tmp=""
rc=0

# dk: every docker call is bounded (DK_TIMEOUT seconds, default 120; builds pass 900), so a wedged daemon names its step
# instead of hanging the suite.
dk() { timeout -k 5 "${DK_TIMEOUT:-120}" docker "$@"; }

# shellcheck disable=SC2329  # invoked by the EXIT trap
cleanup() {
  dk rm -f "$page_ctr" "$alerter_ctr" "$noaccess_ctr" "$badgroup_ctr" > /dev/null 2>&1
  # the fixture key directory was chowned to root:64324 by a container; hand it back so rm -rf can remove it
  if [ -n "$tmp" ] && [ -d "$tmp/keys-in" ]; then
    dk run --rm --user 0:0 --entrypoint sh -v "$tmp/keys-in:/d" "$builder_tag" -c "chown -R $(id -u):$(id -g) /d" > /dev/null 2>&1
  fi
  dk rmi -f "$image_tag" "$builder_tag" > /dev/null 2>&1
  [ -z "$tmp" ] || rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; [ -z "${2:-}" ] || printf '  %s\n' "$2"; rc=1; }

if ! command -v docker > /dev/null 2>&1 || ! docker info > /dev/null 2>&1; then
  if [ "${REQUIRE_DOCKER:-0}" = 1 ]; then
    echo "FAIL: $name: docker is not available and REQUIRE_DOCKER=1"
    exit 1
  fi
  echo "SKIP: $name: docker is not available (set REQUIRE_DOCKER=1 to make this a failure)"
  exit 0
fi
command -v curl > /dev/null 2>&1 || { echo "FAIL: $name: curl is required"; exit 1; }

tmp="$(mktemp -d)" || { echo "FAIL: $name: mktemp failed"; exit 1; }
chmod 755 "$tmp"

# ---- build (the final image, and the builder stage for its root shell, used only to set file ownership) ----
if DK_TIMEOUT=900 dk build --build-arg VERSION=test -t "$image_tag" "$here" > "$tmp/build.log" 2>&1; then
  pass "the image builds from platform/status"
else
  echo "FAIL: the image does not build (a path under COPY that does not exist is the usual cause; a pull error is a network problem)"
  tail -n 25 "$tmp/build.log"
  exit 1
fi
if ! DK_TIMEOUT=900 dk build --target build -t "$builder_tag" "$here" > "$tmp/build-builder.log" 2>&1; then
  echo "FAIL: the builder stage does not build"
  tail -n 25 "$tmp/build-builder.log"
  exit 1
fi

# run_page <access dir> [docker run flags...]: the page as compose runs it, name $page_ctr.
run_page() {
  local access="$1"
  shift
  dk run --name "$page_ctr" --user 65532:65532 --read-only --tmpfs /tmp --cap-drop ALL \
    --security-opt no-new-privileges:true --memory 48m \
    -v "$tmp/status:/var/lib/platform/status:ro" -v "$tmp/backup:/var/lib/platform/backup-status:ro" \
    -v "$tmp/jobs:/var/lib/platform/jobs-status:ro" -v "$access:/etc/platform/status-page:ro" \
    -e PLATFORM_DOMAIN=example.test "$@" "$image_tag" serve
}

mkdir -p "$tmp/status" "$tmp/backup" "$tmp/jobs" "$tmp/access-empty" "$tmp/access" "$tmp/state" "$tmp/keys-in" "$tmp/keys-empty"
chmod 755 "$tmp/status" "$tmp/backup" "$tmp/jobs" "$tmp/access-empty" "$tmp/access" "$tmp/keys-in" "$tmp/keys-empty"
chmod 777 "$tmp/state"
printf 'ACCESS_TEAM_DOMAIN=fake-team.cloudflareaccess.com\nACCESS_AUD=fake-audience-tag\n' > "$tmp/access/access.env"
chmod 644 "$tmp/access/access.env"

# ---- no access.env: exits non-zero, naming the file ----
page_out="$(DK_TIMEOUT=60 dk run --name "$noaccess_ctr" --user 65532:65532 --read-only --cap-drop ALL \
  -v "$tmp/access-empty:/etc/platform/status-page:ro" "$image_tag" serve 2>&1)"
page_rc=$?
if [ "$page_rc" -ne 0 ] && [ "$page_rc" -ne 124 ] && grep -qF 'access.env' <<<"$page_out"; then
  pass "the page exits non-zero without access.env and names the file"
else
  fail "the page must exit non-zero without access.env and name it (rc=$page_rc)" "$page_out"
fi

# ---- the page as deployed ----
if ! run_page "$tmp/access" -d -p 127.0.0.1::8080 > "$tmp/page-run.log" 2>&1; then
  fail "the page container did not start" "$(cat "$tmp/page-run.log")"
  exit 1
fi
port="$(dk port "$page_ctr" 8080/tcp 2> /dev/null | head -n 1 | sed 's/.*://')"
[ -n "$port" ] || { fail "docker did not report the published port of the page container"; exit 1; }
base="http://127.0.0.1:$port"
ready=0
for _ in $(seq 1 40); do
  if [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$base/healthz")" = 200 ]; then ready=1; break; fi
  sleep 0.5
done
if [ "$ready" = 1 ]; then
  pass "/healthz answers 200"
else
  fail "/healthz did not answer 200 within 20 s" "$(dk logs "$page_ctr" 2>&1 | tail -n 10)"
fi

code="$(curl -s -o "$tmp/root-body" -w '%{http_code}' --max-time 5 "$base/")"
if [ "$code" = 401 ] && grep -qF 'Sign-in required' "$tmp/root-body"; then
  pass "no JWT on / is 401 with the sign-in body"
else
  fail "no JWT on / must be 401 'Sign-in required' (got $code)" "$(head -c 200 "$tmp/root-body")"
fi
code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$base/api/status")"
if [ "$code" = 401 ]; then
  pass "no JWT on /api/status is 401"
else
  fail "no JWT on /api/status must be 401 (got $code)"
fi
code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H 'Cf-Access-Jwt-Assertion: not.a.jwt' "$base/")"
if [ "$code" = 401 ]; then
  pass "a garbage JWT is 401"
else
  fail "a garbage JWT must be 401 (got $code)"
fi

headers="$(curl -s -D - -o /dev/null --max-time 5 "$base/healthz")"
if grep -qiF "content-security-policy: default-src 'self'" <<<"$headers"; then
  pass "the CSP header is set"
else
  fail "the Content-Security-Policy header is missing" "$headers"
fi

uids="$(dk top "$page_ctr" 2> /dev/null | awk 'NR > 1 { print $1 }' | sort -u | tr '\n' ' ')"
if [ "$uids" = "65532 " ]; then pass "the page runs as uid 65532"; else fail "the page must run as uid 65532 (got: $uids)"; fi
if [ "$(dk inspect --format '{{.Config.User}}' "$image_tag")" = "65532:65532" ]; then
  pass "the image declares USER 65532:65532"
else
  fail "the image must declare USER 65532:65532"
fi
if [ "$(dk inspect --format '{{.HostConfig.ReadonlyRootfs}}' "$page_ctr")" = true ]; then
  pass "the root filesystem is read-only"
else
  fail "the root filesystem must be read-only"
fi
if dk exec "$page_ctr" /status healthcheck page > "$tmp/hc-page.log" 2>&1; then
  pass "status healthcheck page passes inside the distroless image"
else
  fail "status healthcheck page must pass against the running page" "$(cat "$tmp/hc-page.log")"
fi
dk rm -f "$page_ctr" > /dev/null 2>&1

# ---- the alerter reads the hub key directory (root:64324 0750, files 0640) only through group_add ----
# Fake values only: the four key files hold placeholders, never a real key.
printf 'dak_fake_key_for_the_image_test\n' > "$tmp/keys-in/notifs-key"
printf 'fake-client-id.access\n' > "$tmp/keys-in/notifs-access-client-id"
printf 'fake-client-secret\n' > "$tmp/keys-in/notifs-access-client-secret"
printf 'https://hub.example.invalid\n' > "$tmp/keys-in/notifs-base-url"
if ! dk run --rm --user 0:0 --entrypoint sh -v "$tmp/keys-in:/d" "$builder_tag" \
  -c 'chown 0:64324 /d /d/notifs-key /d/notifs-access-client-id /d/notifs-access-client-secret /d/notifs-base-url && chmod 0750 /d && chmod 0640 /d/notifs-key /d/notifs-access-client-id /d/notifs-access-client-secret /d/notifs-base-url' > "$tmp/chown.log" 2>&1; then
  fail "could not set the ownership of the fixture key directory" "$(cat "$tmp/chown.log")"
  exit 1
fi

# run_alerter <container> <key dir> [docker run flags...]
run_alerter() {
  local ctr="$1" dir="$2"
  shift 2
  dk run --name "$ctr" -d --user 65532:65532 "$@" --read-only --tmpfs /tmp --cap-drop ALL \
    --security-opt no-new-privileges:true --memory 32m --network none \
    -v "$tmp/status:/var/lib/platform/status:ro" -v "$tmp/backup:/var/lib/platform/backup-status:ro" \
    -v "$tmp/jobs:/var/lib/platform/jobs-status:ro" -v "$tmp/state:/var/lib/platform/status-state" \
    -v "$dir:/var/lib/platform/notifs:ro" "$image_tag" alert
}

if run_alerter "$alerter_ctr" "$tmp/keys-in" --group-add 64324 > "$tmp/alerter-run.log" 2>&1; then
  started=0
  for _ in $(seq 1 40); do
    if dk logs "$alerter_ctr" 2>&1 | grep -qF 'alert start'; then started=1; break; fi
    sleep 0.5
  done
  if [ "$started" = 1 ] && ! dk logs "$alerter_ctr" 2>&1 | grep -qF 'no key'; then
    pass "the alerter (uid 65532, --group-add 64324) reads the key directory (no 'no key' line)"
    # The first tick writes the heartbeat; the healthcheck passes once it exists.
    hc_ok=0
    for _ in $(seq 1 20); do
      if dk exec "$alerter_ctr" /status healthcheck alerter > "$tmp/hc-alerter.log" 2>&1; then hc_ok=1; break; fi
      sleep 0.5
    done
    if [ "$hc_ok" = 1 ]; then
      pass "status healthcheck alerter passes inside the distroless image once the heartbeat is written"
    else
      fail "status healthcheck alerter must pass against the running alerter" "$(cat "$tmp/hc-alerter.log")"
    fi
  else
    fail "the alerter must read a 0750 key directory group-owned by 64324 through --group-add 64324" "$(dk logs "$alerter_ctr" 2>&1 | tail -n 10)"
  fi
else
  fail "the alerter container did not start" "$(cat "$tmp/alerter-run.log")"
fi
dk rm -f "$alerter_ctr" > /dev/null 2>&1

# Without the group the directory is unreadable: the alerter still starts (a missing key is not an error), logs
# "no key" and never prints a key-file value.
if run_alerter "$badgroup_ctr" "$tmp/keys-in" > "$tmp/badgroup-run.log" 2>&1; then
  seen_no_key=0
  for _ in $(seq 1 40); do
    if dk logs "$badgroup_ctr" 2>&1 | grep -qF 'no key'; then seen_no_key=1; break; fi
    sleep 0.5
  done
  bad_out="$(dk logs "$badgroup_ctr" 2>&1)"
  if [ "$seen_no_key" = 1 ] && grep -qF 'alert start' <<<"$bad_out" && ! grep -qF 'dak_fake_key' <<<"$bad_out"; then
    pass "without the group the alerter starts, logs 'no key' and never prints a key value"
  else
    fail "without --group-add the alerter must start and log 'no key' without printing a key value" "$bad_out"
  fi
else
  fail "the alerter container without the group did not start" "$(cat "$tmp/badgroup-run.log")"
fi
dk rm -f "$badgroup_ctr" > /dev/null 2>&1

exit "$rc"
