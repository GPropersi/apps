#!/usr/bin/env bash
# Tests for check-accept-manifest.sh against scratch git repos: a valid manifest set passes; each rule of the manifest
# contract (shapes, closed key sets, regexes, app.yaml jobs, body_file, control coverage, addresses, secrets, size,
# untracked files, --app scoping, a non-repo root) is rejected naming the file; the repository's own manifests pass.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
check="$here/check-accept-manifest.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

passed=0
failed=0

M='{"version":1,"identities":["alice","bob"],"jobs":{"reminder-scan":{"settle_ignore_scheduled":false}},"trivial":"zone","reset_tables":["reminders_sent","users"]}'

# new_root: a scratch repo with app "one" (two jobs), a valid manifest, scenario zone and its control zone-ctl.
new_root() {
  root="$(mktemp -d "$tmp/root.XXXXXX")"
  acc="$root/apps/one/testdata/accept"
  mkdir -p "$acc/scenarios" "$root/apps/one/testdata/calls"
  git -C "$root" init -q -b main
  printf 'schema_version: 1\nname: one\njobs:\n  - name: reminder-scan\n    schedule: "0 * * * *"\n  - name: send-reminder\n' > "$root/apps/one/app.yaml"
  printf '{}\n' > "$root/apps/one/testdata/calls/fix.json"
  printf '%s\n' "$M" > "$acc/manifest.json"
  scen zone null
  scen zone-ctl '"e1"'
}

# scen <name> <expect_mismatch json> [extra steps starting with a comma]
scen() {
  printf '{"name":"%s","description":"d","expect_mismatch":%s,"steps":[{"op":"call","as":"alice","method":"GET","path":"/api/x"},{"op":"run_job","job":"reminder-scan","at":"2027-01-01T00:00:00Z"},{"op":"expect","id":"e1","absent":"k"}%s]}\n' \
    "$1" "$2" "${3:-}" > "$acc/scenarios/$1.json"
}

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

# bad_manifest <label> <manifest json> <regex>
bad_manifest() {
  new_root
  printf '%s\n' "$2" > "$acc/manifest.json"
  track; run_check
  expect_fail "$1" "$3"
}

# bad_scen <label> <extra steps json (leading comma)> <regex>: a scenario zone2 with one extra step plus its control.
bad_scen() {
  new_root
  scen zone2 null "$2"
  scen zone2-ctl '"e1"' "$2"
  track; run_check
  expect_fail "$1" "$3"
}

new_root; track; run_check
expect_pass "a valid manifest set"

new_root; rm -rf "$root/apps/one/testdata/accept"; track; run_check
expect_pass "an app without accept files"

# manifest rules
bad_manifest "settle_ignore_scheduled \"false\"" "${M/\"settle_ignore_scheduled\":false/\"settle_ignore_scheduled\":\"false\"}" 'manifest\.json: jobs\.reminder-scan\.settle_ignore_scheduled must be true or false'
bad_manifest "settle_ignore_scheduled 0" "${M/\"settle_ignore_scheduled\":false/\"settle_ignore_scheduled\":0}" 'settle_ignore_scheduled must be true or false'
bad_manifest "settle_ignore_scheduled null" "${M/\"settle_ignore_scheduled\":false/\"settle_ignore_scheduled\":null}" 'settle_ignore_scheduled must be true or false'
new_root
printf '%s\n' "${M/\"settle_ignore_scheduled\":false/\"settle_ignore_scheduled\":true}" > "$acc/manifest.json"; track; run_check
expect_pass "settle_ignore_scheduled true"
new_root
printf '%s\n' "${M/\{\"settle_ignore_scheduled\":false\}/\{\}}" > "$acc/manifest.json"; track; run_check
expect_pass "settle_ignore_scheduled absent"
bad_manifest "a job missing from app.yaml" "${M/reminder-scan/nightly-thing}" 'job nightly-thing is not declared in apps/one/app\.yaml'
bad_manifest "an unknown manifest key" "${M/\"version\":1,/\"version\":1,\"extra\":1,}" 'manifest has unknown key extra'
bad_manifest "version 2" "${M/\"version\":1/\"version\":2}" 'version must be 1'
bad_manifest "identity bad name" "${M/\"alice\"/\"Alice\"}" 'identities must be'
bad_manifest "no identities" "${M/\[\"alice\",\"bob\"\]/[]}" 'identities must be'
bad_manifest "trivial names no scenario" "${M/\"trivial\":\"zone\"/\"trivial\":\"nope\"}" 'trivial must name an existing scenario'
bad_manifest "reset_tables a string" "${M/\[\"reminders_sent\",\"users\"\]/\"users\"}" 'reset_tables must be a list'
bad_manifest "reset_tables empty" "${M/\[\"reminders_sent\",\"users\"\]/[]}" 'reset_tables must be a list'
bad_manifest "reset_tables injection" "${M/\"reminders_sent\"/\"users; drop\"}" 'reset_tables must be a list'
bad_manifest "reset_tables uppercase" "${M/\"reminders_sent\"/\"Users\"}" 'reset_tables must be a list'
bad_manifest "reset_tables non-string" "${M/\"reminders_sent\"/5}" 'reset_tables must be a list'
long64="$(head -c 64 /dev/zero | tr '\0' 'a')"
bad_manifest "reset_tables 64-character name" "${M/\"reminders_sent\"/\"$long64\"}" 'reset_tables must be a list'
seventeen="$(for i in $(seq 1 17); do printf '"t%d",' "$i"; done)"
bad_manifest "reset_tables 17 entries" "${M/\[\"reminders_sent\",\"users\"\]/[${seventeen%,}]}" 'reset_tables must be a list'
new_root
printf '%s\n' "${M/\"reset_tables\":\[\"reminders_sent\",\"users\"\]/\"reset_tables\":[\"a\"]}" > "$acc/manifest.json"; track; run_check
expect_pass "a short reset_tables list"
bad_manifest "an address in the manifest" "${M/\"alice\",/\"a@gmail.com\",}" 'contains an address other than @example\.test'

