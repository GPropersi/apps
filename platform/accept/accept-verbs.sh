#!/usr/bin/env bash
# Sourced by accept-run.sh (never executed), after accept-lib.sh and accept-up.sh. The verbs a scenario uses against the
# running stack: calls as a named identity, identity and destination seeding, ntfy setup, run_job with drain and settle,
# and the reads (runs, deliveries, records, ntfy).
#
# Entry points: accept_scenario_start <name>, accept_call_as <email> <method> <path> [body file], accept_seed_identity <email>,
# accept_seed_destination <email> <kind> <label> <save>, accept_ntfy_setup <email> <identity>,
# accept_run_job <job> <instant> [--ignore-scheduled], accept_runs <job>, accept_deliveries <key>,
# accept_records [path], accept_ntfy_read <identity> <topic>.
#
# accept_call_as and accept_ntfy_read have no verb yet: they are reserved for upcoming scenarios and only the tests call them.
#
# Results come back in globals, never through $(...) (accept_die exits the shell it runs in): ACCEPT_CALL_CODE and
# ACCEPT_CALL_BODY (a file) after a call, ACCEPT_UID after seeding, ACCEPT_DEST_* after a destination, ACCEPT_RUNS_COUNT,
# ACCEPT_DELIV_STATE (found|absent). A harness problem (transport failure, bad input, unexpected status, drain or settle
# failure) is accept_die (rc 2); a non-2xx answer of the app is NOT one: accept_call_as returns 1 and the caller judges.
#
# Secrets never travel in argv: the minted token and the dak_ key reach curl through `-H @-` on stdin, the ntfy password
# through `-K -` on stdin, the Redis password and every SQL statement on the stdin of the docker exec.
# shellcheck disable=SC2034,SC2154,SC1091,SC1090,SC2174,SC2153 # HUB_* and ACCEPT_* come from the files sourced before this one

readonly ACCEPT_AT_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?(Z|[+-][0-9]{2}:[0-9]{2})$'
readonly ACCEPT_JWS_RE='^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'
readonly ACCEPT_EMAIL_RE='^[a-z][a-z0-9._-]{0,80}@example\.test$'
readonly ACCEPT_JOB_RE='^[a-z][a-z0-9_-]{0,62}$'
readonly ACCEPT_QUEUE_MAX=1000

ACCEPT_SCENARIO=""
ACCEPT_JWT=""
ACCEPT_CALL_CODE=""
ACCEPT_CALL_BODY=""
ACCEPT_HTTP_CODE=""
ACCEPT_UID=""
ACCEPT_RUNS_COUNT=""
ACCEPT_DELIV_STATE=""
ACCEPT_DEST_LOCAL=""
ACCEPT_DEST_HUB=""
ACCEPT_DEST_PATH=""
ACCEPT_Q_PENDING=""
ACCEPT_Q_DEAD=""

# accept_jq <file> <op> [args]: strict JSON reads (python3 -I, no NaN/Infinity, no duplicate keys). Ops: `get <a.b.0>` prints a
# string/int/bool; `len <path>` the length of a list; `ids <path> <key>` up to 20 values of <key> of a list's objects;
# `destok <id>` ok when the destinations list has that id and it is not stale; `msg` the channel and the sorted
# `destination=state` lines of a /v1/messages answer. A problem prints one message to stderr and returns 3.
accept_jq() {
  timeout "$ACCEPT_EXEC_TIMEOUT" python3 -I - "$@" <<'PY'
import json
import sys


# refuse and pairs (strict JSON) are copied in accept-lib.sh, interp.py and platform/lint/check-accept-manifest.sh; change all four together.
def refuse(token):
    raise ValueError("non-finite number " + token)


def pairs(items):
    seen = {}
    for key, value in items:
        if key in seen:
            raise ValueError("duplicate key " + key)
        seen[key] = value
    return seen


def walk(doc, path):
    cur = doc
    for part in path.split("."):
        if isinstance(cur, list):
            cur = cur[int(part)]
        elif isinstance(cur, dict):
            cur = cur[part]
        else:
            raise KeyError(part)
    return cur


def main():
    path, op, args = sys.argv[1], sys.argv[2], sys.argv[3:]
    try:
        with open(path, "rb") as handle:
            doc = json.loads(handle.read().decode("utf-8"), parse_constant=refuse, object_pairs_hook=pairs)
        if op == "get":
            value = walk(doc, args[0])
            if isinstance(value, bool):
                print("true" if value else "false")
            elif isinstance(value, (str, int)):
                print(value)
            else:
                raise ValueError("'%s' is not a scalar" % args[0])
        elif op == "len":
            value = walk(doc, args[0])
            if not isinstance(value, list):
                raise ValueError("'%s' is not a list" % args[0])
            print(len(value))
        elif op == "ids":
            value = walk(doc, args[0])
            if not isinstance(value, list):
                raise ValueError("'%s' is not a list" % args[0])
            print(" ".join(str(item.get(args[1], "?")) for item in value[:20]))
        elif op == "destok":
            rows = walk(doc, "destinations")
            want = int(args[0])
            found = [row for row in rows if row.get("id") == want and row.get("stale") is False]
            if not found:
                raise ValueError("destination %d is not listed as non-stale" % want)
            print("ok")
        elif op == "msg":
            message = walk(doc, "message")
            print("channel=%s" % message["channel"])
            for row in sorted("%s=%s" % (d["destination"], d["state"]) for d in message["deliveries"]):
                print(row)
        else:
            raise ValueError("unknown op " + op)
    except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError) as err:
        print("json read %s failed: %s" % (op, str(err)[:200]), file=sys.stderr)
        return 3
    return 0


sys.exit(main())
PY
}

