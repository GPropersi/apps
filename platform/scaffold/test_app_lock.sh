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
expect_refused "an unknown template" 2 "app-lock: no templates/nope/pyproject\\.toml or package\\.json found"
run make -s app-lock APP=nope
expect_refused "an unknown app" 2 "app-lock: no apps/nope/pyproject\\.toml or package\\.json found"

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

# --- Node path: root package.json (and web/) relocked in the node-base image, with a docker stub ---
noderef="node:24.0.0-bookworm-slim@sha256:$(printf 'c%.0s' $(seq 64))"
mkdir -p "$S/templates/node-t/web" "$S/apps/both-a"
printf '{}\n' > "$S/templates/node-t/package.json"
printf '{}\n' > "$S/templates/node-t/web/package.json"
printf 'FROM %s AS node-base\nFROM node-base AS deps\n' "$noderef" > "$S/templates/node-t/Dockerfile"
run make -s app-lock TEMPLATE=node-t
if [ "$rc" -eq 0 ]; then ok; else bad "a Node template runs (rc=$rc)"; fi
if [ "$(grep -c '^docker run ' "$CALL_LOG")" -eq 2 ] && ! grep -q '^docker build' "$CALL_LOG"; then ok; else bad "the Node path makes two docker runs (root and web/) and no build"; fi
for want in "--user $(id -u):$(id -g)" "HOME=/tmp" "$S/templates/node-t:/src" "-w /src/web" "$noderef" "npm install --package-lock-only --ignore-scripts --no-audit --no-fund"; do
  if grep -qF -- "$want" "$CALL_LOG"; then ok; else out="$(cat "$CALL_LOG")"; bad "Node docker run has '$want'"; fi
done
if grep -qE -- '-w /src( |$)' "$CALL_LOG"; then ok; else out="$(cat "$CALL_LOG")"; bad "Node docker run relocks the root"; fi

rm "$S/templates/node-t/web/package.json"
run make -s app-lock TEMPLATE=node-t
if [ "$rc" -eq 0 ] && [ "$(grep -c '^docker run ' "$CALL_LOG")" -eq 1 ]; then ok; else bad "without web/package.json only the root is relocked (rc=$rc)"; fi

printf 'FROM node:24.0.0-bookworm-slim AS node-base\n' > "$S/templates/node-t/Dockerfile"
run make -s app-lock TEMPLATE=node-t
expect_refused "an unpinned node-base alias" 2 "no digest-pinned node-base stage alias"
printf 'FROM %s\n' "$noderef" > "$S/templates/node-t/Dockerfile"
run make -s app-lock TEMPLATE=node-t
expect_refused "a missing node-base alias" 2 "no digest-pinned node-base stage alias"

# Both markers: refused by app-lock.sh; neither: refused by app-target-dir.sh through make, by app-lock.sh directly.
: > "$S/templates/node-t/pyproject.toml"
run make -s app-lock TEMPLATE=node-t
expect_refused "both markers" 2 "pyproject\\.toml and package\\.json"
rm "$S/templates/node-t/pyproject.toml" "$S/templates/node-t/package.json"
run make -s app-lock TEMPLATE=node-t
expect_refused "neither marker through make" 2 "app-lock: no templates/node-t/pyproject\\.toml or package\\.json found"
run bash platform/scaffold/app-lock.sh templates/node-t
expect_refused "neither marker directly" 1 "no templates/node-t/pyproject\\.toml or package\\.json"

# --- app-target-dir.sh either-marker mode and regression of the single-marker callers ---
mkdir -p "$S/templates/m-a" "$S/templates/m-b" "$S/templates/m-ab" "$S/templates/m-none"
: > "$S/templates/m-a/a.x"
: > "$S/templates/m-b/b.x"
: > "$S/templates/m-ab/a.x"
: > "$S/templates/m-ab/b.x"
for t in m-a m-b m-ab; do
  run env TEMPLATE="$t" platform/scaffold/app-target-dir.sh tgt 'a.x|b.x'
  if [ "$rc" -eq 0 ] && [ "$out" = "templates/$t" ]; then ok; else bad "either-marker accepts $t (rc=$rc)"; fi
done
run env TEMPLATE=m-none platform/scaffold/app-target-dir.sh tgt 'a.x|b.x'
expect_refused "either-marker with neither" 1 "^tgt: no templates/m-none/a\\.x or b\\.x found$"
run env TEMPLATE=m-a platform/scaffold/app-target-dir.sh tgt a.x
if [ "$rc" -eq 0 ] && [ "$out" = "templates/m-a" ]; then ok; else bad "a plain marker still resolves (rc=$rc)"; fi
run env TEMPLATE=m-b platform/scaffold/app-target-dir.sh tgt a.x
expect_refused "a plain marker still refuses with its old text" 1 "^tgt: no templates/m-b/a\\.x found$"
run make -s app-sqlc TEMPLATE=nope
expect_refused "app-sqlc refusal unchanged" 2 "^app-sqlc: no templates/nope/sqlc\\.yaml found$"
run make -s app-templ TEMPLATE=nope
expect_refused "app-templ refusal unchanged" 2 "^app-templ: no templates/nope/go\\.mod found$"
run make -s app-sqlc
expect_refused "app-sqlc usage unchanged" 2 "usage: make app-sqlc TEMPLATE=<name>"

echo "app-lock tests:$passed passed, $failed failed"
[ "$failed" -eq 0 ]