# scenario rules
bad_scen "an unknown op" ',{"op":"bogus"}' 'unknown op bogus'
bad_scen "an unknown call key" ',{"op":"call","as":"bob","method":"GET","path":"/api/x","zzz":1}' 'unknown key zzz'
bad_scen "a bad method" ',{"op":"call","as":"bob","method":"TRACE","path":"/api/x"}' 'method must be'
bad_scen "a path outside /api/" ',{"op":"call","as":"bob","method":"GET","path":"/x"}' 'path must start with /api/'
bad_scen "an unknown identity" ',{"op":"call","as":"mallory","method":"GET","path":"/api/x"}' 'as must be one of the manifest identities'
bad_scen "body and body_file together" ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body":{},"body_file":"fix"}' 'both body and body_file'
bad_scen "a missing body_file" ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body_file":"missing"}' 'body_file does not name a tracked fixture'
new_root
scen zone2 null ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body_file":"fix"}'
scen zone2-ctl '"e1"' ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body_file":"fix"}'
track; run_check
expect_pass "an existing body_file"
bad_scen "a run_job for an undeclared job" ',{"op":"run_job","job":"send-reminder","at":"2027-01-01T00:00:00Z"}' 'job send-reminder is not a key of manifest jobs'
bad_scen "a bad destination kind" ',{"op":"destination","as":"bob","kind":"sms","label":"L","save":"d"}' 'kind must be discord or webhook'
bad_scen "an empty destination label" ',{"op":"destination","as":"bob","kind":"discord","label":"","save":"d"}' 'label must be a 1-50'
bad_scen "an unknown expect shape key" ',{"op":"expect","id":"e2","absent":"k","key":"k","deliveries":[]}' 'exactly one of key, absent, sink, runs'
bad_scen "a duplicate expect id" ',{"op":"expect","id":"e1","absent":"k2"}' 'id e1 is not unique'
bad_scen "a bad expect id" ',{"op":"expect","id":"Bad_Id","absent":"k2"}' 'id must match'
bad_scen "a runs count of -1" ',{"op":"expect","id":"e2","runs":{"job":"send-reminder","count":-1}}' 'runs\.count must be a non-negative integer'
bad_scen "a runs count of \"1\"" ',{"op":"expect","id":"e2","runs":{"job":"send-reminder","count":"1"}}' 'runs\.count must be a non-negative integer'
bad_scen "a runs count of 1.5" ',{"op":"expect","id":"e2","runs":{"job":"send-reminder","count":1.5}}' 'runs\.count must be a non-negative integer'
bad_scen "a runs job not in app.yaml" ',{"op":"expect","id":"e2","runs":{"job":"nope","count":1}}' 'runs\.job nope is not declared'
bad_scen "a runs extra key" ',{"op":"expect","id":"e2","runs":{"job":"send-reminder","count":1,"x":1}}' 'runs has unknown key x'
bad_scen "a bad deliveries entry" ',{"op":"expect","id":"e2","key":"k","deliveries":[{"destination":"d"}]}' 'deliveries'
bad_scen "an unknown sink key" ',{"op":"expect","id":"e2","sink":{"dest":"d","zzz":1}}' 'sink has unknown key zzz'
bad_scen "an address in a body" ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body":{"email":"a@gmail.com"}}' 'contains an address other than @example\.test'
bad_scen "a dak_ secret" ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body":{"k":"dak_abc"}}' 'secret-looking string \(dak_\)'
# The path is split so this file itself does not match the public-hygiene webhook-URL scan.
WH_PATH="api/web""hooks/1/x"
bad_scen "a webhook url" ",{\"op\":\"call\",\"as\":\"bob\",\"method\":\"POST\",\"path\":\"/api/x\",\"body\":{\"k\":\"https://discord.com/$WH_PATH\"}}" 'secret-looking string'
bad_scen "a Bearer token" ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body":{"k":"Bearer abc"}}' 'secret-looking string'
bad_scen "a PEM header" ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body":{"k":"-----BEGIN KEY-----"}}' 'secret-looking string'

