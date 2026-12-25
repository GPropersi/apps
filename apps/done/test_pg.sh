#!/usr/bin/env bash
# test-class: docker
# test_pg.sh: runs the app's `//go:build integration` Go tests (every one named TestPG...) against a throwaway real
# Postgres, the image pinned in platform/data/compose.yaml. The container is removed on every exit path.
#
# Needs docker; without a usable docker daemon it skips with a loud notice and exits 0. REQUIRE_DOCKER=1 turns a skip
# into a failure (a skip is not a pass). A skipped TestPG test, no passing TestPG test, or a passed count that differs
# from the number of `func TestPG` definitions is a failure.
#   leftover container after a killed run -> docker ps -a --filter name=done-pg-   (remove by name)
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"

# shellcheck source=../../platform/lib/yaml-subset.sh disable=SC1091
. "$here/../../platform/lib/yaml-subset.sh"

log() { echo "test_pg: $(date -u +%H:%M:%S) $*"; }

skip() {
  if [ "${REQUIRE_DOCKER:-0}" = 1 ]; then
    echo "FAIL: $(basename "$0"): $1 (REQUIRE_DOCKER=1 turns a skip into a failure)"
    exit 1
  fi
  echo "################################################################"
  echo "## $(basename "$0") SKIPPED: $1"
  echo "## The real-Postgres integration tests did NOT run. Run them on a docker host before merge (REQUIRE_DOCKER=1)."
  echo "################################################################"
  exit 0
}

tmp="$(mktemp -d)"
name="done-pg-$$-$RANDOM"
started_container=0
cleanup() {
  if [ "$started_container" = 1 ]; then
    docker rm -fv "$name" > /dev/null 2>&1
  fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

log "start: read the postgres image from platform/data/compose.yaml"
ys_flatten < "$here/../../platform/data/compose.yaml" > "$tmp/compose-flat" || { echo "FAIL: test_pg: platform/data/compose.yaml is outside the YAML subset"; exit 1; }
pgimg="$(ys_get "$tmp/compose-flat" services/postgres/image)"
[ -n "$pgimg" ] || { echo "FAIL: test_pg: cannot read services/postgres/image from compose.yaml"; exit 1; }

# shellcheck source=../../platform/jobs/go-env.sh disable=SC1091
. "$here/../../platform/jobs/go-env.sh" || { echo "FAIL: test_pg: the pinned Go toolchain is not usable"; exit 1; }
export CGO_ENABLED=1
if ! command -v "${CC:-gcc}" > /dev/null 2>&1 && ! command -v clang > /dev/null 2>&1; then
  echo "FAIL: test_pg: no C compiler on PATH (go test -race needs cgo)"
  exit 1
fi

command -v docker > /dev/null 2>&1 || skip "docker is not installed"
docker info > /dev/null 2>&1 || skip "the docker daemon is not reachable by this user"
if ! docker image inspect "$pgimg" > /dev/null 2>&1; then
  if ! timeout 300 docker pull -q "$pgimg" > /dev/null 2>&1; then
    skip "cannot pull $pgimg (image pull failure: offline or rate-limited, not a code failure)"
  fi
fi

pw="$(LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 24)"
log "start: docker run $name ($pgimg)"
started_container=1
if ! docker run -d --name "$name" -p 127.0.0.1::5432 -e "POSTGRES_PASSWORD=$pw" "$pgimg" > "$tmp/run-out" 2>&1; then
  echo "FAIL: test_pg: docker run of postgres"
  cat "$tmp/run-out"
  exit 1
fi
hostport="$(docker port "$name" 5432/tcp | head -n 1)"
port="${hostport##*:}"
[[ "$port" =~ ^[0-9]+$ ]] || { echo "FAIL: test_pg: cannot read the published postgres port (got '$hostport')"; exit 1; }

ready=0
started=$SECONDS
while [ $((SECONDS - started)) -lt 90 ]; do
  if [ "$(docker exec "$name" psql -X -h 127.0.0.1 -U postgres -At -c 'select 1' 2> /dev/null < /dev/null)" = 1 ]; then ready=1; break; fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  echo "FAIL: test_pg: postgres did not become ready within 90s"
  docker logs "$name" 2>&1 | tail -n 15
  exit 1
fi
log "end: postgres ready on 127.0.0.1:$port after $((SECONDS - started))s"

export DONE_PG_HOST=127.0.0.1 DONE_PG_PORT="$port" DONE_PG_USER=postgres DONE_PG_PASSWORD="$pw"

cd "$here" || exit 1

log "start: go vet -tags integration ./..."
go vet -tags integration ./... > "$tmp/vet.txt" 2>&1
rc=$?
log "end: go vet rc=$rc"
if [ "$rc" -ne 0 ]; then
  echo "FAIL: test_pg: go vet -tags integration failed"
  tail -n 60 "$tmp/vet.txt"
  exit 1
fi

log "start: go test -tags integration -race -run ^TestPG"
go test -tags integration -race -count=1 -timeout 5m -v -run '^TestPG' ./... > "$tmp/test.txt" 2>&1
rc=$?
log "end: go test rc=$rc"
if [ "$rc" -ne 0 ]; then
  echo "FAIL: test_pg: go test -tags integration failed"
  tail -n 60 "$tmp/test.txt"
  exit 1
fi
if grep -q -- '--- SKIP' "$tmp/test.txt"; then
  echo "FAIL: test_pg: a TestPG test was skipped (a skip is not a pass)"
  grep -- '--- SKIP' "$tmp/test.txt"
  tail -n 60 "$tmp/test.txt"
  exit 1
fi
passed="$(grep -c -E '^--- PASS: TestPG' "$tmp/test.txt")"
if [ "$passed" -lt 1 ]; then
  echo "FAIL: test_pg: no '--- PASS: TestPG' line (the integration files did not compile or run)"
  tail -n 60 "$tmp/test.txt"
  exit 1
fi

defined=0
while IFS= read -r f; do
  c="$(grep -c -E '^func TestPG' "$f")"
  defined=$((defined + c))
done < <(grep -rl --include='*_test.go' '^//go:build integration' "$here/internal" "$here/cmd" 2> /dev/null)
if [ "$defined" -ne "$passed" ]; then
  echo "FAIL: test_pg: $defined TestPG tests defined, $passed passed"
  tail -n 60 "$tmp/test.txt"
  exit 1
fi

echo "test_pg: $passed passed, 0 failed"
