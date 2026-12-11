#!/usr/bin/env bash
# Tests for check-template-copies.sh against scratch git repos: identical copies pass; a changed byte, a missing file,
# an extra file, a missing helper directory, a placeholder in the template's helpers and an untracked copy fail; apps of
# another template and no apps pass; the script is not vacuous on an untracked tree.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
check="$here/check-template-copies.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

passed=0
failed=0
helper="templates/go-react/internal/platform"

# new_root: a git repo in $root holding the template's helper package (two files).
new_root() {
  root="$(mktemp -d "$tmp/root.XXXXXX")"
  mkdir -p "$root/$helper"
  git -C "$root" init -q
  printf 'package platform\n\nconst A = 1\n' > "$root/$helper/a.go"
  printf 'package platform\n\nconst B = 2\n' > "$root/$helper/b.go"
}

# add_app <name> [template]: apps/<name>/ with a byte-identical copy of the helper package.
add_app() {
  local name="$1" tpl="${2:-go-react}"
  mkdir -p "$root/apps/$name/internal"
  printf 'name: %s\ntemplate: %s\n' "$name" "$tpl" > "$root/apps/$name/app.yaml"
  cp -R "$root/$helper" "$root/apps/$name/internal/platform"
}

track() { git -C "$root" add -A; }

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

new_root; track; run_check
expect_pass "no apps passes"

new_root; add_app one; add_app two; track; run_check
expect_pass "identical copies pass"

new_root; add_app one; printf 'package platform\n\nconst A = 9\n' > "$root/apps/one/internal/platform/a.go"; track; run_check
expect_fail "one changed byte" "^apps/one/internal/platform: differs from $helper: a\\.go\\(differs\\) .*cp -R"

new_root; add_app one; add_app two; printf 'x' >> "$root/apps/two/internal/platform/b.go"; track; run_check
expect_fail "only the drifted app is named" "^apps/two/internal/platform: differs from .* b\\.go\\(differs\\)"
if grep -q '^apps/one/' <<< "$out"; then failed=$((failed + 1)); echo "FAIL: the clean app was named"; echo "$out"; else passed=$((passed + 1)); fi

new_root; add_app one; rm "$root/apps/one/internal/platform/b.go"; track; run_check
expect_fail "a missing file" "b\\.go\\(missing\\)"

new_root; add_app one; printf 'package platform\n' > "$root/apps/one/internal/platform/extra.go"; track; run_check
expect_fail "an extra file" "extra\\.go\\(extra\\)"

new_root; add_app one; rm -r "$root/apps/one/internal/platform"; track; run_check
expect_fail "no helper copy at all" "^apps/one/internal/platform: missing"

new_root; add_app one; printf 'package platform\n\n// the tmpl''goreact app\n' >> "$root/$helper/a.go"; cp "$root/$helper/a.go" "$root/apps/one/internal/platform/a.go"; track; run_check
expect_fail "the placeholder in the template's helper dir" "^$helper/a\\.go: names the placeholder app"

new_root; add_app one; chmod +x "$root/apps/one/internal/platform/a.go"; track; run_check
expect_fail "an executable-bit difference" "a\\.go\\(differs\\)"

new_root; add_app one; rm "$root/apps/one/internal/platform/a.go"; ln -s "../../../../../$helper/a.go" "$root/apps/one/internal/platform/a.go"; track; run_check
expect_fail "a symlink to the template's file" "a\\.go\\(differs\\)"

new_root; printf 'x' > "$root/$helper/tmpl""goreact.go"; add_app one; track; run_check
expect_fail "a placeholder in a helper file name" "^$helper/tmpl""goreact\\.go: names the placeholder"

new_root; printf 'x\0tmpl''goreact\0' > "$root/$helper/blob.bin"; add_app one; track; run_check
expect_fail "a placeholder in a binary helper file" "^$helper/blob\\.bin: names the placeholder"

# A copy that exists but is not tracked is not seen: the app's helper dir looks missing, so the check fails rather than
# passing vacuously.
new_root; add_app one; track; git -C "$root" rm -r -q --cached apps/one/internal/platform; run_check
expect_fail "an untracked copy is not read (fails, never passes vacuously)" "^apps/one/internal/platform: missing"

