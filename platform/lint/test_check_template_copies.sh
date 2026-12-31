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
web_own="tmpl""fastapireact"
add_web_pair() {
  mkdir -p "$root/$web_tpl" "$root/$web_copy"
  printf 'export const A = 1;\n' > "$root/$web_tpl/Combobox.tsx"
  printf 'expect(h1).toHaveTextContent("tmpl''goreact");\n' > "$root/$web_tpl/App.test.tsx"
  printf 'export const APP_NAME = "tmpl''goreact";\n' > "$root/$web_tpl/appName.ts"
  cp "$root/$web_tpl/Combobox.tsx" "$root/$web_copy/Combobox.tsx"
  printf 'expect(h1).toHaveTextContent("%s");\n' "$web_own" > "$root/$web_copy/App.test.tsx"
  printf 'export const APP_NAME = "%s";\n' "$web_own" > "$root/$web_copy/appName.ts"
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

# The node-hono web pair: the same rules, with its own name swapped back in App.test.tsx. Both pairs sit in one tree, so a
# drift in one never hides behind the other, and the fastapi-react pair keeps passing beside it.
web_copy="templates/node-hono/web/src"
web_own="tmpl""nodehono"
new_root; add_web_pair; track; run_check
expect_pass "an identical node-hono web pair passes (appName.ts and the swapped App.test.tsx differ by design)"

new_root; add_web_pair; printf 'x' >> "$root/$web_copy/Combobox.tsx"; track; run_check
expect_fail "a one-byte edit to a node-hono web/src file" "^$web_copy: differs from $web_tpl: Combobox\\.tsx\\(differs\\)"

new_root; add_web_pair; printf 'x' >> "$root/$web_copy/App.test.tsx"; track; run_check
expect_fail "a one-byte edit to the node-hono swapped App.test.tsx" "^$web_copy: .*App\\.test\\.tsx\\(differs\\)"

new_root; add_web_pair; rm "$root/$web_copy/appName.ts"; track; run_check
expect_fail "a node-hono copy without appName.ts" "^$web_copy: .*appName\\.ts\\(missing\\)"

new_root; add_web_pair; printf 'x' > "$root/$web_copy/extra.ts"; track; run_check
expect_fail "an extra file in the node-hono copy" "^$web_copy: .*extra\\.ts\\(extra\\)"

new_root; add_web_pair; track; git -C "$root" rm -r -q -f --cached "$web_copy"; run_check
expect_pass "node-hono: only the source side tracked passes"

new_root; add_web_pair; run_check
expect_pass "node-hono: an untracked pair is not read (skips, never fails)"

# Both copies in one tree: fastapi-react's own name must not satisfy node-hono's swap (and the reverse).
new_root; add_web_pair; web_copy="templates/fastapi-react/web/src"; web_own="tmpl""fastapireact"; add_web_pair; track; run_check
expect_pass "both web pairs together pass"

web_copy="templates/node-hono/web/src"; web_own="tmpl""nodehono"
new_root; add_web_pair; printf 'expect(h1).toHaveTextContent("tmpl''fastapireact");\n' > "$root/$web_copy/App.test.tsx"; track; run_check
expect_fail "a node-hono App.test.tsx that names fastapi-react's template is not equal after the swap" "^templates/node-hono/web/src: .*App\\.test\\.tsx\\(differs\\)"

new_root; add_web_pair; web_copy="templates/fastapi-react/web/src"; web_own="tmpl""fastapireact"; add_web_pair; printf 'x' >> "$root/$web_copy/Combobox.tsx"; track; run_check
expect_fail "a drifted fastapi-react copy is still caught beside a clean node-hono one" "^templates/fastapi-react/web/src: differs from $web_tpl: Combobox\\.tsx\\(differs\\)"

web_copy="templates/fastapi-react/web/src"
web_own="tmpl""fastapireact"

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

# The admin portal's Access check copy (platform/access/internal/platform/access.go), gated on the portal main or the
# internal/platform dir being tracked.
portal_dir="platform/access/internal/platform"
add_portal() {
  printf 'package platform\n\nconst Access = 1\n' > "$root/$helper/access.go"
  mkdir -p "$root/$portal_dir" "$root/platform/access/cmd/admin-portal"
  cp "$root/$helper/access.go" "$root/$portal_dir/access.go"
  printf 'package main\n' > "$root/platform/access/cmd/admin-portal/main.go"
}
new_root; add_portal; track; run_check
expect_pass "an identical portal access.go passes"

new_root; add_portal; printf 'x' >> "$root/$portal_dir/access.go"; track; run_check
expect_fail "a drifted portal access.go" "^$portal_dir/access\\.go: differs from $helper/access\\.go .*cp "

new_root; add_portal; rm "$root/$portal_dir/access.go"; track; run_check
expect_fail "a missing portal access.go with the portal main tracked" "^$portal_dir/access\\.go: missing: the admin portal carries a copy"

new_root; add_portal; chmod +x "$root/$portal_dir/access.go"; track; run_check
expect_fail "an executable-bit difference in the portal copy" "^$portal_dir/access\\.go: differs"

new_root; printf 'package platform\n' > "$root/$helper/access.go"; mkdir -p "$root/platform/access/cmd/access-user"
printf 'package main\n' > "$root/platform/access/cmd/access-user/main.go"; track; run_check
expect_pass "a CLI-only platform/access (no portal main, no copy) passes"

new_root; printf 'package platform\n' > "$root/$helper/access.go"; mkdir -p "$root/$portal_dir"
printf 'package platform\n' > "$root/$portal_dir/support.go"; track; run_check
expect_fail "support.go alone under internal/platform with no access.go" "^$portal_dir/access\\.go: missing"

# The Python family: templates/fastapi-react/appplatform is the source of truth for templates/flask/appplatform and every
# fastapi-react or flask app's appplatform/. Byte, exec-bit and symlink drift in any compared file fail and name both paths.
py_src="templates/fastapi-react/appplatform"
py_flask="templates/flask/appplatform"
new_py_root() {
  new_root
  mkdir -p "$root/$py_src/tests" "$root/$py_src/testdata"
  printf 'A = 1\n' > "$root/$py_src/a.py"
  printf 'B = 2\n' > "$root/$py_src/tests/test_b.py"
  printf 'x\n' > "$root/$py_src/testdata/notifs-app-ids.txt"
}
add_py_flask() { mkdir -p "$root/templates/flask"; cp -R "$root/$py_src" "$root/$py_flask"; }
add_py_app() { # <name> <template>
  mkdir -p "$root/apps/$1"
  printf 'name: %s\ntemplate: %s\n' "$1" "$2" > "$root/apps/$1/app.yaml"
  cp -R "$root/$py_src" "$root/apps/$1/appplatform"
}

new_py_root; add_py_flask; add_py_app one fastapi-react; add_py_app two flask; track; run_check
expect_pass "identical Python copies (templates/flask and a fastapi-react and a flask app) pass"

new_py_root; add_py_app one flask; printf 'x' >> "$root/apps/one/appplatform/a.py"; track; run_check
expect_fail "a one-byte edit in an app's Python helper names both paths" "^apps/one/appplatform: differs from $py_src: a\\.py\\(differs\\) .*cp -R"

new_py_root; add_py_flask; printf 'x' >> "$root/$py_flask/tests/test_b.py"; track; run_check
expect_fail "a one-byte edit in templates/flask's helper names both paths" "^$py_flask: differs from $py_src: tests/test_b\\.py\\(differs\\)"

new_py_root; add_py_app one fastapi-react; chmod +x "$root/apps/one/appplatform/a.py"; track; run_check
expect_fail "an exec-bit change in a compared Python file" "^apps/one/appplatform: differs from $py_src: a\\.py\\(differs\\)"

new_py_root; add_py_flask; chmod +x "$root/$py_flask/a.py"; track; run_check
expect_fail "an exec-bit change in templates/flask's helper" "^$py_flask: differs from $py_src: a\\.py\\(differs\\)"

new_py_root; add_py_app one flask; rm "$root/apps/one/appplatform/a.py"; ln -s "../../../$py_src/a.py" "$root/apps/one/appplatform/a.py"; track; run_check
expect_fail "a symlink swap of a compared Python file" "^apps/one/appplatform: differs from $py_src: a\\.py\\(differs\\)"

new_py_root; add_py_flask; rm "$root/$py_flask/a.py"; ln -s "../../fastapi-react/appplatform/a.py" "$root/$py_flask/a.py"; track; run_check
expect_fail "a symlink swap in templates/flask's helper" "^$py_flask: differs from $py_src: a\\.py\\(differs\\)"

new_py_root; add_py_app one flask; rm "$root/apps/one/appplatform/tests/test_b.py"; track; run_check
expect_fail "a missing Python helper file" "tests/test_b\\.py\\(missing\\)"

new_py_root; add_py_app one fastapi-react; printf 'x' > "$root/apps/one/appplatform/extra.py"; track; run_check
expect_fail "an extra Python helper file" "extra\\.py\\(extra\\)"

new_py_root; add_py_app one flask; rm -r "$root/apps/one/appplatform"; track; run_check
expect_fail "an app with template: flask and no appplatform/" "^apps/one/appplatform: missing: a flask app carries a copy of $py_src"

new_py_root; add_py_app one fastapi-react; rm -r "$root/apps/one/appplatform"; track; run_check
expect_fail "an app with template: fastapi-react and no appplatform/" "^apps/one/appplatform: missing: a fastapi-react app carries a copy"

new_py_root; add_py_app one flask; track; git -C "$root" rm -r -q -f "$py_src"; run_check
expect_fail "a flask app with no fastapi-react source to compare against" "^apps/one: declares template flask but $py_src has no tracked files"

new_py_root; add_py_app one fastapi-react; track; git -C "$root" rm -r -q -f "$py_src"; run_check
expect_fail "a fastapi-react app with no source to compare against" "^apps/one: declares template fastapi-react but $py_src has no tracked files"

new_py_root; add_py_flask; track; git -C "$root" rm -r -q -f "$py_src"; run_check
expect_fail "a tracked templates/flask copy with no source" "^$py_flask: is tracked but $py_src has no tracked files"

new_root; add_app one; track; run_check
expect_pass "no Python source and nothing needing it (a Go scaffold's scratch tree) passes"

new_py_root; printf 'x = "tmpl''flask"\n' >> "$root/$py_src/a.py"; track; run_check
expect_fail "the flask placeholder in the Python source" "^$py_src/a\\.py: names the placeholder app 'tmplflask'"

new_py_root; printf 'x = "tmpl''fastapireact"\n' >> "$root/$py_src/a.py"; track; run_check
expect_fail "the fastapi-react placeholder in the Python source" "^$py_src/a\\.py: names the placeholder app 'tmplfastapireact'"

new_py_root; track; run_check
expect_pass "only the Python source tracked (no flask copy, no Python apps) passes"

new_py_root; add_py_app other node-spa; rm -r "$root/apps/other/appplatform"; track; run_check
expect_pass "an app of another template is not compared against the Python helper"

new_py_root; add_py_app one flask; track; git -C "$root" rm -r -q -f --cached apps/one/appplatform; run_check
expect_fail "an untracked Python copy is not read (fails, never passes vacuously)" "^apps/one/appplatform: missing"

# The flask static pair and the app.js node test equal go-htmx's, in templates only; skipped when a side is untracked.
gx="templates/go-htmx/internal/app/static"
fx="templates/flask/app/static"
add_static_pair() {
  mkdir -p "$root/$gx" "$root/$fx" "$root/templates/go-htmx/test" "$root/templates/flask/test"
  for f in htmx.min.js app.js app.css; do
    printf '// %s\n' "$f" > "$root/$gx/$f"
    cp "$root/$gx/$f" "$root/$fx/$f"
  done
  printf 'test\n' > "$root/templates/go-htmx/test/app_js.test.mjs"
  cp "$root/templates/go-htmx/test/app_js.test.mjs" "$root/templates/flask/test/app_js.test.mjs"
}
new_root; add_static_pair; track; run_check
expect_pass "an identical flask static pair passes"

new_root; add_static_pair; printf 'x' >> "$root/$fx/app.js"; track; run_check
expect_fail "a one-byte edit to flask's app.js" "^$fx: differs from $gx: app\\.js\\(differs\\)"

new_root; add_static_pair; chmod +x "$root/$fx/app.css"; track; run_check
expect_fail "an exec-bit change in a flask static file" "^$fx: differs from $gx: app\\.css\\(differs\\)"

new_root; add_static_pair; rm "$root/$fx/htmx.min.js"; ln -s "../../../go-htmx/internal/app/static/htmx.min.js" "$root/$fx/htmx.min.js"; track; run_check
expect_fail "a symlink swap of a flask static file" "^$fx: differs from $gx: htmx\\.min\\.js\\(differs\\)"

new_root; add_static_pair; rm "$root/$fx/app.css"; track; run_check
expect_fail "a missing flask static file" "app\\.css\\(missing\\)"

new_root; add_static_pair; rm "$root/$gx/app.css"; track; run_check
expect_fail "a missing go-htmx source static file while flask's is tracked" "app\\.css\\(source missing\\)"

new_root; add_static_pair; printf 'x' >> "$root/templates/flask/test/app_js.test.mjs"; track; run_check
expect_fail "a one-byte edit to flask's app_js.test.mjs" "^templates/flask/test: differs from templates/go-htmx/test: app_js\\.test\\.mjs\\(differs\\)"

new_root; add_static_pair; chmod +x "$root/templates/flask/test/app_js.test.mjs"; track; run_check
expect_fail "an exec-bit change in flask's app_js.test.mjs" "app_js\\.test\\.mjs\\(differs\\)"

new_root; add_static_pair; track; git -C "$root" rm -r -q -f --cached templates/flask; run_check
expect_pass "static pair: only the source side tracked (a Go scaffold's scratch tree) passes"

new_root; add_static_pair; track; git -C "$root" rm -r -q -f --cached templates/go-htmx; run_check
expect_pass "static pair: only the copy side tracked passes"

# The notifs app-id fixture of both Python templates equals go-react's.
nid_src="templates/go-react/internal/platform/testdata"
add_notifs_pair() {
  new_py_root; add_py_flask
  mkdir -p "$root/$nid_src"
  printf 'x\n' > "$root/$nid_src/notifs-app-ids.txt"
}
add_notifs_pair; track; run_check
expect_pass "identical notifs-app-ids.txt copies pass"

add_notifs_pair; printf 'y' >> "$root/$nid_src/notifs-app-ids.txt"; track; run_check
expect_fail "go-react's notifs-app-ids.txt changed (both Python copies named)" "^templates/fastapi-react/appplatform/testdata: differs from $nid_src: notifs-app-ids\\.txt\\(differs\\)"
expect_fail "go-react's notifs-app-ids.txt changed (flask copy named)" "^templates/flask/appplatform/testdata: differs from $nid_src: notifs-app-ids\\.txt\\(differs\\)"

# Both Python copies change together: the helper family stays equal, only the go-react pair catches it.
add_notifs_pair; printf 'y' >> "$root/$py_src/testdata/notifs-app-ids.txt"; printf 'y' >> "$root/$py_flask/testdata/notifs-app-ids.txt"; track; run_check
expect_fail "both Python notifs-app-ids.txt drift from go-react's together" "^templates/fastapi-react/appplatform/testdata: differs from $nid_src"

add_notifs_pair; chmod +x "$root/$py_flask/testdata/notifs-app-ids.txt"; track; run_check
expect_fail "an exec-bit change in a copy of notifs-app-ids.txt" "notifs-app-ids\\.txt\\(differs\\)"

add_notifs_pair; track; git -C "$root" rm -r -q -f --cached "$nid_src"; run_check
expect_pass "notifs ids: only the copy side tracked passes"

add_notifs_pair; track; git -C "$root" rm -r -q -f --cached templates/fastapi-react templates/flask; run_check
expect_pass "notifs ids: only the source side tracked passes"

# The golden fragment fixtures: flask's app/tests/golden equals go-htmx's internal/app/testdata/golden, in templates only.
gg="templates/go-htmx/internal/app/testdata/golden"
fg="templates/flask/app/tests/golden"
add_golden_pair() {
  new_root
  mkdir -p "$root/$gg" "$root/$fg"
  printf '{"fixtures":[]}\n' > "$root/$gg/inputs.json"
  printf '<p>one</p>' > "$root/$gg/one.html"
  printf '<p>two</p>' > "$root/$gg/two.html"
  cp "$root/$gg/"* "$root/$fg/"
}
add_golden_pair; track; run_check
expect_pass "identical golden fixtures pass"

add_golden_pair; printf 'x' >> "$root/$fg/one.html"; track; run_check
expect_fail "a one-byte edit to a flask golden names both paths" "^$fg: differs from $gg: one\\.html\\(differs\\)"

add_golden_pair; printf 'x' >> "$root/$gg/inputs.json"; track; run_check
expect_fail "a one-byte edit to go-htmx's inputs.json" "^$fg: differs from $gg: inputs\\.json\\(differs\\)"

add_golden_pair; rm "$root/$fg/two.html"; track; run_check
expect_fail "a missing flask golden" "two\\.html\\(missing\\)"

add_golden_pair; rm "$root/$gg/two.html"; track; run_check
expect_fail "a golden only flask tracks (source missing)" "two\\.html\\(source missing\\)"

add_golden_pair; chmod +x "$root/$fg/one.html"; track; run_check
expect_fail "an exec-bit change in a flask golden" "one\\.html\\(differs\\)"

add_golden_pair; track; git -C "$root" rm -r -q -f --cached templates/flask; run_check
expect_pass "goldens: only the source side tracked (a Go scaffold's scratch tree) passes"

add_golden_pair; track; git -C "$root" rm -r -q -f --cached templates/go-htmx; run_check
expect_pass "goldens: only the copy side tracked passes"

# The Node family: templates/node-hono/appplatform (testdata/pki included) is the source of truth for every node-hono
# app's appplatform/. Byte, exec-bit and symlink drift fail and name both paths; families key on `template:`.
nd_src="templates/node-hono/appplatform"
new_nd_root() {
  new_root
  mkdir -p "$root/$nd_src/tests" "$root/$nd_src/testdata/pki"
  printf 'export const A = 1;\n' > "$root/$nd_src/a.ts"
  printf 'export const B = 2;\n' > "$root/$nd_src/tests/b.test.ts"
  printf 'x\n' > "$root/$nd_src/testdata/notifs-app-ids.txt"
  printf 'cert\n' > "$root/$nd_src/testdata/pki/leaf.crt"
}
add_nd_app() { # <name> [template]
  mkdir -p "$root/apps/$1"
  printf 'name: %s\ntemplate: %s\n' "$1" "${2:-node-hono}" > "$root/apps/$1/app.yaml"
  cp -R "$root/$nd_src" "$root/apps/$1/appplatform"
}

new_nd_root; add_nd_app one; add_nd_app two; track; run_check
expect_pass "identical Node app copies pass"

new_nd_root; add_nd_app one; printf 'x' >> "$root/apps/one/appplatform/a.ts"; track; run_check
expect_fail "a one-byte edit in a Node app's helper names both paths" "^apps/one/appplatform: differs from $nd_src: a\\.ts\\(differs\\) .*cp -R"

new_nd_root; add_nd_app one; printf 'x' >> "$root/apps/one/appplatform/testdata/pki/leaf.crt"; track; run_check
expect_fail "a one-byte edit to a Node app's pki/leaf.crt names both paths" "^apps/one/appplatform: differs from $nd_src: testdata/pki/leaf\\.crt\\(differs\\)"

new_nd_root; add_nd_app one; chmod +x "$root/apps/one/appplatform/a.ts"; track; run_check
expect_fail "an exec-bit change in a Node app's helper" "^apps/one/appplatform: differs from $nd_src: a\\.ts\\(differs\\)"

new_nd_root; add_nd_app one; rm "$root/apps/one/appplatform/a.ts"; ln -s "../../../$nd_src/a.ts" "$root/apps/one/appplatform/a.ts"; track; run_check
expect_fail "a symlink swap in a Node app's helper" "^apps/one/appplatform: differs from $nd_src: a\\.ts\\(differs\\)"

new_nd_root; add_nd_app one; rm "$root/apps/one/appplatform/tests/b.test.ts"; track; run_check
expect_fail "a missing Node helper file" "tests/b\\.test\\.ts\\(missing\\)"

new_nd_root; add_nd_app one; printf 'x' > "$root/apps/one/appplatform/extra.ts"; track; run_check
expect_fail "an extra Node helper file" "extra\\.ts\\(extra\\)"

new_nd_root; add_nd_app one; rm -r "$root/apps/one/appplatform"; track; run_check
expect_fail "a node-hono app with no appplatform/" "^apps/one/appplatform: missing: a node-hono app carries a copy of $nd_src"

new_nd_root; add_nd_app one; track; git -C "$root" rm -r -q -f "$nd_src"; run_check
expect_fail "a node-hono app with no source to compare against" "^apps/one: declares template node-hono but $nd_src has no tracked files"

new_nd_root; printf 'const x = "tmpl''nodehono";\n' >> "$root/$nd_src/a.ts"; track; run_check
expect_fail "the node-hono placeholder in the Node source" "^$nd_src/a\\.ts: names the placeholder app 'tmplnodehono'"

new_nd_root; track; run_check
expect_pass "only the Node source tracked (no Node apps) passes"

new_nd_root; add_nd_app one go-react; rm -r "$root/apps/one/appplatform"; track; run_check
expect_fail "a Go app is not compared against the Node helper (only its own go-react helper is missing)" "^apps/one/internal/platform: missing"
if grep -q 'appplatform' <<< "$out"; then failed=$((failed + 1)); echo "FAIL: a Go app was compared against the Node helper"; echo "$out"; else passed=$((passed + 1)); fi

# A Node app is never compared against the Python helper, and a Python app never against the Node helper.
new_nd_root; add_nd_app one; mkdir -p "$root/$py_src"; printf 'A = 1\n' > "$root/$py_src/a.py"; track; run_check
expect_pass "a Node app is not compared against the Python helper"

new_py_root; mkdir -p "$root/$nd_src"; printf 'export const A = 1;\n' > "$root/$nd_src/a.ts"; add_py_app pyone fastapi-react; track; run_check
expect_pass "a Python app is not compared against the Node helper"

new_nd_root; add_nd_app one; track; git -C "$root" rm -r -q -f --cached apps/one/appplatform; run_check
expect_fail "an untracked Node copy is not read (fails, never passes vacuously)" "^apps/one/appplatform: missing"

# The notifs app-id fixture of templates/node-hono equals go-react's (templates only).
new_nd_root; mkdir -p "$root/$nid_src"; printf 'x\n' > "$root/$nid_src/notifs-app-ids.txt"; track; run_check
expect_pass "identical Node notifs-app-ids.txt passes"

new_nd_root; mkdir -p "$root/$nid_src"; printf 'y\n' > "$root/$nid_src/notifs-app-ids.txt"; track; run_check
expect_fail "go-react's notifs-app-ids.txt differs from node-hono's" "^$nd_src/testdata: differs from $nid_src: notifs-app-ids\\.txt\\(differs\\)"

new_nd_root; mkdir -p "$root/$nid_src"; printf 'x\n' > "$root/$nid_src/notifs-app-ids.txt"; chmod +x "$root/$nd_src/testdata/notifs-app-ids.txt"; track; run_check
expect_fail "an exec-bit change in node-hono's notifs-app-ids.txt" "notifs-app-ids\\.txt\\(differs\\)"

new_nd_root; mkdir -p "$root/$nid_src"; printf 'y\n' > "$root/$nid_src/notifs-app-ids.txt"; track; git -C "$root" rm -r -q -f --cached "$nid_src"; run_check
expect_pass "node notifs ids: only the copy side tracked passes"

# The shared push files and the service worker. An app that tracks web/src/webpush.ts carries the template's copies of the
# shared files and web/public/sw.js; an app with its own sw.js and no webpush.ts is left alone.
add_push() { # <app>: webpush.ts and sw.js in go-react and the app, identical
  mkdir -p "$root/templates/go-react/web/src" "$root/templates/go-react/web/public" "$root/apps/$1/web/src" "$root/apps/$1/web/public"
  printf 'export const P = 1;\n' > "$root/templates/go-react/web/src/webpush.ts"
  printf 'var TRAIL = 1;\n' > "$root/templates/go-react/web/public/sw.js"
  cp "$root/templates/go-react/web/src/webpush.ts" "$root/apps/$1/web/src/webpush.ts"
  cp "$root/templates/go-react/web/public/sw.js" "$root/apps/$1/web/public/sw.js"
}
new_root; add_app one; add_push one; track; run_check
expect_pass "identical webpush.ts and sw.js copies pass"

new_root; add_app one; add_push one; printf 'x' >> "$root/apps/one/web/public/sw.js"; track; run_check
expect_fail "a drifted sw.js in an app that tracks webpush.ts" "^apps/one/web/public/sw\\.js: differs from templates/go-react/web/public/sw\\.js"

new_root; add_app one; add_push one; printf 'x' >> "$root/apps/one/web/src/webpush.ts"; track; run_check
expect_fail "a drifted webpush.ts in a go-react app" "^apps/one/web/src/webpush\\.ts: differs from templates/go-react/web/src/webpush\\.ts"

new_root; add_app one; add_push one
printf 'export const H = 1;\n' > "$root/templates/go-react/web/src/sha256.ts"
printf 'export const H = 1;\nx' > "$root/apps/one/web/src/sha256.ts"
track; run_check
expect_fail "a drifted sha256.ts (another shared-list member) in a go-react app" "^apps/one/web/src/sha256\\.ts: differs from templates/go-react/web/src/sha256\\.ts"

new_root; add_app one; add_push one; rm "$root/apps/one/web/src/webpush.ts"; printf 'own worker\n' > "$root/apps/one/web/public/sw.js"; track; run_check
expect_pass "a go-react app with its own sw.js and no webpush.ts passes"

new_root; add_app one; add_push one; rm "$root/apps/one/web/public/sw.js"; track; run_check
expect_fail "an app tracking webpush.ts without sw.js" "^apps/one/web/public/sw\\.js: missing"

add_sw_mirror() { # <fastapi-react|node-hono> [sw.js content]: the copy template with a web/src file and its sw.js
  mkdir -p "$root/templates/go-react/web/public" "$root/templates/go-react/web/src" "$root/templates/$1/web/src" "$root/templates/$1/web/public"
  printf 'export const A = 1;\n' > "$root/templates/go-react/web/src/Combobox.tsx"
  cp "$root/templates/go-react/web/src/Combobox.tsx" "$root/templates/$1/web/src/Combobox.tsx"
  printf 'export const APP_NAME = "one";\n' > "$root/templates/go-react/web/src/appName.ts"
  printf 'export const APP_NAME = "two";\n' > "$root/templates/$1/web/src/appName.ts"
  printf 'var TRAIL = 1;\n' > "$root/templates/go-react/web/public/sw.js"
  printf '%s' "${2:-var TRAIL = 1;
}" > "$root/templates/$1/web/public/sw.js"
}
new_root; add_sw_mirror fastapi-react; add_sw_mirror node-hono; track; run_check
expect_pass "identical sw.js across the three React templates passes"