new_root
scen zone2 null ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body":{"email":"b@example.test"}}'
scen zone2-ctl '"e1"' ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body":{"email":"b@example.test"}}'
track; run_check
expect_pass "an @example.test address in a body"

new_root
scen zone2 null ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body":{"d":"@recipient","e":"@personal_{{hub:da}}"}}'
scen zone2-ctl '"e1"' ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body":{"d":"@recipient"}}'
track; run_check
expect_pass "a bare @recipient destination token (no mailbox before the @)"

bad_scen "a bare @real.com token" ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body":{"d":"@real.com"}}' 'contains an address other than @example\.test'
bad_scen "x@real.com" ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body":{"d":"x@real.com"}}' 'contains an address other than @example\.test'
bad_scen "@recipientx" ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body":{"d":"@recipientx"}}' 'contains an address other than @example\.test'
bad_scen "@personal_ with a bad suffix" ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body":{"d":"@personal_x"}}' 'contains an address other than @example\.test'
bad_scen "an address that only starts with example.test" ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body":{"d":"x@example.test.evil.com"}}' 'contains an address other than @example\.test'
new_root
scen zone2 null ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body":{"d":"@personal_12","e":"@personal_{{hub:db}}","f":"@recipient","g":"a@example.test"}}'
scen zone2-ctl '"e1"' ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body":{"d":"@recipient"}}'
track; run_check
expect_pass "every valid destination token and an example.test address"
bad_scen "@personal_ with a non-ASCII digit" ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body":{"d":"@personal_٣"}}' 'contains an address other than @example\.test'
bad_scen "an address on another domain with a mailbox" ',{"op":"call","as":"bob","method":"POST","path":"/api/x","body":{"email":"x@evil.test"}}' 'contains an address other than @example\.test'

new_root
scen zone '"nope"'; track; run_check
expect_fail "expect_mismatch naming an unknown id" 'zone\.json: expect_mismatch must be null or the id of an expect step'

new_root
printf '{"name":"other","description":"d","expect_mismatch":null,"steps":[{"op":"expect","id":"e1","absent":"k"}]}\n' > "$acc/scenarios/zone.json"; track; run_check
expect_fail "a scenario name that differs from its stem" 'name must equal the file stem'

# control coverage
new_root
scen zone null ',{"op":"expect","id":"e9","absent":"k9"}'; track; run_check
expect_fail "an expect id without a control" 'zone\.json: expect id e9 has no control'
new_root
rm -f "$acc/scenarios/zone-ctl.json"
scen zone null ',{"op":"expect","id":"e9","absent":"k9"}'
scen zone-ctl2 '"e9"' ',{"op":"expect","id":"e9","absent":"k9"}'
track; run_check
expect_fail "only the uncovered id is reported" 'expect id e1 has no control'
new_root
scen zone null ',{"op":"expect","id":"e9","absent":"k9"}'
scen zone-ctl2 '"e9"' ',{"op":"expect","id":"e9","absent":"k9"}'
scen zone-ctl '"e1"'
track; run_check
expect_pass "every expect id covered by a control"
new_root
rm -f "$acc/scenarios/zone-ctl.json"
scen default null ',{"op":"expect","id":"e9","absent":"k9"}'
printf '%s\n' "${M/\"trivial\":\"zone\"/\"trivial\":\"default\"}" > "$acc/manifest.json"
rm -f "$acc/scenarios/zone.json"
track; run_check
expect_pass "uncovered ids in the default scenario pass"
new_root
mkdir -p "$root/apps/two/testdata/accept/scenarios"
cp "$acc/manifest.json" "$root/apps/two/testdata/accept/manifest.json"
cp "$root/apps/one/app.yaml" "$root/apps/two/app.yaml"
scen zone null ',{"op":"expect","id":"e9","absent":"k9"}'
cp "$acc/scenarios/zone.json" "$root/apps/two/testdata/accept/scenarios/zone.json"
scen zone null
printf '{"name":"zone-ctl","description":"d","expect_mismatch":"e9","steps":[{"op":"expect","id":"e9","absent":"k"}]}\n' > "$acc/scenarios/zone-ctl.json"
track; run_check
expect_fail "an id covered only by another app's control still fails" 'apps/two/testdata/accept/scenarios/zone\.json: expect id e9 has no control'

