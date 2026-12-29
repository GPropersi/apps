#!/usr/bin/env bash
# Mocked test of run_job (drain and settle), runs, deliveries and records (accept-verbs.sh; docker and curl stubbed, see
# accept-test-env.sh; the stub's queue depth is a scripted sequence, so a drain that hangs means the sequence was never advanced).
# Rows: the envelope carries `now` as UTC Z and the Redis password travels on stdin; the parent is the first NEW row of the job
# with trigger queue (an older ok row does not satisfy the drain; a row in the next UTC day's file is seen); a new non-ok row of
# any job, or of the parent, fails at once; the drain does not return while a descendant is queued after the parent is ok
# (depth 0, 1, 0, 0); a dead record fails; `runs <job>` counts only new ok rows, from the first run_job baseline, which a second
# run_job leaves untouched; a nonzero scheduled total blocks settle unless the job opts out; a full 200-row pending page and a
# stuck pending list fail with the stuck state; state=scheduled is never read; a bad job, instant or full queue pushes nothing;
# deliveries distinguishes absent from any other 404 or status.
# shellcheck disable=SC1090,SC1091,SC2016,SC2034,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
t_init
# shellcheck source=accept-test-env.sh
. "$here/accept-test-env.sh"

PEND="$VT_HUB/v1/admin/deliveries?state=pending&limit=200"
SCHED="$VT_HUB/v1/admin/scheduled-messages"
AT="2027-03-10T16:00:00+09:00"

trow() { printf 'r%s\tbirthdays-test\t%s\t%s\t-\t-\t-\t1s\t%s\t200\t1\t\n' "$RANDOM" "$1" "$2" "$3"; }

# job_world: a fresh world whose hub is idle and whose queue is empty, one old ok row for reminder-scan in the runs file.
job_world() {
  vt_reset
  resp_set "$PEND" 200 '{"deliveries":[]}'
  resp_set "$SCHED" 200 '{"total":0,"messages":[]}'
  trow reminder-scan queue ok >"$T_TMP/pre.tsv"
  printf '0 0 0 0\n' >"$DK/depth"
  {
    trow reminder-scan queue ok
    trow send-reminder queue ok
  } >"$DK/on-push.tsv"
}

# jdrive <body>: the scenario s1 is started and the old row is in place.
jdrive() {
  vdrive 'accept_scenario_start s1; cp "'"$T_TMP"'/pre.tsv" "$ACCEPT_STATE/status/runs-2026-12-28.tsv"; '"$1"
}

# ---- a drain that sees the descendant queued after the parent ----
job_world
printf '0 0 0 0\n0 1 0 0\n0 0 0 0\n' >"$DK/depth"
jdrive 'accept_run_job reminder-scan '"$AT"'; echo "RAN"; accept_runs reminder-scan; accept_runs send-reminder'
expect_rc "run_job drains and settles" 0
expect_out_has "run_job returns" "RAN"
expect_out_has "the run finishes" "run_job done job=reminder-scan"
if [ "$(grep -c 'phase=queue-depth start' <<<"$out")" -eq 5 ]; then _pass; else _fail "the queue is read five times (0, 1, 0, then two more stable reads)" "reads: $(grep -c 'phase=queue-depth start' <<<"$out")"; fi
expect_out_has "runs counts only the new ok rows of the job" "
1
1"
envin="$(grep -h '^LPUSH' "$T_TMP"/in/exec-* 2>/dev/null)"
expect_out_has_text "$envin" "LPUSH birthdays-test:jobs:queue '{\"v\":1,\"id\":\"" "the envelope is pushed to the app's queue"
expect_out_has_text "$envin" '"job":"reminder-scan","payload":null,"enqueued_at":"' "the envelope names the job and a null payload"
expect_out_has_text "$envin" '"now":"2027-03-10T07:00:00Z"}' "the instant is normalised to UTC Z"
if grep -Eq '"id":"[0-9A-HJKMNP-TV-Z]{26}"' <<<"$envin"; then _pass; else _fail "the envelope id is a 26-character ULID"; fi
pwline="$(grep -l '^LPUSH' "$T_TMP"/in/exec-* | head -n 1 | xargs head -n 1)"
expect_eq "the Redis password is the first stdin line" "$pwline" "$VT_REDISPW"
expect_calls_lacks "the Redis password is not in argv" "$VT_REDISPW"
expect_out_lacks "the Redis password is not in the log output" "$VT_REDISPW"
for k in queue processing dead; do
  if grep -qx "LLEN birthdays-test:jobs:$k" "$T_TMP"/in/exec-* 2>/dev/null; then _pass; else _fail "the depth read names jobs:$k"; fi
