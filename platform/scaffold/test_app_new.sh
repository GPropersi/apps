#!/usr/bin/env bash
# test-class: heavy
# Tests for app-new.sh and `make app-new` on a scratch copy of the repo (the scripts it calls, the real go-react
# template, the Makefile). Mocked: network and host tools are stubs that fail and log, git is a logging wrapper.
# Proves: the happy path yields a valid app with no placeholder left (also for a hyphenated name and a Go-keyword
# name); every refusal (invalid, reserved, pg_-prefixed, existing, declared elsewhere, unknown template, missing
# purpose) leaves apps/ unchanged; a forced failure mid-copy leaves nothing behind; the access scope and the Dockerfile
# pin checks are not vacuous (one defect each, separate runs, distinct messages); no network or ssh call is made and
# git runs only inside the scratch work tree.
# SC1091: sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh. SC2016: the single-quoted
# `$HOME` and backticks in one purpose string, and the stub body, are meant literally. SC2012: ls -A of directories this
# test created, only to compare listings.
# shellcheck disable=SC1091,SC2154,SC2016,SC2012
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
root="$(cd "$here/../.." && pwd)"
placeholder="tmpl""goreact"

real_git="$(command -v git)"
t_init
export TMPDIR="$T_TMP/tmp"
mkdir -p "$TMPDIR"

S="$T_TMP/repo"
mkdir -p "$S/platform/scaffold" "$S/platform/registry" "$S/platform/lib" "$S/platform/lint" "$S/templates/go-react" "$S/apps"
cp -- "$root/platform/scaffold/app-new.sh" "$S/platform/scaffold/"
cp -- "$root/platform/registry/validate-app-yaml.sh" "$root/platform/registry/reserved-names.txt" "$S/platform/registry/"
cp -- "$root/platform/lib/yaml-subset.sh" "$S/platform/lib/"
cp -- "$root/platform/lint/check-apps.sh" "$root/platform/lint/check-template-copies.sh" "$root/platform/lint/check-python.sh" "$root/platform/lint/check-node.sh" "$S/platform/lint/"
cp -- "$root/platform/lint/hygiene-allow.txt" "$S/platform/lint/"
cp -- "$root/Makefile" "$S/Makefile"
tar -C "$root/templates/go-react" --exclude=node_modules --exclude=./web/dist -cf - . | tar -C "$S/templates/go-react" -xf -
mkdir -p "$S/templates/go-htmx"
tar -C "$root/templates/go-htmx" -cf - . | tar -C "$S/templates/go-htmx" -xf -
mkdir -p "$S/templates/fastapi-react" "$S/templates/flask"
tar -C "$root/templates/fastapi-react" --exclude=node_modules --exclude=./web/dist -cf - . | tar -C "$S/templates/fastapi-react" -xf -
tar -C "$root/templates/flask" -cf - . | tar -C "$S/templates/flask" -xf -
mkdir -p "$S/templates/node-hono"
tar -C "$root/templates/node-hono" --exclude=node_modules --exclude=./web/dist --exclude=./dist -cf - . | tar -C "$S/templates/node-hono" -xf -
echo "apps" > "$S/apps/README.md"
app_new="$S/platform/scaffold/app-new.sh"
tpl="$S/templates/go-react"

# Network and host tools must never be called; git is the real one behind a logger.
for tool in ssh curl wget nc docker platform scp rsync; do t_stub "$tool" 97; done
{
  printf '#!/usr/bin/env bash\n'
  printf 'printf "git %%s\\n" "$*" >> "$CALL_LOG"\n'
  printf 'exec %q "$@"\n' "$real_git"
} > "$STUB_BIN/git"
chmod +x "$STUB_BIN/git"

snap() { find "$S/apps" -print0 | LC_ALL=C sort -z | xargs -0 -r stat -c '%n %F %s' | md5sum; }
leftovers() { ls -A "$TMPDIR" | tr '\n' ' '; }

# refuse <label> <want rc> <fixed text the output must carry> <args...>
refuse() {
  local label="$1" want_rc="$2" text="$3" before after
  shift 3
  before="$(snap)"
  run_cmd "$app_new" "$@"
  expect_rc "$label: exit status" "$want_rc"
  expect_out_has "$label: message" "$text"
  after="$(snap)"
  expect_eq "$label: apps/ unchanged" "$after" "$before"
  expect_eq "$label: no temp leftovers" "$(leftovers)" ""
}

