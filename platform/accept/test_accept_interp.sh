#!/usr/bin/env bash
# Mocked test of the scenario interpreter (interp.py, real python3 -I) and of the scenario loop of accept-scenarios.sh. The verb
# command is a stub that answers from fixture files under $T_TMP/vs; docker and curl are the stubs of accept-test-env.sh.
# Rows: exact delivery-set comparison (a missing and an extra destination each give rc 3 naming the id); absent passes on 404 and
# mismatches on a message; sink needs at least min records that all contain body_contains; a channel that differs, a runs count
# that differs give rc 3; the first unmet expectation stops the scenario; an unresolved placeholder, an explicit status the stub
# contradicts, a 4xx without a status, a failing verb and a bad file are rc 2, never 3; a saved name reaches a later step; a
# whole-string integer placeholder is a JSON number; the {{at:...}} placeholder is UTC; controls pass only on rc 3 with their own
# id; the reset SQL is built from the manifest list (one DELETE per entry, in order, in one transaction, no TRUNCATE, no RESTART),
# runs before each scenario's seeding, is absent without reset_tables, and fails rc 2 on a psql failure or a bad identifier; the
# hub is never torn down between scenarios; the summary line format; a bare accept-run.sh is refused.
# shellcheck disable=SC1090,SC1091,SC2016,SC2034,SC2154,SC2012
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
t_init
# shellcheck source=accept-test-env.sh
. "$here/accept-test-env.sh"

V="$T_TMP/vs"
FIX="$T_TMP/fix"
TD="$FIX/apps/birthdays/testdata/accept"
INTERP="$here/interp.py"
mkdir -p "$STUB_BIN"

cat >"$STUB_BIN/verbstub" <<'EOF'
#!/usr/bin/env bash
# verbstub verb <name> args...: answers from $T_TMP/vs
V="$T_TMP/vs"
printf 'verb %s\n' "$*" >>"$V/log"
shift
name="$1"
shift
if [ -e "$V/fail-$name" ]; then echo "stub: $name exploded $(cat "$V/failmsg" 2>/dev/null)" >&2; exit 1; fi
case "$name" in
  scenario_start | ntfy_setup | run_job) ;;
  uid) cat "$V/uid" 2>/dev/null || echo 7 ;;
  call)
    key="$(printf '%s %s' "$2" "$3" | tr -c 'A-Za-z0-9' _)"
    [ -z "${4:-}" ] || cp "$4" "$V/body-$key"
    if [ -f "$V/call/$key" ]; then cat "$V/call/$key"; else printf 'HTTP 201\n{"id":42}'; fi ;;
  destination) cat "$V/dest" 2>/dev/null || printf 'local=11\nhub=22\n' ;;
  deliveries) if [ -f "$V/del/$1" ]; then cat "$V/del/$1"; else echo absent; fi ;;
  records) if [ -f "$V/rec/$1" ]; then cat "$V/rec/$1"; else echo '{"records":[]}'; fi ;;
  runs) cat "$V/runs/$1" 2>/dev/null || echo 0 ;;
  *) echo "stub: unknown verb $name" >&2; exit 1 ;;
esac
EOF
chmod +x "$STUB_BIN/verbstub"

# world: a fresh fixture tree and verb answers.
world() {
  vt_reset
  rm -rf "$V" "$FIX"
  mkdir -p "$V/call" "$V/del" "$V/rec" "$V/runs" "$TD/scenarios" "$TD/../calls" "$FIX/platform"
  : >"$V/log"
  ln -s "$here/../lib" "$FIX/platform/lib"
  printf '{"version":1,"identities":["alice","bob"],"jobs":{"reminder-scan":{"settle_ignore_scheduled":false}},"trivial":"ok","reset_tables":["reminders_sent","users"]}\n' >"$TD/manifest.json"
}

# scn <name> <steps json> [expect_mismatch json]
scn() {
  printf '{"name":"%s","description":"d","expect_mismatch":%s,"steps":%s}\n' "$1" "${3:-null}" "$2" >"$TD/scenarios/$1.json"
}

# irun <scenario>: the interpreter on the fixture tree with the stub verb command.
irun() {
  run_cmd env ACCEPT_TESTING=1 ACCEPT_VERB_CMD="$STUB_BIN/verbstub" T_TMP="$T_TMP" ACCEPT_VERB_TIMEOUT=20 ACCEPT_LOG_FILE="$V/ilog" \
    python3 -I "$INTERP" run --testdata "$TD" --scenario "$1" --run-id rid1
}

mismatch_lines() { grep -c '^EXPECTATION-MISMATCH: ' <<<"$out"; }

MSG_ALL='channel=all
@personal_22=delivered
@recipient=delivered'

