#!/usr/bin/env bash
# test-class: docker
# test_template_node_hono_live.sh: the node-hono twin of test_template_fastapi_react_live.sh, run by CI. Scaffolds a
# fresh app (tmpl<random>) from the real node-hono template into a scratch copy of the repo with the real
# `app-new.sh`, then runs that app's own test_*.sh files (vitest, the npm lock check, the web build and tests, and the
# final image against real Postgres and Redis) through the scratch copy's platform/test/run.sh, proving a fresh app
# passes its own tests unchanged. Also asserts no placeholder literal survives the rename, that the repo lints pass on
# the scaffold, that editing one byte of the scaffolded appplatform/ copy makes check-template-copies fail naming both
# paths (mutation phase, run last), and that test_lock.sh fails on a copy whose package.json changed without a relock
# (stale-lock case, never run against the staged scaffold).
#
# Cost: the nested files run serially (inside a runner `run.sh` forces one job and skips prewarm), so the outer class
# prewarms the images (node, Postgres, Redis; the node-hono Dockerfile adds only the node image, see
# platform/test/prewarm.sh) before this file starts. TEST_FILE_TIMEOUT is one global run.sh knob (default 1800 s, not
# settable per file), so this file keeps the default and wraps its nested run.sh in its own inner `timeout`
# (TEST_FILE_TIMEOUT minus 300 s, at most 1500 s): a hang is killed here, naming its step, before the outer limit fires.
# The nested run never selects this file: it is given the scaffold's apps/<name>/test_*.sh files explicitly, and the
# scaffold carries no platform/scaffold smoke script. A killed nested test_image.sh can leave containers named
# tmpl-<pid>-<random> (see its header for the cleanup command). Stay well under about 900 s on a warm cache or investigate.
# The stale-lock case resolves against the npm registry (test_lock.sh is the one Node test allowed network); when the
# registry or image is unreachable test_lock.sh skips itself, which this file reports as a failure of the case.
#
# Needs docker; without a usable docker daemon it skips with a loud notice and exits 0. REQUIRE_DOCKER=1 turns a skip
# into a failure (a skip is not a pass).
# SC1091: sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh.
# shellcheck disable=SC1091,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
root="$(cd "$here/../.." && pwd)"

# The inner timeout must fire before the outer per-file limit (TEST_FILE_TIMEOUT, default 1800 s): 300 s earlier, at most 1500 s.
file_timeout="${TEST_FILE_TIMEOUT:-1800}"
inner_timeout=$((file_timeout - 300))
[ "$inner_timeout" -le 1500 ] || inner_timeout=1500
if [ "$inner_timeout" -lt 120 ]; then
  echo "FAIL: TEST_FILE_TIMEOUT=$file_timeout leaves no room for an inner timeout (need at least 420)"
  exit 1
fi

skip() {
  if [ "${REQUIRE_DOCKER:-0}" = 1 ]; then
    echo "FAIL: $(basename "$0"): $1 (REQUIRE_DOCKER=1 turns a skip into a failure)"
    exit 1
  fi
  echo "################################################################"
  echo "## $(basename "$0") SKIPPED: $1"
  echo "## A freshly scaffolded app was NOT run through its own tests. Run it on a docker host before merge (REQUIRE_DOCKER=1)."
  echo "################################################################"
  exit 0
}

command -v docker > /dev/null 2>&1 || skip "docker is not installed"
docker info > /dev/null 2>&1 || skip "the docker daemon is not reachable by this user"

command -v jq > /dev/null 2>&1 || { echo "FAIL: $(basename "$0"): jq is required (the stale-lock case edits package.json with it)"; exit 1; }

t_init

S="$T_TMP/repo"
mkdir -p "$S/apps"
step() { echo "test_template_node_hono_live: $*"; }

step "copying the repo's platform/, templates/ and Makefile into a scratch tree"
for item in platform templates; do
  mkdir -p "$S/$item"
  tar -C "$root/$item" --exclude=node_modules --exclude=./go-react/web/dist --exclude=./node-hono/web/dist \
    --exclude=./node-hono/dist --exclude=./node-hono/.dev --exclude=.venv --exclude=__pycache__ --exclude=.pytest_cache -cf - . | tar -C "$S/$item" -xf - \
    || { echo "FAIL: copying $item into the scratch tree"; exit 1; }