# accept_state_dir <name>: a 0700 subdirectory of the state dir.
accept_state_dir() {
  mkdir -p -m 0700 -- "$ACCEPT_STATE/$1" || accept_die "cannot create $ACCEPT_STATE/$1"
}

# accept_check_email <email>: dies unless the address has the harness shape (also keeps it safe in SQL and JSON).
accept_check_email() {
  [[ "$1" =~ $ACCEPT_EMAIL_RE ]] || accept_die "bad identity email '$1'"
}

# accept_scenario_start <name>: clears the scenario's per-run state (its first-run_job baseline).
accept_scenario_start() {
  [[ "$1" =~ ^[a-z][a-z0-9-]{0,31}$ ]] || accept_die "bad scenario name '$1'"
  ACCEPT_SCENARIO="$1"
  rm -rf -- "${ACCEPT_STATE:?}/scn/$1"
  mkdir -p -m 0700 -- "$ACCEPT_STATE/scn/$1" || accept_die "cannot create the scenario state dir"
  printf '%s\n' "$1" >"$ACCEPT_STATE/scn/current" || accept_die "cannot record the current scenario"
}

# accept_scenario_load: sets ACCEPT_SCENARIO from the state dir when this process did not start it (separate verb processes).
accept_scenario_load() {
  local name=""
  if [ -z "$ACCEPT_SCENARIO" ] && [ -f "$ACCEPT_STATE/scn/current" ]; then
    IFS= read -r name <"$ACCEPT_STATE/scn/current" || true
    [[ "$name" =~ ^[a-z][a-z0-9-]{0,31}$ ]] && ACCEPT_SCENARIO="$name"
  fi
  return 0
}

# accept_err_text <file> <bytes>: the first bytes of an error file as one printable line, secrets masked (accept_mask).
accept_err_text() {
  head -c "$2" "$1" 2>/dev/null | tr -c '[:print:]' ' ' | accept_mask
}

# accept_phase_begin <name> [detail] / accept_phase_done <name> <rc> <start seconds> [detail]: the start and end lines (rc and
# duration) of a step that cannot run under accept_phase because its stdin or stdout carries a secret or a status code.
accept_phase_begin() {
  accept_log "phase=$1 start${2:+ $2}"
}
accept_phase_done() {
  accept_log "phase=$1 end rc=$2 dur=$((SECONDS - $3))s${4:+ $4}"
}

# accept_mint <email>: sets ACCEPT_JWT to a 120 s token. The token is never written to a file or an argv.
accept_mint() {
  local email="$1" errf rc=0 start=$SECONDS attempt
  errf="$(accept_mktemp)"
  # Minting is a pure function of the key and the email, so a timed-out attempt (a docker run has stalled once for the full
  # 30 s with no output) is retried once; any other failure, or a second timeout, is fatal.
  for attempt in 1 2; do
    rc=0
    accept_phase_begin mint
    ACCEPT_JWT="$(timeout -k 5 30 docker run --rm -i --pull never --label "platform.accept=$ACCEPT_ID" --network none --read-only --cap-drop ALL \
      --security-opt no-new-privileges:true --user 65532:65532 --memory 32m --memory-swap 32m --pids-limit 16 "$ACCEPT_ID-access" mint \
      -team "$ACCEPT_TEAM" -aud "$ACCEPT_AUD" -email "$email" -ttl 120 <"$ACCEPT_STATE/access/jwt-key.pem" 2>"$errf" | head -c 4097)" || rc=$?
    if [ "$rc" -ne 124 ] || [ "$attempt" -ne 1 ]; then
      break
    fi
    accept_phase_done mint "$rc" "$start" "attempt=1 timed out, retrying once"
    start=$SECONDS
  done
  if [ "$rc" -ne 0 ] || [ "${#ACCEPT_JWT}" -gt 4096 ] || ! [[ "$ACCEPT_JWT" =~ $ACCEPT_JWS_RE ]]; then
    ACCEPT_JWT=""
    accept_phase_done mint "$rc" "$start" "err=$(accept_err_text "$errf" 500)"
    rm -f -- "$errf"
    accept_die "minting a token for $email failed"
  fi
  accept_phase_done mint 0 "$start"
  rm -f -- "$errf"
}

