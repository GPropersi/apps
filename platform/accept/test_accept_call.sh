#!/usr/bin/env bash
# Mocked test of the call verb and the ntfy read verb (accept-verbs.sh; docker and curl stubbed, see accept-test-env.sh).
# Rows: the minted token is on the curl container's stdin only (never argv, never a log line, never the output); --proto =http
# and the pinned curl image are used; no Origin header; non-GET sends the JSON content type and mounts the body; the HTTP code is
# returned separately from the body (a 4xx body is printed, the code is in ACCEPT_CALL_CODE and the return value is 1); a bad
# method, path or email fails rc 2 before any call; ntfy_setup saves the credentials 0600 and never prints the password; the
# ntfy read verb sends basic auth on stdin, never in argv or logs.
# shellcheck disable=SC1090,SC1091,SC2016,SC2034
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
t_init
# shellcheck source=accept-test-env.sh
. "$here/accept-test-env.sh"

ALICE="alice-zone-1@example.test"

# ---- a GET: token on stdin only ----
vt_reset
resp_set "$VT_APP_URL/api/settings" 200 '{"time_zone":"UTC"}'
vdrive 'accept_call_as '"$ALICE"' GET /api/settings; r=$?; echo "RET=$r CODE=$ACCEPT_CALL_CODE"'
expect_rc "a GET call completes" 0
expect_out_has "the body is printed" '{"time_zone":"UTC"}'
expect_out_has "the code is returned separately" "CODE=200"
expect_out_has "a 2xx returns 0" "RET=0"
expect_out_has "the call is logged with its status" "call email=$ALICE GET /api/settings http=200"
expect_out_lacks "the token is not in the output" "$VT_TOKEN"
expect_calls_lacks "the token is not in any argv" "$VT_TOKEN"
expect_calls_has "the header comes from stdin" "-H @-"
expect_calls_has "only http is allowed" "--proto =http"
expect_calls_has "the pinned curl image runs the call" "curlfake:1"
expect_calls_has "the call joins the run's network" "--network vt-net"
expect_calls_lacks "no Origin header is sent" "Origin"
expect_calls_lacks "a GET has no content type" "Content-Type"
expect_calls_has "the request goes to the app" "http://birthdays-test:8080/api/settings"
expect_calls_has "the token is minted for the identity" "-email $ALICE"
expect_calls_has "the token lives 120 s" "-ttl 120"
callin="$(find "$T_TMP/in" -name 'call-*' -type f | head -n 1)"
expect_eq "the token reached curl on stdin" "$(cat "$callin" 2>/dev/null)" "Cf-Access-Jwt-Assertion: $VT_TOKEN"

# ---- a POST with a body file ----
vt_reset
printf '{"name":"Zone Date"}\n' >"$T_TMP/body.json"
chmod 600 "$T_TMP/body.json"
resp_set "$VT_APP_URL/api/birthdays" 201 '{"id":5}'
vdrive 'accept_call_as '"$ALICE"' POST /api/birthdays "'"$T_TMP"'/body.json"; echo "CODE=$ACCEPT_CALL_CODE"'
expect_rc "a POST call completes" 0
expect_out_has "a 201 is reported" "CODE=201"
expect_calls_has "a POST sends the JSON content type" "Content-Type: application/json"
expect_calls_has "a copy of the body file is mounted read-only" "$T_TMP/st/vt/calls/body-in:/body.json:ro"
expect_calls_lacks "the caller's own file is never the mount source" "$T_TMP/body.json:/body.json"
expect_eq "the caller's body file keeps its mode" "$(stat -c %a "$T_TMP/body.json")" "600"
expect_calls_has "the body is sent from the mount" "--data-binary @/body.json"
expect_calls_has "the method is passed" "-X POST"

# ---- container flags: the curl container and the mint container are locked down like accept-up.sh's ----
expect_calls_has "the call container is removed after the call" "--rm -i --pull never"
expect_calls_has "the call container carries the run label" "--label platform.accept=vt"
expect_calls_has "the call container drops every capability" "--cap-drop ALL"
expect_calls_has "the call container has a read-only root" "--read-only"
expect_calls_has "the call container cannot gain privileges" "--security-opt no-new-privileges:true"
expect_calls_has "the call container is not root" "--user 65532:65532"
expect_calls_has "the call container is memory capped" "--memory 32m"
expect_calls_has "the call container has a pids limit" "--pids-limit 16"
expect_calls_has "the mint container has no network" "--network none"
expect_calls_lacks "no container is privileged" "--privileged"
expect_calls_lacks "no docker call was unexpected" "UNEXPECTED"