# ---- happy path ----
run_cmd "$app_new" demo --purpose "Demo app for tests"
expect_rc "demo: scaffolded" 0
expect_out_has "demo: next steps name the test command" "make test-app APP=demo"
expect_out_has "demo: next steps mention access.env" "/etc/platform/access.env"
expect_file "demo: app.yaml" "$S/apps/demo/app.yaml"
expect_eq "demo: name" "$(sed -n 's/^name: //p' "$S/apps/demo/app.yaml")" "demo"
expect_eq "demo: owner default" "$(sed -n 's/^owner: //p' "$S/apps/demo/app.yaml")" "gpropersi"
expect_eq "demo: purpose" "$(sed -n 's/^purpose: //p' "$S/apps/demo/app.yaml")" "Demo app for tests"
expect_eq "demo: template kept" "$(sed -n 's/^template: //p' "$S/apps/demo/app.yaml")" "go-react"
expect_eq "demo: no placeholder in any file" "$(grep -rIl -- "$placeholder" "$S/apps/demo" | tr '\n' ' ')" ""
expect_eq "demo: no placeholder in any path" "$(find "$S/apps/demo" -name "*$placeholder*" | tr '\n' ' ')" ""
expect_eq "demo: APP_NAME" "$(sed -n 's/^export const APP_NAME = //p' "$S/apps/demo/web/src/appName.ts")" '"demo";'
expect_eq "demo: page title" "$(sed -n 's#.*<title>\(.*\)</title>.*#\1#p' "$S/apps/demo/web/index.html")" "demo"
expect_eq "demo: manifest name" "$(sed -n 's/^  "name": //p' "$S/apps/demo/web/public/manifest.webmanifest")" '"demo",'
expect_eq "demo: manifest short_name" "$(sed -n 's/^  "short_name": //p' "$S/apps/demo/web/public/manifest.webmanifest")" '"demo",'
expect_eq "demo: module path" "$(sed -n 's/^module //p' "$S/apps/demo/go.mod")" "github.com/gpropersi/apps/apps/demo"
expect_eq "demo: Go package identifier" "$(sed -n 's/^package //p' "$S/apps/demo/appmeta.go")" "app_demo"
expect_out_has_text "$(cat "$S/apps/demo/internal/app/run.go")" '"github.com/gpropersi/apps/apps/demo/internal/platform"' "demo: import path rewritten"
expect_out_has_text "$(cat "$S/apps/demo/internal/app/run.go")" 'app_demo "github.com/gpropersi/apps/apps/demo"' "demo: import alias is the identifier"
expect_eq "demo: nothing but the new app was added" "$(ls -A "$S/apps" | tr '\n' ' ')" "README.md demo "
expect_eq "demo: no temp leftovers" "$(leftovers)" ""
demo_id="$(sed -n 's/^notifs_id: //p' "$S/apps/demo/app.yaml")"
if [[ "$demo_id" =~ ^[a-z][a-z0-9]{9}$ ]]; then _pass; else _fail "demo: notifs_id is 10 chars ^[a-z][a-z0-9]{9}\$ (got '$demo_id')"; fi
expect_eq "demo: the template's sample id was replaced" "$(grep -c 'a0b0c0d0e0' "$S/apps/demo/app.yaml")" "0"
expect_eq "demo: display_name defaults to the name" "$(sed -n 's/^display_name: //p' "$S/apps/demo/app.yaml")" "demo"
expect_eq "demo: exactly one notifs_id line" "$(grep -c '^notifs_id:' "$S/apps/demo/app.yaml")" "1"
expect_out_has "demo: the output names the permanent id" "notifs_id $demo_id"

# The template's hygiene allowlist lines are repeated for the new app, and the next steps stage the allowlist file.
allow="$S/platform/lint/hygiene-allow.txt"
expect_out_has "demo: git add names the allowlist file" "git add apps/demo platform/lint/hygiene-allow.txt && make lint"
expect_eq "demo: allowlist entry for webpush-util.test.ts" "$(grep -cxF 'apps/demo/web/src/webpush-util.test.ts ipv4' "$allow")" "1"
expect_eq "demo: allowlist entry for webpush-contract.json" "$(grep -cxF 'apps/demo/internal/platform/testdata/webpush-contract.json ipv4' "$allow")" "1"
allow_before="$(md5sum < "$allow")"
run_cmd "$app_new" demo --purpose "Demo app for tests"
expect_rc "demo again: refused" 1
expect_eq "demo again: the allowlist is byte-identical" "$(md5sum < "$allow")" "$allow_before"

