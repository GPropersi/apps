#!/usr/bin/env bash
# Tests for the app-lock make target and app-lock.sh with a PATH-stub docker (no network, no real docker): selector
# refusals (neither or both of TEMPLATE and APP, a bad name, a missing pyproject.toml) change nothing, a Dockerfile with a
# missing or unpinned stage alias is refused before any docker call, and a good run builds py-base plus uv from the two
# Dockerfile aliases and runs `uv lock --python /usr/local/bin/python3` as the caller with the target dir mounted.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

passed=0
failed=0
uvref="ghcr.io/astral-sh/uv:0.0.1@sha256:$(printf 'a%.0s' $(seq 64))"
pyref="python:3.13.1-slim-bookworm@sha256:$(printf 'b%.0s' $(seq 64))"

# A scratch repo with the real Makefile target inputs and a docker stub that logs every call.
S="$tmp/repo"
mkdir -p "$S/platform/scaffold" "$S/templates/py-t" "$S/apps/py-a" "$tmp/bin"
cp -- "$here/app-lock.sh" "$here/app-target-dir.sh" "$S/platform/scaffold/"
cp -- "$repo/Makefile" "$S/Makefile"
for d in templates/py-t apps/py-a; do
  : > "$S/$d/pyproject.toml"
  printf 'FROM %s AS uv\nFROM %s AS py-base\n' "$uvref" "$pyref" > "$S/$d/Dockerfile"
done
cat > "$tmp/bin/docker" << 'EOF'
#!/usr/bin/env bash
printf 'docker %s\n' "$*" >> "$CALL_LOG"
if [ "$1" = build ]; then
  cat > "$CALL_LOG.dockerfile"
  while [ $# -gt 0 ]; do
    if [ "$1" = --iidfile ]; then echo sha256:fakeimage > "$2"; fi
    shift
  done
fi
EOF
chmod +x "$tmp/bin/docker"
export CALL_LOG="$tmp/calls"

run() { # <env assignments and make args...>: make app-lock in the scratch repo
  : > "$CALL_LOG"
  rc=0
  out="$(cd "$S" && env -u TEMPLATE -u APP PATH="$tmp/bin:$PATH" "$@" 2>&1)" || rc=$?
}
ok() { passed=$((passed + 1)); }
bad() { failed=$((failed + 1)); echo "FAIL: $1"; echo "$out"; }
expect_refused() { # <label> <rc> <regex>
  if [ "$rc" -eq "$2" ] && grep -qE -- "$3" <<< "$out" && [ ! -s "$CALL_LOG" ]; then ok; else bad "$1 (rc=$rc, wanted rc $2 /$3/ and no docker call)"; fi
}

run make -s app-lock
expect_refused "neither TEMPLATE nor APP" 2 "usage: make app-lock TEMPLATE=<name> \\| APP=<name>"
run make -s app-lock TEMPLATE=py-t APP=py-a
expect_refused "both TEMPLATE and APP" 2 "usage: make app-lock"
run make -s app-lock TEMPLATE=Bad_Name
expect_refused "a bad name" 2 "usage: make app-lock"
run make -s app-lock TEMPLATE=nope
expect_refused "an unknown template" 2 "app-lock: no templates/nope/pyproject\\.toml found"
run make -s app-lock APP=nope
expect_refused "an unknown app" 2 "app-lock: no apps/nope/pyproject\\.toml found"

rm "$S/templates/py-t/Dockerfile"
run make -s app-lock TEMPLATE=py-t
expect_refused "a missing Dockerfile" 2 "no templates/py-t/Dockerfile"

printf 'FROM %s\nFROM %s AS py-base\n' "$uvref" "$pyref" > "$S/templates/py-t/Dockerfile"
run make -s app-lock TEMPLATE=py-t
expect_refused "a missing uv stage alias" 2 "no digest-pinned uv stage alias"

printf 'FROM %s AS uv\nFROM python:3.13.1-slim-bookworm AS py-base\n' "$uvref" > "$S/templates/py-t/Dockerfile"
run make -s app-lock TEMPLATE=py-t
expect_refused "an unpinned py-base alias" 2 "no digest-pinned py-base stage alias"

printf 'FROM %s AS uv\nFROM %s AS py-base\n' "$uvref" "$pyref" > "$S/templates/py-t/Dockerfile"
run make -s app-lock TEMPLATE=py-t
if [ "$rc" -eq 0 ]; then ok; else bad "a good template runs (rc=$rc)"; fi
if grep -qF "FROM $uvref AS uv" "$CALL_LOG.dockerfile" && grep -qF "FROM $pyref" "$CALL_LOG.dockerfile"; then ok; else bad "the build image is made from the two Dockerfile refs"; fi
run_line="$(grep '^docker run ' "$CALL_LOG" || true)"
for want in "--user $(id -u):$(id -g)" "UV_PYTHON_DOWNLOADS=never" "$S/templates/py-t:/src" "uv lock --python /usr/local/bin/python3"; do
  if grep -qF -- "$want" <<< "$run_line"; then ok; else out="$run_line"; bad "docker run has '$want'"; fi
done

run make -s app-lock APP=py-a
if [ "$rc" -eq 0 ] && grep -qF "$S/apps/py-a:/src" "$CALL_LOG"; then ok; else bad "APP=py-a mounts apps/py-a (rc=$rc)"; fi

echo "app-lock tests: $passed passed, $failed failed"
[ "$failed" -eq 0 ]
