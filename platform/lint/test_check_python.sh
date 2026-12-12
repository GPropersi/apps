#!/usr/bin/env bash
# Tests for check-python.sh against scratch trees: the committed fastapi-react template passes, and each of >=, ~=, ^,
# a bare name, a dev-group loose pin, a missing uv.lock, an unpinned FROM alias, a requires-python range and mismatched
# refs between templates fails naming the file and line. A directory without pyproject.toml is skipped.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
check="$here/check-python.sh"
repo="$(cd "$here/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

passed=0
failed=0
uvref="ghcr.io/astral-sh/uv:0.0.1@sha256:$(printf 'a%.0s' $(seq 64))"
pyref="python:3.13.1-slim-bookworm@sha256:$(printf 'b%.0s' $(seq 64))"

# add_tpl <relative dir> [uv ref] [py ref]: a clean Python project at that path
add_tpl() {
  local d="$root/$1"
  mkdir -p "$d"
  cat > "$d/pyproject.toml" << 'EOF'
[project]
name = "x"
requires-python = "==3.13.1"
dependencies = [
  "fastapi==0.1.0",
  "psycopg[binary]==3.0.0",
]

[dependency-groups]
dev = [
  "pytest==9.0.0",
]
EOF
  : > "$d/uv.lock"
  printf 'FROM %s AS uv\nFROM %s AS py-base\n' "${2:-$uvref}" "${3:-$pyref}" > "$d/Dockerfile"
}
new_root() { root="$tmp/root-$RANDOM"; mkdir -p "$root"; }