new_root; add_app other node-spa; rm -r "$root/apps/other/internal/platform"; track; run_check
expect_pass "an app of another template is not compared"

# go-htmx apps and the go-htmx template are compared against go-react's helpers.
new_root; add_app hx go-htmx; track; run_check
expect_pass "an identical go-htmx app copy passes"

new_root; add_app hx go-htmx; printf 'x' >> "$root/apps/hx/internal/platform/a.go"; track; run_check
expect_fail "a drifted go-htmx app helper" "^apps/hx/internal/platform: differs from $helper: a\\.go\\(differs\\) .*cp -R"

new_root; add_app hx go-htmx; rm -r "$root/apps/hx/internal/platform"; track; run_check
expect_fail "a go-htmx app with no copy" "^apps/hx/internal/platform: missing"

new_root; add_app hx go-htmx; printf 'x' >> "$root/apps/hx/internal/platform/web.go"; track; run_check
expect_fail "a go-htmx app extra helper file" "web\\.go\\(extra\\)"

new_root; mkdir -p "$root/templates/go-htmx/internal"; cp -R "$root/$helper" "$root/templates/go-htmx/internal/platform"; track; run_check
expect_pass "an identical templates/go-htmx helper copy passes"

new_root; mkdir -p "$root/templates/go-htmx/internal"; cp -R "$root/$helper" "$root/templates/go-htmx/internal/platform"; printf 'package platform\n\nconst X = 1\n' > "$root/templates/go-htmx/internal/platform/x.go"; track; run_check
expect_fail "a drifted templates/go-htmx helper" "^templates/go-htmx/internal/platform: differs from $helper: x\\.go\\(extra\\)"

new_root; add_app hx go-htmx; track; git -C "$root" rm -r -q -f "$helper"; run_check
expect_fail "a go-htmx app with no template helpers to compare against" "declares template go-htmx but $helper has no tracked files"

new_root; add_app one; track; git -C "$root" rm -r -q -f "$helper"; run_check
expect_fail "a go-react app with no template helpers to compare against" "declares template go-react but $helper has no tracked files"

# The member picker's web files: identical copies pass, a drifted one fails, an app without the picker passes.
add_web() {
  mkdir -p "$root/$helper/../../web/src" "$root/apps/$1/web/src"
  printf 'export const A = 1;\n' > "$root/templates/go-react/web/src/Combobox.tsx"
  cp "$root/templates/go-react/web/src/Combobox.tsx" "$root/apps/$1/web/src/Combobox.tsx"
}
new_root; add_app one; add_web one; track; run_check
expect_pass "identical Combobox copies pass"

new_root; add_app one; add_web one; printf 'x' >> "$root/apps/one/web/src/Combobox.tsx"; track; run_check
expect_fail "a drifted Combobox copy" "^apps/one/web/src/Combobox\\.tsx: differs from templates/go-react/web/src/Combobox\\.tsx"

new_root; add_app one; add_web one; rm "$root/apps/one/web/src/Combobox.tsx"; track; run_check
expect_pass "an app without the Combobox is not flagged"

# The fastapi-react web pair (template to template): templates/fastapi-react/web/src/ equals go-react's except appName.ts
# (the template's own name) and App.test.tsx (equal after the name is swapped back). Skipped when either side is untracked.
web_tpl="templates/go-react/web/src"
web_copy="templates/fastapi-react/web/src"
add_web_pair() {
  mkdir -p "$root/$web_tpl" "$root/$web_copy"
  printf 'export const A = 1;\n' > "$root/$web_tpl/Combobox.tsx"
  printf 'expect(h1).toHaveTextContent("tmpl''goreact");\n' > "$root/$web_tpl/App.test.tsx"
  printf 'export const APP_NAME = "tmpl''goreact";\n' > "$root/$web_tpl/appName.ts"
  cp "$root/$web_tpl/Combobox.tsx" "$root/$web_copy/Combobox.tsx"
  printf 'expect(h1).toHaveTextContent("tmpl''fastapireact");\n' > "$root/$web_copy/App.test.tsx"
  printf 'export const APP_NAME = "tmpl''fastapireact";\n' > "$root/$web_copy/appName.ts"
}
new_root; add_web_pair; track; run_check
expect_pass "an identical web pair passes (appName.ts and the swapped App.test.tsx differ by design)"

