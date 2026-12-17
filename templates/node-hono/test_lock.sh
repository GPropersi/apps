#!/usr/bin/env bash
# test-class: docker
# test_lock.sh: copies this template into a scratch dir and runs the same `npm install --package-lock-only` that
# `make app-lock` runs (root and web/) in the pinned node image, then fails, naming the file, when a
# regenerated lock differs from the committed bytes, so a package.json change without a relock fails here. The node image
# is read from the Dockerfile `node-base` stage alias, so there is one pin.
#
# This is the ONLY Node test allowed network: a lock can only be proven current by resolving against the registry. Every
# other Node test runs with --network none.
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
  echo "## The npm lock check did NOT run. Run it on a docker host before merge (REQUIRE_DOCKER=1)."
  echo "################################################################"
  exit 0
}

node_ref="$(awk 'toupper($1) == "FROM" && toupper($3) == "AS" && $4 == "node-base" { print $2 }' "$here/Dockerfile")"
if ! [[ "$node_ref" =~ ^node:[0-9][0-9.]*-[a-z0-9-]+@sha256:[0-9a-f]{64}$ ]]; then
  echo "FAIL: test_lock: cannot read a pinned node image from the Dockerfile node-base stage (got '$node_ref')"
  exit 1
fi

command -v docker > /dev/null 2>&1 || skip "docker is not installed"
docker info > /dev/null 2>&1 || skip "the docker daemon is not reachable by this user"

work="$(mktemp -d)"
log="$(mktemp)"
trap 'rm -rf -- "$work"; rm -f -- "$log"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

cp -- "$here/package.json" "$here/package-lock.json" "$work/" || { echo "FAIL: test_lock: cannot copy package.json and package-lock.json"; exit 1; }
dirs=(. web)
mkdir -p "$work/web"
cp -- "$here/web/package.json" "$here/web/package-lock.json" "$work/web/" || { echo "FAIL: test_lock: cannot copy web/package.json and web/package-lock.json"; exit 1; }

echo "test_lock: npm install --package-lock-only"
status=0
for sub in "${dirs[@]}"; do
  if [ "$sub" = . ]; then rel=""; else rel="$sub/"; fi
  if ! timeout 300 docker run --rm --name "test-lock-$$-${sub//[^a-z]/r}" --memory 512m --memory-swap 512m --pids-limit 256 --user "$(id -u):$(id -g)" \
    --tmpfs /tmp:mode=1777 -e HOME=/tmp -v "$work:/src" -w "/src/${rel%/}" "$node_ref" \
    npm install --package-lock-only --ignore-scripts --no-audit --no-fund > "$log" 2>&1; then
    if grep -Eq 'ETARGET|EJSONPARSE|ERESOLVE' "$log"; then
      echo "FAIL: test_lock: npm could not resolve ${rel}package.json (a mistyped or missing pin?):"
      cat -- "$log"
      exit 1
    fi
    if grep -Eqi 'ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|pull access denied|unable to find image|toomanyrequests|network' "$log"; then
      skip "cannot run npm in the node image (image pull or registry failure: offline or rate-limited, not a code failure)"
    fi
    echo "FAIL: test_lock: npm install --package-lock-only failed for ${rel}package.json:"
    cat -- "$log"
    exit 1
  fi
  if ! cmp -s -- "$work/${rel}package-lock.json" "$here/${rel}package-lock.json"; then
    echo "FAIL: test_lock: templates/node-hono/${rel}package-lock.json is out of date with ${rel}package.json (run: make app-lock TEMPLATE=node-hono)"
    status=1
  fi
done
if [ "$status" -eq 0 ]; then echo "test_lock: passed"; fi
exit "$status"