run_check() {
  rc=0
  out="$("$check" --root "$root" 2>&1)" || rc=$?
}
expect_pass() {
  if [ "$rc" -eq 0 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: $1 (rc=$rc)"; echo "$out"; fi
}
# expect_fail <label> <regex the output must match>
expect_fail() {
  if [ "$rc" -eq 1 ] && grep -qE -- "$2" <<< "$out"; then
    passed=$((passed + 1))
  else
    failed=$((failed + 1)); echo "FAIL: $1 (rc=$rc, wanted /$2/)"; echo "$out"
  fi
}

new_root; add_tpl templates/fastapi-react; run_check
expect_pass "a clean template passes"

new_root; add_tpl templates/fastapi-react
sed -i 's|"pytest==9.0.0"|{ include-group = "x" }, "pytest==9.0.0"|' "$root/templates/fastapi-react/pyproject.toml"; run_check
expect_pass "a dev group with an include-group entry passes"

new_root; add_tpl templates/fastapi-react
add_tpl apps/pyapp "ghcr.io/astral-sh/uv:0.0.2@sha256:$(printf 'c%.0s' $(seq 64))" "python:3.13.2-slim-bookworm@sha256:$(printf 'd%.0s' $(seq 64))"; run_check
expect_pass "an app may use different uv and py-base refs from the templates"

new_root; mkdir -p "$root/apps/goapp" "$root/templates/go-react"; run_check
expect_pass "directories without pyproject.toml are skipped"

for bad in '>=1.0' '~=1.0' '^1.0' '*' '<2' '==1.*'; do
  new_root; add_tpl templates/fastapi-react
  sed -i "s|\"fastapi==0.1.0\"|\"fastapi$bad\"|" "$root/templates/fastapi-react/pyproject.toml"; run_check
  expect_fail "dependency 'fastapi$bad' is refused" "^FAIL templates/fastapi-react/pyproject\\.toml:5: dependency 'fastapi.*' is not an exact"
done

new_root; add_tpl templates/fastapi-react
sed -i 's|"fastapi==0.1.0"|"fastapi"|' "$root/templates/fastapi-react/pyproject.toml"; run_check
expect_fail "a bare name is refused" "^FAIL templates/fastapi-react/pyproject\\.toml:5: dependency 'fastapi' is not an exact"

new_root; add_tpl templates/fastapi-react
sed -i 's|"pytest==9.0.0"|"pytest>=9"|' "$root/templates/fastapi-react/pyproject.toml"; run_check
expect_fail "a loose dev-group pin is refused" "^FAIL templates/fastapi-react/pyproject\\.toml:11: dependency 'pytest>=9'"

new_root; add_tpl apps/pyapp
sed -i 's|"psycopg\[binary\]==3.0.0"|"psycopg[binary]~=3.0"|' "$root/apps/pyapp/pyproject.toml"; run_check
expect_fail "an app with an extras range is refused" "^FAIL apps/pyapp/pyproject\\.toml:6: dependency 'psycopg\\[binary\\]~=3\\.0'"

new_root; add_tpl templates/fastapi-react
sed -i 's|"==3.13.1"|">=3.13"|' "$root/templates/fastapi-react/pyproject.toml"; run_check
expect_fail "a requires-python range is refused" "^FAIL templates/fastapi-react/pyproject\\.toml:3: requires-python '>=3\\.13' is not an exact"

new_root; add_tpl templates/fastapi-react
sed -i '/^requires-python/d' "$root/templates/fastapi-react/pyproject.toml"; run_check
expect_fail "a missing requires-python is refused" "^FAIL templates/fastapi-react/pyproject\\.toml: no requires-python"

new_root; add_tpl templates/fastapi-react; rm "$root/templates/fastapi-react/uv.lock"; run_check
expect_fail "a missing uv.lock is refused" "^FAIL templates/fastapi-react/uv\\.lock is missing beside templates/fastapi-react/pyproject\\.toml"

new_root; add_tpl templates/fastapi-react; git -C "$root" init -q; run_check
expect_pass "a new uv.lock in a git tree passes"
printf 'uv.lock\n' > "$root/.gitignore"; run_check
expect_fail "a git-ignored uv.lock is refused" "^FAIL templates/fastapi-react/uv\\.lock is git-ignored"

new_root; add_tpl templates/fastapi-react
sed -i 's|@sha256:[0-9a-f]*||' "$root/templates/fastapi-react/Dockerfile"; run_check
expect_fail "an unpinned FROM alias is refused" "^FAIL templates/fastapi-react/Dockerfile:1: stage alias 'uv' is missing or not pinned"
expect_fail "the unpinned py-base alias is named too" "Dockerfile:2: stage alias 'py-base' is missing or not pinned"

new_root; add_tpl templates/fastapi-react; rm "$root/templates/fastapi-react/Dockerfile"; run_check
expect_fail "a missing Dockerfile is refused" "^FAIL templates/fastapi-react/Dockerfile is missing"

new_root; add_tpl templates/fastapi-react
add_tpl templates/flask "ghcr.io/astral-sh/uv:0.0.2@sha256:$(printf 'c%.0s' $(seq 64))" "$pyref"; run_check
expect_fail "a template with a different uv ref is refused" "^FAIL templates/flask/Dockerfile: uv ref .* differs from templates/fastapi-react's"

new_root; add_tpl templates/fastapi-react
add_tpl templates/flask "$uvref" "python:3.13.2-slim-bookworm@sha256:$(printf 'd%.0s' $(seq 64))"; run_check
expect_fail "a template with a different py-base ref is refused" "^FAIL templates/flask/Dockerfile: py-base ref .* differs from templates/fastapi-react's"

new_root; add_tpl templates/flask "ghcr.io/astral-sh/uv:0.0.2@sha256:$(printf 'c%.0s' $(seq 64))" "$pyref"; run_check
expect_pass "ref equality is skipped when fastapi-react is absent"

# The committed tree passes.
rc=0; out="$("$check" --root "$repo" 2>&1)" || rc=$?
expect_pass "the repository passes"

# CLI behaviour.
rc=0; out="$("$check" --bogus 2>&1)" || rc=$?
if [ "$rc" -eq 2 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: unknown argument exits 2 (rc=$rc)"; fi
rc=0; out="$("$check" --root 2>&1)" || rc=$?
if [ "$rc" -eq 2 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: missing --root value exits 2 (rc=$rc)"; fi

echo "check-python tests: $passed passed, $failed failed"
[ "$failed" -eq 0 ]