done
cp -- "$root/Makefile" "$S/Makefile" || { echo "FAIL: copying the Makefile"; exit 1; }

name="tmpl$RANDOM"
step "app-new $name (TEMPLATE=node-hono)"
run_cmd "$S/platform/scaffold/app-new.sh" "$name" --template node-hono --purpose "Template smoke test app"
expect_rc "app-new scaffolds $name from node-hono" 0
if [ "$rc" -ne 0 ]; then
  t_finish
  exit 1
fi
for f in test_node.sh test_lock.sh test_web.sh test_image.sh; do
  expect_file "the scaffold carries $f" "$S/apps/$name/$f"
done

# No placeholder literal survives (split string: this file never holds the placeholder whole). Nothing is excluded:
# test files build the literal from split strings themselves and never carry it whole, so a hit is a real leak.
placeholder="tmpl""nodehono"
if grep -rIl -- "$placeholder" "$S/apps/$name" > "$T_TMP/placeholder-hits.txt" 2> /dev/null; then
  _fail "no $placeholder survives in the scaffold" "found in: $(tr '\n' ' ' < "$T_TMP/placeholder-hits.txt")"
else
  _pass
fi

# The scaffolded app.yaml, the input of the flag-on build the nested test_image.sh skips, is valid and carries its own
# generated notifs_id (the format app-new.sh generates), never the template's.
run_cmd "$S/platform/registry/validate-app-yaml.sh" "$S/apps/$name/app.yaml"
expect_rc "the scaffolded app.yaml passes validate-app-yaml.sh" 0
app_notifs_id="$(sed -n 's/^notifs_id: //p' "$S/apps/$name/app.yaml")"
tmpl_notifs_id="$(sed -n 's/^notifs_id: //p' "$S/templates/node-hono/app.yaml")"
if [[ "$app_notifs_id" =~ ^[a-z][a-z0-9]{9}$ ]]; then _pass; else
  _fail "the scaffolded notifs_id is 10 chars ^[a-z][a-z0-9]{9}\$" "got '$app_notifs_id'"; fi
if [ -n "$tmpl_notifs_id" ] && [ "$app_notifs_id" != "$tmpl_notifs_id" ]; then _pass; else
  _fail "the scaffolded notifs_id differs from the template's" "app '$app_notifs_id', template '$tmpl_notifs_id'"; fi

# "Must be true": the scaffold passes the repo lints once git add-ed (the -A keeps appplatform/testdata/pki/leaf.key
# through the .gitignore negation). The lints that read tracked files, on a scratch git work tree of the scratch repo.
git -C "$S" init -q || { echo "FAIL: git init in the scratch repo"; exit 1; }
git -C "$S" add -A || { echo "FAIL: git add in the scratch repo"; exit 1; }
for lint in check-apps check-template-copies check-node; do
  run_cmd "$S/platform/lint/$lint.sh" --root "$S"
  expect_rc "the scaffold passes $lint" 0
done

mapfile -t files < <(cd "$S" && find "apps/$name" -maxdepth 1 -name 'test_*.sh' | LC_ALL=C sort)
if [ "${#files[@]}" -eq 0 ]; then
  echo "FAIL: the scaffolded app has no test_*.sh"
  exit 1
fi
step "running ${#files[@]} nested file(s) under timeout $inner_timeout s: ${files[*]}"

log="$T_TMP/nested.txt"
start=$SECONDS
nested_rc=0
# TEST_IMAGE_SKIP_FLAG_ON=1, on this command only: the nested test_image.sh skips its second, flag-on (notifs: true)
# image build, which is rename-invariant and proved by the template's own test_image.sh (the comment at its knob says why).
TEST_IMAGE_SKIP_FLAG_ON=1 timeout -k 20 "$inner_timeout" "$S/platform/test/run.sh" "${files[@]}" > "$log" 2>&1 || nested_rc=$?
elapsed=$((SECONDS - start))
step "nested run.sh rc=$nested_rc in ${elapsed}s"
cat -- "$log"