# Allowlist edge cases: no trailing newline in the file, and a template line repeated. The file stays well-formed.
allow_orig="$T_TMP/hygiene-allow.orig"
cp -- "$allow" "$allow_orig"
tpl_allow="$(grep -m1 -- '^templates/go-react/' "$allow")"
printf '%s\n%s' "$(cat "$allow_orig")" "$tpl_allow" > "$allow"
run_cmd "$app_new" allowedge --purpose "Allowlist edge cases"
expect_rc "allowlist edge: scaffolded" 0
expect_eq "allowlist edge: no blank line or glued entries" "$(grep -c -E '^$|[^ ]+ [a-z0-9_-]+ +apps/' "$allow")" "0"
expect_eq "allowlist edge: no duplicate lines among the new app's entries" "$(grep -- '^apps/allowedge/' "$allow" | sort | uniq -d | wc -l | tr -d ' ')" "0"
expect_eq "allowlist edge: the new app's entry was added once" "$(grep -cxF -- "apps/allowedge/${tpl_allow#templates/go-react/}" "$allow")" "1"
rm -r "$S/apps/allowedge"
cp -- "$allow_orig" "$allow"

# A second app gets its own id; a forced collision with an existing id is regenerated; --display-name is honored.
run_cmd env APP_NEW_TEST=1 "APP_NEW_ID_CANDIDATES=$demo_id zz9yy8xx7w" "$app_new" idcollide --purpose "Id collision" --display-name "Id Collide"
expect_rc "id collision: scaffolded" 0
expect_eq "id collision: the colliding candidate is skipped" "$(sed -n 's/^notifs_id: //p' "$S/apps/idcollide/app.yaml")" "zz9yy8xx7w"
expect_eq "id collision: display name" "$(sed -n 's/^display_name: //p' "$S/apps/idcollide/app.yaml")" "Id Collide"
run_cmd env APP_NEW_TEST=1 "APP_NEW_ID_CANDIDATES=Bad-Id $demo_id" "$app_new" idbad --purpose "Bad candidates"
expect_rc "invalid and taken candidates fall back to a random id" 0
bad_id="$(sed -n 's/^notifs_id: //p' "$S/apps/idbad/app.yaml")"
if [[ "$bad_id" =~ ^[a-z][a-z0-9]{9}$ ]] && [ "$bad_id" != "$demo_id" ]; then _pass; else _fail "idbad: a valid fresh random id (got '$bad_id')"; fi
if cmp -s -- "$S/apps/demo/Dockerfile" "$tpl/Dockerfile"; then _pass; else _fail "demo: Dockerfile copied unchanged"; fi
if diff -r -q -- "$tpl/internal/platform" "$S/apps/demo/internal/platform" > /dev/null; then _pass; else _fail "demo: helper package byte-identical"; fi

# Offline: no network or host call, and git only inside the scratch tree (a temp dir under TMPDIR, never the repo). The
# call log is cumulative, so this is checked after the demo run and again at the very end over every run.
check_offline() { # <label>
  local tool
  for tool in ssh curl wget nc docker platform scp rsync; do
    if grep -Eq "^$tool( |\$)" "$CALL_LOG"; then _fail "$1: $tool was called"; else _pass; fi
  done
  expect_calls_has "$1: git ran in the scratch tree (init)" "git -C $TMPDIR/"
  if grep -Eq "^git -C $TMPDIR/[^ ]+ init " "$CALL_LOG" && grep -Eq "^git -C $TMPDIR/[^ ]+ add " "$CALL_LOG"; then _pass; else _fail "$1: the git wrapper saw init and add"; fi
  if grep -q '^git' "$CALL_LOG" && ! grep '^git' "$CALL_LOG" | grep -v "^git -C $TMPDIR/" | grep -q .; then _pass; else _fail "$1: every git call runs -C inside the scratch tree"; fi
  if grep -qF -- "$S" "$CALL_LOG"; then _fail "$1: a call mentions the repo"; else _pass; fi
}
check_offline "demo"

# The same name again, now existing.
refuse "existing apps/demo" 1 "already exists" demo --purpose "Again"

# ---- a hyphenated name, a keyword name, owner and purpose carrying sed/shell syntax ----
run_cmd "$app_new" demo-app --owner alice --purpose 'A&B \1 s#x#y# $HOME `id` ok'
expect_rc "hyphenated name" 0
expect_eq "hyphen: Go package identifier" "$(sed -n 's/^package //p' "$S/apps/demo-app/appmeta.go")" "app_demo_app"
expect_eq "hyphen: module path keeps the hyphen" "$(sed -n 's/^module //p' "$S/apps/demo-app/go.mod")" "github.com/gpropersi/apps/apps/demo-app"
expect_eq "hyphen: owner" "$(sed -n 's/^owner: //p' "$S/apps/demo-app/app.yaml")" "alice"
expect_eq "hyphen: purpose is literal" "$(sed -n 's/^purpose: //p' "$S/apps/demo-app/app.yaml")" 'A&B \1 s#x#y# $HOME `id` ok'
expect_eq "hyphen: no placeholder left" "$(grep -rIl -- "$placeholder" "$S/apps/demo-app" | tr '\n' ' ')" ""

run_cmd "$app_new" go --purpose "A Go keyword as a name"
expect_rc "keyword name" 0
expect_eq "keyword: Go package identifier is not the keyword" "$(sed -n 's/^package //p' "$S/apps/go/appmeta.go")" "app_go"

# ---- refusals leave apps/ unchanged ----
refuse "uppercase name" 1 "must match" Demo --purpose "x"
refuse "one-letter name" 1 "must match" a --purpose "x"
refuse "path in the name" 1 "must match" ../escape --purpose "x"
refuse "slash in the name" 1 "must match" a/b --purpose "x"
refuse "name with a space" 1 "must match" "a b" --purpose "x"
refuse "reserved name" 1 "is reserved" redis --purpose "x"
refuse "reserved -test suffix" 1 "name ends in -test (reserved for test instances)" foo-test --purpose "x"
refuse "27-character name" 1 "name over 26 characters" abcdefghijklmnopqrstuvwxyza --purpose "x"
refuse "pg_ prefixed Postgres identifier" 1 "refused Postgres identifier" pg-thing --purpose "x"
refuse "the placeholder as a name" 1 "placeholder" "${placeholder}-x" --purpose "x"
refuse "unknown template" 1 "template 'no-such-template' is not available yet (available: " fresh --template no-such-template --purpose "x"
# The list is sorted and holds go-react (equality would break as soon as another template ships).
avail="$(sed -n "s/.*(available: \(.*\))\$/\1/p" <<< "$out" | tr -d ' ' | tr ',' '\n')"
expect_eq "unknown template: available list is sorted" "$avail" "$(LC_ALL=C sort <<< "$avail")"
expect_out_has "unknown template: available list holds go-react" "go-react"
refuse "nonsense template" 1 "template '../x' is not available yet" fresh --template ../x --purpose "x"
refuse "owner that is an email" 1 "short handle" fresh --owner a@b.example --purpose "x"
refuse "purpose over 120 chars" 1 "maximum is 120" fresh --purpose "$(printf 'x%.0s' $(seq 130))"
refuse "multi-line purpose" 1 "single line" fresh --purpose $'one\ntwo'
refuse "missing purpose" 2 "--purpose" fresh
refuse "blank purpose" 2 "--purpose" fresh --purpose "   "
refuse "missing name" 2 "NAME is required" --purpose "x"
refuse "unknown flag" 2 "unknown argument" fresh --bogus

# A name already declared by another app's app.yaml (its directory name differs), exact or by Postgres identifier.
mkdir -p "$S/apps/dirname"
printf 'name: taken-name\n' > "$S/apps/dirname/app.yaml"
refuse "name declared by another app.yaml" 1 "already declared by apps/dirname/app.yaml" taken-name --purpose "x"
printf 'name: dup_one\n' > "$S/apps/dirname/app.yaml"
refuse "Postgres identifier already used by another app.yaml" 1 "already declared by apps/dirname/app.yaml" dup-one --purpose "x"
printf 'name: renamed-app\nprevious_names:\n  - old-name\n' > "$S/apps/dirname/app.yaml"
refuse "a previous name of another app" 1 "is a previous name of 'renamed-app' (apps/dirname/app.yaml)" old-name --purpose "x"
rm -r "$S/apps/dirname"

# A templates/ directory without an app.yaml is not a template (and is not listed as available).
mkdir -p "$S/templates/empty"
refuse "template dir without app.yaml" 1 "template 'empty' is not available yet (available: " fresh --template empty --purpose "x"
rmdir "$S/templates/empty"

# owner and purpose are plain text: control characters and leading or inner YAML syntax are refused.
for bad in 'x: y' '"q' "'q" 'a # b' '[x]' '{x}' '*a' '&a' '!a' '|a' '>a' '%a' '@a' '-a' '#a' '?a' ',a'; do
  refuse "purpose '$bad'" 1 "must be plain text" fresh --purpose "$bad"
done
refuse "control character in purpose" 1 "control characters" fresh --purpose $'bell\a'
refuse "YAML syntax in owner" 1 "must be plain text" fresh --owner '"x' --purpose "x"

# An ambient NAME, PURPOSE, OWNER or TEMPLATE in the environment is never used by make app-new.
before="$(snap)"
run_cmd env NAME=ambient PURPOSE=ambient make -C "$S" app-new
expect_rc "ambient NAME and PURPOSE are ignored" 2
expect_eq "ambient NAME and PURPOSE: apps/ unchanged" "$(snap)" "$before"
run_cmd env OWNER=ambient TEMPLATE=no-such-template make -C "$S" app-new NAME=envtest PURPOSE=x
expect_rc "ambient OWNER and TEMPLATE are ignored" 0
expect_eq "ambient OWNER ignored" "$(sed -n 's/^owner: //p' "$S/apps/envtest/app.yaml")" "gpropersi"
rm -r "$S/apps/envtest"

# The placeholder is found anywhere: in a binary file, in another case, in a path; a symlink or a newline path is refused.
printf 'x\0TmplGoReact\0' > "$tpl/blob.bin"
refuse "placeholder in a binary file" 1 "still present" nobin --purpose "x"
rm -f "$tpl/blob.bin"
printf 'tmpl_go_react\n' > "$tpl/variant.txt"
refuse "placeholder in another spelling" 1 "still present" novariant --purpose "x"
rm -f "$tpl/variant.txt"
printf 'x\n' > "$tpl/tmplgoreact.txt"
run_cmd "$app_new" renamed-file --purpose "x"
expect_rc "a file named with the placeholder is renamed" 0
expect_file "renamed file" "$S/apps/renamed-file/renamed-file.txt"
rm -r "$S/apps/renamed-file"
rm -f "$tpl/tmplgoreact.txt"
ln -s /etc/passwd "$tpl/link"
refuse "symlink in the template" 1 "contains symlinks" nolink --purpose "x"
rm -f "$tpl/link"

# ---- a forced failure mid-copy leaves no partial directory ----
failing="$T_TMP/failing-bin"
mkdir -p "$failing"
printf '#!/bin/sh\nexit 1\n' > "$failing/tar"
chmod +x "$failing/tar"
before="$(snap)"
run_cmd env "PATH=$failing:$PATH" "$app_new" midcopy --purpose "x"
expect_rc "failed copy: exit status" 1
expect_out_has "failed copy: message" "copying templates/go-react failed"
expect_eq "failed copy: apps/ unchanged" "$(snap)" "$before"
expect_eq "failed copy: no temp leftovers" "$(leftovers)" ""

# ---- the checks are not vacuous: one defect each, separate runs, distinct messages ----
# (1) access: public only (the app.yaml is valid for the registry; check-apps refuses it for this template).
cp -- "$tpl/app.yaml" "$T_TMP/app.yaml.orig"
printf 'access: public\n' >> "$tpl/app.yaml"
refuse "access: public" 1 "access 'public' is not supported by template go-react" nopublic --purpose "x"
expect_out_lacks "access: public run reports no Dockerfile defect" "pinned"
cp -- "$T_TMP/app.yaml.orig" "$tpl/app.yaml"
printf 'access: restricted\n' >> "$tpl/app.yaml"
refuse "access: restricted" 1 "access 'restricted' is not supported by template go-react" norestricted --purpose "x"
cp -- "$T_TMP/app.yaml.orig" "$tpl/app.yaml"
printf 'access: family\n' >> "$tpl/app.yaml"
run_cmd "$app_new" famok --purpose "x"
expect_rc "access: family passes" 0
rm -r "$S/apps/famok"
cp -- "$T_TMP/app.yaml.orig" "$tpl/app.yaml"

# (2) a Dockerfile defect only: an unpinned FROM, then a root USER.
cp -- "$tpl/Dockerfile" "$T_TMP/Dockerfile.orig"
sed -i '0,/@sha256:[0-9a-f]*/s///' "$tpl/Dockerfile"
refuse "unpinned FROM" 1 "is not pinned as @sha256" nounpin --purpose "x"
expect_out_lacks "unpinned FROM run reports no access defect" "access"
cp -- "$T_TMP/Dockerfile.orig" "$tpl/Dockerfile"
sed -i 's/^USER 65532:65532$/USER root/' "$tpl/Dockerfile"
refuse "root USER" 1 "final-stage USER root is not a literal numeric non-zero uid" noroot --purpose "x"
cp -- "$T_TMP/Dockerfile.orig" "$tpl/Dockerfile"

# (3) the helper copy drifting from the template: a placeholder in the template's helper dir is rewritten in the app's
# copy, so the copies differ (and the template's own helper dir is refused).
cp -- "$tpl/internal/platform/jobs.go" "$T_TMP/jobs.go.orig"
printf '\n// %s is the template app\n' "$placeholder" >> "$tpl/internal/platform/jobs.go"
refuse "placeholder in the template helpers" 1 "names the placeholder app" nodrift --purpose "x"
cp -- "$T_TMP/jobs.go.orig" "$tpl/internal/platform/jobs.go"

# The template is intact again: one more scaffold passes.
run_cmd "$app_new" restored --purpose "x"
expect_rc "template restored: scaffold passes" 0

# ---- go-react invariance: exact renamed identifiers and zero leftover placeholder (content and paths) ----
run_cmd "$app_new" invar-app --purpose "Invariance"
expect_rc "invariance: scaffolded" 0
expect_eq "invariance: module path" "$(sed -n 's/^module //p' "$S/apps/invar-app/go.mod")" "github.com/gpropersi/apps/apps/invar-app"
expect_eq "invariance: package identifier" "$(sed -n 's/^package //p' "$S/apps/invar-app/appmeta.go")" "app_invar_app"
expect_eq "invariance: app.yaml name" "$(sed -n 's/^name: //p' "$S/apps/invar-app/app.yaml")" "invar-app"
expect_eq "invariance: no leftover in content" "$(grep -rilE 'tmpl.?go.?react' "$S/apps/invar-app" | tr '\n' ' ')" ""
expect_eq "invariance: no leftover in paths" "$(find "$S/apps/invar-app" -iname '*tmpl*go*react*' | tr '\n' ' ')" ""
rm -r "$S/apps/invar-app"

# ---- go-htmx: scaffolds with the placeholder rewritten; the helper lint (run inside app-new) passes against go-react ----
htmx_placeholder="tmpl""gohtmx"
run_cmd "$app_new" htmxdemo --template go-htmx --purpose "Htmx"
expect_rc "go-htmx: scaffolded (the helper copy lint passed)" 0
expect_eq "go-htmx: template kept" "$(sed -n 's/^template: //p' "$S/apps/htmxdemo/app.yaml")" "go-htmx"
expect_eq "go-htmx: module path" "$(sed -n 's/^module //p' "$S/apps/htmxdemo/go.mod")" "github.com/gpropersi/apps/apps/htmxdemo"
expect_eq "go-htmx: package identifier" "$(sed -n 's/^package //p' "$S/apps/htmxdemo/appmeta.go")" "app_htmxdemo"
expect_eq "go-htmx: no placeholder in content" "$(grep -rilE 'tmpl.?go.?htmx' "$S/apps/htmxdemo" | tr '\n' ' ')" ""
expect_eq "go-htmx: no placeholder in paths" "$(find "$S/apps/htmxdemo" -iname "*$htmx_placeholder*" | tr '\n' ' ')" ""
expect_file "go-htmx: committed htmx asset copied" "$S/apps/htmxdemo/internal/app/static/htmx.min.js"
rm -r "$S/apps/htmxdemo"
# The scratch tree must carry templates/go-react (the lint's comparison source): without it in the repo, the same
# scaffold cannot pass the helper lint.
mv -- "$S/templates/go-react" "$S/templates-go-react.away"
run_cmd "$app_new" htmxnoreact --template go-htmx --purpose "Htmx"
if [ "$rc" -ne 0 ]; then _pass; else _fail "go-htmx without templates/go-react: the lint has no comparison source" "rc=$rc"; fi
expect_out_has "go-htmx without templates/go-react: the lint names the missing source" "no tracked files to compare against"
mv -- "$S/templates-go-react.away" "$S/templates/go-react"
rm -rf "$S/apps/htmxnoreact"

# ---- step 4's family mapping: the comparison source is the scaffolded template's family source of truth ----
# fastapi-react is its own source: the scaffold compares against its scratch copy and passes (no go-react needed).
mv -- "$S/templates/go-react" "$S/templates-go-react.away"
run_cmd "$app_new" pydemo --template fastapi-react --purpose "Python"
expect_rc "fastapi-react: scaffolded (the Python helper copy lint passed, with no go-react in the scratch tree)" 0
expect_eq "fastapi-react: template kept" "$(sed -n 's/^template: //p' "$S/apps/pydemo/app.yaml")" "fastapi-react"
expect_eq "fastapi-react: no placeholder in content" "$(grep -rilE 'tmpl.?fastapi.?react' "$S/apps/pydemo" | tr '\n' ' ')" ""
expect_eq "fastapi-react: helper copied unchanged" "$(diff -r "$S/templates/fastapi-react/appplatform" "$S/apps/pydemo/appplatform" | wc -l | tr -d ' ')" "0"
rm -r "$S/apps/pydemo"
mv -- "$S/templates-go-react.away" "$S/templates/go-react"
# A stub template (an app.yaml only, accepted by step 2) in no known family is refused, fail closed, apps/ unchanged.
mkdir -p "$S/templates/zz-stub"
printf 'schema_version: 1\nname: tmplzzstub\nowner: o\npurpose: p\nnotifs_id: aaaaaaaaaa\ntemplate: zz-stub\nmemory_cap: 64m\nport: 8080\ndisplay_name: tmplzzstub\n' > "$S/templates/zz-stub/app.yaml"
refuse "stub template in no known family" 1 "template 'zz-stub' belongs to no known helper family" stubapp --template zz-stub --purpose "x"
rm -r "$S/templates/zz-stub"

# ---- the Python templates: fastapi-react and flask ----
# Both scaffold with the placeholder rewritten everywhere, the project name and the lock's root package renamed in the
# PEP 503 normalised form, and the helper package copied from templates/fastapi-react (the family source of truth).
for pt in fastapi-react flask; do
  case "$pt" in fastapi-react) pn=pyreact; pph="tmpl""fastapireact" ;; *) pn=pyflask; pph="tmpl""flask" ;; esac
  run_cmd "$app_new" "$pn" --template "$pt" --purpose "Python $pt" --display-name "Display $pn"
  expect_rc "$pt: scaffolded (all four checks passed)" 0
  d="$S/apps/$pn"
  expect_eq "$pt: template kept" "$(sed -n 's/^template: //p' "$d/app.yaml")" "$pt"
  expect_eq "$pt: no placeholder in content" "$(grep -rIl -- "$pph" "$d" | tr '\n' ' ')" ""
  expect_eq "$pt: no placeholder in paths" "$(find "$d" -name "*$pph*" | tr '\n' ' ')" ""
  expect_eq "$pt: no .venv or __pycache__ copied" "$(find "$d" \( -name .venv -o -name __pycache__ \) | tr '\n' ' ')" ""
  expect_eq "$pt: pyproject name" "$(sed -n 's/^name = //p' "$d/pyproject.toml" | head -n 1)" "\"$pn\""
  expect_eq "$pt: lock root package" "$(grep -B1 -A2 '^name = "'"$pn"'"$' "$d/uv.lock" | grep -c 'virtual = "\."')" "1"
  if cmp -s -- "$d/Dockerfile" "$S/templates/$pt/Dockerfile"; then _pass; else _fail "$pt: Dockerfile copied unchanged"; fi
  expect_eq "$pt: helper package byte-identical to fastapi-react's" "$(diff -r "$S/templates/fastapi-react/appplatform" "$d/appplatform" | wc -l | tr -d ' ')" "0"
  expect_eq "$pt: notifs_id generated" "$(grep -c '^notifs_id: [a-z][a-z0-9]\{9\}$' "$d/app.yaml")" "1"