done
if grep -qx "ZCARD birthdays-test:jobs:delayed" "$T_TMP"/in/exec-* 2>/dev/null; then _pass; else _fail "the depth read names jobs:delayed"; fi
expect_calls_has "the redis exec runs as the app's own user" "--no-auth-warning sh birthdays-test"
expect_calls_lacks "no docker call was unexpected" "UNEXPECTED"
expect_calls_lacks "state=scheduled is never read" "state=scheduled"
expect_calls_has "pending deliveries are read" "state=pending&limit=200"

# ---- a child row that lands one poll late: the drain waits for the row count to hold still ----
job_world
printf '0 0 0 0\n' >"$DK/depth"
trow send-reminder queue ok >"$DK/on-depth-2.tsv"
trow reminder-scan queue ok >"$DK/on-push.tsv"
jdrive 'accept_run_job reminder-scan '"$AT"'; echo "RAN"; accept_runs send-reminder; accept_runs reminder-scan'
expect_rc "a late child row still completes the run" 0
if [ "$(grep -c 'phase=queue-depth start' <<<"$out")" -ge 4 ]; then _pass; else _fail "the drain waits past the poll where the row count changed" "reads: $(grep -c 'phase=queue-depth start' <<<"$out")"; fi
expect_out_has "runs counts the late child row" "
1
1"

# ---- the runner acks (LREM) before it writes the history row (platform/jobs/internal/queue/writes.go), so a row can land after
# two empty, equal reads: the drain needs a third stable read and sees a row that lands on the third depth read ----
job_world
printf '0 0 0 0\n' >"$DK/depth"
trow send-reminder queue ok >"$DK/on-depth-3.tsv"
trow reminder-scan queue ok >"$DK/on-push.tsv"
jdrive 'accept_run_job reminder-scan '"$AT"'; accept_runs send-reminder'
expect_rc "a row landing after two stable reads still completes" 0
expect_eq "runs counts the row that landed on the third read" "$(tail -n 1 <<<"$out")" "1"
if [ "$(grep -c 'phase=queue-depth start' <<<"$out")" -ge 5 ]; then _pass; else _fail "the drain needs three stable reads after the row landed" "reads: $(grep -c 'phase=queue-depth start' <<<"$out")"; fi

# ---- a same-job row whose trigger is not queue does not satisfy the drain ----
job_world
trow reminder-scan cron ok >"$DK/on-push.tsv"
VT_DEADLINE=1 jdrive 'accept_run_job reminder-scan '"$AT"
expect_rc "a cron row of the job is not the parent" 2
expect_out_has "the parent is named as unseen after a cron row" "the parent run of reminder-scan was not seen ok"

# ---- a pre-existing non-ok row (before the baseline) is ignored ----
job_world
trow reminder-scan queue failed >"$T_TMP/pre.tsv"
jdrive 'accept_run_job reminder-scan '"$AT"
expect_rc "a non-ok row from before the baseline is ignored" 0

# ---- an empty or missing Redis password fails closed before anything is pushed ----
job_world
jdrive 'printf "" >"$ACCEPT_STATE/secrets/redis-password"; accept_run_job reminder-scan '"$AT"
expect_rc "an empty Redis password file fails" 2
expect_out_has "the empty password file is named" "Redis password file is empty"
job_world
jdrive 'rm -f "$ACCEPT_STATE/secrets/redis-password"; accept_run_job reminder-scan '"$AT"
expect_rc "a missing Redis password file fails" 2
if grep -q '^LPUSH' "$T_TMP"/in/exec-* 2>/dev/null; then _fail "nothing is pushed without a Redis password"; else _pass; fi