new_root; add_sw_mirror fastapi-react "var TRAIL = 2;
"; track; run_check
expect_fail "a drifted sw.js in fastapi-react" "^templates/fastapi-react/web/src: differs from templates/go-react/web/src: .*sw\\.js\\(differs\\)"

new_root; add_sw_mirror node-hono; add_sw_mirror fastapi-react; rm "$root/templates/node-hono/web/public/sw.js"; track; run_check
expect_fail "a missing sw.js in node-hono" "^templates/node-hono/web/src: differs from templates/go-react/web/src: .*sw\\.js\\(missing\\)"

new_root; add_sw_mirror fastapi-react; rm -r "$root/templates/go-react/web/src"; track; run_check
expect_pass "a tree holding only one React template's web/src passes"

# The real repo: every template source the skip rules rely on is tracked, so a silent skip can never hide a deleted source.
repo_root="$(git -C "$here" rev-parse --show-toplevel)"
for src in templates/fastapi-react/appplatform/__init__.py templates/flask/appplatform/__init__.py \
  templates/go-react/internal/platform/testdata/notifs-app-ids.txt templates/fastapi-react/appplatform/testdata/notifs-app-ids.txt \
  templates/go-htmx/internal/app/static/htmx.min.js templates/go-htmx/internal/app/static/app.js templates/go-htmx/internal/app/static/app.css \
  templates/go-htmx/test/app_js.test.mjs templates/flask/test/app_js.test.mjs templates/flask/app/static/app.js templates/flask/app/static/htmx.min.js templates/flask/app/static/app.css \
  templates/flask/appplatform/testdata/notifs-app-ids.txt templates/node-hono/appplatform/testdata/notifs-app-ids.txt \
  templates/node-hono/appplatform/access.ts templates/node-hono/appplatform/testdata/pki/leaf.crt templates/node-hono/appplatform/testdata/pki/leaf.key \
  templates/go-react/web/src/App.test.tsx templates/fastapi-react/web/src/App.test.tsx templates/node-hono/web/src/App.test.tsx \
  templates/go-react/web/public/sw.js templates/fastapi-react/web/public/sw.js templates/node-hono/web/public/sw.js \
  templates/go-htmx/internal/app/testdata/golden/inputs.json templates/flask/app/tests/golden/inputs.json \
  platform/access/internal/platform/access.go platform/status/internal/platform/access.go; do
  if [ -n "$(git -C "$repo_root" ls-files -- "$src")" ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: real repo: $src is not tracked"; fi
done

# CLI behaviour.

rc=0; out="$("$check" --bogus 2>&1)" || rc=$?
if [ "$rc" -eq 2 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: unknown argument exits 2 (rc=$rc)"; fi
rc=0; out="$("$check" --root 2>&1)" || rc=$?
if [ "$rc" -eq 2 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: missing --root value exits 2 (rc=$rc)"; fi

echo "check-template-copies tests: $passed passed, $failed failed"
[ "$failed" -eq 0 ]