done
expect_eq "fastapi-react: APP_NAME" "$(sed -n 's/^export const APP_NAME = //p' "$S/apps/pyreact/web/src/appName.ts")" '"pyreact";'
expect_eq "fastapi-react: page title" "$(sed -n 's#.*<title>\(.*\)</title>.*#\1#p' "$S/apps/pyreact/web/index.html")" "pyreact"
expect_eq "fastapi-react: web package name" "$(sed -n 's/^  "name": //p' "$S/apps/pyreact/web/package.json")" '"pyreact-web",'
rm -r "$S/apps/pyreact" "$S/apps/pyflask"

# A double hyphen is the one name whose normalised form differs (py--demo is py-demo to uv); the other files keep the name.
run_cmd "$app_new" py--demo --template flask --purpose "Normalised"
expect_rc "py--demo: scaffolded" 0
expect_eq "py--demo: pyproject name is the normalised form" "$(sed -n 's/^name = //p' "$S/apps/py--demo/pyproject.toml" | head -n 1)" '"py-demo"'
expect_eq "py--demo: lock root package is the normalised form" "$(grep -c '^name = "py-demo"$' "$S/apps/py--demo/uv.lock")" "1"
expect_eq "py--demo: app.yaml keeps the plain name" "$(sed -n 's/^name: //p' "$S/apps/py--demo/app.yaml")" "py--demo"
rm -r "$S/apps/py--demo"
refuse "an underscore name cannot be scaffolded" 1 "must match" py_demo --template flask --purpose "x"