# ---- the body is byte-exact: no newline is added ----
vt_reset
resp_set "$VT_APP_URL/api/settings" 200 '{"a":1}'
vdrive 'accept_call_raw '"$ALICE"' GET /api/settings; echo "BYTES=$(wc -c <"$ACCEPT_CALL_BODY")"'
expect_out_has "a body without a trailing newline stays 7 bytes" "BYTES=7"
vt_reset
resp_set "$VT_APP_URL/api/settings" 200 ''
vdrive 'accept_call_raw '"$ALICE"' GET /api/settings; echo "BYTES=$(wc -c <"$ACCEPT_CALL_BODY")"'
expect_out_has "an empty body stays empty" "BYTES=0"

# ---- a mint failure and a curl failure are harness failures that leak nothing ----
vt_reset
touch "$DK/mint-fail"
resp_set "$VT_APP_URL/api/settings" 200 '{"time_zone":"UTC"}'
vdrive 'accept_call_as '"$ALICE"' GET /api/settings'
expect_rc "a mint failure is rc 2" 2
expect_out_has "the mint failure is named" "minting a token for $ALICE failed"
expect_out_has "the mint error text is logged" "mint boom"
expect_out_has "the mint phase logs its rc" "phase=mint end rc=1"
expect_out_lacks "no token in a mint failure output" "$VT_TOKEN"
expect_calls_lacks "the call container never ran after a mint failure" "curlfake"
vt_reset
touch "$DK/mint-timeout-once"
resp_set "$VT_APP_URL/api/settings" 200 '{"time_zone":"UTC"}'
vdrive 'accept_call_as '"$ALICE"' GET /api/settings'
expect_rc "one mint timeout is retried and the call succeeds" 0
expect_out_has "the timed-out mint attempt is logged" "phase=mint end rc=124"
expect_out_has "the retry is named" "retrying once"
vt_reset
touch "$DK/mint-timeout"
resp_set "$VT_APP_URL/api/settings" 200 '{"time_zone":"UTC"}'
vdrive 'accept_call_as '"$ALICE"' GET /api/settings'
expect_rc "two mint timeouts are rc 2" 2
expect_out_has "the second timeout is named" "minting a token for $ALICE failed"
# shellcheck disable=SC2154
if [ "$(grep -c 'phase=mint start' <<<"$out")" -eq 2 ]; then _pass; else _fail "mint ran exactly twice before failing" "$out"; fi
vt_reset
touch "$DK/call-fail"
vdrive 'accept_call_as '"$ALICE"' GET /api/settings'
expect_rc "a curl failure is rc 2" 2
expect_out_has "the curl failure is named" "did not complete"
expect_out_has "the curl error text is logged" "Failed to connect"
expect_out_lacks "no token in a curl failure output" "$VT_TOKEN"
expect_calls_lacks "no token in argv after a curl failure" "$VT_TOKEN"
vt_reset
resp_set "$VT_APP_URL/api/settings" 200 '{"time_zone":"UTC"}'
vdrive 'accept_call_as '"$ALICE"' GET /api/settings'
expect_out_has "a successful mint logs start" "phase=mint start"
expect_out_has "a successful mint logs rc and duration" "phase=mint end rc=0 dur="

# ---- a 4xx body is printed, the code is not the body ----
vt_reset
resp_set "$VT_APP_URL/api/settings" 403 '{"error":"forbidden"}'
vdrive 'accept_call_as '"$ALICE"' GET /api/settings; r=$?; echo "RET=$r CODE=$ACCEPT_CALL_CODE"'
expect_rc "a 4xx answer is not a harness failure" 0
expect_out_has "a 4xx body is printed" '{"error":"forbidden"}'
expect_out_has "a 4xx code is returned separately" "CODE=403"
expect_out_has "a 4xx returns 1" "RET=1"

# ---- bad input fails rc 2 before any call ----
vt_reset
vdrive 'accept_call_as '"$ALICE"' GET /etc/passwd'
expect_rc "a path outside /api/ fails" 2
expect_calls_lacks "no container ran for a bad path" "docker run"
vt_reset
vdrive 'accept_call_as '"$ALICE"' TRACE /api/settings'
expect_rc "a bad method fails" 2
vt_reset
vdrive 'accept_call_as "Bob@evil.test" GET /api/settings'
expect_rc "a bad identity email fails" 2
vt_reset
vdrive 'accept_call_as '"$ALICE"' POST /api/birthdays /nonexistent/body.json'
expect_rc "a missing body file fails" 2