# ---- key: exact set comparison ----
world
printf '%s\n' "$MSG_ALL" >"$V/del/rem-42-7-2027-03-10-0"
K='{"op":"expect","id":"both","key":"rem-42-7-2027-03-10-0","channel":"all","deliveries":[{"destination":"@recipient","state":"delivered"},{"destination":"@personal_22","state":"delivered"}]}'
scn s1 "[$K]"
irun s1
expect_rc "an equal delivery set passes (order ignored)" 0
world
printf 'channel=all\n@recipient=delivered\n' >"$V/del/rem-42-7-2027-03-10-0"
scn s1 "[$K]"
irun s1
expect_rc "a missing destination is a mismatch" 3
expect_out_has "the mismatch line names scenario and id" "EXPECTATION-MISMATCH: s1 both: "
expect_out_has "the mismatch shows what was wanted" "@personal_22=delivered"
if [ "$(mismatch_lines)" -eq 1 ]; then _pass; else _fail "exactly one mismatch line"; fi
world
printf 'channel=all\n@extra=delivered\n@personal_22=delivered\n@recipient=delivered\n' >"$V/del/rem-42-7-2027-03-10-0"
scn s1 "[$K]"
irun s1
expect_rc "an extra destination is a mismatch" 3
expect_out_has "the extra destination is shown" "@extra=delivered"
world
printf 'channel=all\n@personal_22=pending\n@recipient=delivered\n' >"$V/del/rem-42-7-2027-03-10-0"
scn s1 "[$K]"
irun s1
expect_rc "a different state is a mismatch" 3
world
printf 'channel=push\n@personal_22=delivered\n@recipient=delivered\n' >"$V/del/rem-42-7-2027-03-10-0"
scn s1 "[$K]"
irun s1
expect_rc "a channel that differs is a mismatch" 3
expect_out_has "the mismatch names the id" "s1 both:"
world
scn s1 "[$K]"
irun s1
expect_rc "a key with no message is a mismatch" 3
expect_out_has "no message is the got side" "no message for rem-42-7-2027-03-10-0"

# ---- absent ----
world
scn s1 '[{"op":"expect","id":"gone","absent":"k-none"}]'
irun s1
expect_rc "absent passes when the hub says message not found" 0
world
printf 'channel=all\n@recipient=delivered\n' >"$V/del/k-there"
scn s1 '[{"op":"expect","id":"gone","absent":"k-there"}]'
irun s1
expect_rc "absent mismatches when a message exists" 3
expect_out_has "the absent mismatch names the id" "EXPECTATION-MISMATCH: s1 gone: "

# ---- sink ----
SINKSTEPS='[{"op":"destination","as":"alice","kind":"discord","label":"A1","save":"da"},{"op":"expect","id":"posted","sink":{"dest":"da","min":2,"body_contains":"Zone Date"}}]'
world
printf '{"records":[{"seq":1,"body":"hello Zone Date"},{"seq":2,"body":"Zone Date again"}]}' >"$V/rec/da"
scn s1 "$SINKSTEPS"
irun s1
expect_rc "a sink with min records that all contain the text passes" 0
world
printf '{"records":[{"seq":1,"body":"hello Zone Date"}]}' >"$V/rec/da"
scn s1 "$SINKSTEPS"
irun s1
expect_rc "fewer than min records is a mismatch" 3
expect_out_has "the sink mismatch names the id" "s1 posted:"
world
printf '{"records":[{"seq":1,"body":"hello Zone Date"},{"seq":2,"body":"something else"}]}' >"$V/rec/da"
scn s1 "$SINKSTEPS"
irun s1
expect_rc "a record without body_contains is a mismatch" 3
world
scn s1 '[{"op":"expect","id":"posted","sink":{"dest":"nosuch","min":1}}]'
irun s1
expect_rc "a sink naming an unsaved destination is rc 2" 2
world
printf '{"records":[{"seq":1,"body":"Zone Date 1"},{"seq":2,"body":"Zone Date 2"},{"seq":3,"body":"Zone Date 3"}]}' >"$V/rec/da"
scn s1 "$SINKSTEPS"
irun s1
expect_rc "more records than min passes (min is a floor, not an exact count)" 0
world
printf '{"records":[{"seq":1,"body":"x"}]}' >"$V/rec/da"
scn s1 '[{"op":"destination","as":"alice","kind":"discord","label":"A1","save":"da"},{"op":"expect","id":"posted","sink":{"dest":"da"}}]'
irun s1
expect_rc "without min one record is enough" 0
world
scn s1 '[{"op":"destination","as":"alice","kind":"discord","label":"A1","save":"da"},{"op":"expect","id":"posted","sink":{"dest":"da"}}]'
irun s1
expect_rc "without min no record is a mismatch" 3