# ---- an old ok row does not satisfy the drain; no new row means the deadline ----
job_world
: >"$DK/on-push.tsv"
VT_DEADLINE=1 jdrive 'accept_run_job reminder-scan '"$AT"
expect_rc "a pre-existing ok row is not the parent" 2
expect_out_has "the parent is named as unseen" "the parent run of reminder-scan was not seen ok"

# ---- the next UTC day's file is read ----
job_world
printf 'runs-2026-12-29.tsv\n' >"$DK/on-push-file"
jdrive 'accept_run_job reminder-scan '"$AT"'; accept_runs reminder-scan'
expect_rc "rows landing in the next day's file are seen" 0

# ---- a failing row of any job fails at once, naming it ----
job_world
{
  trow reminder-scan queue ok
  trow send-reminder queue retry_scheduled
} >"$DK/on-push.tsv"
start=$SECONDS
VT_DEADLINE=30 jdrive 'accept_run_job reminder-scan '"$AT"
expect_rc "a retry_scheduled row fails" 2
expect_out_has "the failing row names its job and result" "job send-reminder result retry_scheduled"
if [ $((SECONDS - start)) -lt 15 ]; then _pass; else _fail "a failing row fails at once, not at the deadline"; fi

job_world
trow reminder-scan queue failed >"$DK/on-push.tsv"
jdrive 'accept_run_job reminder-scan '"$AT"
expect_rc "a failed parent fails" 2
expect_out_has "the failed parent is named" "job reminder-scan result failed"

job_world
printf '0 0 0 3\n' >"$DK/depth"
jdrive 'accept_run_job reminder-scan '"$AT"
expect_rc "a dead record fails" 2
expect_out_has "the dead list is named" "dead list holds 3"

job_world
printf '0 2 0 0\n' >"$DK/depth"
VT_DEADLINE=4 jdrive 'accept_run_job reminder-scan '"$AT"
expect_rc "work that never leaves the queue hits the deadline" 2
expect_out_has "the stuck queue is printed" "the queue still holds work (pending=2"

# ---- settle ----
job_world
rm -rf "$RESP"
mkdir -p "$RESP"
resp_set "$PEND" 200 '{"deliveries":[]}'
resp_set "$SCHED" 200 '{"total":3,"messages":[]}'
VT_DEADLINE=4 jdrive 'accept_run_job reminder-scan '"$AT"
expect_rc "a nonzero scheduled total blocks settle" 2
expect_out_has "the stuck state names the scheduled total" "scheduled_total=3"
VT_DEADLINE=4 jdrive 'accept_run_job reminder-scan '"$AT"' --ignore-scheduled'
expect_rc "the opt-out skips the scheduled total" 0

job_world
rm -rf "$RESP"
mkdir -p "$RESP"
resp_set "$PEND" 200 '{"deliveries":[{"id":11},{"id":12},{"id":13}]}'
resp_set "$SCHED" 200 '{"total":0}'
VT_DEADLINE=4 jdrive 'accept_run_job reminder-scan '"$AT"
expect_rc "stuck pending deliveries fail at the deadline" 2
expect_out_has "the stuck state names the pending ids" "pending=3 (ids: 11 12 13)"

job_world
rm -rf "$RESP"
mkdir -p "$RESP"
page="$(for i in $(seq 1 200); do printf '{"id":%d},' "$i"; done)"
resp_set "$PEND" 200 "{\"deliveries\":[${page%,}]}"
resp_set "$SCHED" 200 '{"total":0}'
jdrive 'accept_run_job reminder-scan '"$AT"
expect_rc "a full 200-row page never passes" 2
expect_out_has "the full page is named" "a full page of 200 pending deliveries"

job_world
rm -rf "$RESP"
mkdir -p "$RESP"
resp_set "$PEND" 200 '{"deliveries":[{"id":11}]}'
resp_set "$PEND" 200 '{"deliveries":[]}'
resp_set "$SCHED" 200 '{"total":0}'
jdrive 'accept_run_job reminder-scan '"$AT"
expect_rc "settle waits for the pending list to empty" 0

