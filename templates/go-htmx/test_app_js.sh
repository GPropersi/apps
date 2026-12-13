#!/usr/bin/env bash
# test-class: docker
# test_app_js.sh: runs `node --test` on test/app_js.test.mjs (the behaviour of internal/app/static/app.js against a fake
# document and htmx event bus) in the pinned node image. The image reference is read from the Dockerfile's `appjs-test`
# stage, so there is one pin. No network, 512 MB, no npm.
#
# Needs docker; without a usable docker daemon it skips with a loud notice and exits 0. REQUIRE_DOCKER=1 turns a skip
# into a failure (a skip is not a pass).
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"

skip() {
  if [ "${REQUIRE_DOCKER:-0}" = 1 ]; then
    echo "FAIL: $(basename "$0"): $1 (REQUIRE_DOCKER=1 turns a skip into a failure)"
    exit 1
  fi
  echo "################################################################"
  echo "## $(basename "$0") SKIPPED: $1"
  echo "## The app.js node test did NOT run. Run it on a docker host before merge (REQUIRE_DOCKER=1)."
  echo "################################################################"
  exit 0
}

img="$(awk 'toupper($1) == "FROM" && toupper($3) == "AS" && $4 == "appjs-test" { print $2 }' "$here/Dockerfile")"
if ! [[ "$img" =~ ^node:[0-9.]+-[a-z0-9-]+@sha256:[0-9a-f]{64}$ ]]; then
  echo "FAIL: test_app_js: cannot read a pinned node image from the Dockerfile appjs-test stage (got '$img')"
  exit 1
fi

command -v docker > /dev/null 2>&1 || skip "docker is not installed"
docker info > /dev/null 2>&1 || skip "the docker daemon is not reachable by this user"

if ! docker image inspect "$img" > /dev/null 2>&1; then
  if ! timeout 300 docker pull -q "$img" > /dev/null 2>&1; then
    skip "cannot pull $img (image pull failure: offline or rate-limited, not a code failure)"
  fi
fi

log="$(mktemp)"
trap 'rm -f -- "$log"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

echo "test_app_js: node --test test/app_js.test.mjs"
# The mount is read-only and the container has no network; output goes to a file, never inline.
if timeout 120 docker run --rm --name "test-app-js-$$" --network none --memory 512m --memory-swap 512m --pids-limit 256 --user "$(id -u):$(id -g)" -e APP_JS=internal/app/static/app.js -v "$here:/src:ro" -w /src "$img" \
  node --test test/app_js.test.mjs > "$log" 2>&1; then
  echo "test_app_js: passed"
else
  echo "FAIL: test_app_js: the app.js node test failed"
  tail -n 80 "$log"
  exit 1
fi