# ---- runs ----
RUNS='[{"op":"expect","id":"no-resend","runs":{"job":"send-reminder","count":1}}]'
world
echo 1 >"$V/runs/send-reminder"
scn s1 "$RUNS"
irun s1
expect_rc "a runs count of 1 against a stub answering 1 passes" 0
world
echo 2 >"$V/runs/send-reminder"
scn s1 "$RUNS"
irun s1
expect_rc "a runs count of 1 against a stub answering 2 is a mismatch" 3
expect_out_has "the runs mismatch names the id" "EXPECTATION-MISMATCH: s1 no-resend: "

# ---- the first unmet expectation stops the scenario ----
world
scn s1 '[{"op":"expect","id":"first","absent":"k-a"},{"op":"expect","id":"second","absent":"k-b"}]'
printf 'channel=all\n@x=delivered\n' >"$V/del/k-a"
printf 'channel=all\n@x=delivered\n' >"$V/del/k-b"
irun s1
expect_rc "two unmet expectations: rc 3" 3
expect_out_has "the first one is named" "s1 first:"
expect_out_lacks "the second one is not reached" "s1 second:"
if grep -q 'deliveries k-b' "$V/log"; then _fail "no verb runs after the first mismatch"; else _pass; fi

# ---- harness errors are rc 2, never 3 ----
world
scn s1 '[{"op":"expect","id":"x","absent":"k-{{nosuch}}"}]'
irun s1
expect_rc "an unresolved placeholder is rc 2" 2
expect_out_has "the placeholder is named" "unresolved placeholder {{nosuch}}"
world
mkdir -p "$V/call"
printf 'HTTP 409\n{"error":"dup"}' >"$V/call/PUT__api_x"
scn s1 '[{"op":"call","as":"alice","method":"PUT","path":"/api/x","status":200}]'
irun s1
expect_rc "an explicit status the stub contradicts is rc 2" 2
expect_out_lacks "no mismatch line for a status problem" "EXPECTATION-MISMATCH"
world
printf 'HTTP 409\n{"error":"dup"}' >"$V/call/PUT__api_x"
scn s1 '[{"op":"call","as":"alice","method":"PUT","path":"/api/x","status":409}]'
irun s1
expect_rc "an explicit status the stub agrees with passes" 0
world
printf 'HTTP 404\n{"error":"nf"}' >"$V/call/GET__api_x"
scn s1 '[{"op":"call","as":"alice","method":"GET","path":"/api/x"}]'
irun s1
expect_rc "a call with no status that gets a 4xx is rc 2" 2
world
touch "$V/fail-run_job"
scn s1 '[{"op":"run_job","job":"reminder-scan","at":"2027-03-10T10:00:00Z"}]'
irun s1
expect_rc "a failing verb is rc 2" 2
expect_out_has "the failing verb is named" "verb run_job failed rc=1"
world
scn s1 '[{"op":"run_job","job":"nosuch","at":"2027-03-10T10:00:00Z"}]'
irun s1
expect_rc "a job outside manifest.jobs is rc 2" 2
world
scn s1 '[{"op":"call","as":"mallory","method":"GET","path":"/api/x"}]'
irun s1
expect_rc "an identity outside the manifest is rc 2" 2
world
printf '{"version":1,"identities":["alice"],"jobs":{}}' >"$TD/manifest.json"
printf 'not json' >"$TD/scenarios/s1.json"
irun s1
expect_rc "a scenario file that is not JSON is rc 2" 2
world
printf '{"name":"s1","steps":[{"op":"expect","id":"a","key":"k","dup":1,"dup":2}]}' >"$TD/scenarios/s1.json"
irun s1
expect_rc "a duplicate key in a scenario file is rc 2" 2
world
scn s1 '[{"op":"expect","id":"x","absent":"k-{{uid:alice"}]'
irun s1
expect_rc "a stray {{ that is no placeholder is rc 2, not sent literally" 2
expect_out_has "the stray placeholder is named" "unresolved placeholder"
world
scn s1 '[{"op":"expect","id":"x","key":"k","channel":"all"}]'
irun s1
expect_rc "a key expectation without deliveries is rc 2" 2
world
scn s1 '[{"op":"expect","id":"x","runs":{"job":"send-reminder","count":"1"}}]'
echo 1 >"$V/runs/send-reminder"
irun s1
expect_rc "a runs count that is a string is rc 2, not a mismatch" 2
world
scn s1 '[{"op":"expect","id":"x","sink":{"dest":"da","min":"1"}}]'
scn s2 '[{"op":"destination","as":"alice","kind":"discord","label":"A1","save":"da"},{"op":"expect","id":"x","sink":{"dest":"da","min":"1"}}]'
printf '{"records":[{"seq":1,"body":"b"}]}' >"$V/rec/da"
irun s2
expect_rc "a sink min that is a string is rc 2" 2
world
printf 'HTTP 200\n{"ok":true}' >"$V/call/GET__api_x"
scn s1 '[{"op":"call","as":"alice","method":"GET","path":"/api/x","save":{"flag":"ok"}}]'
irun s1
expect_rc "saving a boolean field is rc 2" 2
world
touch "$V/fail-run_job"
printf 'curl failed with dak_abc123XYZ and signing_secret":"s3cr3tvalue9' >"$V/failmsg"
scn s1 '[{"op":"run_job","job":"reminder-scan","at":"2027-03-10T10:00:00Z"}]'
irun s1
expect_rc "a failing verb that printed secrets is rc 2" 2
expect_out_lacks "the stderr output has no dak_ value" "dak_abc123XYZ"
expect_out_lacks "the stderr output has no signing secret" "s3cr3tvalue9"
if grep -q 'dak_abc123XYZ\|s3cr3tvalue9' "$V/ilog"; then _fail "the log file holds a secret"; else _pass; fi
if grep -q 'dak_\*\*\*' "$V/ilog"; then _pass; else _fail "the log file shows the masked value" "$(cat "$V/ilog")"; fi