# The helper lint needs templates/fastapi-react as the comparison source: without it flask cannot scaffold.
mv -- "$S/templates/fastapi-react" "$S/templates-fastapi-react.away"
run_cmd "$app_new" pynosrc --template flask --purpose "x"
if [ "$rc" -ne 0 ]; then _pass; else _fail "flask without templates/fastapi-react: the lint has no comparison source" "rc=$rc"; fi
expect_out_has "flask without templates/fastapi-react: the lint names the missing source" "no tracked files to compare against"
mv -- "$S/templates-fastapi-react.away" "$S/templates/fastapi-react"
rm -rf "$S/apps/pynosrc"

# A loose pin in the template is refused by check-python, naming it, with apps/ unchanged.
cp -- "$S/templates/flask/pyproject.toml" "$T_TMP/pyproject.orig"
sed -i 's/"flask==3\.1\.3"/"flask>=3.1.3"/' "$S/templates/flask/pyproject.toml"
refuse "a loose pin in the template" 1 "check-python" pyloose --template flask --purpose "x"
expect_out_has "a loose pin in the template: the finding names the line" "flask>=3.1.3"
cp -- "$T_TMP/pyproject.orig" "$S/templates/flask/pyproject.toml"

# notifs: true keeps the flag in the scaffold (the Python image tests cover the routes themselves).
cp -- "$S/templates/flask/app.yaml" "$T_TMP/flask-app.yaml.orig"
printf '\nnotifs: true\n' >> "$S/templates/flask/app.yaml"
run_cmd "$app_new" pynotifs --template flask --purpose "Notifs on"
expect_rc "flask notifs: true scaffold" 0
expect_eq "flask notifs: true keeps the flag" "$(sed -n 's/^notifs: //p' "$S/apps/pynotifs/app.yaml")" "true"
rm -r "$S/apps/pynotifs"
cp -- "$T_TMP/flask-app.yaml.orig" "$S/templates/flask/app.yaml"

