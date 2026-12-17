#!/usr/bin/env bash
# Tests for check-node.sh against scratch trees: a clean Node template passes, and each of ^, ~, *, latest, a file: spec,
# a loose engines.node, a missing lock, lockfileVersion 2, a git-ignored lock, an unpinned node-base and a node-base that
# differs from go-react's fails naming the file and the offending key. web/package.json falls under the same rules.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
check="$here/check-node.sh"
repo="$(cd "$here/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

passed=0
failed=0
noderef="node:24.0.0-bookworm-slim@sha256:$(printf 'a%.0s' $(seq 64))"

# add_node <relative dir> [node ref]: a clean Node project (root and web/) at that path
add_node() {
  local d="$root/$1"
  mkdir -p "$d/web"
  cat > "$d/package.json" << 'EOF'
{
  "name": "x",
  "private": true,
  "engines": { "node": "24.0.0" },
  "dependencies": { "hono": "4.0.0" },
  "devDependencies": { "typescript": "7.0.2", "vitest": "5.1.0-beta.1" }
}
EOF
  printf '{ "name": "x-web", "dependencies": { "react": "19.0.0" } }\n' > "$d/web/package.json"
  printf '{ "lockfileVersion": 3 }\n' > "$d/package-lock.json"
  printf '{ "lockfileVersion": 3 }\n' > "$d/web/package-lock.json"
  printf 'FROM %s AS node-base\nFROM node-base AS deps\n' "${2:-$noderef}" > "$d/Dockerfile"
}
add_gore() { # templates/go-react with its web stage ref
  mkdir -p "$root/templates/go-react"
  printf 'FROM %s AS web\n' "${1:-$noderef}" > "$root/templates/go-react/Dockerfile"
}
new_root() { root="$tmp/root-$RANDOM"; mkdir -p "$root"; }