# ---- placeholders ----
world
printf 'HTTP 201\n{"id":42,"name":"n"}' >"$V/call/POST__api_birthdays"
scn s1 '[{"op":"call","as":"alice","method":"POST","path":"/api/birthdays","body":{"name":"X"},"save":{"bid":"id"}},{"op":"call","as":"alice","method":"PUT","path":"/api/birthdays/{{bid}}/reminders","body":{"offsets":[0]}}]'
irun s1
expect_rc "a saved name from one call is used by a later step" 0
if grep -q 'PUT /api/birthdays/42/reminders' "$V/log"; then _pass; else _fail "the saved id is in the later path" "$(cat "$V/log")"; fi
# a dotted save path walks object keys and zero-based list indexes
world
printf 'HTTP 200\n{"batches":[{"id":"b1","items":[{"id":5},{"id":6}]}]}' >"$V/call/GET__api_x"
scn s1 '[{"op":"call","as":"alice","method":"GET","path":"/api/x","save":{"batch":"batches.0.id","item":"batches.0.items.1.id"}},{"op":"call","as":"alice","method":"PUT","path":"/api/p/{{batch}}/{{item}}","body":{}}]'
irun s1
expect_rc "a dotted save path reaches a later step" 0
if grep -q 'PUT /api/p/b1/6' "$V/log"; then _pass; else _fail "the nested saved values are in the later path" "$(cat "$V/log")"; fi
for bad in 'batches.0.nope' 'nope.0.id' 'batches.1.id' 'batches.x.id' 'batches.-1.id' 'batches.0' 'batches' 'batches.0.items' 'batches.0.id.x' 'batches..id' 'batches.0.items.0.ok' 'batches.99999999999999999999.id' ''; do
  world
  printf 'HTTP 200\n{"batches":[{"id":"b1","items":[{"id":5,"ok":true}]}]}' >"$V/call/GET__api_x"
  scn s1 "[{\"op\":\"call\",\"as\":\"alice\",\"method\":\"GET\",\"path\":\"/api/x\",\"save\":{\"v\":\"$bad\"}}]"
  irun s1
  expect_rc "save path '$bad' is rc 2" 2
  expect_out_lacks "save path '$bad' is no traceback" "Traceback"
