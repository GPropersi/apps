#!/usr/bin/env bash
# test-class: docker
# test_browser.sh: the admin portal's form flow in real WebKit, Chromium and Firefox, with no Cloudflare Access, no
# Cloudflare API and no host. It starts the Go harness (TestBrowserHarness in cmd/admin-portal: the real portal over a fake
# JWKS and a fake group API, behind a loopback TLS proxy that adds only the signed Cf-Access-Jwt-Assertion header and never
# touches Origin) and then, per engine, runs browser/portal-browser.test.mjs in the digest-pinned official Playwright image.
#
# Why this image: playwright-core is pinned to 1.60.0 (browser/package.json + lock), and the image tag v1.60.0-noble is the
# official image built for exactly that version, so the bundled browsers (chromium-1223, firefox-1522, webkit-2287) match
# what playwright-core expects. The digest pins the tag's content.
#
# Containers: a memory cap and no swap, one CPU, dropped capabilities, no-new-privileges, a read-only root, --init plus
# timeout -k and a removal on exit. The test containers use host networking so a CONNECT proxy in the script can reach the
# harness's loopback port (the harness is not reachable from anywhere else); the install container uses the default
# network and runs only `npm ci --ignore-scripts` against the lockfile. Every phase logs its rc and duration.
#
# Needs docker and the pinned Go toolchain (platform/jobs/go-env.sh); without a usable docker daemon it skips with a loud
# notice and exits 0. REQUIRE_DOCKER=1 turns a skip into a failure (a skip is not a pass).
#   REQUIRE_DOCKER=1 bash platform/access/test_browser.sh > /tmp/claude/portal-browser.txt 2>&1
# The test's own STEP_TIMEOUT_MS and RUN_TIMEOUT_MS are fixed by this script (each engine container runs under
# `timeout -k 10 240`); they are not passed through from the caller's environment.
# Debug knobs: BROWSER_ENGINES="chromium" runs a subset; BROWSER_KEEP=1 keeps the work dir.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
image="mcr.microsoft.com/playwright:v1.60.0-noble@sha256:9bd26ad900bb5e0f4dee75839e957a89ae89c2b7ab1e76050e559790e946b948"
engines="${BROWSER_ENGINES:-webkit chromium firefox}"
if [ -z "${engines//[[:space:]]/}" ]; then
  echo "FAIL: test_browser: BROWSER_ENGINES is empty or whitespace-only; name at least one of: webkit chromium firefox"
  exit 1
fi

skip() {
  if [ "${REQUIRE_DOCKER:-0}" = 1 ]; then
    echo "FAIL: $(basename "$0"): $1 (REQUIRE_DOCKER=1 turns a skip into a failure)"
    exit 1
  fi
  echo "################################################################"
  echo "## $(basename "$0") SKIPPED: $1"
  echo "## The real-browser portal test did NOT run. Run it on a docker host before merge (REQUIRE_DOCKER=1)."
  echo "################################################################"
  exit 0
}

stamp() { date -u +%H:%M:%S; }
say() { echo "[$(stamp)] test_browser: $*"; }

