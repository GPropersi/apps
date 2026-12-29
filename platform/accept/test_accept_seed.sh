#!/usr/bin/env bash
# Mocked test of identity and destination seeding (accept-verbs.sh; docker and curl stubbed, see accept-test-env.sh).
# Rows: the order is first call (the identity row), then the hub registration, then the app's insert, then the lookup, visible
# in the call log; the hub body and the insert carry the contract's fields (discord and webhook secrets shapes); the dak_ key
# and the SQL stay off argv; a non-201 registration, a non-numeric hub id, a lookup that lacks the inserted id (or lists it
# stale) and a missing users row each fail rc 2 with no later step; an error body is logged with any dak_ value masked; the ntfy
# password never reaches the log output.
# shellcheck disable=SC1090,SC1091,SC2016,SC2034,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
t_init
# shellcheck source=accept-test-env.sh
. "$here/accept-test-env.sh"

BOB="bob-zone-1@example.test"
REG="$VT_HUB/v1/apps/apps_dates/personal-destinations"

# seed_world <hub reply code> <hub reply body> <destinations list body>
seed_world() {
  vt_reset
  resp_set "$VT_APP_URL/api/me" 200 '{"time_zone":"UTC"}'
  resp_set "$REG" "$1" "$2"
  resp_set "$VT_APP_URL/api/notify/destinations" 200 "$3"
}

LISTED='{"destinations":[{"id":11,"kind":"discord","label":"B1","hint":"abcd","stale":false}]}'
lineno() { grep -n -m1 -F -- "$1" "$CALL_LOG" | cut -d: -f1; }

# ---- discord, the whole happy path ----
seed_world 201 '{"personal_destination":{"id":42}}' "$LISTED"
vdrive 'accept_seed_destination '"$BOB"' discord B1 db; echo "LOCAL=$ACCEPT_DEST_LOCAL HUB=$ACCEPT_DEST_HUB PATH=$ACCEPT_DEST_PATH"; cat "$ACCEPT_STATE/dest/db"'
expect_rc "a discord destination seeds" 0
expect_out_has "the local id is the insert's id" "LOCAL=11"
expect_out_has "the hub id is the registration's id" "HUB=42"
if grep -Eq 'PATH=/api/webhooks/[0-9]{18}/[0-9a-f]{24}( |$)' <<<"$out"; then _pass; else _fail "the sink path is /api/webhooks/<18 digits>/<24 hex>"; fi
c1="$(lineno 'api/me')"
c2="$(lineno 'personal-destinations')"
c3="$(lineno 'api/notify/destinations')"
c4="$(grep -n -F -- 'vt-pg' "$CALL_LOG" | tail -n 1 | cut -d: -f1)"
if [ -n "$c1" ] && [ -n "$c2" ] && [ -n "$c4" ] && [ -n "$c3" ] && [ "$c1" -lt "$c2" ] && [ "$c2" -lt "$c4" ] && [ "$c4" -lt "$c3" ]; then
  _pass
else
  _fail "the order is call, hub register, insert, lookup" "lines: call=$c1 register=$c2 insert=$c4 lookup=$c3"
fi
expect_calls_has "the registration is a POST" "-X POST -H @-"
expect_calls_has "the registration goes to the app's personal-destinations" "--url $REG"
expect_calls_lacks "the dak_ key is not in argv" "$VT_DAK"
expect_out_lacks "the dak_ key is not in the output" "$VT_DAK"
expect_calls_lacks "the sink url is not in argv" "test-sink"
expect_calls_lacks "no SQL is in argv" "INSERT"
data="$(cat "$T_TMP"/in/data-* 2>/dev/null)"
expect_out_has_text "$data" '"email":"bob-zone-1@example.test"' "the registration names the person"
expect_out_has_text "$data" '"opt_in":true' "the registration opts in"
expect_out_has_text "$data" '"type":"discord"' "the registration has the type"
expect_out_has_text "$data" '"config":{}' "the registration has an empty config"
expect_out_has_text "$data" '"webhook_url":"https://test-sink:8443/api/webhooks/' "a discord registration carries webhook_url"
authin="$(cat "$T_TMP"/in/curl-* 2>/dev/null)"
expect_eq "the dak_ key reached curl on stdin" "$authin" "Authorization: Bearer $VT_DAK"
sqlin="$(cat "$T_TMP"/in/exec-* 2>/dev/null)"
expect_out_has_text "$sqlin" "INSERT INTO destinations (user_id, notifs_id, kind, label, hint, stale) VALUES (7, 42, 'discord', 'B1'," "the insert has the contract's columns and ids"
expect_out_has_text "$sqlin" "SELECT id FROM users WHERE email = '$BOB'" "the users id is read by SQL"
hint="$(sed -n "s/.*VALUES (7, 42, 'discord', 'B1', '\([^']*\)', false).*/\1/p" <<<"$sqlin")"
tokpath="$(sed -n 's/.* PATH=\(\S*\).*/\1/p' <<<"$out" | head -n 1)"
expect_eq "the hint is the last 4 of the url token" "$hint" "${tokpath: -4}"
if grep -q 'test-sink' <<<"$sqlin"; then _fail "the sink url must not be stored in the app's row"; else _pass; fi