# ---- node-hono: its own helper-family source, with go-react copied in for the web pair ----
nh_ph="tmpl""nodehono"
# Build output and installed packages planted in the scratch template must never reach the scaffold (the copy excludes).
mkdir -p "$S/templates/node-hono/dist" "$S/templates/node-hono/node_modules/x" "$S/templates/node-hono/web/node_modules/x" "$S/templates/node-hono/web/dist"
printf 'x\n' > "$S/templates/node-hono/dist/x.js"
printf 'x\n' > "$S/templates/node-hono/node_modules/x/i.js"
printf 'x\n' > "$S/templates/node-hono/web/node_modules/x/i.js"
printf 'x\n' > "$S/templates/node-hono/web/dist/x.js"
run_cmd "$app_new" nodeapp --template node-hono --purpose "Node" --display-name "Display nodeapp"
expect_rc "node-hono: scaffolded (every check, check-node included, passed)" 0
d="$S/apps/nodeapp"
expect_eq "node-hono: template kept" "$(sed -n 's/^template: //p' "$d/app.yaml")" "node-hono"
expect_eq "node-hono: no placeholder in content" "$(grep -rIl -- "$nh_ph" "$d" | tr '\n' ' ')" ""
expect_eq "node-hono: no placeholder in any case or spacing" "$(grep -rilE 'tmpl.?node.?hono' "$d" | tr '\n' ' ')" ""
expect_eq "node-hono: no placeholder in paths" "$(find "$d" -iname '*tmpl*node*hono*' | tr '\n' ' ')" ""
expect_eq "node-hono: package.json name" "$(sed -n 's/^  "name": //p' "$d/package.json")" '"nodeapp",'
expect_eq "node-hono: web package.json name" "$(sed -n 's/^  "name": //p' "$d/web/package.json")" '"nodeapp-web",'
expect_eq "node-hono: lock names (top level and packages[\"\"])" "$(jq -r '[.name, .packages[""].name] | join(" ")' "$d/package-lock.json")" "nodeapp nodeapp"
expect_eq "node-hono: web lock names (top level and packages[\"\"])" "$(jq -r '[.name, .packages[""].name] | join(" ")' "$d/web/package-lock.json")" "nodeapp-web nodeapp-web"
expect_eq "node-hono: APP_NAME" "$(sed -n 's/^export const APP_NAME = //p' "$d/web/src/appName.ts")" '"nodeapp";'
expect_eq "node-hono: page title" "$(sed -n 's#.*<title>\(.*\)</title>.*#\1#p' "$d/web/index.html")" "nodeapp"
if cmp -s -- "$d/Dockerfile" "$S/templates/node-hono/Dockerfile"; then _pass; else _fail "node-hono: Dockerfile copied unchanged"; fi
expect_eq "node-hono: helper package byte-identical to the template's" "$(diff -r "$S/templates/node-hono/appplatform" "$d/appplatform" | wc -l | tr -d ' ')" "0"
expect_file "node-hono: the test TLS leaf key is scaffolded" "$d/appplatform/testdata/pki/leaf.key"
expect_eq "node-hono: the real .gitignore keeps a scaffolded app's leaf.key (negation)" "$("$real_git" -C "$root" check-ignore -q --no-index -- apps/nodeapp/appplatform/testdata/pki/leaf.key; echo $?)" "1"
expect_eq "node-hono: the real .gitignore keeps the template's leaf.key (negation)" "$("$real_git" -C "$root" check-ignore -q --no-index -- templates/node-hono/appplatform/testdata/pki/leaf.key; echo $?)" "1"
expect_eq "node-hono: the real .gitignore still ignores another .key" "$("$real_git" -C "$root" check-ignore -q --no-index -- apps/nodeapp/appplatform/testdata/pki/other.key; echo $?)" "0"
expect_eq "node-hono: no node_modules or dist copied" "$(find "$d" \( -name node_modules -o -name dist \) | tr '\n' ' ')" ""
expect_eq "node-hono: notifs_id generated" "$(grep -c '^notifs_id: [a-z][a-z0-9]\{9\}$' "$d/app.yaml")" "1"
rm -r "$d"
rm -rf "$S/templates/node-hono/dist" "$S/templates/node-hono/node_modules" "$S/templates/node-hono/web/node_modules" "$S/templates/node-hono/web/dist"