# ---- ntfy_setup and the ntfy read verb ----
vt_reset
resp_set "$VT_APP_URL/api/notify/ntfy" 200 '{"user_id":"ntfy-u1","password":"'"$VT_PW"'","setup_url":"https://x"}'
resp_set "http://127.0.0.1:2/topic1/json?poll=1" 200 '{"id":"m1","message":"hi"}'
vdrive 'accept_ntfy_setup '"$ALICE"' alice; echo "SETUP-DONE"; accept_ntfy_read alice topic1; echo; stat -c "MODE=%a" "$ACCEPT_STATE/ntfy/alice"'
expect_rc "ntfy setup then read completes" 0
expect_out_has "setup finishes" "SETUP-DONE"
expect_out_has "the read prints the poll body" '"id":"m1"'
expect_out_has "the credentials file is 0600" "MODE=600"
expect_out_lacks "the password is not in the output" "$VT_PW"
expect_calls_lacks "the password is not in any argv" "$VT_PW"
expect_calls_has "the read takes its config from stdin" "-K -"
expect_calls_has "the read targets the topic" "http://127.0.0.1:2/topic1/json?poll=1"
expect_calls_lacks "no inline credentials flag" " -u "
credin="$(find "$T_TMP/in" -name 'curl-*' -type f | head -n 1)"
expect_eq "basic auth reached curl on stdin" "$(cat "$credin" 2>/dev/null)" "user = \"ntfy-u1:$VT_PW\""
expect_calls_lacks "the setup call token stays off argv too" "$VT_TOKEN"
expect_calls_has "the host curl ignores curlrc and proxies" "curl -q -sS --noproxy * --proto =http"
expect_out_has "the ntfy read logs its phase" "phase=ntfy-read end rc=0 dur="
expect_eq "the credentials file holds the user id first" "$(sed -n 1p "$T_TMP/st/vt/ntfy/alice")" "ntfy-u1"
expect_eq "the credentials file holds the password second" "$(sed -n 2p "$T_TMP/st/vt/ntfy/alice")" "$VT_PW"
if [ -e "$T_TMP/st/vt/calls/body" ]; then _fail "the once-shown ntfy body is removed after setup"; else _pass; fi

# A password with a double quote and a backslash is escaped in the curl config (checked on the stub's captured stdin).
vt_reset
resp_set "$VT_APP_URL/api/notify/ntfy" 200 '{"user_id":"ntfy-u1","password":"pw\"quote\\back-Zx9","setup_url":"https://x"}'
resp_set "http://127.0.0.1:2/topic1/json?poll=1" 200 '{"id":"m1"}'
vdrive 'accept_ntfy_setup '"$ALICE"' alice; accept_ntfy_read alice topic1'
expect_rc "a password with a quote and a backslash works" 0
credin="$(find "$T_TMP/in" -name 'curl-*' -type f | head -n 1)"
expect_eq "the quote and the backslash are escaped in the config" "$(cat "$credin" 2>/dev/null)" 'user = "ntfy-u1:pw\"quote\\back-Zx9"'
expect_eq "the saved file holds the raw password" "$(sed -n 2p "$T_TMP/st/vt/ntfy/alice")" 'pw"quote\back-Zx9'

# A setup whose reply dies later (bad user id) leaves no once-shown body behind.
vt_reset
resp_set "$VT_APP_URL/api/notify/ntfy" 200 '{"user_id":"bad id;x","password":"'"$VT_PW"'"}'
vdrive 'accept_ntfy_setup '"$ALICE"' alice'
expect_rc "an unusable user id fails" 2
if [ -e "$T_TMP/st/vt/calls/body" ]; then _fail "the ntfy body is removed on a die path"; else _pass; fi
expect_out_lacks "the password is not logged on a die path" "$VT_PW"

# A repeat setup (no password shown) fails rather than saving nothing.
vt_reset
resp_set "$VT_APP_URL/api/notify/ntfy" 200 '{"user_id":"ntfy-u1","password":null,"setup_url":"https://x"}'
vdrive 'accept_ntfy_setup '"$ALICE"' alice'
expect_rc "a setup without a password fails" 2
vt_reset
vdrive 'accept_ntfy_read alice topic1'
expect_rc "a read before setup fails" 2

# ---- error branches: a malformed token, a refused ntfy poll, a bad records path and a bad scenario name ----
vt_reset
touch "$DK/mint-badjws"
vdrive 'accept_call_as '"$ALICE"' GET /api/settings'
expect_rc "a minted value that is not a JWS fails" 2
expect_out_has "the bad token is named as a mint failure" "minting a token for $ALICE failed"
expect_out_lacks "the bad token is not echoed" "not-a-jws"
rm -f "$DK/mint-badjws"
vt_reset
resp_set "$VT_APP_URL/api/notify/ntfy" 200 '{"user_id":"ntfy-u1","password":"'"$VT_PW"'","setup_url":"https://x"}'
resp_set "http://127.0.0.1:2/topic1/json?poll=1" 401 '{"error":"unauthorized"}'
vdrive 'accept_ntfy_setup '"$ALICE"' alice; accept_ntfy_read alice topic1'
expect_rc "an ntfy poll answered 401 fails" 2
expect_out_has "the 401 is named" "answered 401"
vt_reset
vdrive "accept_records '../x'"
expect_rc "a records path with .. fails" 2
vt_reset
vdrive "accept_scenario_start 'Bad_Name'"
expect_rc "a bad scenario name fails" 2

t_finish