# both conditions must hold on the SAME poll: poll 1 has no pending but a scheduled total, poll 2 the reverse, poll 3 passes
job_world
rm -rf "$RESP"
mkdir -p "$RESP"
resp_set "$PEND" 200 '{"deliveries":[]}'
resp_set "$PEND" 200 '{"deliveries":[{"id":11}]}'
resp_set "$PEND" 200 '{"deliveries":[]}'
resp_set "$SCHED" 200 '{"total":3,"messages":[]}'
resp_set "$SCHED" 200 '{"total":0,"messages":[]}'
resp_set "$SCHED" 200 '{"total":0,"messages":[]}'
jdrive 'accept_run_job reminder-scan '"$AT"
expect_rc "settle passes once both are settled on one poll" 0
if [ "$(grep -c 'state=pending' "$CALL_LOG")" -eq 3 ]; then _pass; else _fail "settle needs both conditions on one poll (three polls)" "polls: $(grep -c 'state=pending' "$CALL_LOG")"; fi

# ---- a run leaves no stub secret in the log, argv or state files (except the secrets/ and ntfy credential files) ----
job_world
MSGK="$VT_HUB/v1/messages?app_id=apps_dates&idempotency_key=k-1"
resp_set "$MSGK" 200 '{"message":{"channel":"all","deliveries":[{"destination":"x","state":"delivered"}]}}'
resp_set "$VT_APP_URL/api/notify/ntfy" 200 '{"user_id":"ntfy-u1","password":"'"$VT_PW"'"}'
resp_set "http://127.0.0.1:2/t1/json?poll=1" 200 '{"id":"m"}'
resp_set "http://127.0.0.1:3/records" 200 '[]'
jdrive 'accept_ntfy_setup alice-zone-1@example.test alice; accept_run_job reminder-scan '"$AT"'; accept_deliveries k-1; accept_ntfy_read alice t1; accept_records'
expect_rc "the full secret-carrying flow completes" 0
for s in "$VT_TOKEN" "$VT_DAK" "$VT_PW" "$VT_REDISPW"; do
  if grep -qF -- "$s" <<<"$out"; then _fail "a stub secret is in the run's log output" "${s:0:6}..."; else _pass; fi
  if grep -qF -- "$s" "$CALL_LOG"; then _fail "a stub secret is in an argv" "${s:0:6}..."; else _pass; fi
  if grep -rlF --exclude-dir=secrets --exclude-dir=ntfy -e "$s" "$T_TMP/st" >/dev/null 2>&1; then _fail "a stub secret is in a state-dir file" "${s:0:6}..."; else _pass; fi
done
expect_out_has "the hub curl logs its phase with rc and duration" "phase=hub end rc=0 dur="
expect_out_has "the records read logs its phase" "phase=records end rc=0 dur="
expect_out_has "the ntfy read logs its phase" "phase=ntfy-read end rc=0 dur="
expect_calls_has "the host curl ignores curlrc and proxies" "curl -q -sS --noproxy * --proto =http"

# ---- input checks push nothing ----
job_world
jdrive 'accept_run_job nosuch-job '"$AT"
expect_rc "an undeclared job fails" 2
jdrive 'accept_run_job reminder-scan 2027-03-10'
expect_rc "a bad instant fails" 2
jdrive 'accept_run_job reminder-scan 2027-13-45T99:00:00Z'
expect_rc "an impossible instant fails" 2
printf '1000\n' >"$DK/qlen"
jdrive 'accept_run_job reminder-scan '"$AT"
expect_rc "a full queue fails" 2
if grep -q '^LPUSH' "$T_TMP"/in/exec-* 2>/dev/null; then _fail "nothing is pushed for bad input"; else _pass; fi

# ---- the baseline is written once per scenario and runs counts from it ----
job_world
jdrive 'accept_run_job reminder-scan '"$AT"'; cp "$ACCEPT_STATE/scn/s1/baseline" "'"$T_TMP"'/b1"; accept_run_job reminder-scan '"$AT"'; cmp "$ACCEPT_STATE/scn/s1/baseline" "'"$T_TMP"'/b1" && echo BASELINE-SAME; accept_runs reminder-scan; accept_runs send-reminder'
expect_rc "two run_job calls complete" 0
expect_out_has "the second run_job leaves the first baseline untouched" "BASELINE-SAME"
expect_out_has "runs counts the rows of both run_job calls" "
2
2"
job_world
jdrive 'accept_runs reminder-scan'
expect_rc "runs without a run_job baseline fails" 2