# accept_call_raw <email> <method> <path> [body file]: one call as the identity. Sets ACCEPT_CALL_CODE and ACCEPT_CALL_BODY (a
# file, overwritten by the next call); prints nothing. The curl container joins the app's network; the token is the header
# line on its stdin (`-H @-`), the body is mounted read-only, no Origin header is sent.
accept_call_raw() {
  local email="$1" method="$2" path="$3" bodyf="${4:-}" raw errf rc=0 start=$SECONDS code
  local -a args=()
  accept_check_email "$email"
  case "$method" in GET | POST | PUT | PATCH | DELETE) ;; *) accept_die "bad call method '$method'" ;; esac
  [[ "$path" =~ ^/api/[A-Za-z0-9._~/?\&=%:@,+-]*$ ]] || accept_die "bad call path '$path'"
  accept_state_dir calls
  if [ -n "$bodyf" ]; then
    [ -f "$bodyf" ] || accept_die "call body file $bodyf not found"
    # The mount source is our own copy (the container user must read it), never the caller's file.
    cp -- "$bodyf" "$ACCEPT_STATE/calls/body-in" || accept_die "cannot copy the call body $bodyf"
    chmod 644 "$ACCEPT_STATE/calls/body-in" || accept_die "cannot chmod the call body copy"
  fi
  raw="$ACCEPT_STATE/calls/raw"
  ACCEPT_CALL_BODY="$ACCEPT_STATE/calls/body"
  errf="$(accept_mktemp)"
  accept_mint "$email"
  args=(docker run --rm -i --pull never --label "platform.accept=$ACCEPT_ID" --network "$ACCEPT_NET" --read-only --cap-drop ALL
    --security-opt no-new-privileges:true --user 65532:65532 --memory 32m --memory-swap 32m --pids-limit 16)
  [ -z "$bodyf" ] || args+=(-v "$ACCEPT_STATE/calls/body-in:/body.json:ro")
  args+=("$ACCEPT_CURL_IMAGE" -sS --proto "=http" --max-time 20 --max-filesize 1048576 -o - -w '\nHTTP %{http_code}\n' -X "$method" -H @-)
  [ "$method" = GET ] || args+=(-H 'Content-Type: application/json')
  [ -z "$bodyf" ] || args+=(--data-binary @/body.json)
  args+=(-- "http://$ACCEPT_INST:$ACCEPT_APP_PORT$path")
  # Background + wait, so a trapped signal runs at once; the token reaches curl through a process-substitution pipe only.
  timeout -k 5 40 "${args[@]}" >"$raw" 2>"$errf" < <(printf '%s\n' "Cf-Access-Jwt-Assertion: $ACCEPT_JWT") &
  ACCEPT_CHILD=$!
  wait "$ACCEPT_CHILD" || rc=$?
  ACCEPT_CHILD=""
  ACCEPT_JWT=""
  code="$(tail -n 1 "$raw" 2>/dev/null | sed -n 's/^HTTP \([0-9][0-9][0-9]\)$/\1/p')"
  if [ "$rc" -ne 0 ] || [ -z "$code" ]; then
    accept_log "call email=$email $method $path failed rc=$rc dur=$((SECONDS - start))s err=$(accept_err_text "$errf" 500)"
    rm -f -- "$errf" "$raw"
    accept_die "call as $email $method $path did not complete"
  fi
  # The trailer is "\nHTTP nnn\n": drop that line and the one newline curl's -w format put before it.
  head -n -1 "$raw" | head -c -1 >"$ACCEPT_CALL_BODY"
  rm -f -- "$errf" "$raw"
  ACCEPT_CALL_CODE="$code"
  accept_log "call email=$email $method $path http=$code dur=$((SECONDS - start))s"
}

# accept_call_as <email> <method> <path> [body file]: accept_call_raw, then prints the body. The HTTP code is in
# ACCEPT_CALL_CODE; the return value is 0 for a 2xx answer and 1 otherwise (a 4xx body is still printed).
accept_call_as() {
  accept_call_raw "$@"
  cat -- "$ACCEPT_CALL_BODY"
  [[ "$ACCEPT_CALL_CODE" =~ ^2[0-9][0-9]$ ]]
}

# accept_call_ok <email> <method> <path> [body file]: accept_call_raw that dies unless the answer is 2xx; prints nothing.
accept_call_ok() {
  accept_call_raw "$@"
  [[ "$ACCEPT_CALL_CODE" =~ ^2[0-9][0-9]$ ]] || accept_die "call as $1 $2 $3 answered $ACCEPT_CALL_CODE"
}

# accept_uid_file <email>: the state file holding that identity's users.id.
accept_uid_file() {
  printf '%s/uid/%s' "$ACCEPT_STATE" "$(printf '%s' "$1" | tr -c 'a-z0-9._-' '_')"
}

# accept_seed_identity <email>: one GET /api/me as the identity (ensureUser creates the row), then users.id by SQL.
accept_seed_identity() {
  local email="$1" out line
  accept_check_email "$email"
  accept_call_ok "$email" GET /api/me
  out="$(accept_mktemp)"
  PHASE_LOG="$out" accept_pg "seed-uid" "${ACCEPT_APP//-/_}" "SELECT id FROM users WHERE email = '$email'"
  line="$(head -n 1 "$out")"
  rm -f -- "$out"
  [[ "$line" =~ ^[0-9]+$ ]] || accept_die "no users row for $email after the first call"
  accept_state_dir uid
  printf '%s\n' "$line" >"$(accept_uid_file "$email")" || accept_die "cannot record the user id of $email"
  ACCEPT_UID="$line"
}

# accept_uid_of <email>: sets ACCEPT_UID from the seeded identity's state file (dies when not seeded).
accept_uid_of() {
  accept_check_email "$1"
  ACCEPT_UID="$(cat -- "$(accept_uid_file "$1")" 2>/dev/null)"
  [[ "$ACCEPT_UID" =~ ^[0-9]+$ ]] || accept_die "identity $1 is not seeded"
}

# accept_hub_curl <method> <path> <auth 0|1> <out file> [data file]: one host-side curl to the hub (loopback only). With auth the
# dak_ key is the `-H @-` header line on stdin. Sets ACCEPT_HTTP_CODE (000 on a transport failure) and returns 0.
accept_hub_curl() {
  local method="$1" path="$2" auth="$3" out="$4" data="${5:-}" errf rc=0 code start=$SECONDS
  local -a args=(curl -q -sS --noproxy '*' --proto "=http" --max-time 15 --max-filesize 4194304 -o "$out" -w '%{http_code}' -X "$method")
  [ "$auth" != 1 ] || args+=(-H @-)
  [ -z "$data" ] || args+=(-H 'Content-Type: application/json' --data-binary "@$data")
  args+=(--url "$HUB_HUB_URL$path")
  errf="$(accept_mktemp)"
  accept_phase_begin hub "$method $path"
  if [ "$auth" = 1 ]; then
    code="$(timeout -k 5 30 "${args[@]}" 2>"$errf" < <(printf '%s\n' "Authorization: Bearer $HUB_DAK_KEY"))" || rc=$?
  else
    code="$(timeout -k 5 30 "${args[@]}" 2>"$errf" </dev/null)" || rc=$?
  fi
  if [ "$rc" -ne 0 ] || ! [[ "$code" =~ ^[0-9]{3}$ ]]; then
    accept_phase_done hub "$rc" "$start" "$method $path failed err=$(accept_err_text "$errf" 500)"
    code=000
  else
    accept_phase_done hub "$rc" "$start" "$method $path http=$code"
  fi
  rm -f -- "$errf"
  ACCEPT_HTTP_CODE="$code"
}