run_check() {
  rc=0
  out="$("$check" --root "$root" 2>&1)" || rc=$?
}
expect_pass() {
  if [ "$rc" -eq 0 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: $1 (rc=$rc)"; echo "$out"; fi
}
expect_fail() { # <label> <regex the output must match>
  if [ "$rc" -eq 1 ] && grep -qE -- "$2" <<< "$out"; then
    passed=$((passed + 1))
  else
    failed=$((failed + 1)); echo "FAIL: $1 (rc=$rc, wanted /$2/)"; echo "$out"
  fi
}
setjq() { # <file> <jq filter>
  local tmpf="$1.new"
  jq "$2" "$1" > "$tmpf"
  mv -- "$tmpf" "$1"
}

new_root; add_gore; add_node templates/node-hono; run_check
expect_pass "a clean template passes (prerelease allowed)"

for bad in '^1.0.0' '~1.0.0' '*' 'latest' 'file:../x' '>=1.0.0' '1.x' '1.0.0 || 2.0.0' 'npm:other@1.0.0' 'git+https://example.invalid/x.git' 'http://example.invalid/x.tgz' '1.0' 'next'; do
  new_root; add_gore; add_node templates/node-hono
  setjq "$root/templates/node-hono/package.json" ".dependencies.hono = \"$bad\""; run_check
  expect_fail "dependency '$bad' is refused" "^FAIL templates/node-hono/package\\.json: dependencies\\.hono '.*' is not an exact"
done

for section in devDependencies optionalDependencies peerDependencies; do
  new_root; add_gore; add_node templates/node-hono
  setjq "$root/templates/node-hono/package.json" ".$section.foo = \"^1.0.0\""; run_check
  expect_fail "a loose $section entry is refused" "^FAIL templates/node-hono/package\\.json: $section\\.foo '\\^1\\.0\\.0'"
done

new_root; add_gore; add_node templates/node-hono
setjq "$root/templates/node-hono/package.json" '.engines.node = ">=24"'; run_check
expect_fail "a loose engines.node is refused" "^FAIL templates/node-hono/package\\.json: engines\\.node '>=24'"

new_root; add_gore; add_node templates/node-hono
setjq "$root/templates/node-hono/web/package.json" '.devDependencies.vite = "^8.0.0"'; run_check
expect_fail "a loose web/package.json pin is refused" "^FAIL templates/node-hono/web/package\\.json: devDependencies\\.vite '\\^8\\.0\\.0'"

new_root; add_gore; add_node apps/nodeapp
setjq "$root/apps/nodeapp/package.json" '.dependencies.hono = "~4.0.0"'; run_check
expect_fail "an app package.json is linted too" "^FAIL apps/nodeapp/package\\.json: dependencies\\.hono"

new_root; add_gore; add_node templates/node-hono; rm "$root/templates/node-hono/package-lock.json"; run_check
expect_fail "a missing lock is refused" "^FAIL templates/node-hono/package-lock\\.json is missing beside templates/node-hono/package\\.json"

new_root; add_gore; add_node templates/node-hono; rm "$root/templates/node-hono/web/package-lock.json"; run_check
expect_fail "a missing web lock is refused" "^FAIL templates/node-hono/web/package-lock\\.json is missing"

new_root; add_gore; add_node templates/node-hono; printf '{ "lockfileVersion": 2 }\n' > "$root/templates/node-hono/package-lock.json"; run_check
expect_fail "lockfileVersion 2 is refused" "^FAIL templates/node-hono/package-lock\\.json: lockfileVersion is '2'"

new_root; add_gore; add_node templates/node-hono; git -C "$root" init -q; run_check
expect_pass "a new lock in a git tree passes"
printf 'package-lock.json\n' > "$root/.gitignore"; run_check
expect_fail "a git-ignored lock is refused" "^FAIL templates/node-hono/package-lock\\.json is git-ignored"

new_root; add_gore; add_node templates/node-hono
sed -i 's|@sha256:[0-9a-f]*||' "$root/templates/node-hono/Dockerfile"; run_check
expect_fail "an unpinned node-base is refused" "^FAIL templates/node-hono/Dockerfile: stage alias 'node-base' is missing or not pinned"

new_root; add_gore; add_node templates/node-hono
printf 'FROM %s\n' "$noderef" > "$root/templates/node-hono/Dockerfile"; run_check
expect_fail "a missing node-base alias is refused" "^FAIL templates/node-hono/Dockerfile: stage alias 'node-base'"

new_root; add_gore; add_node templates/node-hono; rm "$root/templates/node-hono/Dockerfile"; run_check
expect_fail "a missing Dockerfile is refused" "^FAIL templates/node-hono/Dockerfile is missing"

new_root; add_gore; add_node templates/node-hono "node:24.0.0-bookworm-slim@sha256:$(printf 'b%.0s' $(seq 64))"; run_check
expect_fail "a node-base differing from go-react's is refused" "^FAIL templates/node-hono/Dockerfile: node-base ref .* differs from templates/go-react's"

new_root; add_node templates/node-hono "node:24.0.0-bookworm-slim@sha256:$(printf 'b%.0s' $(seq 64))"; run_check
expect_pass "ref equality is skipped when go-react is absent"

new_root; add_gore; mkdir -p "$root/apps/goapp" "$root/templates/go-htmx"; run_check
expect_pass "directories without package.json are skipped"

# The committed tree passes.
rc=0; out="$("$check" --root "$repo" 2>&1)" || rc=$?
expect_pass "the repository passes"

# CLI behaviour.
rc=0; out="$("$check" --bogus 2>&1)" || rc=$?
if [ "$rc" -eq 2 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: unknown argument exits 2 (rc=$rc)"; fi
rc=0; out="$("$check" --root 2>&1)" || rc=$?
if [ "$rc" -eq 2 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: missing --root value exits 2 (rc=$rc)"; fi

echo "check-node tests: $passed passed, $failed failed"
[ "$failed" -eq 0 ]