new_root; add_web_pair; printf 'x' >> "$root/$web_copy/Combobox.tsx"; track; run_check
expect_fail "a one-byte edit to a copied web/src file" "^$web_copy: differs from $web_tpl: Combobox\\.tsx\\(differs\\)"

new_root; add_web_pair; printf 'x' >> "$root/$web_copy/App.test.tsx"; track; run_check
expect_fail "a one-byte edit to the swapped App.test.tsx" "App\\.test\\.tsx\\(differs\\)"

new_root; add_web_pair; printf 'expect(h1).toHaveTextContent("tmpl''goreact");\n' > "$root/$web_copy/App.test.tsx"; track; run_check
expect_pass "an App.test.tsx that still names go-react is equal after the swap"

new_root; add_web_pair; printf 'export const APP_NAME = "something else";\n' > "$root/$web_copy/appName.ts"; track; run_check
expect_pass "appName.ts content is not compared"

new_root; add_web_pair; rm "$root/$web_copy/appName.ts"; track; run_check
expect_fail "a missing appName.ts" "appName\\.ts\\(missing\\)"

new_root; add_web_pair; rm "$root/$web_copy/Combobox.tsx"; track; run_check
expect_fail "a missing copied web file" "Combobox\\.tsx\\(missing\\)"

new_root; add_web_pair; printf 'x' > "$root/$web_copy/extra.ts"; track; run_check
expect_fail "an extra file in the copy" "extra\\.ts\\(extra\\)"

new_root; add_web_pair; chmod +x "$root/$web_copy/Combobox.tsx"; track; run_check
expect_fail "an executable-bit difference in the web copy" "Combobox\\.tsx\\(differs\\)"

new_root; add_web_pair; chmod +x "$root/$web_copy/App.test.tsx"; track; run_check
expect_fail "an executable-bit difference in the swapped App.test.tsx" "App\\.test\\.tsx\\(differs\\)"

new_root; add_web_pair; track; git -C "$root" rm -r -q -f --cached "$web_copy"; run_check
expect_pass "only the source side tracked (a Go scaffold's scratch tree) passes"

new_root; add_web_pair; track; git -C "$root" rm -r -q -f --cached "$web_tpl"; run_check
expect_pass "only the copy side tracked passes"

new_root; add_web_pair; run_check
expect_pass "an untracked web pair is not read (skips, never fails)"

# The status page's Access check copy (platform/status/internal/platform/access.go): identical passes, drift or a missing
# copy fails, and a tree without the status module passes.
status_dir="platform/status/internal/platform"
add_status() {
  printf 'package platform\n\nconst Access = 1\n' > "$root/$helper/access.go"
  mkdir -p "$root/$status_dir"
  cp "$root/$helper/access.go" "$root/$status_dir/access.go"
  printf 'package main\n' > "$root/platform/status/main.go"
}
new_root; add_status; track; run_check
expect_pass "an identical status access.go passes"

new_root; add_status; printf 'x' >> "$root/$status_dir/access.go"; track; run_check
expect_fail "a drifted status access.go" "^$status_dir/access\\.go: differs from $helper/access\\.go .*cp "

new_root; add_status; rm "$root/$status_dir/access.go"; track; run_check
expect_fail "a missing status access.go" "^$status_dir/access\\.go: missing"

new_root; add_status; chmod +x "$root/$status_dir/access.go"; track; run_check
expect_fail "an executable-bit difference in the status copy" "^$status_dir/access\\.go: differs"

new_root; printf 'package platform\n' > "$root/$helper/access.go"; track; run_check
expect_pass "no status module means no status check"

# CLI behaviour.
rc=0; out="$("$check" --bogus 2>&1)" || rc=$?
if [ "$rc" -eq 2 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: unknown argument exits 2 (rc=$rc)"; fi
rc=0; out="$("$check" --root 2>&1)" || rc=$?
if [ "$rc" -eq 2 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: missing --root value exits 2 (rc=$rc)"; fi

echo "check-template-copies tests: $passed passed, $failed failed"
[ "$failed" -eq 0 ]
