#!/usr/bin/env bash
# test-class: docker
# test_pytest.sh: the Python unit tests, run inside the pinned python image by building the Dockerfile's `py-test` stage
# (dependencies installed from uv.lock, no local Python needed), then running pytest with NO network, a read-only
# root filesystem and the source mounted read-only. `appplatform/tests` always runs; `app/tests` only once it exists.
#
# Needs docker; without a usable docker daemon it skips with a loud notice and exits 0. REQUIRE_DOCKER=1 turns a skip
# into a failure (a skip is not a pass):
#   REQUIRE_DOCKER=1 bash templates/fastapi-react/test_pytest.sh > /tmp/claude/pytest.txt 2>&1
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"

skip() {
  if [ "${REQUIRE_DOCKER:-0}" = 1 ]; then
    echo "FAIL: $(basename "$0"): $1 (REQUIRE_DOCKER=1 turns a skip into a failure)"
    exit 1
  fi
  echo "################################################################"
  echo "## $(basename "$0") SKIPPED: $1"
  echo "## The Python tests did NOT run. Run them on a docker host before merge (REQUIRE_DOCKER=1)."
  echo "################################################################"
  exit 0
}

# Test file basenames must be unique across appplatform/tests and app/tests: the dirs have no __init__.py, so one run
# that collected both with a shared basename would fail with "import file mismatch". This needs no docker.
dups="$(
  {
    find "$here/appplatform/tests" -maxdepth 1 -name 'test_*.py' -printf '%f\n' 2> /dev/null
    [ -d "$here/app/tests" ] && find "$here/app/tests" -maxdepth 1 -name 'test_*.py' -printf '%f\n' 2> /dev/null
  } | sort | uniq -d
)"
if [ -n "$dups" ]; then
  echo "FAIL: test_pytest: duplicate test file basenames across appplatform/tests and app/tests:"
  echo "$dups"
  exit 1
fi

command -v docker > /dev/null 2>&1 || skip "docker is not installed"
docker info > /dev/null 2>&1 || skip "the docker daemon is not reachable by this user"

tag="tmpl-pytest-$$-$RANDOM"
log="$(mktemp)"
cleanup() {
  docker image rm -f "$tag" > /dev/null 2>&1
  rm -f -- "$log"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

echo "test_pytest: docker build --target py-test"
if ! timeout 900 docker build --target py-test --tag "$tag" "$here" > "$log" 2>&1; then
  echo "FAIL: test_pytest: the py-test stage failed to build (tail of the build log follows)"
  tail -n 60 "$log"
  exit 1
fi

targets=(appplatform/tests)
[ -d "$here/app/tests" ] && targets+=(app/tests)

echo "test_pytest: pytest ${targets[*]}"
if timeout 900 docker run --rm --name "test-pytest-$$" --network none --memory 512m --memory-swap 512m --pids-limit 256 \
  --read-only --tmpfs /tmp:mode=1777 --user "$(id -u):$(id -g)" -v "$here:/src:ro" -w /src \
  -e PYTHONDONTWRITEBYTECODE=1 -e HOME=/tmp "$tag" \
  /venv/bin/python -m pytest -p no:cacheprovider -m "not live" "${targets[@]}" > "$log" 2>&1; then
  tail -n 3 "$log"
  echo "test_pytest: passed"
else
  echo "FAIL: test_pytest: pytest failed (tail of the log follows)"
  tail -n 80 "$log"
  exit 1
fi