done
world
printf 'HTTP 200\n{"plain":"p1","a.b":"dotted-key"}' >"$V/call/GET__api_x"
scn s1 '[{"op":"call","as":"alice","method":"GET","path":"/api/x","save":{"v":"plain","w":"a.b"}},{"op":"call","as":"alice","method":"PUT","path":"/api/p/{{v}}/{{w}}","body":{}}]'
irun s1
expect_rc "a plain field name (even one holding a dot) behaves as before" 0
if grep -q 'PUT /api/p/p1/dotted-key' "$V/log"; then _pass; else _fail "plain saves are in the later path" "$(cat "$V/log")"; fi
world
scn s1 '[{"op":"destination","as":"alice","kind":"discord","label":"A1","save":"db"},{"op":"call","as":"alice","method":"PATCH","path":"/api/p","body":{"destination_ids":["{{dest:db}}"],"hub":"{{hub:db}}","text":"id {{dest:db}}","uid":"{{uid:bob}}"}}]'
irun s1
expect_rc "dest, hub and uid placeholders resolve" 0
body="$(cat "$V/body-PATCH__api_p" 2>/dev/null)"
expect_out_has_text "$body" '"destination_ids": [11]' "a whole-string integer placeholder is a JSON number"
expect_out_has_text "$body" '"hub": 22' "the hub placeholder is a JSON number"
expect_out_has_text "$body" '"text": "id 11"' "an embedded placeholder stays text"
expect_out_has_text "$body" '"uid": 7' "the uid placeholder is a JSON number"
world
printf '{"name":"from fixture","n":3}' >"$TD/../calls/bf.json"
scn s1 '[{"op":"call","as":"alice","method":"POST","path":"/api/f","body_file":"bf"}]'
irun s1
expect_rc "a call with body_file runs" 0
body="$(cat "$V/body-POST__api_f" 2>/dev/null)"
expect_eq "body_file sends the fixture's content as the body" "$body" '{"name":"from fixture","n":3}'
world
printf '{"n":1}' >"$TD/../calls/bf.json"
scn s1 '[{"op":"call","as":"alice","method":"POST","path":"/api/f","body":{"a":1},"body_file":"bf"}]'
irun s1
expect_rc "a call with both body and body_file is a harness error" 2
world
scn s1 '[{"op":"call","as":"alice","method":"POST","path":"/api/q","body":{"email":"{{email:bob}}"}}]'
irun s1
expect_rc "an email placeholder resolves" 0
body="$(cat "$V/body-POST__api_q" 2>/dev/null)"
expect_out_has_text "$body" '"email": "bob-' "the email placeholder is the identity's address"
expect_out_has_text "$body" '@example.test"' "the email placeholder is an example.test address"
world
scn s1 '[{"op":"call","as":"alice","method":"POST","path":"/api/q","body":{"email":"{{email:mallory}}"}}]'
irun s1
expect_rc "an email placeholder for a non-identity is a harness error" 2
world
scn s1 '[{"op":"run_job","job":"reminder-scan","at":"{{at:Asia/Tokyo:2027-03-10:07}}"}]'
irun s1
expect_rc "an at placeholder resolves" 0
if grep -q 'run_job reminder-scan 2027-03-09T22:00:00Z' "$V/log"; then _pass; else _fail "{{at:Asia/Tokyo:2027-03-10:07}} is 2027-03-09T22:00:00Z" "$(cat "$V/log")"; fi
world
scn s1 '[{"op":"run_job","job":"reminder-scan","at":"{{at:America/Los_Angeles:2027-03-10:15}}"}]'
irun s1
if grep -q 'run_job reminder-scan 2027-03-10T23:00:00Z' "$V/log"; then _pass; else _fail "Los Angeles 15:00 on 2027-03-10 (PST, DST starts on the 14th) is 23:00Z" "$(cat "$V/log")"; fi
world
scn s1 '[{"op":"run_job","job":"reminder-scan","at":"{{at:Mars/Base:2027-03-10:07}}"}]'
irun s1
expect_rc "an unknown zone is rc 2" 2
world
scn s1 '[{"op":"run_job","job":"reminder-scan","at":"{{at:America/Los_Angeles:2027-03-14:02}}"}]'
irun s1
expect_rc "a local hour inside a DST gap is rc 2" 2
expect_out_has "the gap is named" "does not exist"
world
scn s1 '[{"op":"run_job","job":"reminder-scan","at":"{{at:America/Los_Angeles:2027-11-07:01}}"}]'
irun s1
expect_rc "a local hour that happens twice is rc 2" 2
expect_out_has "the overlap is named" "happens twice"
world
printf '{"version":1,"identities":["alice"],"jobs":{"reminder-scan":{"settle_ignore_scheduled":true}}}' >"$TD/manifest.json"
scn s1 '[{"op":"run_job","job":"reminder-scan","at":"2027-03-10T10:00:00Z"}]'
irun s1
if grep -q 'run_job reminder-scan 2027-03-10T10:00:00Z --ignore-scheduled' "$V/log"; then _pass; else _fail "settle_ignore_scheduled reaches the verb"; fi
world
scn s1 '[{"op":"call","as":"bob","method":"GET","path":"/api/x"}]'
irun s1
if grep -Eq 'call bob-[0-9a-f]{8}@example\.test GET /api/x' "$V/log"; then _pass; else _fail "the address is <identity>-<8 hex>@example.test (fakeaccess allows 16 characters)" "$(cat "$V/log")"; fi

