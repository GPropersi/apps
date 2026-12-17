#!/usr/bin/env bash
# Tests for check-call-fixtures.sh against scratch git repos: a valid fixture set passes; an invalid-JSON file, a bad
# name, an oversize file, an empty file, a NUL byte, a 65th fixture, a non-example address and a nested path are each
# rejected naming the file; --app limits the check to one app.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
check="$here/check-call-fixtures.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

passed=0
failed=0

new_root() {
  root="$(mktemp -d "$tmp/root.XXXXXX")"
  mkdir -p "$root/apps/one/testdata/calls"
  git -C "$root" init -q -b main
  calls="$root/apps/one/testdata/calls"
}

# track: stage everything so git ls-files lists it.
track() { git -C "$root" add -A; }

run_check() {
  rc=0
  out="$("$check" --root "$root" "$@" 2>&1)" || rc=$?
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

new_root
printf '{"send_hour":15,"time_zone":"America/Los_Angeles"}\n' > "$calls/settings-send-hour-15.json"
printf '{"send_hour":7}\n' > "$calls/settings-restore.json"
printf '{"name":"zz test-call label","month":6,"day":15,"year":null,"offsets":[0],"yearly":true}\n' > "$calls/date-labelled.json"
printf '{"email":"alice@example.test"}\n' > "$calls/with-address.json"
track; run_check
expect_pass "valid fixtures, including an @example.test address"

new_root
run_check
expect_pass "an app without fixtures"

new_root
printf '{"a":' > "$calls/broken.json"; track; run_check
expect_fail "invalid JSON is rejected and named" 'apps/one/testdata/calls/broken\.json: is not valid JSON'

new_root
printf '{"a":NaN}' > "$calls/nan.json"; track; run_check
expect_fail "NaN is rejected" 'nan\.json: is not valid JSON'

new_root
printf '{"a":1}{"b":2}' > "$calls/two.json"; track; run_check
expect_fail "two concatenated documents are rejected" 'two\.json: is not valid JSON'

new_root
printf '{}' > "$calls/Bad_Name.json"; track; run_check
expect_fail "a bad name is rejected and named" 'Bad_Name\.json: bad fixture file name'

new_root
printf '{}' > "$calls/notjson.txt"; track; run_check
expect_fail "a non-.json file is rejected" 'notjson\.txt: bad fixture file name'

new_root
printf '{}' > "$calls/0start.json"; track; run_check
expect_fail "a name starting with a digit is rejected" '0start\.json: bad fixture file name'

new_root
printf '{}' > "$calls/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json"; track; run_check
expect_fail "a 33-character name is rejected" 'bad fixture file name'

new_root
mkdir -p "$calls/sub"
printf '{}' > "$calls/sub/x.json"; track; run_check
expect_fail "a nested path is rejected" 'sub/x\.json: bad fixture file name'

new_root
{ printf '{"a":"'; head -c 4090 /dev/zero | tr '\0' 'x'; printf '"}'; } > "$calls/big.json"; track; run_check
expect_fail "an oversize file is rejected and named" 'big\.json: is [0-9]+ bytes'

new_root
{ printf '{"a":"'; head -c 4088 /dev/zero | tr '\0' 'x'; printf '"}'; } > "$calls/edge.json"
[ "$(wc -c < "$calls/edge.json")" -eq 4096 ] || { echo "setup: edge.json is not 4096 bytes"; exit 1; }
track; run_check
expect_pass "a 4096-byte file passes"

new_root
: > "$calls/empty.json"; track; run_check
expect_fail "an empty file is rejected" 'empty\.json: is 0 bytes'

new_root
printf '{"a":"x\000y"}' > "$calls/nul.json"; track; run_check
expect_fail "a NUL byte is rejected" 'nul\.json: contains a NUL byte'

new_root
for i in $(seq 1 65); do printf '{}' > "$calls/f$(printf '%02d' "$i").json"; done
track; run_check
expect_fail "a 65th fixture is rejected and named" 'f65\.json: more than 64 fixtures'
if grep -q 'f64\.json' <<< "$out"; then failed=$((failed + 1)); echo "FAIL: the 64th fixture was reported"; else passed=$((passed + 1)); fi

new_root
for i in $(seq 1 64); do printf '{}' > "$calls/f$(printf '%02d' "$i").json"; done
track; run_check
expect_pass "exactly 64 fixtures pass"

new_root
printf '{"email":"someone@gmail.com"}' > "$calls/real.json"; track; run_check
expect_fail "@gmail.com is rejected and named" 'real\.json: contains an address other than @example\.test'

new_root
printf '{"email":"a@example.test.evil.com"}' > "$calls/sneaky.json"; track; run_check
expect_fail "a look-alike domain is rejected" 'sneaky\.json: contains an address other than'

new_root
printf '{"email":"a\\u0040gmail.com"}' > "$calls/escaped.json"; track; run_check
expect_fail "an escaped @ cannot hide a real address" 'escaped\.json: contains an address other than'

new_root
printf '{"{k}@gmail.com":1}' > "$calls/key.json"; track; run_check
expect_fail "an address in a key is rejected" 'key\.json: contains an address other than'

rc=0
out="$("$check" --root "$tmp/not-a-repo" 2>&1)" || rc=$?
if [ "$rc" -eq 2 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: a non-repo root fails closed (rc=$rc)"; fi

new_root
ln -s /etc/hostname "$calls/link.json"; track; run_check
expect_fail "a symlink is rejected" 'link\.json: is a symlink'

new_root
printf '{}' > "$calls/gone.json"; track; rm -f "$calls/gone.json"; run_check
expect_fail "a tracked file missing on disk is rejected" 'gone\.json: is tracked but missing'

new_root
printf '{' > "$calls/broken.json"
mkdir -p "$root/apps/two/testdata/calls"
printf '{}' > "$root/apps/two/testdata/calls/fine.json"
track
run_check --app two
expect_pass "--app limits the check to one app"
run_check --app one
expect_fail "--app names the broken app's file" 'broken\.json'
run_check --bogus
if [ "$rc" -eq 2 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: an unknown argument is a usage error (rc=$rc)"; fi
run_check --app 'Bad App'
if [ "$rc" -eq 2 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: an invalid --app is a usage error (rc=$rc)"; fi

# the real repo's tracked fixtures pass
rc=0
out="$("$check" --root "$(cd "$here/../.." && pwd)" 2>&1)" || rc=$?
expect_pass "the repository's own fixtures pass"

echo "check-call-fixtures: $passed passed, $failed failed"
[ "$failed" -eq 0 ]