# a later verb process (fresh shell, same state dir) finds the scenario and its baseline
job_world
jdrive 'accept_run_job reminder-scan '"$AT"
vdrive_keep 'accept_runs reminder-scan'
expect_rc "a separate verb process reads the scenario baseline" 0
expect_eq "the separate process counts the new ok row" "$(tail -n 1 <<<"$out")" "1"

# ---- deliveries ----
KEY="rem-1-2-2027-03-10-0"
MSG="$VT_HUB/v1/messages?app_id=apps_dates&idempotency_key=$KEY"
job_world
resp_set "$MSG" 200 '{"message":{"channel":"all","deliveries":[{"destination":"x","state":"pending"},{"destination":"@personal_42","state":"delivered"}]}}'
vdrive 'accept_deliveries '"$KEY"'; echo "STATE=$ACCEPT_DELIV_STATE"'
expect_rc "a found message reads" 0
expect_out_has "the channel is printed" "channel=all"
expect_out_has "deliveries are printed sorted" "@personal_42=delivered
x=pending"
expect_out_has "the state is found" "STATE=found"
expect_calls_lacks "the dak_ key is not in argv" "$VT_DAK"
job_world
resp_set "$MSG" 404 '{"error":"message not found"}'
vdrive 'accept_deliveries '"$KEY"'; echo "STATE=$ACCEPT_DELIV_STATE"'
expect_rc "a 404 message not found is absent" 0
expect_out_has "absent is printed" "absent"
expect_out_has "the state is absent" "STATE=absent"
job_world
resp_set "$MSG" 404 '{"error":"app not found"}'
vdrive 'accept_deliveries '"$KEY"
expect_rc "any other 404 fails rc 2" 2
job_world
resp_set "$MSG" 500 '{"error":"boom"}'
vdrive 'accept_deliveries '"$KEY"
expect_rc "a 500 fails rc 2" 2
job_world
vdrive 'accept_deliveries "bad key;rm"'
expect_rc "a key outside the idempotency alphabet fails rc 2" 2

# accept_jq is strict: an invalid, duplicate-key or wrongly shaped answer is rc 2 with the json read text.
job_world
resp_set "$MSG" 200 '{"message":'
vdrive 'accept_deliveries '"$KEY"
expect_rc "an invalid JSON message answer fails rc 2" 2
expect_out_has "the invalid JSON is a json read failure" "json read msg failed"
job_world
resp_set "$MSG" 200 '{"message":{"channel":"all","channel":"sms","deliveries":[]}}'
vdrive 'accept_deliveries '"$KEY"
expect_rc "a message answer with a duplicate key fails rc 2" 2
expect_out_has "the duplicate key is named" "json read msg failed: duplicate key channel"
job_world
resp_set "$MSG" 200 '{"message":{"channel":"all","deliveries":"nope"}}'
vdrive 'accept_deliveries '"$KEY"
expect_rc "a deliveries value that is not a list fails rc 2" 2
expect_out_has "the wrong shape is a json read failure" "json read msg failed"

# ---- a torn runs row (fewer than 9 tab fields) is neither counted nor failed ----
job_world
{
  trow reminder-scan queue ok
  trow send-reminder queue ok
  printf 'r9\tbirthdays-test\tsend-reminder\tqueue\n'
} >"$DK/on-push.tsv"
jdrive 'accept_run_job reminder-scan '"$AT"'; accept_runs send-reminder'
expect_rc "a torn row does not fail the run" 0
expect_eq "a torn row is not counted as a run" "$(tail -n 1 <<<"$out")" "1"

# ---- records ----
job_world
resp_set "http://127.0.0.1:3/records?path=/hook/abc123" 200 '[{"path":"/hook/abc123","body":"Zone Date"}]'
vdrive 'accept_records /hook/abc123'
expect_rc "records reads the recorder" 0
expect_out_has "the recorded body is printed" "Zone Date"
job_world
vdrive 'accept_records /hook/abc123'
expect_rc "a recorder failure fails rc 2" 2

t_finish