# ---- list, emails, reset-sql ----
world
scn s1 '[]'
scn c1 '[{"op":"expect","id":"e1","absent":"k"}]' '"e1"'
run_cmd python3 -I "$INTERP" list --testdata "$TD"
expect_rc "list works" 0
expect_eq "scenarios first, then controls with their id" "$out" "scenario s1
control c1 e1"
run_cmd python3 -I "$INTERP" list --testdata "$TD" --scenario c1
expect_eq "--scenario selects one file" "$out" "control c1 e1"
run_cmd python3 -I "$INTERP" list --testdata "$TD" --scenario nosuch
expect_rc "an unknown scenario is rc 2" 2
scn ok '[]'
run_cmd python3 -I "$INTERP" list --testdata "$TD" --trivial
expect_eq "--trivial selects the manifest's trivial scenario" "$out" "scenario ok"
printf '{"version":1,"identities":["alice"],"jobs":{},"trivial":"c1"}' >"$TD/manifest.json"
run_cmd python3 -I "$INTERP" list --testdata "$TD" --trivial
expect_rc "a trivial that names a control is rc 2 (a run of zero scenarios must not pass)" 2
world
scn s1 '[]'
scn ok '[]'
run_cmd python3 -I "$INTERP" emails --testdata "$TD" --scenario s1 --run-id rid1
if grep -Eq '^alice alice-[0-9a-f]{8}@example\.test$' <<<"$out" && grep -Eq '^bob bob-[0-9a-f]{8}@example\.test$' <<<"$out"; then _pass; else _fail "emails names every identity with a fakeaccess-valid address" "$out"; fi
first="$out"
run_cmd python3 -I "$INTERP" emails --testdata "$TD" --scenario s1 --run-id rid2
if [ "$out" != "$first" ]; then _pass; else _fail "a different run id gives different addresses"; fi
run_cmd python3 -I "$INTERP" emails --testdata "$TD" --scenario ok --run-id rid1
if [ "$out" != "$first" ]; then _pass; else _fail "a different scenario gives different addresses"; fi
run_cmd python3 -I "$INTERP" reset-sql --testdata "$TD"
expect_eq "reset-sql is one transaction of DELETEs in list order" "$out" "BEGIN
DELETE FROM reminders_sent
DELETE FROM users
COMMIT"
for bad in 'users; drop' 'Users' '1users' ''; do
  printf '{"version":1,"identities":["alice"],"jobs":{},"reset_tables":["%s"]}' "$bad" >"$TD/manifest.json"
  run_cmd python3 -I "$INTERP" reset-sql --testdata "$TD"
  expect_rc "reset_tables entry '$bad' is rc 2" 2
done
printf '{"version":1,"identities":["alice"],"jobs":{}}' >"$TD/manifest.json"
run_cmd python3 -I "$INTERP" reset-sql --testdata "$TD"
expect_rc "no reset_tables is fine" 0
expect_eq "no reset_tables prints nothing" "$out" ""

# ---- the scenario loop (accept-scenarios.sh) ----
# loop_world: scenario ok passes, bad mismatches at e1; controls: c-pass (own id), c-wrong (other id), c-zero (no mismatch), c-err (rc 2).
loop_world() {
  world
  resp_set "$VT_APP_URL/api/me" 200 '{}'
  printf 'channel=all\n@x=delivered\n' >"$V/del/k-there"
  scn ok '[{"op":"expect","id":"fine","absent":"k-none"}]'
  scn bad '[{"op":"expect","id":"e1","absent":"k-there"}]'
  scn c-pass '[{"op":"expect","id":"c1","absent":"k-there"}]' '"c1"'
  scn c-wrong '[{"op":"expect","id":"c1","absent":"k-there"},{"op":"expect","id":"c9","absent":"k-there"}]' '"c9"'
  scn c-zero '[{"op":"expect","id":"z1","absent":"k-none"}]' '"z1"'
  scn c-err '[{"op":"call","as":"alice","method":"GET","path":"/api/x","status":200}]' '"c1"'
  printf 'HTTP 500\n{}' >"$V/call/GET__api_x"
  printf '{"version":1,"identities":["alice"],"jobs":{},"trivial":"ok","reset_tables":["reminders_sent","users"]}' >"$TD/manifest.json"
}
# ldrive <args of accept_run_all>: runs the loop in a fresh bash with the fake stack, then prints the counters.
ldrive() {
  export ACCEPT_APPS_ROOT="$FIX" ACCEPT_VERB_CMD="$STUB_BIN/verbstub" ACCEPT_VERB_TIMEOUT=20 T_TMP
  vdrive 'ACCEPT_HUB_SHA=abc123; accept_run_all birthdays '"$*"'; echo "LOOP-RC=$?"; accept_summary_line; echo'
}
reset_files() { grep -l 'DELETE FROM' "$T_TMP"/in/exec-* 2>/dev/null | sort -t- -k2 -n; }