# A stale placeholder name in the template's web lock is refused (the lock names are checked at the top level and under
# packages[""], and the whole-tree placeholder scan also trips), with apps/ unchanged.
cp -- "$S/templates/node-hono/web/package-lock.json" "$T_TMP/node-weblock.orig"
sed -i '0,/"name": "tmpl''nodehono-web"/s//"name": "tmplnodehonoXweb"/' "$S/templates/node-hono/web/package-lock.json"
refuse "a wrong web lock name" 1 "web/package-lock.json" nodebadlock --template node-hono --purpose "x"
cp -- "$T_TMP/node-weblock.orig" "$S/templates/node-hono/web/package-lock.json"

# A missing lock is refused.
mv -- "$S/templates/node-hono/web/package-lock.json" "$T_TMP/node-weblock.away"
refuse "a missing web lock" 1 "web/package-lock.json" nodenolock --template node-hono --purpose "x"
mv -- "$T_TMP/node-weblock.away" "$S/templates/node-hono/web/package-lock.json"

# notifs: true keeps the flag and still passes the static lints.
cp -- "$S/templates/node-hono/app.yaml" "$T_TMP/node-app.yaml.orig"
printf '\nnotifs: true\n' >> "$S/templates/node-hono/app.yaml"
run_cmd "$app_new" nodenotifs --template node-hono --purpose "Notifs on"
expect_rc "node-hono notifs: true scaffold" 0
expect_eq "node-hono notifs: true keeps the flag" "$(sed -n 's/^notifs: //p' "$S/apps/nodenotifs/app.yaml")" "true"
rm -r "$S/apps/nodenotifs"
cp -- "$T_TMP/node-app.yaml.orig" "$S/templates/node-hono/app.yaml"

# A caret pin in the template is refused by check-node, naming it, with apps/ unchanged.
cp -- "$S/templates/node-hono/package.json" "$T_TMP/node-package.orig"
sed -i 's/"hono": "5\.0\.3"/"hono": "^5.0.3"/' "$S/templates/node-hono/package.json"
refuse "a caret pin in the node-hono template" 1 "(node pins)" nodeloose --template node-hono --purpose "x"
expect_out_has "a caret pin in the node-hono template: the finding names the key" "dependencies.hono '^5.0.3'"
cp -- "$T_TMP/node-package.orig" "$S/templates/node-hono/package.json"