# ---- webhook secrets shape ----
seed_world 201 '{"personal_destination":{"id":43}}' '{"destinations":[{"id":11,"kind":"webhook","label":"W1","hint":"abcd","stale":false}]}'
vdrive 'accept_seed_destination '"$BOB"' webhook W1 wb; echo "PATH=$ACCEPT_DEST_PATH"'
expect_rc "a webhook destination seeds" 0
if grep -Eq 'PATH=/hook/[0-9a-f]{16}( |$)' <<<"$out"; then _pass; else _fail "the webhook sink path is /hook/<16 hex>"; fi
data="$(cat "$T_TMP"/in/data-* 2>/dev/null)"
expect_out_has_text "$data" '"type":"webhook"' "a webhook registration has the type"
expect_out_has_text "$data" '"secrets":{"url":"https://test-sink:8443/hook/' "a webhook registration carries url"
if grep -Eq '"signing_secret":"[A-Za-z0-9]{40}"' <<<"$data"; then _pass; else _fail "a webhook registration carries a 40-character signing_secret"; fi
if grep -q 'webhook_url' <<<"$data"; then _fail "webhook_url is for discord only"; else _pass; fi

# ---- a second destination reuses the seeded identity (no second settings call) ----
seed_world 201 '{"personal_destination":{"id":42}}' "$LISTED"
vdrive 'accept_seed_identity '"$BOB"'; accept_seed_destination '"$BOB"' discord B1 db'
expect_rc "an already-seeded identity is reused" 0
if [ "$(grep -c -F 'api/me' "$CALL_LOG")" -eq 1 ]; then _pass; else _fail "the identity is seeded once"; fi

# ---- failures stop the sequence ----
seed_world 409 '{"error":"duplicate '"$VT_DAK"'"}' "$LISTED"
vdrive 'accept_seed_destination '"$BOB"' discord B1 db'
expect_rc "a non-201 registration fails rc 2" 2
expect_out_has "the status is named" "answered 409"
expect_out_lacks "a dak_ value in an error body is masked" "$VT_DAK"
if grep -q 'INSERT INTO' "$T_TMP"/in/exec-* 2>/dev/null; then _fail "nothing is inserted after a failed registration"; else _pass; fi

# an error body that echoes the registration's secrets (a webhook signing_secret, the sink URLs) is logged masked
SIGSEC="Ab3dEf6hIj9lMn2pQr5tUv8xYz1BcDeFgHiJkLmN"
seed_world 400 '{"error":"bad secrets {\"url\":\"https://test-sink:8443/hook/0123456789abcdef\",\"signing_secret\":\"'"$SIGSEC"'\",\"webhook_url\":\"https://test-sink:8443/api/webhooks/123456789012345678/abcdef0123456789abcdef01\"}"}' "$LISTED"
vdrive 'accept_seed_destination '"$BOB"' webhook B1 wb'
expect_rc "a 400 registration echoing secrets fails rc 2" 2
expect_out_has "the status is named for the echoed-secrets body" "answered 400"
expect_out_has "the error body is still logged" "bad secrets"
expect_out_lacks "a signing_secret value in an error body is masked" "$SIGSEC"
expect_out_lacks "a webhook sink token in an error body is masked" "0123456789abcdef"
expect_out_lacks "a discord sink token in an error body is masked" "abcdef0123456789abcdef01"

seed_world 201 '{"personal_destination":{"id":"x"}}' "$LISTED"
vdrive 'accept_seed_destination '"$BOB"' discord B1 db'
expect_rc "a non-numeric hub id fails rc 2" 2

seed_world 201 '{"personal_destination":{"id":42}}' '{"destinations":[{"id":99,"kind":"discord","label":"B1","hint":"abcd","stale":false}]}'
vdrive 'accept_seed_destination '"$BOB"' discord B1 db'
expect_rc "a lookup that lacks the inserted id fails rc 2" 2
expect_out_has "the lookup failure is named" "does not list destination 11"

seed_world 201 '{"personal_destination":{"id":42}}' '{"destinations":[{"id":11,"kind":"discord","label":"B1","hint":"abcd","stale":true}]}'
vdrive 'accept_seed_destination '"$BOB"' discord B1 db'
expect_rc "a stale listing fails rc 2" 2

seed_world 201 '{"personal_destination":{"id":42}}' "$LISTED"
: >"$DK/uid"
vdrive 'accept_seed_destination '"$BOB"' discord B1 db'
expect_rc "a missing users row fails rc 2" 2
expect_calls_lacks "no hub registration after a missing users row" "personal-destinations"

seed_world 201 '{"personal_destination":{"id":42}}' "$LISTED"
vdrive 'accept_seed_destination '"$BOB"' sms B1 db'
expect_rc "an unknown kind fails rc 2" 2
vdrive 'accept_seed_destination '"$BOB"' discord "bad\"label" db'
expect_rc "a label that could break JSON or SQL fails rc 2" 2

# ---- the ntfy password stays out of the logs ----
vt_reset
resp_set "$VT_APP_URL/api/notify/ntfy" 200 '{"user_id":"ntfy-u1","password":"'"$VT_PW"'","setup_url":"https://x"}'
vdrive 'accept_ntfy_setup '"$BOB"' bob'
expect_rc "ntfy setup works" 0
expect_out_lacks "the ntfy password is not in the log output" "$VT_PW"
expect_calls_lacks "the ntfy password is not in argv" "$VT_PW"

t_finish
