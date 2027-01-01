#!/usr/bin/env bash
# test-class: docker
# test_browser.sh: the Trips timeline in a real Chromium, over the real handler (real security headers, real CSP) on a fake
# store, never the live site. Phases: (1) pull the pinned Playwright image and the Dockerfile's node image, (2) build the
# SPA into a work dir (never into internal/app/static), (3) start the Go harness (TestBrowserHarness in internal/app: the
# real Server over the in-memory fake store, serving that build on a loopback TLS port; identity is the X-Test-Email
# header), (4) install the pinned playwright-core from the lockfile, (5) one container per engine runs
# every browser/*.test.mjs in turn (choices.test.mjs, editor.test.mjs, ideas.test.mjs, sharing.test.mjs, timeline.test.mjs,
# todos.test.mjs; kit.mjs is the shared helper, never run), each as its own node run with its own watchdog (choices 60 s,
# editor 120 s, ideas 120 s, sharing 120 s, timeline 90 s and todos 60 s), so the six sum (570 s) below the 600 s engine
# container timeout. Measured warm on chromium: choices 7 s, editor 17 s, sharing 13 s, ideas 10 s, timeline 6 s (todos: see
# its SUMMARY line).
#
# Time budget against the 1800 s TEST_FILE_TIMEOUT, worst case: 2 x 210 pull (two images) + 240 web build + 240 harness
# ready wait + 240 install + 600 engine = 1740 s (the 600 s engine container covers all six specs; the harness itself
# runs under go test -timeout 1450s inside timeout -k 5 1500 in the background, and ends cleanly at its own 24 minute
# (1440 s) deadline first); the pull budget was cut from 240 to 210 s each to make room for the sixth spec (it was 1740 s
# with a 540 s engine container and 2 x 240 s pulls). The 210 + 240 + 240 + 240 + 600 = 1530 s figure holds when one image
# is already pulled. Both figures assume one engine. Expected 3-4 minutes warm; the cold image pull is the main cost on the
# deploy-gate runner.
#
# Containers: a memory cap and no swap, one CPU, dropped capabilities, no-new-privileges, a read-only root, --init plus
# timeout -k and a removal on exit. Engine containers use host networking to reach the harness's loopback port.
#
# Needs docker and the pinned Go toolchain (platform/jobs/go-env.sh); without a usable docker daemon it skips loudly and
# exits 0. REQUIRE_DOCKER=1 turns a skip into a failure (a skip is not a pass).
#   REQUIRE_DOCKER=1 bash apps/trips/test_browser.sh > /tmp/claude/trips-browser.txt 2>&1
# Debug knobs: BROWSER_ENGINES="chromium webkit" picks engines (default chromium); BROWSER_KEEP=1 keeps the work dir.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# The same pinned image platform/access/test_browser.sh uses, so CI shards share one pulled image.
image="mcr.microsoft.com/playwright:v1.60.0-noble@sha256:9bd26ad900bb5e0f4dee75839e957a89ae89c2b7ab1e76050e559790e946b948"
engines="${BROWSER_ENGINES:-chromium}"
if [ -z "${engines//[[:space:]]/}" ]; then
  echo "FAIL: test_browser: BROWSER_ENGINES is empty or whitespace-only; name at least one of: chromium webkit firefox"
  exit 1
fi

for e in $engines; do
  case "$e" in
    chromium | firefox | webkit) ;;
    *) echo "FAIL: test_browser: unknown engine '$e' in BROWSER_ENGINES (chromium webkit firefox)"; exit 1 ;;
  esac
done

