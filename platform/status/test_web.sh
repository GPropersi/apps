#!/usr/bin/env bash
# test-class: docker
# test_web.sh: the Node tests of static/status.js (web/status.test.cjs), run in a digest-pinned node image this script
# starts (the status Dockerfile has no Node stage; the pin is the one in apps/birthdays/Dockerfile's `web` stage). The
# container gets a read-only mount of this directory, no network, a memory cap and a hard timeout (--init + timeout -k + a container removal on exit), so a runaway test
# fails inside the container instead of hurting the host.
#
# Needs docker; without a usable daemon it skips with a loud notice and exits 0. REQUIRE_DOCKER=1 turns a skip into a
# failure (a skip is not a pass). A `cannot pull` failure means the node image could not be pulled: rerun with
# REQUIRE_DOCKER=1 on a docker host.
#   REQUIRE_DOCKER=1 bash platform/status/test_web.sh > /tmp/claude/status-web.txt 2>&1
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
image="node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20"

skip() {
  if [ "${REQUIRE_DOCKER:-0}" = 1 ]; then
    echo "FAIL: $(basename "$0"): $1 (REQUIRE_DOCKER=1 turns a skip into a failure)"
    exit 1
  fi
  echo "################################################################"
  echo "## $(basename "$0") SKIPPED: $1"
  echo "## The status.js tests did NOT run. Run them on a docker host before merge (REQUIRE_DOCKER=1)."
  echo "################################################################"
  exit 0
}

name="status-web-$$"
log="$(mktemp)"
trap 'docker rm -f "$name" > /dev/null 2>&1; rm -f -- "$log"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

command -v docker > /dev/null 2>&1 || skip "docker is not installed"
docker info > "$log" 2>&1 || skip "the docker daemon is not reachable by this user: $(tail -n 2 "$log" | tr '\n' ' ')"

if ! docker image inspect "$image" > /dev/null 2>&1; then
  echo "test_web: pulling the pinned node image"
  start=$SECONDS
  if timeout 300 docker pull --quiet "$image" > "$log" 2>&1; then
    echo "test_web: pull ok in $((SECONDS - start))s"
  else
    rc=$?
    skip "cannot pull $image (rc=$rc after $((SECONDS - start))s): $(tail -n 3 "$log" | tr '\n' ' ')"
  fi
fi

# --init makes tini PID 1 so the SIGTERM from timeout reaches node; -k escalates to KILL; the EXIT trap removes the
# container even if the docker client died first.
echo "test_web: node --test web/status.test.cjs in the pinned image"
start=$SECONDS
rc=0
timeout -k 5 120 docker run --rm --init --name "$name" --network none --memory 768m --memory-swap 768m --cpus 1 --read-only \
  --cap-drop ALL --security-opt no-new-privileges --user 65532:65532 \
  -v "$here:/app:ro" -w /app "$image" \
  node --test --test-timeout=30000 web/status.test.cjs > "$log" 2>&1 || rc=$?
if [ "$rc" -eq 0 ]; then
  echo "test_web: passed in $((SECONDS - start))s"
else
  echo "FAIL: test_web: the status.js tests failed (rc=$rc after $((SECONDS - start))s; 124 = timeout; tail of the output follows)"
  tail -n 60 "$log"
  exit 1
fi