if [ "$nested_rc" -eq 124 ] || [ "$nested_rc" -eq 137 ]; then
  _fail "nested run of the scaffolded app's tests" "hit the inner ${inner_timeout}s timeout (see the last '== apps/$name/...' line above for the step that hung)"
else
  expect_eq "the scaffolded app passes its own tests unchanged" "$nested_rc" "0"
fi
# Far below the global limit. A regression past about 900 s on a warm cache should be visible.
if [ "$elapsed" -lt 900 ]; then _pass; else _fail "nested wall time ${elapsed}s" "is not well under the 1800 s global limit (about 900 s allowed on a warm cache)"; fi

# Stale-lock case: test_lock.sh on a SEPARATE copy (never the staged scaffold) whose package.json gained one more exact
# dependency (postgres-array, already in the lock at that version, so the pin lint is satisfied) without a relock. It
# must fail because the lock is stale: the script's own line is required, so a pin-lint error or a pull failure (which
# makes test_lock.sh skip, exit 0) cannot pass.
step "stale-lock case: test_lock.sh on a copy whose package.json changed without a relock"
stale="$T_TMP/stale"
mkdir -p "$stale/apps/$name/web"
for f in test_lock.sh Dockerfile package.json package-lock.json web/package.json web/package-lock.json; do
  cp -- "$S/apps/$name/$f" "$stale/apps/$name/$f" || { echo "FAIL: copying $f for the stale-lock case"; exit 1; }
done
pa_ver="$(jq -r '.packages["node_modules/postgres-array"].version // empty' "$stale/apps/$name/package-lock.json")"
[ -n "$pa_ver" ] || { echo "FAIL: no postgres-array version found in the scaffold package-lock.json"; exit 1; }
jq --arg v "$pa_ver" '.dependencies["postgres-array"] = $v' "$stale/apps/$name/package.json" > "$T_TMP/stale-package.json" \
  || { echo "FAIL: editing the stale copy's package.json"; exit 1; }
cp -- "$T_TMP/stale-package.json" "$stale/apps/$name/package.json" || { echo "FAIL: writing the stale copy's package.json"; exit 1; }
if [ "$(jq -r '.dependencies["postgres-array"]' "$stale/apps/$name/package.json")" = "$pa_ver" ]; then _pass; else _fail "the stale copy gained the postgres-array pin" "version '$pa_ver' not inserted"; fi
run_cmd "$S/platform/lint/check-node.sh" --root "$stale"
expect_rc "the stale copy still passes the pin lint (it is stale, not mis-pinned)" 0
run_cmd bash "$stale/apps/$name/test_lock.sh"
if [ "$rc" -ne 0 ]; then _pass; else _fail "test_lock.sh fails on a stale lock" "it exited 0"; fi
expect_out_has "the stale-lock failure is the lock check's own message" "package-lock.json is out of date with package.json"

# Mutation phase (last, so every earlier phase saw the clean scaffold): edit one byte of the scaffolded appplatform/ copy,
# git add it (the lint reads only tracked index entries, so an unstaged edit is not seen), and expect check-template-copies
# to fail naming the copy and its source. Then revert and stage again.
step "mutation phase: one byte of apps/$name/appplatform/zone.ts"
victim="apps/$name/appplatform/zone.ts"
cp -- "$S/$victim" "$T_TMP/zone.ts.orig" || { echo "FAIL: saving $victim"; exit 1; }
printf ' ' >> "$S/$victim"
git -C "$S" add -- "$victim" || { echo "FAIL: git add of $victim"; exit 1; }
run_cmd "$S/platform/lint/check-template-copies.sh" --root "$S"
if [ "$rc" -ne 0 ]; then _pass; else _fail "check-template-copies fails after a one-byte edit of the scaffolded helper" "it exited 0"; fi
expect_out_has "the failure names the scaffolded copy" "apps/$name/appplatform: differs from"
expect_out_has "the failure names the source of truth and the differing file" "templates/node-hono/appplatform: zone.ts(differs)"
cp -- "$T_TMP/zone.ts.orig" "$S/$victim"
git -C "$S" add -- "$victim" || { echo "FAIL: git add of $victim"; exit 1; }
run_cmd "$S/platform/lint/check-template-copies.sh" --root "$S"
expect_rc "check-template-copies passes again after the revert" 0

t_finish
