#!/usr/bin/env bash
# test-class: docker
# test_node.sh: the TypeScript checks and unit tests, run inside the pinned node image by building the Dockerfile's
# `node-dev` stage (dependencies installed from package-lock.json, no local Node needed), then running `tsc --noEmit`
# and `vitest run` with NO network, a read-only root filesystem and the source mounted read-only at /app/src.
# /app/node_modules is an ancestor of /app/src, so Node's upward module resolution finds the dependencies without
# writing into the mount. `appplatform/tests` always runs; `app/tests` only once it exists (the vitest include globs
# match both). A run that executes zero test files fails.
#
# Needs docker; without a usable docker daemon it skips with a loud notice and exits 0. REQUIRE_DOCKER=1 turns a skip
# into a failure (a skip is not a pass):
#   REQUIRE_DOCKER=1 bash templates/node-hono/test_node.sh > /tmp/claude/node.txt 2>&1
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"

skip() {
  if [ "${REQUIRE_DOCKER:-0}" = 1 ]; then
    echo "FAIL: $(basename "$0"): $1 (REQUIRE_DOCKER=1 turns a skip into a failure)"
    exit 1
  fi
  echo "################################################################"
  echo "## $(basename "$0") SKIPPED: $1"
  echo "## The Node tests did NOT run. Run them on a docker host before merge (REQUIRE_DOCKER=1)."
  echo "################################################################"
  exit 0
}

command -v docker > /dev/null 2>&1 || skip "docker is not installed"
docker info > /dev/null 2>&1 || skip "the docker daemon is not reachable by this user"

tag="tmpl-node-$$-$RANDOM"
log="$(mktemp)"
cleanup() {
  docker image rm -f "$tag" > /dev/null 2>&1
  rm -f -- "$log"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

echo "test_node: docker build --target node-dev"
if ! timeout 900 docker build --target node-dev --tag "$tag" "$here" > "$log" 2>&1; then
  echo "FAIL: test_node: the node-dev stage failed to build (tail of the build log follows)"
  tail -n 60 "$log"
  exit 1
fi

echo "test_node: tsc --noEmit, then vitest run"
if ! timeout 900 docker run --rm --name "test-node-$$" --network none --memory 512m --memory-swap 512m --pids-limit 256 \
  --read-only --tmpfs /tmp:mode=1777 --user "$(id -u):$(id -g)" -v "$here:/app/src:ro" -w /app/src \
  -e HOME=/tmp -e NO_COLOR=1 -e FORCE_COLOR=0 "$tag" \
  sh -c '/app/node_modules/.bin/tsc --noEmit -p tsconfig.json && /app/node_modules/.bin/tsc --noEmit -p tsconfig.children.json && /app/node_modules/.bin/vitest run --configLoader native && echo "LIVE-LIST-BEGIN" && /app/node_modules/.bin/vitest list -c vitest.live.config.ts --configLoader native && echo "LIVE-LIST-END"' > "$log" 2>&1; then
  echo "FAIL: test_node: typecheck or vitest failed (tail of the log follows)"
  tail -n 80 "$log"
  exit 1
fi

# A bad include glob must not pass: vitest has to report at least one test file, and none failed.
files="$(grep -E '^[[:space:]]*Test Files[[:space:]]' "$log" | grep -Eo '[0-9]+ passed' | grep -Eo '[0-9]+' | head -n 1)"
if [ -z "$files" ] || [ "$files" -lt 1 ]; then
  echo "FAIL: test_node: vitest ran zero test files (tail of the log follows)"
  tail -n 40 "$log"
  exit 1
fi
if grep -Eq '^[[:space:]]*Test Files[[:space:]].*failed' "$log"; then
  echo "FAIL: test_node: vitest reported failed test files (tail of the log follows)"
  tail -n 40 "$log"
  exit 1
fi
# The live suite is only listed here (it needs a real Redis; the image test runs it), but it must keep exactly its 5
# tests so it cannot silently rot.
live="$(sed -n '/^LIVE-LIST-BEGIN$/,/^LIVE-LIST-END$/p' "$log" | grep -c 'enqueue\.live\.test\.ts > ')"
if [ "$live" != 5 ]; then
  echo "FAIL: test_node: the live suite lists $live tests, expected exactly 5 (tail of the log follows)"
  tail -n 40 "$log"
  exit 1
fi
tail -n 12 "$log"

# The build stage compiles the server: dist/app/server.js exists, and no dev server, test or children config is inside.
btag="tmpl-node-build-$$-$RANDOM"
bctr="tmpl-node-build-$$-$RANDOM-c"
cleanup_build() {
  docker rm -f "$bctr" > /dev/null 2>&1
  docker image rm -f "$btag" > /dev/null 2>&1
}
trap 'cleanup_build; cleanup' EXIT
echo "test_node: docker build --target build"
if ! timeout 900 docker build --target build --tag "$btag" "$here" > "$log" 2>&1; then
  echo "FAIL: test_node: the build stage failed (tail of the build log follows)"
  tail -n 60 "$log"
  exit 1
fi
listing="$(timeout 120 docker run --rm --name "$bctr" --network none --entrypoint find "$btag" /app/dist -type f 2> "$log")"
for want in /app/dist/app/server.js /app/dist/app/run.js /app/dist/appplatform/config.js; do
  if ! printf '%s\n' "$listing" | grep -qxF "$want"; then
    echo "FAIL: test_node: the build stage has no $want"
    exit 1
  fi
done
if printf '%s\n' "$listing" | grep -Eq '(devserver|tsconfig\.children|/tests/|\.test\.|_child\.|\.ts$)'; then
  echo "FAIL: test_node: the build stage holds a dev server, test, children file or .ts source under dist"
  printf '%s\n' "$listing" | grep -E '(devserver|tsconfig\.children|/tests/|\.test\.|_child\.|\.ts$)'
  exit 1
fi
echo "test_node: passed ($files test files)"