skip() {
  if [ "${REQUIRE_DOCKER:-0}" = 1 ]; then
    echo "FAIL: $(basename "$0"): $1 (REQUIRE_DOCKER=1 turns a skip into a failure)"
    exit 1
  fi
  echo "################################################################"
  echo "## $(basename "$0") SKIPPED: $1"
  echo "## The real-browser Trips test did NOT run. Run it on a docker host before merge (REQUIRE_DOCKER=1)."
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
  for n in ${names[@]+"${names[@]}"}; do docker rm -f "$n" > /dev/null 2>&1; done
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

node_image="$(grep -m1 '^FROM node:' "$here/Dockerfile" | cut -d' ' -f2)"
if [ -z "$node_image" ]; then
  echo "FAIL: test_browser: no 'FROM node:' line in the Dockerfile"
  exit 1
fi

# 1. Images.
for img in "$image" "$node_image"; do
  if ! docker image inspect "$img" > /dev/null 2>&1; then
    say "phase pull: pulling $img"
    start=$SECONDS
    rc=0
    timeout 210 docker pull --quiet "$img" > "$log" 2>&1 || rc=$?
    say "phase pull: rc=$rc in $((SECONDS - start))s"
    [ "$rc" -eq 0 ] || skip "cannot pull $img (rc=$rc; 124 = timeout): $(tail -n 3 "$log" | tr '\n' ' ')"
  fi
done

# The Go toolchain is the one pin for every module; a missing or wrong one fails, never skips.
# shellcheck source=../../platform/jobs/go-env.sh disable=SC1091
. "$here/../../platform/jobs/go-env.sh" || { echo "FAIL: test_browser: the pinned Go toolchain is not usable"; exit 1; }

uid="$(id -u):$(id -g)"
common=(--rm --init --memory 2g --memory-swap 2g --cpus 1 --read-only --tmpfs "/tmp:rw,exec,size=512m" -e HOME=/tmp
  --cap-drop ALL --security-opt no-new-privileges --user "$uid" -v "$work:$work")

# 2. The web build, into $work/static (the repo's internal/app/static is never written).
mkdir -p "$work/websrc" "$work/static" "$work/app"
cp -R "$here/web/." "$work/websrc/"
rm -rf -- "$work/websrc/node_modules" "$work/websrc/dist"
say "phase web: npm ci and vite build"
start=$SECONDS
rc=0
names+=("trips-browser-web-$$")
timeout -k 10 240 docker run --name "trips-browser-web-$$" "${common[@]}" -w "$work/websrc" "$node_image" \
  sh -c "npm ci --no-audit --no-fund && npx vite build --outDir $work/static --emptyOutDir" > "$log" 2>&1 || rc=$?
say "phase web: rc=$rc in $((SECONDS - start))s"
if [ "$rc" -ne 0 ]; then
  echo "FAIL: test_browser: the web build failed (rc=$rc; 124 = timeout); tail follows"
  tail -n 30 "$log"
  exit 1
fi

# 3. The harness.
say "phase harness: building and starting TestBrowserHarness"
start=$SECONDS
(cd "$here" && TRIPS_HARNESS_READY="$ready" TRIPS_HARNESS_STATIC="$work/static" exec timeout -k 5 1500 go test -timeout 1450s -run '^TestBrowserHarness$' -count=1 ./internal/app/) > "$work/harness.txt" 2>&1 &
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
  echo "FAIL: test_browser: the harness was not ready after $((SECONDS - start))s (an empty static dir means the web build failed); its output follows"
  tail -n 40 "$work/harness.txt"
  exit 1
fi
say "phase harness: ready in $((SECONDS - start))s ($(tr -d '\n' < "$ready"))"

# 4. Install the pinned playwright-core from the lockfile (scripts off: it downloads no browsers).
cp "$here/browser/package.json" "$here/browser/package-lock.json" "$here"/browser/*.mjs "$work/app/"
say "phase install: npm ci --ignore-scripts"
start=$SECONDS
rc=0
names+=("trips-browser-install-$$")
timeout -k 5 240 docker run --name "trips-browser-install-$$" "${common[@]}" -w "$work/app" "$image" \
  npm ci --ignore-scripts --no-audit --no-fund > "$log" 2>&1 || rc=$?
say "phase install: rc=$rc in $((SECONDS - start))s"
if [ "$rc" -ne 0 ]; then
  echo "FAIL: test_browser: npm ci failed (rc=$rc; 124 = timeout); tail follows"
  tail -n 30 "$log"
  exit 1
fi

# 5. One container per engine, each with its own hard timeout; inside it every browser/*.test.mjs runs as its own node run
# in sequence (kit.mjs is a helper, never run). Each spec ends with a SUMMARY line and the loop adds a SPECRC line with
# the node exit code.
specs=()
for f in "$here"/browser/*.test.mjs; do specs+=("$(basename "$f")"); done
if [ "${#specs[@]}" -eq 0 ]; then
  echo "FAIL: test_browser: no browser/*.test.mjs spec found"
  exit 1
fi
# shellcheck disable=SC2016 # the loop body runs in the container's sh, so it must not expand here
run_specs='for f in "$@"; do SPEC="${f%.test.mjs}" node "$f"; echo "SPECRC ${f%.test.mjs} $?"; done'
failed=0
summary=""
for engine in $engines; do
  say "phase $engine: start"
  start=$SECONDS
  rc=0
  name="trips-browser-$engine-$$"
  names+=("$name")
  timeout -k 10 600 docker run --name "$name" "${common[@]}" -w "$work/app" --network host --shm-size 512m \
    -e ENGINE="$engine" -e READY="$ready" "$image" sh -c "$run_specs" sh "${specs[@]}" > "$work/$engine.txt" 2>&1 || rc=$?
  say "phase $engine: rc=$rc in $((SECONDS - start))s"
  cat "$work/$engine.txt"
  [ "$rc" -eq 0 ] || failed=1
  for s in "${specs[@]}"; do
    spec="${s%.test.mjs}"
    line="$(grep "^SUMMARY $engine $spec " "$work/$engine.txt" | tail -n 1)"
    specrc="$(grep "^SPECRC $spec " "$work/$engine.txt" | tail -n 1 | cut -d' ' -f3)"
    summary="$summary
${line:-SUMMARY $engine $spec no result (rc=${specrc:-$rc}; 124 = timeout)}"
    if [ -z "$line" ] || [ "${specrc:-1}" != 0 ]; then failed=1; fi
  done
done

echo "== results =="
echo "$summary" | sed '/^$/d'
if [ "$failed" -ne 0 ]; then
  echo "FAIL: test_browser: at least one engine failed (see the PASS/FAIL lines above); harness log tail follows"
  tail -n 20 "$work/harness.txt"
  exit 1
fi
say "passed"