# accept_seed_destination <email> <kind> <label> <save>: in this order: (1) the identity is seeded; (2) the hub registration of
# a personal destination whose sink URL is a fresh fake path; (3) the app's own destinations row pointing at it; (4) the
# app's GET /api/notify/destinations must list that id, non-stale. Any failure is rc 2. Sets ACCEPT_DEST_LOCAL, ACCEPT_DEST_HUB and
# ACCEPT_DEST_PATH, and saves them under <save> for the sink expectations.
accept_seed_destination() {
  local email="$1" kind="$2" label="$3" save="$4" url secrets token body resp line out hubid localid hint pth
  accept_check_email "$email"
  case "$kind" in discord | webhook) ;; *) accept_die "bad destination kind '$kind'" ;; esac
  [[ "$label" =~ ^[A-Za-z0-9][A-Za-z0-9\ ._-]{0,49}$ ]] || accept_die "bad destination label '$label'"
  [[ "$save" =~ ^[a-z][a-z0-9_]{0,31}$ ]] || accept_die "bad destination save name '$save'"
  [ -f "$(accept_uid_file "$email")" ] || accept_seed_identity "$email"
  accept_uid_of "$email"
  if [ "$kind" = discord ]; then
    local digits hex24
    accept_rand '0-9' 18 digits
    accept_rand 'a-f0-9' 24 hex24
    pth="/api/webhooks/$digits/$hex24"
    url="$HUB_SINK_DISCORD_BASE$pth"
    token="$hex24"
    secrets="{\"webhook_url\":\"$url\"}"
  else
    local hex16 sig
    accept_rand 'a-f0-9' 16 hex16
    accept_rand 'A-Za-z0-9' 40 sig
    pth="/hook/$hex16"
    url="$HUB_SINK_WEBHOOK_BASE$pth"
    token="$hex16"
    secrets="{\"url\":\"$url\",\"signing_secret\":\"$sig\"}"
  fi
  hint="${token: -4}"
  body="$(accept_mktemp)"
  resp="$(accept_mktemp)"
  printf '{"email":"%s","label":"%s","opt_in":true,"type":"%s","config":{},"secrets":%s}\n' "$email" "$label" "$kind" "$secrets" >"$body"
  accept_hub_curl POST "/v1/apps/$HUB_APP_ID/personal-destinations" 1 "$resp" "$body"
  rm -f -- "$body"
  if [ "$ACCEPT_HTTP_CODE" != 201 ]; then
    accept_log "hub registration answered $ACCEPT_HTTP_CODE: $(accept_err_text "$resp" 300)"
    rm -f -- "$resp"
    accept_die "hub registration of destination '$save' answered $ACCEPT_HTTP_CODE, want 201"
  fi
  hubid="$(accept_jq "$resp" get personal_destination.id 2>&1)" || { rm -f -- "$resp"; accept_die "hub registration reply: $hubid"; }
  rm -f -- "$resp"
  [[ "$hubid" =~ ^[0-9]+$ ]] || accept_die "hub registration returned a non-numeric id '$hubid'"
  out="$(accept_mktemp)"
  PHASE_LOG="$out" accept_pg "seed-destination" "${ACCEPT_APP//-/_}" \
    "INSERT INTO destinations (user_id, notifs_id, kind, label, hint, stale) VALUES ($ACCEPT_UID, $hubid, '$kind', '$label', '$hint', false) RETURNING id"
  line="$(head -n 1 "$out")"
  rm -f -- "$out"
  [[ "$line" =~ ^[0-9]+$ ]] || accept_die "the destinations insert returned no id"
  localid="$line"
  accept_call_ok "$email" GET /api/notify/destinations
  line="$(accept_jq "$ACCEPT_CALL_BODY" destok "$localid" 2>&1)" || accept_die "the app does not list destination $localid for $email: $line"
  accept_state_dir dest
  printf '%s\n%s\n%s\n%s\n' "$localid" "$hubid" "$kind" "$pth" >"$ACCEPT_STATE/dest/$save" || accept_die "cannot record destination '$save'"
  ACCEPT_DEST_LOCAL="$localid"
  ACCEPT_DEST_HUB="$hubid"
  ACCEPT_DEST_PATH="$pth"
  accept_log "destination save=$save kind=$kind local=$localid hub=$hubid"
}