# The web pair compares against go-react: without templates/go-react the scaffold fails naming the missing source.
mv -- "$S/templates/go-react" "$S/templates-go-react.away"
run_cmd "$app_new" nodenoreact --template node-hono --purpose "x"
mv -- "$S/templates-go-react.away" "$S/templates/go-react"
expect_rc "node-hono without templates/go-react: refused" 1
expect_out_has "node-hono without templates/go-react: names the missing source" "templates/go-react is missing"
expect_eq "node-hono without templates/go-react: no app created" "$(ls -d "$S/apps/nodenoreact" 2> /dev/null | wc -l | tr -d ' ')" "0"
expect_eq "node-hono cases: no temp leftovers" "$(leftovers)" ""

# ---- a synthetic template (go-fixture, scratch copy only) proves the scaffold is template-generic ----
fx="$S/templates/go-fixture"
mkdir -p "$fx"
tar -C "$tpl" --exclude=node_modules --exclude=./web/dist -cf - . | tar -C "$fx" -xf -
fx_placeholder="tmpl""gofixture"
while IFS= read -r -d '' f; do sed -i "s#$placeholder#$fx_placeholder#g" "$f"; done < <(grep -rIlZ -- "$placeholder" "$fx")
while IFS= read -r p; do
  mv -- "$p" "$(dirname "$p")/$(basename "$p" | sed "s#$placeholder#$fx_placeholder#g")"
done < <(find "$fx" -depth -name "*$placeholder*")
printf 'package %s\n\nconst Fixture = "%s"\n' "$fx_placeholder" "$fx_placeholder" > "$fx/fixture.go"
printf '<p>%s</p>\n' "$fx_placeholder" > "$fx/fixture.html"
refuse "fixture: the template's placeholder as a name" 1 "placeholder 'tmplgofixture'" tmpl-go-fixture --purpose "x"
refuse "fixture: the placeholder variant as a name" 1 "placeholder" "x-tmplgofixture" --purpose "x"
run_cmd "$app_new" fxdemo --template go-fixture --purpose "Fixture"
expect_rc "fixture: scaffolded" 0
expect_eq "fixture: .go file rewritten" "$(sed -n 's/^package //p' "$S/apps/fxdemo/fixture.go")" "app_fxdemo"
expect_eq "fixture: .html file rewritten" "$(sed -n 's#<p>\(.*\)</p>#\1#p' "$S/apps/fxdemo/fixture.html")" "fxdemo"
expect_eq "fixture: no leftover in content" "$(grep -rilE 'tmpl.?go.?fixture' "$S/apps/fxdemo" | tr '\n' ' ')" ""
rm -r "$S/apps/fxdemo"
printf 'x\0TMPL_GO_FIXTURE\0' > "$fx/blob.bin"
refuse "fixture: leftover in a binary file" 1 "still present" fxbin --template go-fixture --purpose "x"
rm -f "$fx/blob.bin"
rm -r "$fx"

# ---- a scaffold with `notifs: true` builds and passes the Go tests (hyphenated and keyword names too) ----
# The flag only turns on the phone-notification routes; the secret key is host-side, so this proves build and Go tests
# only. go-env.sh pins the toolchain (GOTOOLCHAIN) exactly as test_go.sh does.
. "$root/platform/jobs/go-env.sh" || { echo "test_app_new: FAIL: the pinned Go toolchain is not usable"; exit 1; }
printf '\nnotifs: true\n' >> "$tpl/app.yaml"
for nn in notifs-demo map; do
  run_cmd "$app_new" "$nn" --purpose "Notifs on"
  expect_rc "notifs: true scaffold '$nn'" 0
  expect_eq "notifs: true scaffold '$nn' keeps the flag" "$(sed -n 's/^notifs: //p' "$S/apps/$nn/app.yaml")" "true"
  if (cd "$S/apps/$nn" && CGO_ENABLED=0 go test -count=1 ./...) > "$T_TMP/go-notifs-$nn.txt" 2>&1; then
    _pass
  else
    _fail "notifs: true scaffold '$nn': go test ./... passes" "$(tail -n 40 "$T_TMP/go-notifs-$nn.txt")"
  fi
  rm -r "$S/apps/$nn"
done
cp -- "$T_TMP/app.yaml.orig" "$tpl/app.yaml"

# ---- make app-new ----
before="$(snap)"
run_cmd make -C "$S" -n app-new NAME=viamake PURPOSE="Via make"
expect_rc "make -n app-new" 0
expect_out_has "make -n app-new: calls the script" "platform/scaffold/app-new.sh"
expect_eq "make -n app-new: apps/ unchanged" "$(snap)" "$before"
run_cmd make -C "$S" app-new
expect_rc "make app-new without NAME" 2
expect_out_has "make app-new without NAME: usage" "usage: make app-new NAME=<name>"
run_cmd make -C "$S" app-new NAME=viamake PURPOSE="Via make" OWNER=bob
expect_rc "make app-new" 0
expect_eq "make app-new: owner passed" "$(sed -n 's/^owner: //p' "$S/apps/viamake/app.yaml")" "bob"
run_cmd make -C "$S" app-new NAME=viamake2 PURPOSE="Via make" TEMPLATE=no-such-template
expect_rc "make app-new unknown template (make reports a failed recipe as 2)" 2
expect_out_has "make app-new unknown template: message" "is not available yet"
expect_eq "no temp leftovers at the end" "$(leftovers)" ""

run_cmd make -C "$S" app-new NAME=nopurpose
expect_rc "make app-new without PURPOSE" 2
expect_out_has "make app-new without PURPOSE: usage" "usage: make app-new NAME=<name>"
expect_eq "no temp leftovers after the make cases" "$(leftovers)" ""
check_offline "whole run"

t_finish
