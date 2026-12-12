#!/usr/bin/env bash
# test-class: docker
# test_lock.sh: runs `uv lock --check` in the pinned uv image against a read-only copy of this directory, so a
# pyproject.toml change without a relock (make app-lock) fails here. The uv and python references are read from the
# Dockerfile `uv` and `py-base` stage aliases, so there is one pin each.
#
# This is the ONLY Python test allowed network: `uv lock --check` resolves against the package index, and the lock
# can only be proven current by resolving. Every other Python test runs with --network none.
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
  echo "## The uv lock check did NOT run. Run it on a docker host before merge (REQUIRE_DOCKER=1)."
  echo "################################################################"
  exit 0
}

alias_ref() { awk -v a="$1" 'toupper($1) == "FROM" && toupper($3) == "AS" && $4 == a { print $2 }' "$here/Dockerfile"; }
uv_ref="$(alias_ref uv)"
py_ref="$(alias_ref py-base)"
if ! [[ "$uv_ref" =~ ^ghcr\.io/astral-sh/uv:[0-9.]+@sha256:[0-9a-f]{64}$ ]]; then
  echo "FAIL: test_lock: cannot read a pinned uv image from the Dockerfile uv stage (got '$uv_ref')"
  exit 1
fi
if ! [[ "$py_ref" =~ ^python:3\.[0-9.]+-[a-z0-9-]+@sha256:[0-9a-f]{64}$ ]]; then
  echo "FAIL: test_lock: cannot read a pinned python image from the Dockerfile py-base stage (got '$py_ref')"
  exit 1
fi

command -v docker > /dev/null 2>&1 || skip "docker is not installed"
docker info > /dev/null 2>&1 || skip "the docker daemon is not reachable by this user"

work="$(mktemp -d)"
log="$(mktemp)"
iid="$(mktemp)"
trap 'rm -rf -- "$work"; rm -f -- "$log" "$iid"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

cp -- "$here/pyproject.toml" "$here/uv.lock" "$work/" || { echo "FAIL: test_lock: cannot copy pyproject.toml and uv.lock"; exit 1; }

# The uv image has no interpreter: build py-base plus the uv binary, as app-lock.sh does.
if ! printf 'FROM %s AS uv\nFROM %s\nCOPY --from=uv /uv /bin/uv\n' "$uv_ref" "$py_ref" | timeout 300 docker build -q --iidfile "$iid" - > "$log" 2>&1; then
  skip "cannot build the uv test image (image pull failure: offline or rate-limited, not a code failure)"
fi
img="$(cat "$iid")"

echo "test_lock: uv lock --check"
# The copy is mounted read-only; network is on (see the header).
if timeout 300 docker run --rm --name "test-lock-$$" --memory 512m --memory-swap 512m --pids-limit 256 --user "$(id -u):$(id -g)" \
  --tmpfs /tmp:mode=1777 -e HOME=/tmp -e UV_CACHE_DIR=/tmp/uv-cache -e UV_PYTHON_DOWNLOADS=never \
  -v "$work:/src:ro" -w /src "$img" uv lock --check --python /usr/local/bin/python3 > "$log" 2>&1; then
  echo "test_lock: passed"
else
  echo "FAIL: test_lock: uv.lock is out of date with pyproject.toml (run: make app-lock TEMPLATE=<name>)"
  tail -n 40 "$log"
  exit 1
fi