# accept_ntfy_setup <email> <identity>: POST /api/notify/ntfy as the identity; the subscriber user_id and the once-shown password
# are saved 0600 under the state dir (never printed or logged).
accept_ntfy_setup() {
  local email="$1" ident="$2" uid pw f
  [[ "$ident" =~ ^[a-z][a-z0-9]{0,15}$ ]] || accept_die "bad identity name '$ident'"
  accept_state_dir calls
  printf '{}\n' >"$ACCEPT_STATE/calls/ntfy-empty.json" || accept_die "cannot write the ntfy request body"
  accept_call_raw "$email" POST /api/notify/ntfy "$ACCEPT_STATE/calls/ntfy-empty.json"
  # Read both fields, then remove the body (it holds the once-shown password) before any check can die.
  uid="$(accept_jq "$ACCEPT_CALL_BODY" get user_id 2>&1)" || uid="ERR:$uid"
  pw="$(accept_jq "$ACCEPT_CALL_BODY" get password 2>/dev/null)" || pw=""
  rm -f -- "$ACCEPT_CALL_BODY"
  [[ "$ACCEPT_CALL_CODE" =~ ^2[0-9][0-9]$ ]] || accept_die "call as $email POST /api/notify/ntfy answered $ACCEPT_CALL_CODE"
  [[ "$uid" != ERR:* ]] || accept_die "ntfy setup reply: ${uid#ERR:}"
  [ -n "$uid" ] && [ -n "$pw" ] || accept_die "ntfy setup for $ident returned no password (already provisioned?)"
  [[ "$uid" =~ ^[A-Za-z0-9._@-]+$ ]] || accept_die "ntfy setup returned an unusable user id"
  [[ "$pw" != *[[:cntrl:]]* ]] || accept_die "ntfy setup returned a password with control characters"
  accept_state_dir ntfy
  f="$ACCEPT_STATE/ntfy/$ident"
  (umask 077 && printf '%s\n%s\n' "$uid" "$pw" >"$f") || accept_die "cannot save the ntfy credentials"
  accept_log "ntfy setup identity=$ident saved"
}

# --- run_job: baseline, push, drain, settle -------------------------------------------------------------------------------

# accept_runs_snapshot <out>: one `<runs file> <line count>` per runs-*.tsv in the runner's status dir.
accept_runs_snapshot() {
  local f
  : >"$1"
  for f in "$ACCEPT_STATE"/status/runs-*.tsv; do
    [ -f "$f" ] || continue
    printf '%s %s\n' "$(basename "$f")" "$(wc -l <"$f")" >>"$1"
  done
}

# accept_new_rows <snapshot> <out>: the complete rows appended after each file's baseline (a file the snapshot lacks has
# baseline 0, so the next UTC day's file is read from its first line).
accept_new_rows() {
  local snap="$1" out="$2" f b base
  : >"$out"
  for f in "$ACCEPT_STATE"/status/runs-*.tsv; do
    [ -f "$f" ] || continue
    b="$(basename "$f")"
    base="$(awk -v n="$b" '$1 == n { print $2; exit }' "$snap")"
    base="${base:-0}"
    [[ "$base" =~ ^[0-9]+$ ]] || accept_die "bad baseline for $b"
    tail -n "+$((base + 1))" "$f" | awk -F'\t' 'NF >= 9' >>"$out"
  done
}

# accept_rows_check <rows file>: any row whose result is not ok (retry_scheduled, failed, dead_lettered, timeout, interrupted,
# anything unknown) fails rc 2 at once, naming the run and job.
accept_rows_check() {
  local bad
  bad="$(awk -F'\t' '$9 != "ok" { print "run " $1 " job " $3 " result " $9; exit }' "$1")"
  [ -z "$bad" ] || accept_die "a job run did not end ok: $bad"
}

# accept_redis_app <phase> <out file> <command line>...: redis-cli as the app's own Redis user in the Redis container. The
# password is the first stdin line (read into REDISCLI_AUTH inside the container), then one command per line.
accept_redis_app() {
  local name="$1" out="$2" in pw=""
  shift 2
  [ -r "$ACCEPT_STATE/secrets/redis-password" ] || accept_die "redis $name: the Redis password file is missing or unreadable"
  IFS= read -r pw <"$ACCEPT_STATE/secrets/redis-password" || true
  [ -n "$pw" ] || accept_die "redis $name: the Redis password file is empty"
  in="$(accept_mktemp)"
  { printf '%s\n' "$pw"; printf '%s\n' "$@"; } >"$in"
  pw=""
  # shellcheck disable=SC2016
  PHASE_LOG="$out" PHASE_IN="$in" accept_phase "$name" "$ACCEPT_EXEC_TIMEOUT" docker exec -i "$ACCEPT_REDIS" sh -c \
    'IFS= read -r pw; REDISCLI_AUTH="$pw" exec redis-cli --user "$1" --no-auth-warning' sh "$ACCEPT_INST"
  rm -f -- "$in"
  [ "$PHASE_RC" -eq 0 ] || accept_die "redis $name failed rc=$PHASE_RC"
}

# accept_queue_depth: sets ACCEPT_Q_PENDING (queue + processing + delayed) and ACCEPT_Q_DEAD.
accept_queue_depth() {
  local out q p d x
  local -a n=()
  out="$(accept_mktemp)"
  accept_redis_app queue-depth "$out" "LLEN $ACCEPT_INST:jobs:queue" "LLEN $ACCEPT_INST:jobs:processing" \
    "ZCARD $ACCEPT_INST:jobs:delayed" "LLEN $ACCEPT_INST:jobs:dead"
  mapfile -t n <"$out"
  rm -f -- "$out"
  [ "${#n[@]}" -eq 4 ] || accept_die "the queue depth read returned ${#n[@]} lines, want 4"
  for x in "${n[@]}"; do [[ "$x" =~ ^[0-9]+$ ]] || accept_die "the queue depth read returned '$x'"; done
  q="${n[0]}"
  p="${n[1]}"
  d="${n[2]}"
  ACCEPT_Q_PENDING=$((q + p + d))
  ACCEPT_Q_DEAD="${n[3]}"
}