loop_world
ldrive --scenario ok
expect_out_has "one scenario passing returns 0" "LOOP-RC=0"
expect_out_has "the file's result line" "scenario=ok result=pass dur="
expect_out_has "the summary line format" "accept summary: scenarios=1/1 controls=0/0 hub_sha=abc123 app_image=vt-app log="
loop_world
ldrive --scenario bad
expect_out_has "a mismatching scenario fails the loop" "LOOP-RC=1"
expect_out_has "its result names the id" "scenario=bad result=mismatch:e1 dur="
expect_out_has "the mismatch line is logged once" "EXPECTATION-MISMATCH: bad e1: "
loop_world
ldrive --scenario c-pass
expect_out_has "a control with rc 3 on its own id passes" "LOOP-RC=0"
expect_out_has "the control result line" "control=c-pass result=mismatch:c1 want=mismatch:c1 dur="
expect_out_has "controls are counted apart" "scenarios=0/0 controls=1/1"
loop_world
ldrive --scenario c-wrong
expect_out_has "a control with rc 3 on another id fails" "LOOP-RC=1"
expect_out_has "the other id is shown" "control=c-wrong result=mismatch:c1 want=mismatch:c9"
loop_world
ldrive --scenario c-zero
expect_out_has "a control that passes entirely (rc 0) fails" "LOOP-RC=1"
expect_out_has "the rc 0 control is an error result" "control=c-zero result=error"
loop_world
ldrive --scenario c-err
expect_out_has "a control with rc 2 fails" "LOOP-RC=1"
expect_out_has "the rc 2 control is an error result" "control=c-err result=error"
loop_world
ldrive
expect_out_has "a mixed run fails" "LOOP-RC=1"
expect_out_has "the summary counts every file" "scenarios=1/2 controls=1/4"
expect_calls_has "the call log records the six-file run (the lacks below are not vacuous)" "docker exec -i vt-pg"
# The strings the real teardown emits (accept-lib.sh accept_teardown): none may appear while the loop runs.
for gone in "harness-down" "harness-up" "docker rm" "docker rmi" "docker network rm" "docker volume rm" "worktree remove" "worktree prune"; do
  expect_calls_lacks "the loop never runs '$gone' between files" "$gone"
done
expect_calls_lacks "no list-by-label sweep runs between files" "--filter label=platform.accept"
loop_world
ldrive --trivial
expect_out_has "--trivial runs the trivial scenario alone" "scenarios=1/1 controls=0/0"

# reset: one statement list per file, before that file's seeding, built from the manifest
loop_world
ldrive --scenario ok
resets="$(reset_files)"
if [ "$(wc -l <<<"$resets")" -eq 1 ]; then _pass; else _fail "one reset for one scenario"; fi
body="$(cat "$(head -n 1 <<<"$resets")")"
expect_eq "the reset is one transaction of DELETE FROM in list order" "$body" "BEGIN;
DELETE FROM reminders_sent;
DELETE FROM users;
COMMIT;"
if grep -qiE 'truncate|restart' <<<"$body"; then _fail "no TRUNCATE or RESTART in the reset"; else _pass; fi
calls_pg="$(grep -n 'docker exec -i vt-pg' "$CALL_LOG" | head -n 1 | cut -d: -f1)"
calls_mint="$(grep -n ' mint ' "$CALL_LOG" | head -n 1 | cut -d: -f1)"
if [ -n "$calls_pg" ] && [ -n "$calls_mint" ] && [ "$calls_pg" -lt "$calls_mint" ]; then _pass; else _fail "the reset is logged before the first seeding call" "pg=$calls_pg mint=$calls_mint"; fi
# seq_of_calls: sets ldrive_seq to one letter per stubbed call in call order (the in/ files are numbered in call order):
# R for a reset (DELETE FROM), M for a mint.
seq_of_calls() {
  local f
  ldrive_seq=""
  for f in $(ls "$T_TMP/in" | sort -t- -k2 -n); do
    case "$f" in
      mint-*) ldrive_seq="${ldrive_seq}M" ;;
      exec-*) if grep -q 'DELETE FROM' "$T_TMP/in/$f"; then ldrive_seq="${ldrive_seq}R"; fi ;;
    esac
  done
}
# R (reset) must come before M (mint) in every group
seq_of_calls
if [[ "$ldrive_seq" =~ ^RM+$ ]]; then _pass; else _fail "reset then seed for one scenario" "sequence: $ldrive_seq"; fi
loop_world
ldrive
resets="$(reset_files)"
if [ "$(wc -l <<<"$resets")" -eq 6 ]; then _pass; else _fail "one reset per scenario and per control (six files)" "got $(wc -l <<<"$resets")"; fi
seq_of_calls
if [[ "$ldrive_seq" =~ ^(RM+)+$ ]]; then _pass; else _fail "every reset precedes that file's seeding" "sequence: $ldrive_seq"; fi