# structure
new_root
rm -f "$acc/scenarios/zone.json" "$acc/scenarios/zone-ctl.json"; track; run_check
expect_fail "a manifest without any scenario" 'manifest\.json has no scenario'
new_root
rm -f "$acc/manifest.json"; track; run_check
expect_fail "scenarios without a manifest" 'scenario present without manifest\.json'
new_root
printf '{}' > "$acc/scenarios/Bad_Name.json"; track; run_check
expect_fail "a bad scenario file name" 'Bad_Name\.json: bad accept file name'
new_root
printf '{}' > "$acc/extra.json"; track; run_check
expect_fail "a stray file name" 'extra\.json: bad accept file name'
new_root
printf '{"a":NaN}' > "$acc/scenarios/nan.json"; track; run_check
expect_fail "NaN is rejected" 'nan\.json: is not valid JSON'
new_root
printf '{"a":' > "$acc/scenarios/broken.json"; track; run_check
expect_fail "invalid JSON is rejected" 'broken\.json: is not valid JSON'
new_root
printf '{"a":1,"a":2}' > "$acc/scenarios/dup.json"; track; run_check
expect_fail "a duplicate key is rejected with its name" 'dup\.json: is not valid JSON \(duplicate key a\)'
new_root
: > "$acc/scenarios/empty.json"; track; run_check
expect_fail "an empty file is rejected" 'empty\.json: is 0 bytes'
new_root
printf '{"a":"x\000y"}' > "$acc/scenarios/nul.json"; track; run_check
expect_fail "a NUL byte is rejected" 'nul\.json: contains a NUL byte'
new_root
ln -s /etc/hostname "$acc/scenarios/link.json"; track; run_check
expect_fail "a symlink is rejected" 'link\.json: is a symlink'

# size boundary: 16384 bytes passes the size rule, 16385 fails it
new_root
{ printf '{"name":"big","description":"'; head -c 16318 /dev/zero | tr '\0' 'x'; printf '","expect_mismatch":null,"steps":[]}\n'; } > "$acc/scenarios/big.json"
size="$(wc -c < "$acc/scenarios/big.json")"
size="${size//[[:space:]]/}"
[ "$size" -eq 16384 ] || { echo "setup: big.json is $size bytes, not 16384"; exit 1; }
track; run_check
if grep -q 'big\.json: is [0-9]* bytes' <<< "$out"; then failed=$((failed + 1)); echo "FAIL: 16384 bytes hit the size rule"; else passed=$((passed + 1)); fi
printf ' ' >> "$acc/scenarios/big.json"; track; run_check
expect_fail "16385 bytes is rejected" 'big\.json: is 16385 bytes'

# untracked files are ignored
new_root
track
printf '{"a":' > "$acc/scenarios/untracked.json"; run_check
expect_pass "an untracked file is ignored"

# --app scoping
new_root
mkdir -p "$root/apps/two/testdata/accept"
printf '{' > "$root/apps/two/testdata/accept/manifest.json"
track
run_check --app one
expect_pass "--app limits the check to one app"
run_check --app two
expect_fail "--app names the broken app's file" 'apps/two/testdata/accept/manifest\.json: is not valid JSON'
run_check --bogus
if [ "$rc" -eq 2 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: an unknown argument is a usage error (rc=$rc)"; fi
run_check --app 'Bad App'
if [ "$rc" -eq 2 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: an invalid --app is a usage error (rc=$rc)"; fi

rc=0
out="$("$check" --root "$tmp/not-a-repo" 2>&1)" || rc=$?
if [ "$rc" -eq 2 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: a non-repo root fails closed (rc=$rc)"; fi

# the real repo's tracked manifests pass
rc=0
out="$("$check" --root "$(cd "$here/../.." && pwd)" 2>&1)" || rc=$?
expect_pass "the repository's own manifests pass"

echo "check-accept-manifest: $passed passed, $failed failed"
[ "$failed" -eq 0 ]