# accept_registry_has_job <job>: the derived registry entry of the run declares the job.
accept_registry_has_job() {
  local flat i=0
  flat="$(accept_mktemp)"
  ys_flatten <"$ACCEPT_STATE/registry/$ACCEPT_INST/app.yaml" >"$flat" 2>/dev/null || { rm -f -- "$flat"; accept_die "the registry entry is outside the YAML subset"; }
  while ys_has "$flat" "jobs[$i]/name"; do
    if [ "$(ys_get "$flat" "jobs[$i]/name")" = "$1" ]; then rm -f -- "$flat"; return 0; fi
    i=$((i + 1))
    [ "$i" -le 200 ] || break
  done
  rm -f -- "$flat"
  return 1
}

# accept_drain_diag <rows file>: on a drain timeout, logs what decides it: the new rows, the status dir listing, the queue depth and
# the runner's last log lines (masked). Never fails.
accept_drain_diag() {
  local out
  accept_log "drain diag: new rows: $(head -c 800 "$1" 2>/dev/null | tr -c '[:print:]' ' ' | accept_mask)"
  accept_log "drain diag: status dir: $(find "$ACCEPT_STATE/status" -mindepth 1 -maxdepth 1 -printf '%f ' 2>&1 | head -c 400)"
  out="$(accept_mktemp)"
  timeout -k 5 30 docker logs --tail 40 "${ACCEPT_RUNNER:-none}" >"$out" 2>&1 || true
  accept_log "drain diag: runner log tail:"
  accept_log_tail "$out"
  rm -f -- "$out"
}

# accept_drain <job> <snapshot>: waits for the parent run (first new row of the job with trigger queue) to be ok, then for the
# queue to be empty with a stable row count on three reads one poll apart, then checks every new row and the dead list.
accept_drain() {
  local job="$1" snap="$2" rows deadline parent n1=0 last same
  rows="$(accept_mktemp)"
  deadline=$((SECONDS + ACCEPT_SETTLE_DEADLINE))
  accept_log "drain start job=$job deadline=${ACCEPT_SETTLE_DEADLINE}s"
  while :; do
    accept_new_rows "$snap" "$rows"
    accept_rows_check "$rows"
    parent="$(awk -F'\t' -v j="$job" '$3 == j && $4 == "queue" { print $9; exit }' "$rows")"
    [ "$parent" != ok ] || break
    [ "$SECONDS" -lt "$deadline" ] || { accept_drain_diag "$rows"; rm -f -- "$rows"; accept_die "drain: the parent run of $job was not seen ok within ${ACCEPT_SETTLE_DEADLINE}s"; }
    sleep "$ACCEPT_POLL"
  done
  # The runner acks a queued job (LREM from processing) BEFORE it appends the job's history row (platform/jobs/internal/queue/
  # writes.go: attempt, then land, then Registry.Record), so an empty queue can still hide a row about to be written. Settled =
  # three consecutive reads one poll apart, each with an empty queue, the parent ok and the same number of new rows as the read
  # before; a queue that is not empty, or a row that appears, restarts the count.
  last=-1
  same=0
  while :; do
    accept_queue_depth
    accept_new_rows "$snap" "$rows"
    accept_rows_check "$rows"
    n1="$(wc -l <"$rows")"
    parent="$(awk -F'\t' -v j="$job" '$3 == j && $4 == "queue" { print $9; exit }' "$rows")"
    if [ "$ACCEPT_Q_PENDING" -eq 0 ] && [ "$parent" = ok ] && [ "$n1" -eq "$last" ]; then
      same=$((same + 1))
    else
      same=0
    fi
    last="$n1"
    [ "$ACCEPT_Q_PENDING" -eq 0 ] || last=-1
    [ "$same" -lt 2 ] || break
    [ "$SECONDS" -lt "$deadline" ] || { accept_drain_diag "$rows"; rm -f -- "$rows"; accept_die "drain: the queue still holds work (pending=$ACCEPT_Q_PENDING rows=$n1 dead=$ACCEPT_Q_DEAD) after ${ACCEPT_SETTLE_DEADLINE}s"; }
    sleep "$ACCEPT_POLL"
  done
  [ "$ACCEPT_Q_DEAD" -eq 0 ] || { rm -f -- "$rows"; accept_die "drain: the dead list holds $ACCEPT_Q_DEAD record(s) (a record left over from an earlier scenario on this stack counts too)"; }
  accept_new_rows "$snap" "$rows"
  accept_rows_check "$rows"
  rm -f -- "$rows"
  accept_log "drain end job=$job"
}

# accept_settle <ignore scheduled 0|1>: every poll reads the pending deliveries (empty; a full 200-row page is stuck) and, unless
# ignored, the scheduled-message total (0); both must be settled on the same poll. Never state=scheduled.
accept_settle() {
  local ignore="$1" pend sched deadline pn st ids total
  pend="$(accept_mktemp)"
  sched="$(accept_mktemp)"
  deadline=$((SECONDS + ACCEPT_SETTLE_DEADLINE))
  accept_log "settle start ignore_scheduled=$ignore deadline=${ACCEPT_SETTLE_DEADLINE}s"
  while :; do
    st=""
    accept_hub_curl GET "/v1/admin/deliveries?state=pending&limit=200" 0 "$pend"
    [ "$ACCEPT_HTTP_CODE" = 200 ] || { rm -f -- "$pend" "$sched"; accept_die "settle: the pending-deliveries read answered $ACCEPT_HTTP_CODE"; }
    pn="$(accept_jq "$pend" len deliveries 2>&1)" || { rm -f -- "$pend" "$sched"; accept_die "settle: $pn"; }
    if [ "$pn" -ge 200 ]; then rm -f -- "$pend" "$sched"; accept_die "settle: a full page of 200 pending deliveries is stuck"; fi
    total=0
    if [ "$ignore" != 1 ]; then
      accept_hub_curl GET "/v1/admin/scheduled-messages" 0 "$sched"
      [ "$ACCEPT_HTTP_CODE" = 200 ] || { rm -f -- "$pend" "$sched"; accept_die "settle: the scheduled-messages read answered $ACCEPT_HTTP_CODE"; }
      total="$(accept_jq "$sched" get total 2>&1)" || { rm -f -- "$pend" "$sched"; accept_die "settle: $total"; }
      [[ "$total" =~ ^[0-9]+$ ]] || { rm -f -- "$pend" "$sched"; accept_die "settle: scheduled total '$total' is not a number"; }
    fi
    if [ "$pn" -eq 0 ] && [ "$total" -eq 0 ]; then break; fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      ids="$(accept_jq "$pend" ids deliveries id 2>/dev/null)" || ids="?"
      accept_queue_depth
      rm -f -- "$pend" "$sched"
      accept_die "settle: stuck after ${ACCEPT_SETTLE_DEADLINE}s: pending=$pn (ids: $ids) scheduled_total=$total queue_pending=$ACCEPT_Q_PENDING dead=$ACCEPT_Q_DEAD"
    fi
    sleep "$ACCEPT_POLL"
  done
  rm -f -- "$pend" "$sched"
  accept_log "settle end"
}