# two manifests, two statements (the list is not hardcoded)
loop_world
printf '{"version":1,"identities":["alice"],"jobs":{},"trivial":"ok","reset_tables":["a_child","b_parent","c_root"]}' >"$TD/manifest.json"
ldrive --scenario ok
body="$(cat "$(reset_files | head -n 1)")"
expect_eq "another manifest gives another statement" "$body" "BEGIN;
DELETE FROM a_child;
DELETE FROM b_parent;
DELETE FROM c_root;
COMMIT;"
# no reset_tables: no psql reset call at all
loop_world
printf '{"version":1,"identities":["alice"],"jobs":{},"trivial":"ok"}' >"$TD/manifest.json"
ldrive --scenario ok
expect_out_has "a manifest without reset_tables still runs" "LOOP-RC=0"
if [ -z "$(reset_files)" ]; then _pass; else _fail "no reset call without reset_tables"; fi
# a psql failure on the reset is rc 2
loop_world
touch "$DK/pg-fail-delete"
ldrive --scenario ok
if grep -q 'LOOP-RC=' <<<"$out"; then _fail "a failed reset ends the run"; else _pass; fi
expect_rc "a psql failure on the reset is rc 2" 2
expect_out_has "the failed reset is named" "postgres reset-data failed"
# a bad identifier is rc 2 and no psql call is made
for bad in 'users; drop' 'Users'; do
  loop_world
  printf '{"version":1,"identities":["alice"],"jobs":{},"trivial":"ok","reset_tables":["%s"]}' "$bad" >"$TD/manifest.json"
  ldrive --scenario ok
  expect_rc "a bad reset identifier '$bad' is rc 2" 2
  if grep -q 'docker exec -i vt-pg' "$CALL_LOG"; then _fail "no psql call for a bad identifier '$bad'"; else _pass; fi
done

# ---- accept-run.sh's own tail (its real lines after the stack is up), under the real teardown trap ----
RUN_TAIL="$(sed -n '/^accept_save_verb_env$/,$p' "$here/accept-run.sh")"
export RUN_TAIL
# tdrive <scenario>: the tail for one scenario in a fresh bash with the fake stack; the log file is $T_TMP/run.log.
tdrive() {
  loop_world
  export ACCEPT_APPS_ROOT="$FIX" ACCEPT_VERB_CMD="$STUB_BIN/verbstub" ACCEPT_VERB_TIMEOUT=20 T_TMP ACCEPT_LOG_FILE="$T_TMP/run.log"
  : >"$T_TMP/run.log"
  vdrive 'accept_install_traps; ACCEPT_RUNNER=vt-runner; app=birthdays; scenario='"$1"'; trivial=0; eval "$RUN_TAIL"'
}
if [ -n "$RUN_TAIL" ]; then _pass; else _fail "the tail of accept-run.sh was extracted"; fi
tdrive ok
expect_rc "accept-run's tail exits 0 when every scenario passed" 0
expect_eq "the summary is the last line of the output" "$(tail -n 1 <<<"$out" | cut -c1-15)" "accept summary:"
expect_eq "the summary is the last line of the log file" "$(tail -n 1 "$T_TMP/run.log" | cut -c1-15)" "accept summary:"
expect_out_has "the run reached teardown" "teardown end failed=0"
tdrive bad
expect_rc "accept-run's tail exits 1 when a scenario did not pass" 1
expect_eq "the summary is still the last line" "$(tail -n 1 <<<"$out" | cut -c1-15)" "accept summary:"
tdrive c-pass
expect_rc "accept-run's tail exits 0 when a control stops at its id" 0
loop_world
export ACCEPT_APPS_ROOT="$FIX" ACCEPT_VERB_CMD="$STUB_BIN/verbstub" ACCEPT_VERB_TIMEOUT=20 T_TMP ACCEPT_LOG_FILE="$T_TMP/run.log"
: >"$T_TMP/run.log"
touch "$DK/pg-fail-delete"
vdrive 'accept_install_traps; ACCEPT_RUNNER=vt-runner; app=birthdays; scenario=ok; trivial=0; eval "$RUN_TAIL"'
expect_rc "a harness error in the middle of the run is rc 2" 2
expect_out_has "the file that died is logged as an error" "scenario=ok result=error"
expect_eq "a harness error still ends with the summary line" "$(tail -n 1 <<<"$out" | cut -c1-15)" "accept summary:"
expect_out_has "the summary counts the file that died" "scenarios=0/1"

# ---- accept-run.sh itself ----
run_cmd "$here/accept-run.sh"
expect_rc "accept-run.sh with no arguments is a usage error" 2
run_cmd "$here/accept-run.sh" --app birthdays --scenario ok --trivial
expect_rc "--scenario with --trivial is a usage error" 2
run_cmd "$here/accept-run.sh" --app birthdays up-only --trivial
expect_rc "up-only with --trivial is a usage error" 2
run_cmd "$here/accept-run.sh" verb call
expect_rc "a verb without a running stack is rc 2" 2
expect_out_has "the missing run is named" "ACCEPT_ID is missing"

t_finish