work="$(mktemp -d)"
log="$work/log.txt"
ready="$work/ready.json"
gopid=""
names=()
cleanup() {
  touch "$ready.stop"
  for n in "${names[@]}"; do docker rm -f "$n" > /dev/null 2>&1; done
  if [ -n "$gopid" ]; then
    for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$gopid" 2> /dev/null || break; sleep 1; done
    kill "$gopid" 2> /dev/null
  fi
  if [ "${BROWSER_KEEP:-0}" = 1 ]; then echo "test_browser: kept $work"; else rm -rf -- "$work"; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

command -v docker > /dev/null 2>&1 || skip "docker is not installed"
docker info > "$log" 2>&1 || skip "the docker daemon is not reachable by this user: $(tail -n 2 "$log" | tr '\n' ' ')"

if ! docker image inspect "$image" > /dev/null 2>&1; then
  say "pulling the pinned Playwright image"
  start=$SECONDS
  # Time budget against the 1800s TEST_FILE_TIMEOUT: 300 pull + 240 install + 240 harness wait + 3 x 240 engines = 1500s.
  if timeout 300 docker pull --quiet "$image" > "$log" 2>&1; then
    say "pull ok in $((SECONDS - start))s"
  else
    rc=$?
    skip "cannot pull $image (rc=$rc after $((SECONDS - start))s): $(tail -n 3 "$log" | tr '\n' ' ')"
  fi
fi

# The Go toolchain is the one pin for every module; a missing or wrong one fails, never skips.
# shellcheck source=../jobs/go-env.sh disable=SC1091
. "$here/../jobs/go-env.sh" || { echo "FAIL: test_browser: the pinned Go toolchain is not usable"; exit 1; }

# 1. The harness. TMPDIR is the work dir so the harness's audit file lives where the containers can mount it. GOTMPDIR is
# set to the same dir because `go test` points the test binary's TMPDIR at an inherited GOTMPDIR (hostq/capped.sh export
# one under ~/.cache), which would put the audit file outside the mount and make the audit checks read nothing.
mkdir -p "$work/tmp" "$work/app"
say "phase harness: building and starting TestBrowserHarness"
start=$SECONDS
(cd "$here" && TMPDIR="$work/tmp" GOTMPDIR="$work/tmp" PORTAL_HARNESS_READY="$ready" exec timeout -k 5 1500 go test -run '^TestBrowserHarness$' -count=1 ./cmd/admin-portal/) > "$work/harness.txt" 2>&1 &
gopid=$!
for _ in $(seq 1 240); do
  [ -s "$ready" ] && break
  if ! kill -0 "$gopid" 2> /dev/null; then
    echo "FAIL: test_browser: the harness exited before it was ready; its output follows"
    tail -n 40 "$work/harness.txt"
    exit 1
  fi
  sleep 1
done
if [ ! -s "$ready" ]; then
  echo "FAIL: test_browser: the harness was not ready after $((SECONDS - start))s; its output follows"
  tail -n 40 "$work/harness.txt"
  exit 1
fi
say "phase harness: ready in $((SECONDS - start))s ($(tr -d '\n' < "$ready" | sed 's/"audit":"[^"]*"/"audit":"..."/'))"

# 2. Install the pinned playwright-core from the lockfile (scripts off: it downloads no browsers).
cp "$here/browser/package.json" "$here/browser/package-lock.json" "$here/browser/portal-browser.test.mjs" "$work/app/"
uid="$(id -u):$(id -g)"
common=(--rm --init --memory 2g --memory-swap 2g --cpus 1 --read-only --tmpfs "/tmp:rw,exec,size=512m" -e HOME=/tmp
  --cap-drop ALL --security-opt no-new-privileges --user "$uid" -v "$work:$work" -w "$work/app")
say "phase install: npm ci --ignore-scripts"
start=$SECONDS
rc=0
names+=("portal-browser-install-$$")
timeout -k 5 240 docker run --name "portal-browser-install-$$" "${common[@]}" "$image" \
  npm ci --ignore-scripts --no-audit --no-fund > "$log" 2>&1 || rc=$?
say "phase install: rc=$rc in $((SECONDS - start))s"
if [ "$rc" -ne 0 ]; then
  echo "FAIL: test_browser: npm ci failed (rc=$rc; 124 = timeout); tail follows"
  tail -n 30 "$log"
  exit 1
fi

# 3. One container per engine, each with its own hard timeout.
failed=0
summary=""
for engine in $engines; do
  say "phase $engine: start"
  start=$SECONDS
  rc=0
  name="portal-browser-$engine-$$"
  names+=("$name")
  timeout -k 10 240 docker run --name "$name" "${common[@]}" --network host --shm-size 512m \
    -e ENGINE="$engine" -e READY="$ready" "$image" node portal-browser.test.mjs > "$work/$engine.txt" 2>&1 || rc=$?
  # The work dir is mounted at the same path, so the audit path in the ready file (under TMPDIR=$work/tmp) resolves.
  say "phase $engine: rc=$rc in $((SECONDS - start))s"
  cat "$work/$engine.txt"
  line="$(grep '^SUMMARY' "$work/$engine.txt" | tail -n 1)"
  summary="$summary
${line:-SUMMARY $engine no result (rc=$rc; 124 = timeout)}"
  [ "$rc" -eq 0 ] || failed=1
done

echo "== results =="
echo "$summary" | sed '/^$/d'
if [ "$failed" -ne 0 ]; then
  echo "FAIL: test_browser: at least one engine failed (see the PASS/FAIL lines above)"
  exit 1
fi
say "passed"