# accept_run_job <job> <instant> [--ignore-scheduled]: the job runs as if at <instant>; returns only when it, every job it
# enqueued and every hub delivery has finished ok. --ignore-scheduled is the manifest's settle_ignore_scheduled (default off).
accept_run_job() {
  local job="$1" at="$2" opt="${3:-}" ignore=0 at_z id env snap out stat now_z
  [[ "$job" =~ $ACCEPT_JOB_RE ]] || accept_die "bad job name '$job'"
  [ -z "$opt" ] || [ "$opt" = --ignore-scheduled ] || accept_die "unknown run_job option '$opt'"
  [ "$opt" != --ignore-scheduled ] || ignore=1
  [[ "$at" =~ $ACCEPT_AT_RE ]] || accept_die "run_job instant '$at' is not an RFC3339 instant"
  at_z="$(date -u -d "$at" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)" || accept_die "run_job instant '$at' is not a real date and time"
  accept_scenario_load
  [ -n "$ACCEPT_SCENARIO" ] || accept_die "run_job before accept_scenario_start"
  accept_registry_has_job "$job" || accept_die "job '$job' is not declared by $ACCEPT_INST"
  out="$(accept_mktemp)"
  accept_redis_app queue-len "$out" "LLEN $ACCEPT_INST:jobs:queue"
  stat="$(head -n 1 "$out")"
  rm -f -- "$out"
  [[ "$stat" =~ ^[0-9]+$ ]] || accept_die "Redis did not return a queue length"
  if [ "$((10#$stat))" -ge "$ACCEPT_QUEUE_MAX" ]; then accept_die "the queue already holds $stat jobs; nothing was pushed"; fi
  accept_new_ulid id
  now_z="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  env="{\"v\":1,\"id\":\"$id\",\"job\":\"$job\",\"payload\":null,\"enqueued_at\":\"$now_z\",\"now\":\"$at_z\"}"
  snap="$(accept_mktemp)"
  accept_runs_snapshot "$snap"
  # The scenario's first baseline is written once and never overwritten by a later run_job of the same scenario.
  if [ ! -e "$ACCEPT_STATE/scn/$ACCEPT_SCENARIO/baseline" ]; then
    cp -- "$snap" "$ACCEPT_STATE/scn/$ACCEPT_SCENARIO/baseline" || accept_die "cannot save the scenario baseline"
  fi
  out="$(accept_mktemp)"
  accept_redis_app queue-push "$out" "LPUSH $ACCEPT_INST:jobs:queue '$env'"
  stat="$(head -n 1 "$out")"
  rm -f -- "$out"
  [[ "$stat" =~ ^[0-9]+$ ]] || { rm -f -- "$snap"; accept_die "Redis did not confirm the push"; }
  accept_log "run_job pushed job=$job id=$id now=$at_z"
  accept_drain "$job" "$snap"
  rm -f -- "$snap"
  accept_settle "$ignore"
  accept_log "run_job done job=$job id=$id"
}

# accept_new_ulid <var>: sets <var> to a 26-character Crockford base32 ULID made by test-instance.sh new_ulid, whose text is
# extracted (never re-typed). new_ulid needs `now`, `fail` and ULID_ALPHABET from that file, so they are supplied here.
accept_new_ulid() {
  local ti="${ACCEPT_TEST_INSTANCE_SH:-$ACCEPT_LIB_DIR/../host/test-instance.sh}" ulid
  ULID_ALPHABET="$(sed -n 's/^readonly ULID_ALPHABET="\(.*\)"$/\1/p' "$ti")"
  [ -n "$ULID_ALPHABET" ] || accept_die "cannot read ULID_ALPHABET from $ti"
  # shellcheck disable=SC2329 # called by the extracted new_ulid
  now() { date +%s; }
  # shellcheck disable=SC2329 # called by the extracted new_ulid
  fail() { accept_die "$2"; }
  accept_derive_fn "$ti" new_ulid
  ulid="$(new_ulid)"
  [[ "$ulid" =~ ^[0-9A-HJKMNP-TV-Z]{26}$ ]] || accept_die "cannot generate a ULID"
  printf -v "$1" '%s' "$ulid"
}

# --- reads ---------------------------------------------------------------------------------------------------------------

# accept_runs <job>: sets ACCEPT_RUNS_COUNT (and prints it) to the number of ok rows of the job appended since the scenario's
# first run_job baseline.
accept_runs() {
  local job="$1" base rows
  accept_scenario_load
  base="$ACCEPT_STATE/scn/$ACCEPT_SCENARIO/baseline"
  [[ "$job" =~ $ACCEPT_JOB_RE ]] || accept_die "bad job name '$job'"
  [ -n "$ACCEPT_SCENARIO" ] && [ -f "$base" ] || accept_die "runs $job: no run_job baseline in this scenario"
  rows="$(accept_mktemp)"
  accept_new_rows "$base" "$rows"
  ACCEPT_RUNS_COUNT="$(awk -F'\t' -v j="$job" '$3 == j && $9 == "ok" { n++ } END { print n + 0 }' "$rows")"
  rm -f -- "$rows"
  printf '%s\n' "$ACCEPT_RUNS_COUNT"
}

# accept_deliveries <key>: the hub's message for an exact idempotency key. Prints `channel=<c>` and sorted `destination=state`
# lines (ACCEPT_DELIV_STATE=found), or `absent` (ACCEPT_DELIV_STATE=absent) only for a 404 whose body error is exactly
# `message not found`. Anything else is rc 2.
accept_deliveries() {
  local key="$1" resp err
  [[ "$key" =~ ^[A-Za-z0-9._:-]{1,200}$ ]] || accept_die "bad idempotency key '$key'"
  resp="$(accept_mktemp)"
  accept_hub_curl GET "/v1/messages?app_id=$HUB_APP_ID&idempotency_key=$key" 1 "$resp"
  case "$ACCEPT_HTTP_CODE" in
    200)
      ACCEPT_DELIV_STATE=found
      accept_jq "$resp" msg || { rm -f -- "$resp"; accept_die "deliveries $key: unreadable message"; }
      ;;
    404)
      err="$(accept_jq "$resp" get error 2>/dev/null)" || err=""
      rm -f -- "$resp"
      [ "$err" = "message not found" ] || accept_die "deliveries $key: a 404 that is not 'message not found'"
      ACCEPT_DELIV_STATE=absent
      echo absent
      return 0
      ;;
    *)
      rm -f -- "$resp"
      accept_die "deliveries $key: the hub answered $ACCEPT_HTTP_CODE"
      ;;
  esac
  rm -f -- "$resp"
}

# accept_records [path]: the fake sink's recorded requests (GET <recorder_url>/records?path=), printed raw.
accept_records() {
  local pth="${1:-}" resp url errf rc=0 code start=$SECONDS
  [[ -z "$pth" || "$pth" =~ ^/[A-Za-z0-9._/-]{0,200}$ ]] || accept_die "bad records path '$pth'"
  resp="$(accept_mktemp)"
  errf="$(accept_mktemp)"
  url="$HUB_RECORDER_URL/records"
  [ -z "$pth" ] || url="$url?path=$pth"
  accept_phase_begin records "path=${pth:-all}"
  code="$(timeout -k 5 30 curl -q -sS --noproxy '*' --proto "=http" --max-time 15 --max-filesize 4194304 -o "$resp" -w '%{http_code}' --url "$url" 2>"$errf" </dev/null)" || rc=$?
  if [ "$rc" -ne 0 ] || [ "$code" != 200 ]; then
    accept_phase_done records "$rc" "$start" "http=${code:-none} err=$(accept_err_text "$errf" 300)"
    rm -f -- "$resp" "$errf"
    accept_die "the recorder read answered ${code:-nothing}"
  fi
  accept_phase_done records "$rc" "$start" "http=$code"
  cat -- "$resp"
  rm -f -- "$resp" "$errf"
}

# accept_ntfy_read <identity> <topic>: one poll of the topic with the identity's basic auth (from ntfy_setup). Corroboration
# only. The credentials reach curl as a `-K -` config on stdin, never in argv.
accept_ntfy_read() {
  local ident="$1" topic="$2" f uid pw resp errf rc=0 code start=$SECONDS
  [[ "$ident" =~ ^[a-z][a-z0-9]{0,15}$ ]] || accept_die "bad identity name '$ident'"
  [[ "$topic" =~ ^[A-Za-z0-9_-]{1,64}$ ]] || accept_die "bad ntfy topic '$topic'"
  f="$ACCEPT_STATE/ntfy/$ident"
  [ -f "$f" ] || accept_die "ntfy_setup was not run for $ident"
  uid="$(sed -n 1p "$f")"
  pw="$(sed -n 2p "$f")"
  [ -n "$uid" ] && [ -n "$pw" ] || accept_die "the ntfy credentials file of $ident is incomplete"
  # curl config rules: inside a quoted string a backslash and a double quote are escaped with a backslash.
  uid="${uid//\\/\\\\}"
  uid="${uid//\"/\\\"}"
  pw="${pw//\\/\\\\}"
  pw="${pw//\"/\\\"}"
  resp="$(accept_mktemp)"
  errf="$(accept_mktemp)"
  accept_phase_begin ntfy-read "identity=$ident topic=$topic"
  code="$(timeout -k 5 30 curl -q -sS --noproxy '*' --proto "=http" --max-time 15 --max-filesize 4194304 -o "$resp" -w '%{http_code}' -K - \
    --url "$HUB_NTFY_URL/$topic/json?poll=1" 2>"$errf" < <(printf 'user = "%s:%s"\n' "$uid" "$pw"))" || rc=$?
  pw=""
  if [ "$rc" -ne 0 ] || [ "$code" != 200 ]; then
    accept_phase_done ntfy-read "$rc" "$start" "http=${code:-none} err=$(accept_err_text "$errf" 300)"
    rm -f -- "$resp" "$errf"
    accept_die "the ntfy read of topic $topic answered ${code:-nothing}"
  fi
  accept_phase_done ntfy-read "$rc" "$start" "http=$code"
  cat -- "$resp"
  rm -f -- "$resp" "$errf"
}
