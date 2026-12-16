#!/usr/bin/env bash
# Offline tests for backup.sh (framework: env, lock, logging, notify, state file, window, deadline; data phases:
# preflight, Postgres, Redis, restic, volume inventory).
# Every case runs backup.sh SOURCED in a fresh real bash (so set -e and the traps behave as in production) with the
# shared PLATFORM_BACKUP_* overrides pointing into a per-case temp dir, stateful stubs for restic, docker and curl on
# PATH (failure injection through $CASE_DIR/fail_<key> files holding the exit code), and a stubbed clock (now_epoch,
# now_hhmm, window_file, poll_sleep) injected through the BASH_SOURCE source guard. The framework cases (sections 0-12)
# use run_case, which replaces PHASES with a dummy phase (the deadline, clamp and TERM/INT cases use test-only dummy
# phases; none ships in backup.sh). Section 13 uses run_real, which keeps the real phase list. The lock is the real flock.
#
# No real credentials: every secret below is a fake marker string.
# SC2016: stub and case bodies are single-quoted on purpose. SC1091: lib.sh is sourced by relative path.
# SC2154: $out and $rc are set by run_cmd in lib.sh. SC2034: some fixture variables are only read by sub-functions.
# SC2119/SC2120: mkhub takes optional skip names, passed from eval'd case setup strings.
# shellcheck disable=SC1091,SC2016,SC2034,SC2119,SC2120,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
SCRIPT="$here/backup.sh"
export SCRIPT

t_init

if command -v flock > /dev/null 2>&1; then _pass; else _fail "flock is available for the lock tests"; fi
HAVE_PY=1
if ! command -v python3 > /dev/null 2>&1; then
  HAVE_PY=0
  if [ "${REQUIRE_DOCKER:-}" = "1" ]; then _fail "python3 is available (REQUIRE_DOCKER=1)"; else echo "SKIP: python3 absent, JSON parser check skipped"; fi
fi

PW_SECRET='Pw+/=Zq9xSecretMarker'
AWS_SECRET='sk+/=testsecretmarker0002'
# The retired backup.env key, spelled in two pieces so a grep proof that the old sender is gone finds nothing here.
RETIRED_KEY="DIS""CORD_WEBHOOK"
HUB_KEY_V="dak_$(printf 'K%.0s' $(seq 1 43))"
HUB_CID_V='cidmarker0001.access'
HUB_CSEC_V='csecretmarker0002sec'
HUB_BASE_V='https://hub-host.example.test'
HUB_HOST_V='hub-host.example.test'

# ---- stubs ----

# curl (the notifs hub): logs argv, reads the URL from the -K config (the hub URL and the credential headers never ride
# argv), appends "<path>" to $CASE_DIR/hub-calls, and copies the config and the --data-binary @file body per call kind:
# /v1/messages -> curl.cfg + payload.json, /v1/heartbeats/... -> hb.cfg + hb.body. Failure injection (exit 22, stderr text from the file, "000" on stdout like curl -w): curl.fail (every
# call), curl.fail.msg (messages only), curl.fail.hb (heartbeats only). A file curl.code holds the HTTP status printed by
# -w (default 202).
cat > "$STUB_BIN/curl" <<'EOF'
#!/usr/bin/env bash
printf 'curl' >> "$CALL_LOG"
for a in "$@"; do printf ' %s' "$a" >> "$CALL_LOG"; done
printf '\n' >> "$CALL_LOG"
prev=""
cfg=""
data=""
for a in "$@"; do
  case "$a" in @*) data="${a#@}" ;; esac
  if [ "$prev" = "-K" ]; then cfg="$a"; fi
  prev="$a"
done
url="$(sed -n 's/^url = "\(.*\)"$/\1/p' "$cfg")"
case "$url" in
  */v1/messages) kind=msg; cp "$cfg" "$CASE_DIR/curl.cfg"; cp "$data" "$CASE_DIR/payload.json" ;;
  */v1/heartbeats/*) kind=hb; cp "$cfg" "$CASE_DIR/hb.cfg"; cp "$data" "$CASE_DIR/hb.body" ;;
  *) kind=other ;;
esac
stat -c %a "$cfg" >> "$CASE_DIR/cfg-modes"
printf '%s\n' "$url" | sed 's#^https\?://[^/]*##' >> "$CASE_DIR/hub-calls"
for f in curl.fail "curl.fail.$kind"; do
  if [ -f "$CASE_DIR/$f" ]; then cat "$CASE_DIR/$f" >&2; printf '000\n'; exit 22; fi
done
if [ -f "$CASE_DIR/curl.code" ]; then cat "$CASE_DIR/curl.code"; else printf '202\n'; fi
exit 0
EOF
chmod +x "$STUB_BIN/curl"

# restic: logs argv, records the password and the scrubbed variables it saw, and works as a stateful stub. A file
# $CASE_DIR/fail_<key> (key: preflight, restic-backup, restic-forget, restic-check, restic-unlock) holds the exit code to
# fail with, after printing an error that contains secrets. `backup` records the staging file list and mode, prints a
# restic --json summary (unless $CASE_DIR/no_summary) and can advance the stubbed clock (adv_after_backup).
cat > "$STUB_BIN/restic" <<'EOF'
#!/usr/bin/env bash
printf 'restic' >> "$CALL_LOG"
for a in "$@"; do printf ' %s' "$a" >> "$CALL_LOG"; done
printf '\n' >> "$CALL_LOG"
printf '%s' "$RESTIC_PASSWORD" > "$CASE_DIR/restic-saw"
printf 'RESTIC_PASSWORD_FILE=[%s] AWS_SESSION_TOKEN=[%s] AWS_PROFILE=[%s] RESTIC_CACERT=[%s]\n' "${RESTIC_PASSWORD_FILE-}" "${AWS_SESSION_TOKEN-}" "${AWS_PROFILE-}" "${RESTIC_CACERT-}" > "$CASE_DIR/restic-env"
printf '%s' "${RESTIC_CACHE_DIR-}" > "$CASE_DIR/restic-cache-dir"
case "$1" in
  cat) key=preflight ;;
  backup) key=restic-backup ;;
  forget) key=restic-forget ;;
  check) key=restic-check ;;
  unlock) key=restic-unlock ;;
  snapshots) if [ -f "$CASE_DIR/backup_ran" ]; then key=restic-snapshots-after; else key=restic-snapshots-before; fi ;;
  *) key=other ;;
esac
if [ -f "$CASE_DIR/fail_$key" ]; then
  echo "Fatal: wrong password $RESTIC_PASSWORD for repo $RESTIC_REPOSITORY using key $AWS_SECRET_ACCESS_KEY id $AWS_ACCESS_KEY_ID" >&2
  if [ -f "$CASE_DIR/long_err" ]; then printf 'E%.0s' $(seq 1 700) >&2; echo >&2; fi
  exit "$(cat "$CASE_DIR/fail_$key")"
fi
case "$1" in
  backup)
    find "$PLATFORM_BACKUP_ROOT/staging" -type f 2> /dev/null | sed "s#^$PLATFORM_BACKUP_ROOT/staging/##" | sort > "$CASE_DIR/staging-at-backup"
    stat -c %a "$PLATFORM_BACKUP_ROOT" "$PLATFORM_BACKUP_ROOT/staging" > "$CASE_DIR/staging-mode" 2> /dev/null
    cp "$PLATFORM_BACKUP_ROOT/staging/volumes.tsv" "$CASE_DIR/staging-volumes-manifest" 2> /dev/null
    : > "$CASE_DIR/backup_ran"
    if [ -f "$CASE_DIR/adv_after_backup" ]; then cp "$CASE_DIR/adv_after_backup" "$CLK"; fi
    if [ ! -f "$CASE_DIR/no_summary" ]; then
      echo '{"message_type":"status","percent_done":0.5}'
      echo '{"message_type":"summary","files_new":3,"snapshot_id":"abcdef0123456789"}'
      echo '{"message_type":"status","percent_done":1}'
    fi
    if [ -f "$CASE_DIR/backup_rc3" ]; then exit 3; fi
    ;;
  snapshots)
    # two older snapshots before the backup; the new one (abcdef0123456789) joins them afterwards. A case may replace either
    # listing with the file snaps_before / snaps_after.
    if [ -f "$CASE_DIR/backup_ran" ]; then f="$CASE_DIR/snaps_after"; else f="$CASE_DIR/snaps_before"; fi
    if [ -f "$f" ]; then cat "$f"
    elif [ -f "$CASE_DIR/backup_ran" ]; then
      echo '[{"id":"1111111111111111","short_id":"11111111"},{"id":"2222222222222222","short_id":"22222222"},{"id":"abcdef0123456789","short_id":"abcdef01"}]'
    else
      echo '[{"id":"1111111111111111","short_id":"11111111"},{"id":"2222222222222222","short_id":"22222222"}]'
    fi
    ;;
  forget)
    if [ -f "$CASE_DIR/forget_slow" ]; then sleep 5; fi
    if [ -f "$CASE_DIR/forget_jump" ]; then printf '1200' > "$CLK"; exit 124; fi
    ;;
esac
exit 0
EOF
chmod +x "$STUB_BIN/restic"

# docker: logs argv, stateful. exec psql prints $CASE_DIR/dblist; pg_dumpall, pg_dump (DUMP-<db>), pg_restore --list
# (reads the dump from stdin), the Redis admin snippet (LASTSAVE reads lastsave, BGSAVE copies bgsave_sets over it when
# present, INFO reads the info_seq line per call, the last one repeating), cp and volume ls (volumes). Failure keys:
# pg-list, pg-globals, pg-db_<db>, pg-verify_<db>, redis-lastsave, redis-cp, volumes.
cat > "$STUB_BIN/docker" <<'EOF'
#!/usr/bin/env bash
printf 'docker' >> "$CALL_LOG"
for a in "$@"; do printf ' %s' "$a" >> "$CALL_LOG"; done
printf '\n' >> "$CALL_LOG"
inject() {
  if [ -f "$CASE_DIR/fail_$1" ]; then
    echo "docker: injected failure $1" >&2
    exit "$(cat "$CASE_DIR/fail_$1")"
  fi
}
all=" $* "
case "$1" in
  cp)
    inject redis-cp
    dest="${*: -1}"
    printf 'COPY' > "$dest"
    if [ -f "$CASE_DIR/adv_after_cp" ] && [ "${dest##*/}" = users.acl ]; then cp "$CASE_DIR/adv_after_cp" "$CLK"; fi
    exit 0
    ;;
  volume)
    case "$2" in
      inspect)
        # <name>'s mountpoint; $CASE_DIR/gone_<name> makes it a "No such volume" (rc 1), fail_inspect_<name> any other failure.
        vn="${*: -1}"
        inject "inspect_$vn"
        if [ -f "$CASE_DIR/gone_$vn" ]; then echo "Error response from daemon: get $vn: no such volume" >&2; exit 1; fi
        echo "/var/lib/docker/volumes/$vn/_data"
        exit 0
        ;;
      ls)
        # with --filter: the app volumes ("<name> <platform.app label>" lines of $CASE_DIR/app_volumes, none by default)
        if [[ "$all" == *" --filter "* ]]; then
          inject app_volumes
          cat "$CASE_DIR/app_volumes" 2> /dev/null
          exit 0
        fi
        inject volumes
        cat "$CASE_DIR/volumes"
        exit 0
        ;;
    esac
    exit 0
    ;;
  exec) ;;
  *) exit 0 ;;
esac
case "$all" in
  *" psql "*)
    inject pg-list
    # the fake honours the query's test-database filter, so the case below proves the SQL carries it
    if [[ "$all" == *"NOT LIKE '%\\_test'"* ]]; then grep -v '_test$' "$CASE_DIR/dblist" || true; else cat "$CASE_DIR/dblist"; fi
    exit 0
    ;;
  *" pg_dumpall "*) inject pg-globals; echo '-- globals'; exit 0 ;;
  *" pg_dump "*)
    db=""
    prev=""
    for a in "$@"; do if [ "$prev" = -d ]; then db="$a"; fi; prev="$a"; done
    inject "pg-db_$db"
    echo "DUMP-$db"
    exit 0
    ;;
  *" pg_restore "*)
    body="$(cat)"
    inject "pg-verify_${body#DUMP-}"
    exit 0
    ;;
  *" LASTSAVE"*) inject redis-lastsave; cat "$CASE_DIR/lastsave"; exit 0 ;;
  *" BGSAVE"*)
    bn="$(cat "$CASE_DIR/bgsave_n" 2> /dev/null || echo 0)"
    echo "$((bn + 1))" > "$CASE_DIR/bgsave_n"
    if [ -f "$CASE_DIR/bgsave_sets_on_2nd" ]; then
      if [ "$bn" -ge 1 ]; then cp "$CASE_DIR/bgsave_sets_on_2nd" "$CASE_DIR/lastsave"; fi
    elif [ -f "$CASE_DIR/bgsave_sets" ]; then cp "$CASE_DIR/bgsave_sets" "$CASE_DIR/lastsave"; fi
    if [ -f "$CASE_DIR/bgsave_reply" ]; then cat "$CASE_DIR/bgsave_reply"; exit "$(cat "$CASE_DIR/bgsave_rc" 2> /dev/null || echo 0)"; fi
    echo "Background saving started"
    exit 0
    ;;
  *" INFO "*)
    n="$(cat "$CASE_DIR/info_n" 2> /dev/null || echo 0)"
    n=$((n + 1))
    echo "$n" > "$CASE_DIR/info_n"
    line="$(sed -n "${n}p" "$CASE_DIR/info_seq")"
    if [ -z "$line" ]; then line="$(tail -n 1 "$CASE_DIR/info_seq")"; fi
    printf '# Persistence\r\nrdb_bgsave_in_progress:%s\r\nrdb_last_bgsave_status:%s\r\n' "${line%% *}" "${line##* }"
    exit 0
    ;;
esac
exit 0
EOF
chmod +x "$STUB_BIN/docker"

# ---- per-case fixtures ----

ncase=0
mkenv() { # [skip-key...]: a complete valid backup.env minus the named keys
  local f="$C/backup.env" kv key skip
  : > "$f"
  for kv in \
    "RESTIC_REPOSITORY=s3:https://acct.example.test/bucket" \
    "RESTIC_PASSWORD=$PW_SECRET" \
    "AWS_ACCESS_KEY_ID=TESTKEYIDMARKER0001" \
    "AWS_SECRET_ACCESS_KEY=$AWS_SECRET" \
    "AWS_DEFAULT_REGION=auto"; do
    key="${kv%%=*}"
    for skip in "$@"; do if [ "$key" = "$skip" ]; then continue 2; fi; done
    printf '%s\n' "$kv" >> "$f"
  done
  chmod 600 "$f"
}

mkhub() { # [skip-file...]: the four hub key files in $C/notifs (0640, like platform-notifs-key.sh writes them) minus the named ones
  local d="$C/notifs" n skip
  rm -rf "$d"
  mkdir -p "$d"
  for n in notifs-key notifs-access-client-id notifs-access-client-secret notifs-base-url; do
    for skip in "$@"; do if [ "$n" = "$skip" ]; then continue 2; fi; done
    case "$n" in
      notifs-key) printf '%s' "$HUB_KEY_V" > "$d/$n" ;;
      notifs-access-client-id) printf '%s' "$HUB_CID_V" > "$d/$n" ;;
      notifs-access-client-secret) printf '%s' "$HUB_CSEC_V" > "$d/$n" ;;
      *) printf '%s' "$HUB_BASE_V" > "$d/$n" ;;
    esac
    chmod 640 "$d/$n"
  done
}

new_case() {
  ncase=$((ncase + 1))
  C="$T_TMP/case$ncase"
  mkdir -p "$C"
  t_reset_calls
  export C CASE_DIR="$C" CLK="$C/clock" HHMM="$C/hhmm" WINF="$C/window.env"
  export PLATFORM_BACKUP_TESTING=1
  export PLATFORM_BACKUP_ENV_FILE="$C/backup.env"
  OWNER_NOW="$(id -u):$(id -g)"
  export PLATFORM_BACKUP_ENV_OWNER="$OWNER_NOW"
  export PLATFORM_BACKUP_ROOT="$C/root"
  export PLATFORM_BACKUP_STATE_DIR="$C/status"
  export PLATFORM_BACKUP_LOG_DIR="$C/logs"
  export PLATFORM_BACKUP_LOCK="$C/lock"
  export PLATFORM_BACKUP_SECRETS_ROOT="$C/secrets"
  export PLATFORM_BACKUP_JOB_SECRETS_ROOT="$C/job-secrets"
  export PLATFORM_BACKUP_JOBS_REDIS_FILE="$C/jobs-redis.pw"
  export PLATFORM_BACKUP_PG_ADMIN_FILE="$C/pg.pw"
  export PLATFORM_BACKUP_REDIS_ADMIN_FILE="$C/redis.pw"
  export PLATFORM_BACKUP_NOTIFS_DIR="$C/notifs"
  unset PLATFORM_BACKUP_DEADLINE_SECS PLATFORM_BACKUP_PG_CONTAINER PLATFORM_BACKUP_REDIS_CONTAINER
  # the sentinel that lets prepare_staging wipe this (non-production) backup root
  mkdir -p "$C/root"
  : > "$C/root/.platform-backup-root"
  export ADV_TO=1000 HHMM_TO=04:00
  printf '1000' > "$CLK"
  printf '04:00' > "$HHMM"
  printf 'BACKUP_WINDOW_START=03:30\nBACKUP_WINDOW_END=05:00\nBACKUP_WINDOW_TZ=America/Los_Angeles\n' > "$WINF"
  mkenv
  mkhub
  # Fixtures for the real data phases (section 13): two databases, the two data volumes, a Redis that saves at once.
  printf 'app_one\napp_two\n' > "$C/dblist"
  printf 'platform-data-postgres\nplatform-data-redis\n' > "$C/volumes"
  printf '100' > "$C/lastsave"
  printf '200' > "$C/bgsave_sets"
  printf '0 ok\n' > "$C/info_seq"
  mkdir -p "$C/secrets/app_one"
  printf 'x' > "$C/secrets/app_one/db-password"
  mkdir -p "$C/job-secrets/app_one"
  printf 'x' > "$C/job-secrets/app_one/jobs-secret"
  printf 'x' > "$C/jobs-redis.pw"
  printf 'x' > "$C/pg.pw"
  printf 'x' > "$C/redis.pw"
}

PRELUDE="$(
  cat <<'EOF'
now_epoch() { cat "$CLK"; }
now_hhmm() { cat "$HHMM"; }
window_file() { printf '%s' "$WINF"; }
ph_ok() { timed ph_ok 10 true; }
ph_adv() { printf '%s' "$ADV_TO" > "$CLK"; }
ph_never() { : > "$C/never-ran"; }
ph_slow() { timed ph_slow 60 sleep 30; }
ph_selfkill() { kill -TERM "$BASHPID"; sleep 2; }
ph_restic() { timed ph_restic 10 restic backup; }
ph_clamp() { timed ph_clamp 600 sleep 5; }
ph_noclamp() { timed ph_noclamp 60 true; }
ph_fastclamp() { timed ph_fastclamp 600 true; }
ph_hhmm() { printf '%s' "$HHMM_TO" > "$HHMM"; }
ph_dump() { printf '%s' "$RESTIC_PASSWORD" > "$C/pw"; }
poll_sleep() { printf '%s' "$(($(cat "$CLK") + 10))" > "$CLK"; echo x >> "$C/polls"; }
EOF
)"
export PRELUDE

# run_case <body>: backup.sh sourced into a fresh bash with the dummy default PHASES=(ph_ok), then the body (usually
# "PHASES=(...); main nightly").
run_case() {
  rc=0
  out="$(env CASE_BODY="$1" bash -c '. "$SCRIPT"; eval "$PRELUDE"; PHASES=(ph_ok); eval "$CASE_BODY"' 2>&1)" || rc=$?
}

# run_real <body>: the same with the real phase list.
run_real() {
  rc=0
  out="$(env CASE_BODY="$1" bash -c '. "$SCRIPT"; eval "$PRELUDE"; eval "$CASE_BODY"' 2>&1 < /dev/null)" || rc=$?
}

# run_bg <body>: the same in the background (job control on, so INT is not ignored); sets BGPID, output in $C/bg.out.
run_bg() {
  set -m
  env CASE_BODY="$1" bash -c '. "$SCRIPT"; eval "$PRELUDE"; eval "$CASE_BODY"' > "$C/bg.out" 2>&1 &
  BGPID=$!
  set +m
}

wait_for_text() { # <file> <fixed-string>
  local i
  for i in $(seq 1 100); do
    if grep -qF -- "$2" "$1" 2> /dev/null; then return 0; fi
    sleep 0.1
  done
  return 1
}

state() { awk -F'\t' -v n="$1" '{print $n}' "$C/status/last-run.tsv" 2> /dev/null; }
ncurl() { if [ -f "$C/hub-calls" ]; then grep -c '^/v1/messages$' "$C/hub-calls" || true; else echo 0; fi; } # hub messages only
nbeat() { if [ -f "$C/hub-calls" ]; then grep -c '^/v1/heartbeats/' "$C/hub-calls" || true; else echo 0; fi; } # heartbeat calls only
ncallsall() { grep -c '^curl ' "$CALL_LOG" || true; }
payload() { cat "$C/payload.json" 2> /dev/null || true; }
logtext() { cat "$C"/logs/*.log 2> /dev/null || true; }
expect_absent() { if [ ! -e "$2" ]; then _pass; else _fail "$1" "unexpectedly exists: $2"; fi; }
expect_present() { if [ -e "$2" ]; then _pass; else _fail "$1" "missing: $2"; fi; }
expect_absent_or_empty() { if [ ! -s "$2" ]; then _pass; else _fail "$1" "not empty: $2"; fi; }
expect_text_has() { # <label> <text> <fixed>
  if grep -qF -- "$3" <<< "$2"; then _pass; else _fail "$1" "lacks: $3"; fi
}
expect_text_lacks() { # <label> <text> <fixed>
  if grep -qF -- "$3" <<< "$2"; then _fail "$1" "unexpectedly has: $3"; else _pass; fi
}

# ---------------------------------------------------------------------------------------------------------------
# 0. Source guard, usage, positive baseline
new_case
run_case 'echo sourced-ok'
expect_rc "sourcing runs no main" 0
expect_out_has "sourcing prints only the case output" "sourced-ok"
expect_out_lacks "sourcing starts no run" "run start"
expect_absent "sourcing writes no state" "$C/status/last-run.tsv"

run_case 'main'
expect_rc "no mode is a usage error" 2
run_case 'main bogus'
expect_rc "unknown mode is a usage error" 2

new_case
run_case 'PHASES=(ph_ok); main nightly'
expect_rc "clean nightly run with one phase" 0
expect_eq "state result ok" "$(state 3)" "ok"
expect_eq "state snapshot is - when empty" "$(state 4)" "-"
expect_eq "state failed_phase is - when empty" "$(state 5)" "-"
if [[ "$(state 1)" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] && [[ "$(state 2)" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]; then _pass; else _fail "state times are ISO-8601 Z"; fi
expect_eq "one success notify" "$(ncurl)" "1"
expect_out_has "phase start logged" "phase=ph_ok start timeout=10s"
expect_out_has "phase end logged with rc and duration" "phase=ph_ok end rc=0 dur="
expect_eq "dated log file holds the same run" "$(grep -c 'run start mode=nightly' <<< "$(logtext)")" "1"
expect_eq "log dir mode 0750" "$(stat -c %a "$C/logs")" "750"
expect_eq "log file mode 0640" "$(stat -c %a "$C"/logs/*.log)" "640"
expect_eq "state dir mode 0755" "$(stat -c %a "$C/status")" "755"
expect_eq "state file mode 0644" "$(stat -c %a "$C/status/last-run.tsv")" "644"
expect_absent "state is not under the 0700 backup root" "$C/root/last-run.tsv"
expect_calls_has "curl is the hub path" "curl -sS --max-time 30"
expect_calls_lacks "hub host never on argv" "$HUB_HOST_V"
expect_calls_lacks "hub key never on argv" "$HUB_KEY_V"
expect_calls_lacks "access client secret never on argv" "$HUB_CSEC_V"
expect_calls_lacks "access client id never on argv" "$HUB_CID_V"
expect_calls_lacks "bearer header never on argv" "Authorization"
expect_text_has "hub URL in the config" "$(cat "$C/curl.cfg")" "url = \"$HUB_BASE_V/v1/messages\""
expect_text_has "bearer header in the config" "$(cat "$C/curl.cfg")" "header = \"Authorization: Bearer $HUB_KEY_V\""
expect_text_has "access id header in the config" "$(cat "$C/curl.cfg")" "header = \"CF-Access-Client-Id: $HUB_CID_V\""
expect_text_has "access secret header in the config" "$(cat "$C/curl.cfg")" "header = \"CF-Access-Client-Secret: $HUB_CSEC_V\""
expect_eq "every -K config (message and heartbeat) was 0600" "$(sort -u "$C/cfg-modes" | tr '\n' ' ')" "600 "
expect_text_has "message JSON: app, channel, empty payload" "$(payload)" '"app_id":"apps_platform","channel":"backup"'
expect_text_has "message JSON: stable idempotency key from RUN_START_EPOCH" "$(payload)" '"idempotency_key":"backup:1000:ok"'
expect_text_has "message JSON: empty payload object and title" "$(payload)" '"payload":{},"display":{"title":"platform-backup ok"'
expect_eq "heartbeat: one success ping" "$(nbeat)" "1"
expect_eq "heartbeat: the success URL" "$(grep '^/v1/heartbeats/' "$C/hub-calls")" "/v1/heartbeats/apps_platform/backup"
expect_text_has "heartbeat: own config URL" "$(cat "$C/hb.cfg")" "url = \"$HUB_BASE_V/v1/heartbeats/apps_platform/backup\""
expect_eq "heartbeat: empty body" "$(wc -c < "$C/hb.body" | tr -d ' ')" "0"
expect_text_has "heartbeat: log line with the status" "$(logtext)" "heartbeat: hub POST ok http=202"
expect_text_has "message: log line with the status" "$(logtext)" "notify: hub POST ok http=202"

# ---------------------------------------------------------------------------------------------------------------
# 1. Missing keys
new_case
mkenv RESTIC_PASSWORD
run_case 'PHASES=(ph_never); main nightly'
expect_rc "missing key exits 2" 2
expect_out_has "message names the missing key" "FATAL: missing required env var(s): RESTIC_PASSWORD"
expect_eq "state failed" "$(state 3)" "failed"
expect_eq "state failed_phase=env" "$(state 5)" "env"
expect_eq "env failure: no hub message" "$(ncurl)" "0"
expect_eq "env failure: no heartbeat" "$(nbeat)" "0"
expect_absent_or_empty "no stub is called on an env failure" "$CALL_LOG"
expect_absent "no phase runs after an env failure" "$C/never-ran"

new_case
mkenv RESTIC_REPOSITORY AWS_DEFAULT_REGION
run_case 'main nightly'
expect_rc "two missing keys exit 2" 2
expect_out_has "message lists every missing key" "FATAL: missing required env var(s): RESTIC_REPOSITORY AWS_DEFAULT_REGION"
expect_out_lacks "the required-env message no longer names the retired webhook key" "WEBHOOK"

new_case
mkenv RESTIC_PASSWORD
rc=0
out="$(RESTIC_PASSWORD=fromcaller env CASE_BODY='main nightly' bash -c '. "$SCRIPT"; eval "$PRELUDE"; eval "$CASE_BODY"' 2>&1)" || rc=$?
expect_rc "the caller's environment never supplies a key" 2
expect_out_has "caller-supplied key still reported missing" "RESTIC_PASSWORD"

new_case
run_case 'main nightly'
expect_rc "positive control: complete env accepted" 0
expect_eq "positive control: hub message sent on success" "$(ncurl)" "1"

# ---------------------------------------------------------------------------------------------------------------
# 2. Literal reader
new_case
marker="$C/marker"
{
  printf '# comment line\n\n'
  printf 'RESTIC_REPOSITORY=s3:https://acct.example.test/bucket\n'
  printf 'RESTIC_PASSWORD=a=b/c+d$(touch %s)`touch %s.bt`\n' "$marker" "$marker"
  printf 'AWS_ACCESS_KEY_ID=TESTKEYIDMARKER0001\nAWS_SECRET_ACCESS_KEY=%s\nAWS_DEFAULT_REGION=auto\n' "$AWS_SECRET"
} > "$C/backup.env"
chmod 600 "$C/backup.env"
run_case 'PHASES=(ph_dump); main nightly'
expect_rc "literal reader accepts =, /, +, \$( and backticks in a value" 0
expect_absent "planted \$(...) substitution did not execute" "$marker"
expect_absent "planted backtick substitution did not execute" "$marker.bt"
expect_eq "value passes through byte-exact (split at first =)" "$(cat "$C/pw")" "a=b/c+d\$(touch $marker)\`touch $marker.bt\`"

new_case
ln -s "$C/real.env" "$C/linked.env"
mkenv
mv "$C/backup.env" "$C/real.env"
chmod 600 "$C/real.env"
export PLATFORM_BACKUP_ENV_FILE="$C/linked.env"
run_case 'main nightly'
expect_rc "symlinked env file refused" 2
expect_eq "symlink: failed_phase=env" "$(state 5)" "env"
expect_eq "symlink: no hub message" "$(ncurl)" "0"

new_case
chmod 640 "$C/backup.env"
run_case 'main nightly'
expect_rc "mode 0640 refused" 2
expect_eq "mode: failed_phase=env" "$(state 5)" "env"
chmod 600 "$C/backup.env"
run_case 'main nightly'
expect_rc "positive control: mode 0600 accepted" 0

new_case
if [ "$(id -u):$(id -g)" = "0:0" ]; then
  if [ "${REQUIRE_DOCKER:-}" = "1" ]; then _fail "unset-owner refusal is exercisable (running as 0:0 under REQUIRE_DOCKER=1)"; else echo "SKIP: running as 0:0, the unset-owner refusal cannot be exercised"; fi
else
  unset PLATFORM_BACKUP_ENV_OWNER
  run_case 'main nightly'
  expect_rc "owner unset: a file owned by another user is refused" 2
  expect_out_has "owner refusal names the expected owner" "owner is not 0:0"
fi
for bad in "abc" "1:" "" "1:2:3" "root:root"; do
  new_case
  export PLATFORM_BACKUP_ENV_OWNER="$bad"
  run_case 'main nightly'
  expect_rc "malformed PLATFORM_BACKUP_ENV_OWNER '$bad' exits 2" 2
done
new_case
wrong_owner="$(($(id -u) + 1)):$(id -g)"
export PLATFORM_BACKUP_ENV_OWNER="$wrong_owner"
run_case 'main nightly'
expect_rc "owner set to a wrong uid:gid is refused" 2
expect_out_has "wrong-owner refusal names the owner check" "owner is not $PLATFORM_BACKUP_ENV_OWNER"
expect_eq "wrong owner: failed_phase=env" "$(state 5)" "env"
new_case
run_case 'main nightly'
expect_rc "owner set to the file's real uid:gid is accepted" 0

# ---------------------------------------------------------------------------------------------------------------
# 3. Grammar
bad_lines=('RESTIC_PASSWORD="quoted"' "RESTIC_PASSWORD='quoted'" 'NOT_A_KEY=1' 'RESTIC_PASSWORD=dup' 'novalueline' $'RESTIC_REPOSITORY=has-cr\r' "$RETIRED_KEY=https://retired.example.test/hook")
bad_labels=("leading double quote" "leading single quote" "unknown key" "duplicate key" "line without =" "CR in a value" "retired webhook key")
bad_msgs=("value for RESTIC_PASSWORD starts with a quote" "value for RESTIC_PASSWORD starts with a quote" "has an unknown or removed key" "repeats key RESTIC_PASSWORD" "has no =" "contains a CR" "remove this key")
for i in "${!bad_lines[@]}"; do
  new_case
  mkenv
  if [ "${bad_labels[$i]}" = "leading double quote" ] || [ "${bad_labels[$i]}" = "leading single quote" ]; then mkenv RESTIC_PASSWORD; fi
  if [ "${bad_labels[$i]}" = "CR in a value" ]; then mkenv RESTIC_REPOSITORY; fi
  printf '%s\n' "${bad_lines[$i]}" >> "$C/backup.env"
  run_case 'main nightly'
  expect_rc "grammar: ${bad_labels[$i]} refused" 2
  expect_out_has "grammar: ${bad_labels[$i]} refused for the right reason" "FATAL: env file"
  expect_out_has "grammar: ${bad_labels[$i]} message" "${bad_msgs[$i]}"
  expect_eq "grammar: ${bad_labels[$i]} -> failed_phase=env" "$(state 5)" "env"
  expect_eq "grammar: ${bad_labels[$i]} -> no hub message" "$(ncurl)" "0"
  expect_eq "grammar: ${bad_labels[$i]} -> no heartbeat" "$(nbeat)" "0"
done
new_case
{ printf '\n# a comment\n\n'; cat "$C/backup.env"; printf '\n# trailing comment\n'; } > "$C/with-extras.env"
mv "$C/with-extras.env" "$C/backup.env"
chmod 600 "$C/backup.env"
run_case 'main nightly'
expect_rc "positive control: blank and # lines skipped, same keys accepted" 0

# ---------------------------------------------------------------------------------------------------------------
# 4. Masking
new_case
printf '1' > "$C/fail_restic-backup"
run_case 'PHASES=(ph_restic); main nightly'
expect_rc "failing restic phase exits 1" 1
expect_eq "positive control: the stub saw the real password" "$(cat "$C/restic-saw")" "$PW_SECRET"
expect_calls_has "positive control: restic was called" "restic backup"
expect_out_has "error text is kept, masked" "Fatal: wrong password ***"
expect_out_lacks "no plain password on stdout" "$PW_SECRET"
expect_out_lacks "no plain AWS secret on stdout" "$AWS_SECRET"
expect_text_lacks "no plain password in the log file" "$(logtext)" "$PW_SECRET"
expect_text_lacks "no plain AWS secret in the log file" "$(logtext)" "$AWS_SECRET"
expect_text_has "masked text in the log file" "$(logtext)" "wrong password ***"
expect_text_lacks "no plain password in the curl payload" "$(payload)" "$PW_SECRET"
expect_text_lacks "no plain AWS secret in the curl payload" "$(payload)" "$AWS_SECRET"
expect_out_has "repository value is masked in the error text" "for repo *** using key ***"
expect_out_has "access key id is masked in the error text" "id ***"
for v in "s3:https://acct.example.test/bucket" "TESTKEYIDMARKER0001"; do
  expect_out_lacks "no plain '$v' on stdout" "$v"
  expect_text_lacks "no plain '$v' in the log file" "$(logtext)" "$v"
  expect_text_lacks "no plain '$v' in the curl payload" "$(payload)" "$v"
done
expect_text_has "masked error text reaches the hub message" "$(payload)" "wrong password ***"
expect_text_has "failure message names the phase" "$(payload)" "FAILED at phase ph_restic"
expect_eq "state failed_phase is the restic phase" "$(state 5)" "ph_restic"
expect_eq "exactly one failure notify" "$(ncurl)" "1"
expect_eq "failure after the lock: one heartbeat" "$(nbeat)" "1"
expect_eq "failure after the lock: the /fail URL" "$(grep '^/v1/heartbeats/' "$C/hub-calls")" "/v1/heartbeats/apps_platform/backup/fail"
expect_eq "failure heartbeat: empty body" "$(wc -c < "$C/hb.body" | tr -d ' ')" "0"
expect_text_has "failure message JSON: failed idempotency key" "$(payload)" '"idempotency_key":"backup:1000:failed"'
expect_text_has "failure message JSON: failed title" "$(payload)" '"title":"platform-backup failed"'
for v in "$HUB_KEY_V" "$HUB_CSEC_V" "$HUB_CID_V" "$HUB_BASE_V" "$HUB_HOST_V"; do
  expect_text_lacks "hub value '${v:0:12}...' never in the log" "$(logtext)" "$v"
  expect_out_lacks "hub value '${v:0:12}...' never on stdout" "$v"
done
expect_calls_has "message call has the JSON content type on argv (not a secret)" "Content-Type: application/json"

# drift guard: the validation regexes in backup.sh are textually identical to the helper's
for name in KEY_RE CRED_RE URL_RE; do
  expect_eq "$name is identical in backup.sh and platform-notifs-key.sh" \
    "$(grep -F "readonly $name=" "$here/backup.sh")" "$(grep -F "readonly $name=" "$here/../data/platform-notifs-key.sh")"
  if grep -qF "readonly $name=" "$here/backup.sh"; then _pass; else _fail "$name is declared in backup.sh"; fi
done

# ---------------------------------------------------------------------------------------------------------------
# 5. Hub message body, idempotency key, validation of the key files
new_case
if [ "$HAVE_PY" -eq 1 ]; then
  export TXT=$'quote " backslash \\ newline\nline2 tab\tend @everyone ctrl\001x esc\033y caf\303\251'
  run_case 'load_overrides; RUN_START_EPOCH=1234; notify ok "$TXT"'
  expect_rc "notify runs" 0
  rc=0
  out="$(python3 -I -c '
import json, os, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
assert d["app_id"] == "apps_platform", d
assert d["channel"] == "backup", d
assert d["idempotency_key"] == "backup:1234:ok", d
assert d["payload"] == {}, d
assert d["display"]["title"] == "platform-backup ok", d
want = "".join(" " if (ord(c) < 32 and c != "\n") or ord(c) == 127 else c for c in os.environ["TXT"])
assert d["display"]["body"] == want, repr(d["display"]["body"])
assert sorted(d) == ["app_id", "channel", "display", "idempotency_key", "payload"], sorted(d)
print("json-ok")
' "$C/payload.json" 2>&1)" || rc=$?
  expect_rc "a real JSON parser accepts the message: fields, control characters replaced, text round-trips" 0
  expect_out_has "json parser verdict" "json-ok"
fi

# text with & (patsub_replacement) and a backslash
new_case
export TXT2='x & y \ z &'
run_case 'load_overrides; notify ok "$TXT2"'
expect_rc "notify with & and backslash runs" 0
expect_text_has "& and backslash are escaped in the payload" "$(payload)" '"body":"x & y \\ z &"'

# an empty text still sends a message, with a placeholder body
new_case
run_case 'load_overrides; notify ok ""'
expect_rc "notify with an empty text runs" 0
expect_text_has "an empty cleaned body becomes a placeholder" "$(payload)" '"body":"(no text)"'

# mask and cut: key, secret, host in the text; ESC and an invalid byte; over-long
new_case
export TXT3
TXT3="leak $HUB_KEY_V and $HUB_CSEC_V at $HUB_BASE_V host $HUB_HOST_V $(printf 'esc\033bad\377 ok')$(printf 'x%.0s' $(seq 1 5000))"
run_case 'load_overrides; notify failed "$TXT3"'
expect_rc "notify with secret-shaped over-long text runs" 0
expect_eq "positive control: one message sent" "$(ncurl)" "1"
for v in "$HUB_KEY_V" "$HUB_CSEC_V" "$HUB_BASE_V" "$HUB_HOST_V"; do
  expect_text_lacks "masked: '${v:0:10}...' not in the body" "$(payload)" "$v"
done
expect_text_has "masked values show as ***" "$(payload)" "leak *** and *** at *** host ***"
if [ "$HAVE_PY" -eq 1 ]; then
  rc=0
  out="$(python3 -I -c '
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
b = d["display"]["body"]
assert len(b.encode("utf-8")) <= 4000, len(b.encode("utf-8"))
assert len(b.encode("utf-8")) >= 3990, len(b.encode("utf-8"))
assert "\x1b" not in b, "esc"
assert "esc bad? ok" in b, repr(b[:120])
print("cut-ok")
' "$C/payload.json" 2>&1)" || rc=$?
  expect_rc "the body is within 4000 bytes, ESC replaced by a space, invalid UTF-8 by ?" 0
  expect_out_has "cut verdict" "cut-ok"
fi

# a cut inside a multibyte rune drops the whole rune
new_case
export TXT4
TXT4="$(printf 'a'; printf '\303\251%.0s' $(seq 1 3000))"
run_case 'load_overrides; notify ok "$TXT4"'
if [ "$HAVE_PY" -eq 1 ]; then
  rc=0
  out="$(python3 -I -c '
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
b = d["display"]["body"]
n = len(b.encode("utf-8"))
assert n <= 4000 and n >= 3998, n
assert set(b[1:]) == {"é"}, "rune cut"
print("rune-ok")
' "$C/payload.json" 2>&1)" || rc=$?
  expect_rc "the cut lands on a rune boundary" 0
  expect_out_has "rune verdict" "rune-ok"
fi

# idempotency key: RUN_START_EPOCH based, sanitised per component, within 200 chars
new_case
run_case 'load_overrides; RUN_START_EPOCH="a b/c"; hub_idem_key failed; echo; RUN_START_EPOCH="$(printf "x%.0s" $(seq 1 300))"; hub_idem_key ok | wc -c; RUN_START_EPOCH=77; hub_idem_key ok; echo; hub_idem_key ok'
expect_rc "idempotency key helper runs" 0
expect_out_has "bytes outside the allowed set become _" "backup:a_b_c:failed"
expect_out_has "the key is cut to 200 characters" "200"
expect_eq "a retry reuses the same key" "$(grep -c '^backup:77:ok$' <<< "$out")" "2"
if [[ "$(grep '^backup:77:ok$' <<< "$out" | head -n 1)" =~ ^[A-Za-z0-9._:-]{1,200}$ ]]; then _pass; else _fail "key charset"; fi

# key files that fail validation, or are missing, mean "no hub key": nothing sent, rc unchanged
hubfail_case() { # <label> <setup-body>
  new_case
  eval "$2"
  run_case 'PHASES=(ph_ok); main nightly'
  expect_rc "$1: the run result is unchanged" 0
  expect_eq "$1: state ok" "$(state 3)" "ok"
  expect_eq "$1: no hub message" "$(ncurl)" "0"
  expect_eq "$1: no heartbeat" "$(nbeat)" "0"
  expect_eq "$1: no curl at all" "$(ncallsall)" "0"
  expect_out_has "$1: logs no hub key" "notify: no hub key, nothing sent"
  expect_out_has "$1: heartbeat logs no hub key" "heartbeat: no hub key, nothing sent"
  expect_out_lacks "$1: key never printed" "$HUB_KEY_V"
}
for f in notifs-key notifs-access-client-id notifs-access-client-secret notifs-base-url; do
  hubfail_case "missing $f" 'mkhub '"$f"
done
hubfail_case "missing key directory" 'rm -rf "$C/notifs"'
hubfail_case "empty key file" ': > "$C/notifs/notifs-key"'
hubfail_case "key not dak_ shaped" 'printf "dak_short" > "$C/notifs/notifs-key"'
hubfail_case "key with trailing garbage" 'printf "%sZZ" "$HUB_KEY_V" > "$C/notifs/notifs-key"'
hubfail_case "client id with a space" 'printf "a b" > "$C/notifs/notifs-access-client-id"'
hubfail_case "client secret with a newline inside" 'printf "a\nb" > "$C/notifs/notifs-access-client-secret"'
hubfail_case "base URL not https" 'printf "http://hub.example.test" > "$C/notifs/notifs-base-url"'
hubfail_case "symlinked key file" 'rm "$C/notifs/notifs-key"; printf "%s" "$HUB_KEY_V" > "$C/real-key"; ln -s "$C/real-key" "$C/notifs/notifs-key"'
hubfail_case "symlinked base URL file" 'rm "$C/notifs/notifs-base-url"; printf "%s" "$HUB_BASE_V" > "$C/real-url"; ln -s "$C/real-url" "$C/notifs/notifs-base-url"'
hubfail_case "key file is a directory" 'rm "$C/notifs/notifs-key"; mkdir "$C/notifs/notifs-key"'
hubfail_case "key directory is a symlink" 'mv "$C/notifs" "$C/notifs-real"; ln -s "$C/notifs-real" "$C/notifs"'

# a trailing newline in a key file is tolerated; backslash and double quote in a credential are escaped in the config
new_case
printf '%s\n' "$HUB_KEY_V" > "$C/notifs/notifs-key"
printf '%s' 'cid\x"y' > "$C/notifs/notifs-access-client-id"
printf '%s' 's"q\\z' > "$C/notifs/notifs-access-client-secret"
printf '%s/\n' "$HUB_BASE_V" > "$C/notifs/notifs-base-url"
run_case 'PHASES=(ph_ok); main nightly'
expect_rc "escape case: run ok" 0
expect_eq "escape case: message sent" "$(ncurl)" "1"
expect_text_has "the client id is escaped in the config" "$(cat "$C/curl.cfg")" 'header = "CF-Access-Client-Id: cid\\x\"y"'
expect_text_has "the client secret is escaped in the config" "$(cat "$C/curl.cfg")" 'header = "CF-Access-Client-Secret: s\"q\\\\z"'
expect_text_has "a trailing slash on the base URL is dropped" "$(cat "$C/curl.cfg")" "url = \"$HUB_BASE_V/v1/messages\""
expect_text_has "the key with a trailing newline still sends" "$(cat "$C/curl.cfg")" "Bearer $HUB_KEY_V\""
expect_calls_lacks "escaped credential never on argv" 'cid'
expect_text_lacks "the raw client id is masked in the log" "$(logtext)" 'cid\x"y'

# ---------------------------------------------------------------------------------------------------------------
# 6. Hub failure leaves the exit code alone
for kind in curl.fail curl.fail.msg curl.fail.hb; do
  new_case
  printf 'curl: (22) denied key %s id %s secret %s url %s host %s\n' "$HUB_KEY_V" "$HUB_CID_V" "$HUB_CSEC_V" "$HUB_BASE_V" "$HUB_HOST_V" > "$C/$kind"
  run_case 'PHASES=(ph_ok); main nightly'
  expect_rc "$kind: a hub failure does not change the exit code" 0
  expect_eq "$kind: positive control: the message was attempted" "$(ncurl)" "1"
  expect_eq "$kind: positive control: the heartbeat was attempted" "$(nbeat)" "1"
  expect_eq "$kind: state still ok" "$(state 3)" "ok"
  case "$kind" in
    curl.fail | curl.fail.msg) expect_text_has "$kind: message failure logged with http and rc" "$(logtext)" "notify: hub POST failed http=000 rc=22" ;;
    *) expect_text_has "$kind: message ok" "$(logtext)" "notify: hub POST ok http=202" ;;
  esac
  case "$kind" in
    curl.fail | curl.fail.hb) expect_text_has "$kind: heartbeat failure logged with http and rc" "$(logtext)" "heartbeat: hub POST failed http=000 rc=22" ;;
    *) expect_text_has "$kind: heartbeat ok" "$(logtext)" "heartbeat: hub POST ok http=202" ;;
  esac
  expect_text_has "$kind: curl error text is logged, masked" "$(logtext)" "curl: (22) denied key *** id *** secret *** url *** host ***"
  for v in "$HUB_KEY_V" "$HUB_CID_V" "$HUB_CSEC_V" "$HUB_BASE_V" "$HUB_HOST_V"; do
    expect_text_lacks "$kind: '${v:0:10}...' not in the log file" "$(logtext)" "$v"
    expect_out_lacks "$kind: '${v:0:10}...' not on stdout" "$v"
  done
  expect_eq "$kind: nothing written to the status file but the run result" "$(state 5)" "-"
done
new_case
printf 'curl: (22) HTTP 404\n' > "$C/curl.fail"
printf '1' > "$C/fail_restic-backup"
run_case 'PHASES=(ph_restic); main nightly'
expect_rc "a failed run with a failed hub still exits 1" 1

# a 302 from Access (curl -f would call it success) is a failure by its code and changes nothing
new_case
printf '302\n' > "$C/curl.code"
run_case 'PHASES=(ph_ok); main nightly'
expect_rc "a 302 reply does not change the exit code" 0
expect_eq "302: state ok" "$(state 3)" "ok"
expect_text_has "302: the message is logged as failed with its code" "$(logtext)" "notify: hub POST failed http=302"
expect_text_has "302: the heartbeat is logged as failed with its code" "$(logtext)" "heartbeat: hub POST failed http=302"
expect_text_lacks "302: no rc for a non-transport failure" "$(logtext)" "http=302 rc="
for code in 401 403 404 500; do
  new_case
  printf '%s\n' "$code" > "$C/curl.code"
  run_case 'PHASES=(ph_restic); main nightly'
  expect_text_has "$code: logged as failed" "$(logtext)" "notify: hub POST failed http=$code"
done

# ---------------------------------------------------------------------------------------------------------------
# 7. Lock
new_case
flock "$C/lock" sleep 30 &
holder=$!
for _ in $(seq 1 50); do flock -n "$C/lock" true 2> /dev/null || break; sleep 0.1; done
run_case 'PHASES=(ph_never); main nightly'
expect_rc "held lock exits 1" 1
expect_eq "lock: state failed" "$(state 3)" "failed"
expect_eq "lock: failed_phase=lock" "$(state 5)" "lock"
expect_out_has "lock-held logged" "state lock-held"
expect_eq "lock: exactly one notify" "$(ncurl)" "1"
expect_eq "lock held: the failure message is sent" "$(grep -c 'FAILED at phase lock' <<< "$(payload)")" "1"
expect_eq "lock held: no heartbeat (LOCK_ACQUIRED stays 0)" "$(nbeat)" "0"
expect_absent "no phase runs when the lock is held" "$C/never-ran"
pkill -P "$holder" 2> /dev/null
kill "$holder" 2> /dev/null
wait "$holder" 2> /dev/null
t_reset_calls
: > "$C/hub-calls"
run_case 'PHASES=(ph_never); main nightly'
expect_rc "positive control: lock free again, run proceeds" 0
expect_present "positive control: phase ran once the lock was free" "$C/never-ran"
expect_eq "positive control: a run that holds the lock pings once" "$(nbeat)" "1"

# the lock file cannot be opened: failure message, no heartbeat
new_case
export PLATFORM_BACKUP_LOCK="$C/no-such-dir/lock"
run_case 'PHASES=(ph_never); main nightly'
expect_rc "lock open failure exits 1" 1
expect_eq "lock open failure: failed_phase=lock" "$(state 5)" "lock"
expect_eq "lock open failure: failure message sent" "$(ncurl)" "1"
expect_eq "lock open failure: no heartbeat" "$(nbeat)" "0"

# a signal during the lock phase, and one between the env phase and the lock phase: failure message, no heartbeat
new_case
run_case 'phase_lock() { CUR_PHASE=lock; kill -TERM "$BASHPID"; sleep 2; }; main nightly'
expect_rc "signal during the lock phase exits 1" 1
expect_eq "signal during the lock phase: failed_phase=lock" "$(state 5)" "lock"
expect_eq "signal during the lock phase: failure message sent" "$(ncurl)" "1"
expect_eq "signal during the lock phase: no heartbeat" "$(nbeat)" "0"
new_case
run_case 'phase_lock() { kill -TERM "$BASHPID"; sleep 2; }; main nightly'
expect_rc "signal between the env phase and the lock phase exits 1" 1
expect_eq "signal before the lock phase: failed_phase=env" "$(state 5)" "env"
expect_eq "signal before the lock phase: failure message sent" "$(ncurl)" "1"
expect_eq "signal before the lock phase: no heartbeat" "$(nbeat)" "0"

# ---------------------------------------------------------------------------------------------------------------
# 8. timed: timeout, rc passthrough, clamp
new_case
run_case 'RUN_START_EPOCH="$(now_epoch)"; rc=0; timed t1 1 sleep 5 || rc=$?; echo "rc=$rc"'
expect_out_has "timeout returns 124" "rc=124"
expect_out_has "TIMED OUT logged" "phase=t1 TIMED OUT after 1s"
run_case 'RUN_START_EPOCH="$(now_epoch)"; rc=0; timed t2 10 sh -c "exit 3" || rc=$?; echo "rc=$rc"'
expect_out_has "a command that exits 3 returns 3" "rc=3"
expect_out_lacks "no TIMED OUT for rc 3" "TIMED OUT"

new_case
export ADV_TO=1099 PLATFORM_BACKUP_DEADLINE_SECS=100
run_case 'PHASES=(ph_adv ph_clamp); main nightly'
expect_rc "clamped phase fails the run with exit 1" 1
expect_out_has "timeout clamped to the 1s remaining, not the phase's 600s" "phase=ph_clamp start timeout=1s"
expect_out_has "clamped expiry logged as TIMED OUT" "phase=ph_clamp TIMED OUT after 1s"
expect_out_has "clamped expiry returns 124" "phase=ph_clamp end rc=124"
expect_eq "clamp: failed_phase" "$(state 5)" "ph_clamp"
new_case
export PLATFORM_BACKUP_DEADLINE_SECS=100
run_case 'PHASES=(ph_noclamp); main nightly'
expect_rc "positive control: a command inside the remaining time" 0
expect_out_has "positive control: not clamped (60s phase timeout < 100s remaining)" "phase=ph_noclamp start timeout=60s"
new_case
export ADV_TO=1099 PLATFORM_BACKUP_DEADLINE_SECS=100
run_case 'PHASES=(ph_adv ph_fastclamp); main nightly'
expect_rc "a fast command with the clamp engaged succeeds" 0
expect_out_has "fast command: clamp engaged (1s remaining, 600s phase timeout)" "phase=ph_fastclamp start timeout=1s"
expect_out_has "fast command ends rc=0" "phase=ph_fastclamp end rc=0"
expect_out_lacks "fast command: no TIMED OUT" "TIMED OUT"
new_case
run_case 'RUN_START_EPOCH=1000; DEADLINE_SECS=100; printf 1100 > "$CLK"; rc=0; timed late 10 touch "$C/ran" || rc=$?; echo "rc=$rc"'
expect_out_has "timed with no time left returns 124" "rc=124"
expect_absent "timed with no time left does not start the command" "$C/ran"
expect_out_has "timed with no time left says why" "total deadline of 100s already reached"

# ---------------------------------------------------------------------------------------------------------------
# 9. Total deadline and exempt calls
new_case
export ADV_TO=1100 PLATFORM_BACKUP_DEADLINE_SECS=100
run_case 'PHASES=(ph_adv ph_never); main nightly'
expect_rc "deadline reached: run exits 1" 1
expect_absent "the next phase is not started past the deadline" "$C/never-ran"
expect_eq "deadline: failed_phase is the phase it would have started" "$(state 5)" "ph_never"
expect_out_has "deadline exceeded message" "deadline exceeded"
expect_eq "deadline: exactly one failure notify" "$(ncurl)" "1"
expect_out_has "exempt: notify keeps its own 30s bound with the deadline exhausted" "phase=notify start timeout=30s"
expect_eq "exempt: state still written" "$(state 3)" "failed"
expect_text_has "deadline text in the hub message" "$(payload)" "deadline exceeded"

new_case
export ADV_TO=1050 PLATFORM_BACKUP_DEADLINE_SECS=100
run_case 'PHASES=(ph_adv ph_never); main nightly'
expect_rc "positive control: phase ending before the deadline lets the next start" 0
expect_present "positive control: the next phase ran" "$C/never-ran"

for bad in 0 abc -5 "" 1.5; do
  new_case
  export PLATFORM_BACKUP_DEADLINE_SECS="$bad"
  run_case 'main nightly'
  expect_rc "PLATFORM_BACKUP_DEADLINE_SECS '$bad' exits 2" 2
done
new_case
export PLATFORM_BACKUP_DEADLINE_SECS=4200
run_case 'main nightly'
expect_rc "positive control: valid deadline value" 0

# other override validation
new_case
export PLATFORM_BACKUP_ENV_FILE="relative/backup.env"
run_case 'main nightly'
expect_rc "relative path override exits 2" 2
new_case
export PLATFORM_BACKUP_PG_CONTAINER="bad name"
run_case 'main nightly'
expect_rc "invalid container name exits 2" 2
new_case
export PLATFORM_BACKUP_LOCK=""
run_case 'main nightly'
expect_rc "empty path override exits 2" 2

# test overrides are honoured only with PLATFORM_BACKUP_TESTING=1 (fail closed)
new_case
unset PLATFORM_BACKUP_TESTING
export PLATFORM_BACKUP_ENV_FILE="relative/backup.env"
run_case 'load_overrides; echo "ENV_FILE=$ENV_FILE ROOT=$BACKUP_ROOT LOCK=$LOCK_FILE"'
expect_out_has "without the marker the overrides are ignored (production env file)" "ENV_FILE=/etc/platform/backup.env"
expect_out_has "...and the production backup root applies" "ROOT=/var/lib/platform/backup"
expect_out_has "...and the production lock applies" "LOCK=/run/platform-backup.lock"
expect_out_has "the ignored overrides are named in a warning" "ignoring test overrides without PLATFORM_BACKUP_TESTING=1"
new_case
export PLATFORM_BACKUP_TESTING=0
run_case 'load_overrides; echo "ROOT=$BACKUP_ROOT"'
expect_out_has "a marker other than 1 does not enable the overrides" "ROOT=/var/lib/platform/backup"
new_case
run_case 'load_overrides; echo "ROOT=$BACKUP_ROOT"'
expect_out_has "positive control: with the marker the overrides apply" "ROOT=$C/root"

# forget --prune guard: it runs only when the new snapshot is listed and the count grew
new_case
run_real 'main nightly'
expect_rc "forget guard: positive control, the run succeeds" 0
expect_calls_has "forget guard: the snapshots are listed before the backup" "restic snapshots --json --host platform --tag platform"
expect_calls_has "forget guard: forget runs when the new snapshot is listed" "restic forget --prune"
expect_out_has "forget guard: the pass is logged" "forget guard: new snapshot abcdef0123456789 is listed (listed=3 before=2)"
new_case
printf '[{"id":"1111111111111111","short_id":"11111111"},{"id":"2222222222222222","short_id":"22222222"}]\n' > "$C/snaps_after"
run_real 'main nightly'
expect_rc "forget guard: the new snapshot is missing from the listing, the run fails" 1
expect_calls_lacks "forget guard: forget --prune is skipped when the new snapshot is missing" "restic forget"
expect_out_has "forget guard: the reason is logged" "forget skipped: the snapshot just created (abcdef0123456789) is not in the repository listing"
expect_eq "forget guard: failed_phase is restic-forget" "$(state 5)" "restic-forget"
new_case
printf '[{"id":"2222222222222222","short_id":"22222222"},{"id":"abcdef0123456789","short_id":"abcdef01"}]\n' > "$C/snaps_after"
run_real 'main nightly'
expect_rc "forget guard: fewer snapshots than expected, the run fails" 1
expect_calls_lacks "forget guard: forget --prune is skipped when the count shrank" "restic forget"
expect_out_has "forget guard: the count reason is logged" "forget skipped: 2 snapshots listed, expected at least 3 (before the backup: 2)"
new_case
printf '1' > "$C/fail_restic-snapshots-after"
run_real 'main nightly'
expect_rc "forget guard: an unlistable repository fails the run" 1
expect_calls_lacks "forget guard: forget --prune is skipped when the listing fails" "restic forget"
new_case
printf '1' > "$C/fail_restic-snapshots-before"
run_real 'main nightly'
expect_rc "forget guard: an unknown prior count still lets a verified new snapshot through" 0
expect_out_has "forget guard: the unknown prior count is logged" "cannot count the snapshots before the backup"
expect_calls_has "forget guard: forget runs with an unknown prior count" "restic forget --prune"

# prepare_staging refuses to rm -rf a non-production root without the sentinel
new_case
rm -f "$C/root/.platform-backup-root"
mkdir -p "$C/root/staging"
: > "$C/root/staging/keep-me"
run_case 'load_overrides; r=0; prepare_staging || r=$?; echo "PREP_RC=$r"'
expect_out_has "no sentinel: prepare_staging fails" "PREP_RC=1"
expect_out_has "...naming the sentinel" ".platform-backup-root"
if [ -f "$C/root/staging/keep-me" ]; then _pass; else _fail "no sentinel: staging was not wiped"; fi
new_case
mkdir -p "$C/root/staging"
: > "$C/root/staging/gone"
run_case 'load_overrides; r=0; prepare_staging || r=$?; echo "PREP_RC=$r"'
expect_out_has "positive control: with the sentinel prepare_staging succeeds" "PREP_RC=0"
if [ -f "$C/root/staging/gone" ]; then _fail "with the sentinel the old staging is wiped"; else _pass; fi

# ---------------------------------------------------------------------------------------------------------------
# 10. Signals
new_case
run_bg 'PHASES=(ph_slow); main nightly'
if wait_for_text "$C/bg.out" "phase=ph_slow start"; then _pass; else _fail "TERM case: slow phase started"; fi
kill -TERM "$BGPID"
rc=0
wait "$BGPID" || rc=$?
out="$(cat "$C/bg.out")"
expect_rc "TERM exits 1" 1
expect_eq "TERM: state failed" "$(state 3)" "failed"
expect_eq "TERM: failed_phase is the phase reached" "$(state 5)" "ph_slow"
expect_eq "TERM: exactly one notify" "$(ncurl)" "1"
expect_out_has "TERM logged" "signal TERM received during phase=ph_slow"
if flock -n "$C/lock" true; then _pass; else _fail "TERM: no lock left held"; fi

new_case
run_bg 'PHASES=(ph_slow); main nightly'
if wait_for_text "$C/bg.out" "phase=ph_slow start"; then _pass; else _fail "INT case: slow phase started"; fi
kill -INT "$BGPID"
rc=0
wait "$BGPID" || rc=$?
out="$(cat "$C/bg.out")"
expect_rc "INT exits 1" 1
expect_eq "INT: failed_phase is the phase reached" "$(state 5)" "ph_slow"
expect_eq "INT: exactly one notify" "$(ncurl)" "1"
if flock -n "$C/lock" true; then _pass; else _fail "INT: no lock left held"; fi

new_case
run_case 'PHASES=(ph_ok ph_selfkill ph_never); main nightly'
expect_rc "a run killed between phases exits 1" 1
expect_eq "killed run: state failed" "$(state 3)" "failed"
expect_eq "killed run: phase reached recorded" "$(state 5)" "ph_selfkill"
expect_absent "killed run: later phases did not run" "$C/never-ran"
expect_eq "killed run: one notify" "$(ncurl)" "1"

# ---------------------------------------------------------------------------------------------------------------
# 11. window.env and window warnings
wf="$here/window.env"
expect_eq "window.env has exactly three lines" "$(wc -l < "$wf" | tr -d ' ')" "3"
expect_eq "window.env keys" "$(cut -d= -f1 "$wf" | tr '\n' ' ')" "BACKUP_WINDOW_START BACKUP_WINDOW_END BACKUP_WINDOW_TZ "
w_start="$(sed -n 's/^BACKUP_WINDOW_START=//p' "$wf")"
w_end="$(sed -n 's/^BACKUP_WINDOW_END=//p' "$wf")"
if [[ "$w_start" < "$w_end" ]]; then _pass; else _fail "window.env START < END"; fi
expect_eq "window.env TZ" "$(sed -n 's/^BACKUP_WINDOW_TZ=//p' "$wf")" "America/Los_Angeles"
# the platform moved to Pacific time: no file under platform/ may still name the old zone
# (the name is built from pieces so this guard does not match itself)
old_zone="America/""Chi""cago"
if grep -rIqF -- "$old_zone" "$here/.."; then _fail "no file under platform/ names $old_zone"; else _pass; fi
new_case
out="$(bash -c '. "$SCRIPT"; window_file' 2>&1)"
expect_eq "window_file defaults to window.env beside backup.sh" "$out" "$here/window.env"

new_case
export HHMM_TO=02:00
printf '02:00' > "$HHMM"
run_case 'PHASES=(ph_ok); main nightly'
expect_rc "nightly outside window is still ok" 0
expect_eq "outside window: state ok" "$(state 3)" "ok"
expect_text_has "outside window: warning in notify" "$(payload)" "started outside backup window"
new_case
run_case 'PHASES=(ph_ok); main nightly'
expect_text_lacks "inside window: no start warning" "$(payload)" "started outside backup window"
expect_text_lacks "inside window: no overran warning" "$(payload)" "overran backup window"
new_case
printf '02:00' > "$HHMM"
run_case 'PHASES=(ph_ok); main manual'
expect_rc "manual outside window ok" 0
expect_text_lacks "manual: no start warning" "$(payload)" "started outside backup window"
expect_eq "manual: positive control, notify was sent" "$(ncurl)" "1"
expect_eq "manual: a run that held the lock pings too" "$(nbeat)" "1"

new_case
export HHMM_TO=05:10
run_case 'PHASES=(ph_hhmm); main nightly'
expect_rc "overran nightly still ok" 0
expect_eq "overran: state ok" "$(state 3)" "ok"
expect_text_has "overran: warning in notify" "$(payload)" "overran backup window"
expect_text_lacks "overran: started inside, no start warning" "$(payload)" "started outside backup window"
for hh in 03:30 04:59; do
  new_case
  printf '%s' "$hh" > "$HHMM"
  run_case 'PHASES=(ph_ok); main nightly'
  expect_text_lacks "start at $hh (inside [03:30,05:00)): no start warning" "$(payload)" "started outside backup window"
  expect_eq "start at $hh: notify was sent" "$(ncurl)" "1"
done
for hh in 03:29 05:00; do
  new_case
  printf '%s' "$hh" > "$HHMM"
  run_case 'PHASES=(ph_ok); main nightly'
  expect_text_has "start at $hh (outside [03:30,05:00)): start warning" "$(payload)" "started outside backup window"
done
new_case
export HHMM_TO=05:00
run_case 'PHASES=(ph_hhmm); main nightly'
expect_text_has "ending exactly at END counts as overran" "$(payload)" "overran backup window"
new_case
export HHMM_TO=04:59
run_case 'PHASES=(ph_hhmm); main nightly'
expect_text_lacks "ending one minute before END: no overran warning" "$(payload)" "overran backup window"
new_case
export HHMM_TO=04:30
run_case 'PHASES=(ph_hhmm); main nightly'
expect_text_lacks "ending before END: no overran warning" "$(payload)" "overran backup window"
new_case
export HHMM_TO=05:10
run_case 'PHASES=(ph_hhmm); main manual'
expect_text_lacks "manual ending after END: no overran warning" "$(payload)" "overran backup window"
expect_eq "manual overran control: notify was sent" "$(ncurl)" "1"

# ---------------------------------------------------------------------------------------------------------------
# 12. Log pruning: newest 30 always kept, older ones only when also over 30 days old
new_case
mkdir -p "$C/logs"
for i in $(seq 1 40); do
  d="$(date -u -d "2020-01-01 +$i days" +%Y-%m-%d)"
  : > "$C/logs/$d.log"
  touch -d "$d" "$C/logs/$d.log"
done
run_case 'PHASES=(ph_ok); main nightly'
expect_rc "run with old logs present" 0
expect_eq "old logs pruned down to the newest 30 (including today's)" "$(find "$C/logs" -name '*.log' | wc -l | tr -d ' ')" "30"
new_case
mkdir -p "$C/logs"
for i in $(seq 1 40); do
  d="$(date -u -d "2020-01-01 +$i days" +%Y-%m-%d)"
  : > "$C/logs/$d.log"
done
run_case 'PHASES=(ph_ok); main nightly'
expect_eq "recent logs beyond 30 are kept (age rule)" "$(find "$C/logs" -name '*.log' | wc -l | tr -d ' ')" "41"

# ---------------------------------------------------------------------------------------------------------------
# 13. Data phases (real PHASES list, stateful docker and restic stubs)
lineno() { grep -nF -m1 -- "$1" "$CALL_LOG" | cut -d: -f1; }
expect_lt() { if [ -n "$2" ] && [ -n "$3" ] && [ "$2" -lt "$3" ]; then _pass; else _fail "$1" "want line '$2' < '$3'"; fi; }
staged() { cat "$C/staging-at-backup" 2> /dev/null || true; }

# 13a. Happy path
new_case
run_real 'main nightly'
expect_rc "real run: all phases ok" 0
expect_eq "real run: state ok" "$(state 3)" "ok"
expect_eq "real run: snapshot id from the --json summary" "$(state 4)" "abcdef0123456789"
expect_eq "real run: one success notify" "$(ncurl)" "1"
expect_text_has "success notify has the snapshot id" "$(payload)" "snapshot abcdef0123456789"
expect_text_has "success notify has the database count" "$(payload)" "databases 2"
expect_text_has "success notify has the duration" "$(payload)" "run ok in "
expect_text_lacks "known volumes only: no not-backed-up warning" "$(payload)" "not backed up"
expect_out_has "state databases logged" "state databases=2"
l_psql="$(lineno 'psql')"
l_all="$(lineno 'pg_dumpall')"
l_d1="$(lineno 'pg_dump -U postgres -Fc -d app_one')"
l_d2="$(lineno 'pg_dump -U postgres -Fc -d app_two')"
l_rb="$(lineno 'restic backup')"
expect_lt "order: database list before pg_dumpall" "$l_psql" "$l_all"
expect_lt "order: pg_dumpall before the first pg_dump" "$l_all" "$l_d1"
expect_lt "order: every pg_dump before restic backup" "$l_d2" "$l_rb"
expect_lt "order: pg_dumpall before restic backup" "$l_all" "$l_rb"
rl="$(grep -F 'restic backup' "$CALL_LOG")"
for want in "$C/secrets" "$C/job-secrets" "$C/jobs-redis.pw" "$C/pg.pw" "$C/redis.pw" "$C/root/staging" "--exclude $C/secrets/**/.*.lock" "--exclude $C/secrets/**/.tmp.*" "--exclude $C/job-secrets/**/.*.lock" "--exclude $C/job-secrets/**/.tmp.*" "--exclude $C/root/staging/**/.*.lock" "--exclude $C/secrets/*-test" "--exclude $C/job-secrets/*-test" "--host platform" "--tag platform --tag nightly" "--json"; do
  expect_text_has "restic backup argv has: $want" "$rl" "$want"
done
expect_text_lacks "lock/temp excludes are anchored to the platform roots (a bare basename pattern would drop app volume files)" "$rl" "--exclude .*.lock"
expect_text_lacks "no bare .tmp.* exclude either" "$rl" "--exclude .tmp.*"
expect_calls_has "positive control: manual tag path not used on nightly" "--tag nightly"
expect_calls_has "forget runs with the retention flags" "restic forget --prune --host platform --tag platform --group-by host --keep-daily 7 --keep-weekly 4 --keep-monthly 6"
expect_calls_has "check runs" "restic check"
expect_calls_has "preflight is restic cat config" "restic cat config"
expect_calls_lacks "no restic init in a good run" "restic init"
expect_calls_has "redis rdb copied" "docker cp platform-data-redis:/data/dump.rdb $C/root/staging/redis/dump.rdb"
expect_calls_has "redis acl copied" "docker cp platform-data-redis:/data/users.acl $C/root/staging/redis/users.acl"
for f in postgres/globals.sql postgres/app_one.dump postgres/app_two.dump redis/dump.rdb redis/users.acl; do
  expect_text_has "staging held $f when restic backup ran" "$(staged)" "$f"
done
expect_eq "staging root 0700 and staging 0700 at backup time" "$(tr '\n' ' ' < "$C/staging-mode")" "700 700 "
expect_absent "staging wiped after a fully successful run" "$C/root/staging"
expect_calls_lacks "no password in any argv" "$PW_SECRET"
expect_calls_lacks "no AWS secret in any argv" "$AWS_SECRET"
expect_calls_lacks "no hub key in any argv" "$HUB_KEY_V"
expect_calls_lacks "no hub host in any argv" "$HUB_HOST_V"
expect_eq "positive control: restic saw the password through its environment" "$(cat "$C/restic-saw")" "$PW_SECRET"

new_case
run_real 'main manual'
expect_rc "manual run ok" 0
expect_calls_has "manual tag" "--tag platform --tag manual"
expect_calls_lacks "manual run has no nightly tag" "--tag nightly"

# 13a2. Job secrets and the runner password
new_case
run_real 'main nightly'
expect_rc "runner password present: run ok" 0
expect_out_has "present runner password is logged" "state jobs_redis_password=present"
new_case
rm -f "$C/jobs-redis.pw"
run_real 'main nightly'
expect_rc "absent runner password is tolerated: run ok" 0
expect_out_has "absent runner password is logged" "state jobs_redis_password=absent"
expect_calls_has "absent runner password: the job-secrets root is still backed up" "$C/job-secrets"
expect_calls_lacks "absent runner password: not named in the restic argv" "$C/jobs-redis.pw"
new_case
rm -rf "$C/job-secrets"
run_real 'main nightly'
expect_rc "a missing job-secrets root fails the env phase" 2
expect_out_has "the missing root is named" "job-secrets root"
expect_calls_lacks "a missing job-secrets root: no restic call" "restic"
new_case
rm -f "$C/jobs-redis.pw"
ln -s "$C/pg.pw" "$C/jobs-redis.pw"
run_real 'main nightly'
expect_rc "a symlinked runner password fails the env phase" 2
expect_calls_lacks "a symlinked runner password: no restic backup" "restic backup"
new_case
rm -f "$C/jobs-redis.pw"
mkdir "$C/jobs-redis.pw"
run_real 'main nightly'
expect_rc "a directory as the runner password fails the env phase" 2
new_case
rm -rf "$C/job-secrets"
printf 'x' > "$C/job-secrets"
run_real 'main nightly'
expect_rc "a job-secrets root that is a file fails the env phase" 2

# 13b. Caller environment is scrubbed (a hand run without sudo)
new_case
rc=0
out="$(RESTIC_PASSWORD_FILE=/caller/pw AWS_SESSION_TOKEN=calltoken AWS_PROFILE=callprof RESTIC_CACERT=/caller/ca RESTIC_CACHE_DIR=/caller/cache env CASE_BODY='main nightly' bash -c '. "$SCRIPT"; eval "$PRELUDE"; eval "$CASE_BODY"' 2>&1 < /dev/null)" || rc=$?
expect_rc "run with hostile caller environment ok" 0
expect_eq "caller RESTIC_PASSWORD_FILE, AWS_SESSION_TOKEN and AWS_PROFILE never reach restic" "$(cat "$C/restic-env")" "RESTIC_PASSWORD_FILE=[] AWS_SESSION_TOKEN=[] AWS_PROFILE=[] RESTIC_CACERT=[]"
expect_eq "restic gets the fixed cache dir under the backup root, not the caller's" "$(cat "$C/restic-cache-dir")" "$C/root/restic-cache"
expect_eq "positive control: restic ran with the file's password" "$(cat "$C/restic-saw")" "$PW_SECRET"

# 13c. pg-list: validation, zero databases, failures
for bad in 'Bad-Name' '../etc' 'a' '1abc' 'has space' 'UPPER'; do
  new_case
  printf 'app_one\n%s\n' "$bad" > "$C/dblist"
  run_real 'main nightly'
  expect_rc "database name '$bad' fails the run" 1
  expect_eq "name '$bad': failed_phase=pg-list" "$(state 5)" "pg-list"
  expect_calls_has "name '$bad': positive control, the list was queried" "psql"
  expect_calls_lacks "name '$bad': no pg_dumpall" "pg_dumpall"
  expect_calls_lacks "name '$bad': no pg_dump at all" "pg_dump -U"
  expect_calls_lacks "name '$bad': no restic backup" "restic backup"
  expect_eq "name '$bad': no file written anywhere under staging" "$(find "$C/root" -type f ! -name .platform-backup-root | wc -l | tr -d ' ')" "0"
  expect_absent "name '$bad': no file named after it in staging" "$C/root/staging/etc.dump"
done
new_case
: > "$C/dblist"
run_real 'main nightly'
expect_rc "zero databases is valid" 0
expect_out_has "zero databases logged" "state databases=0"
expect_calls_has "zero databases: pg_dumpall still ran" "pg_dumpall"
expect_calls_lacks "zero databases: no pg_dump" "pg_dump -U"
expect_text_has "zero databases: count in the notify" "$(payload)" "databases 0"

# 13c2. A throwaway test instance's database (<app>_test) is never dumped
new_case
printf 'foo\nfoo_test\n' > "$C/dblist"
run_real 'main nightly'
expect_rc "databases foo and foo_test: run ok" 0
expect_calls_has "foo_test: positive control, foo was dumped" "pg_dump -U postgres -Fc -d foo"
expect_calls_lacks "foo_test: the test database is never dumped" "foo_test"

# 13d. Each phase failure: rc 1 and rc 124, exit 1, failed_phase, one failure notify, no later destructive phase
# row: <fail key> <failed_phase> <a call that must NOT appear>
while read -r key phase never; do
  for code in 1 124; do
    new_case
    printf '%s' "$code" > "$C/fail_$key"
    run_real 'main nightly'
    expect_rc "$key rc=$code: exit 1" 1
    expect_eq "$key rc=$code: state failed" "$(state 3)" "failed"
    expect_eq "$key rc=$code: failed_phase=$phase" "$(state 5)" "$phase"
    expect_eq "$key rc=$code: exactly one failure notify" "$(ncurl)" "1"
    expect_text_has "$key rc=$code: notify names the phase" "$(payload)" "FAILED at phase $phase"
    expect_calls_lacks "$key rc=$code: no later destructive phase ($never)" "$never"
    if [ "$code" -eq 124 ]; then expect_out_has "$key rc=124: TIMED OUT logged" "TIMED OUT"; fi
  done
done <<'EOF'
preflight preflight pg_dumpall
pg-list pg-list pg_dumpall
pg-globals pg-globals restic backup
pg-db_app_two pg-db:app_two restic backup
pg-verify_app_one pg-db:app_one restic backup
redis-lastsave redis restic backup
redis-cp redis restic backup
restic-backup restic-backup restic forget
restic-forget restic-forget restic check
EOF
new_case
printf '1' > "$C/fail_restic-check"
run_real 'main nightly'
expect_rc "restic-check rc=1: exit 1" 1
expect_eq "restic-check rc=1: failed_phase" "$(state 5)" "restic-check"
expect_eq "restic-check rc=1: snapshot id kept" "$(state 4)" "abcdef0123456789"
new_case
printf '124' > "$C/fail_restic-check"
run_real 'main nightly'
expect_eq "restic-check rc=124: failed_phase" "$(state 5)" "restic-check"
expect_eq "restic-check rc=124: snapshot id kept" "$(state 4)" "abcdef0123456789"
expect_calls_has "restic-check rc=124: restic unlock ran" "restic unlock"

# preflight: unreachable repo
new_case
printf '1' > "$C/fail_preflight"
run_real 'main nightly'
expect_calls_has "preflight: positive control, restic cat config ran" "restic cat config"
expect_calls_lacks "preflight failure: restic init never runs" "restic init"
expect_calls_lacks "preflight failure: no dump started" "pg_dump"
expect_text_has "preflight failure text" "$(payload)" "repository unreachable or not initialised"
expect_text_lacks "preflight failure: masked" "$(payload)" "$PW_SECRET"

# pg_restore --list reads the dump from stdin
new_case
run_real 'main nightly'
expect_calls_has "positive control: pg_restore --list ran for each dump" "docker exec -i platform-data-postgres pg_restore --list"

# unlock only after a timeout, not after a plain failure; positive control above (rc 124 cases)
new_case
printf '1' > "$C/fail_restic-backup"
run_real 'main nightly'
expect_calls_has "restic backup rc=1: positive control, backup ran" "restic backup"
expect_calls_lacks "restic backup rc=1: no unlock (not a timeout)" "restic unlock"
new_case
printf '124' > "$C/fail_restic-backup"
run_real 'main nightly'
expect_calls_has "restic backup timeout triggers restic unlock" "restic unlock"
expect_out_has "unlock is timed with its own 120s bound" "phase=restic-unlock start timeout=120s"

# restic backup without a summary snapshot id fails the phase
new_case
: > "$C/no_summary"
run_real 'main nightly'
expect_rc "no summary snapshot id fails" 1
expect_eq "no summary: failed_phase=restic-backup" "$(state 5)" "restic-backup"
expect_eq "no summary: state snapshot stays -" "$(state 4)" "-"
expect_text_has "no summary: reason in the notify" "$(payload)" "no summary snapshot id"
expect_calls_lacks "no summary: forget not run" "restic forget"

# failure notify text is trimmed to 500 chars of masked detail
new_case
printf '1' > "$C/fail_restic-backup"
: > "$C/long_err"
run_real 'main nightly'
big="$(printf 'E%.0s' $(seq 1 501))"
expect_text_lacks "failure detail trimmed to 500 chars" "$(payload)" "$big"
expect_text_has "failure detail still present (positive control)" "$(payload)" "EEEEEEEEEE"
expect_text_has "failure notify carries the rc" "$(payload)" "rc=1"

# 13e. Staging: kept on an early failure, wiped on a late one, stale content removed on the next run
new_case
printf '1' > "$C/fail_restic-backup"
run_real 'main nightly'
expect_present "failed restic-backup keeps the dumps" "$C/root/staging/postgres/app_one.dump"
expect_present "failed restic-backup keeps globals" "$C/root/staging/postgres/globals.sql"
new_case
printf '124' > "$C/fail_restic-backup"
run_real 'main nightly'
expect_present "timed-out restic-backup keeps the dumps" "$C/root/staging/postgres/app_two.dump"
new_case
printf '1' > "$C/fail_pg-db_app_two"
run_real 'main nightly'
expect_present "earlier-phase failure keeps what was staged" "$C/root/staging/postgres/globals.sql"
for key in restic-forget restic-check; do
  new_case
  printf '1' > "$C/fail_$key"
  run_real 'main nightly'
  expect_text_has "$key failure: the dumps were staged at backup time (positive control)" "$(staged)" "postgres/app_one.dump"
  expect_absent "$key failure: staging wiped (the snapshot exists)" "$C/root/staging"
done
new_case
mkdir -p "$C/root/staging/postgres"
printf 'old' > "$C/root/staging/postgres/stale.dump"
printf 'old' > "$C/root/staging/stale.txt"
chmod 755 "$C/root/staging"
run_real 'main nightly'
expect_rc "run over a kept staging dir" 0
expect_text_lacks "stale files from a failed run are gone" "$(staged)" "stale"
expect_text_has "positive control: this run's dumps were staged" "$(staged)" "postgres/app_one.dump"
expect_eq "staging recreated root 0700 even when it existed with 0755" "$(tr '\n' ' ' < "$C/staging-mode")" "700 700 "

# 13f. Redis wait logic
new_case
rm -f "$C/bgsave_sets"
run_real 'main nightly'
expect_rc "LASTSAVE never changing fails" 1
expect_eq "LASTSAVE never changes: failed_phase=redis" "$(state 5)" "redis"
expect_out_has "LASTSAVE never changes: TIMED OUT at the bound" "phase=redis TIMED OUT"
expect_out_has "LASTSAVE never changes: bounded by 120s" "phase=redis start timeout=120s"
expect_calls_has "LASTSAVE never changes: positive control, BGSAVE was issued" "BGSAVE"
expect_calls_lacks "LASTSAVE never changes: no docker cp" "docker cp"
expect_calls_lacks "LASTSAVE never changes: no restic backup" "restic backup"
expect_out_has "LASTSAVE never changes: BGSAVE is retried once, logged" "issuing BGSAVE once more"
expect_eq "LASTSAVE never changes: exactly two BGSAVE calls (one retry)" "$(grep -c ' BGSAVE' "$CALL_LOG")" "2"

# LASTSAVE does not advance on the first BGSAVE (same-second edge) but does on the retry
new_case
rm -f "$C/bgsave_sets"
printf '200' > "$C/bgsave_sets_on_2nd"
run_real 'main nightly'
expect_rc "same-second LASTSAVE: the retried BGSAVE lets the run succeed" 0
expect_out_has "same-second LASTSAVE: the retry is logged" "redis LASTSAVE still 100 after 60s with no save running; issuing BGSAVE once more"
expect_eq "same-second LASTSAVE: exactly two BGSAVE calls" "$(grep -c ' BGSAVE' "$CALL_LOG")" "2"
expect_calls_has "same-second LASTSAVE: the RDB is copied after the retry" "docker cp"
new_case
run_real 'main nightly'
expect_eq "normal LASTSAVE change: a single BGSAVE (no retry)" "$(grep -c ' BGSAVE' "$CALL_LOG")" "1"

new_case
printf '1 ok\n' > "$C/info_seq"
run_real 'main nightly'
expect_rc "LASTSAVE changed but in_progress:1 keeps waiting, then times out" 1
expect_eq "in_progress:1: failed_phase=redis" "$(state 5)" "redis"
expect_calls_lacks "in_progress:1: no docker cp while a save is running" "docker cp"
if [ "$(wc -l < "$C/polls")" -ge 5 ]; then _pass; else _fail "in_progress:1: it kept polling"; fi

new_case
printf '0 err\n' > "$C/info_seq"
run_real 'main nightly'
expect_rc "status err with in_progress:0 fails" 1
expect_eq "status err: failed_phase=redis" "$(state 5)" "redis"
expect_out_lacks "status err: failed at once, not at the bound" "TIMED OUT"
expect_absent "status err: no poll pause before failing" "$C/polls"
expect_calls_lacks "status err: no docker cp" "docker cp"
expect_text_has "status err: reason in the notify" "$(payload)" "BGSAVE failed"

new_case
printf '1 err\n0 ok\n' > "$C/info_seq"
run_real 'main nightly'
expect_rc "a stale err with in_progress:1 does not fail the night" 0
expect_calls_has "stale err then ok: copied after the save finished" "docker cp platform-data-redis:/data/dump.rdb"
expect_eq "stale err then ok: exactly one pause" "$(wc -l < "$C/polls" | tr -d ' ')" "1"

new_case
run_real 'main nightly'
expect_rc "positive control: LASTSAVE changed, in_progress:0, status ok" 0
expect_calls_has "positive control: dump.rdb copied" "docker cp platform-data-redis:/data/dump.rdb"
expect_absent "positive control: no pause needed" "$C/polls"

new_case
printf 'ERR Background save already in progress\n' > "$C/bgsave_reply"
printf '1' > "$C/bgsave_rc"
run_real 'main nightly'
expect_rc "BGSAVE already in progress (redis-cli rc 1) is waited for" 0
expect_calls_has "already in progress: copied after the wait" "docker cp platform-data-redis:/data/dump.rdb"
new_case
printf 'ERR something else\n' > "$C/bgsave_reply"
run_real 'main nightly'
expect_rc "an unrecognised BGSAVE reply is refused" 1
expect_text_has "refusal reason in the notify" "$(payload)" "BGSAVE refused"
expect_calls_lacks "refused BGSAVE: no docker cp" "docker cp"

# restic exit 3 (snapshot made, files unreadable): the run fails but names the snapshot; last summary wins
new_case
: > "$C/backup_rc3"
run_real 'main nightly'
expect_rc "restic backup rc=3 fails the run" 1
expect_eq "rc=3: failed_phase=restic-backup" "$(state 5)" "restic-backup"
expect_eq "rc=3: the snapshot id is still recorded" "$(state 4)" "abcdef0123456789"
expect_calls_lacks "rc=3: forget not run" "restic forget"
expect_present "rc=3: staging kept" "$C/root/staging/postgres/globals.sql"

# 13g. Deadline on real phases
new_case
export PLATFORM_BACKUP_DEADLINE_SECS=100
printf '1100' > "$C/adv_after_cp"
run_real 'main nightly'
expect_rc "deadline reached before the phases after redis" 1
expect_eq "deadline: failed_phase=app-volumes (the first phase after redis)" "$(state 5)" "app-volumes"
expect_out_has "deadline exceeded text" "deadline exceeded"
expect_calls_has "positive control: the redis copy before it ran" "docker cp"
expect_calls_lacks "deadline: restic backup never started" "restic backup"
expect_calls_lacks "deadline: no forget either" "restic forget"
new_case
export PLATFORM_BACKUP_DEADLINE_SECS=100
printf '1099' > "$C/adv_after_backup"
: > "$C/forget_slow"
run_real 'main nightly'
expect_rc "clamped forget fails the run" 1
expect_eq "clamped forget: failed_phase=restic-forget" "$(state 5)" "restic-forget"
expect_out_has "forget clamped to the 1s left" "phase=restic-forget start timeout=1s"
expect_out_has "clamped forget is a TIMED OUT" "phase=restic-forget TIMED OUT after 1s"
expect_calls_has "clamped forget timeout runs restic unlock" "restic unlock"
expect_eq "clamped forget: snapshot id kept" "$(state 4)" "abcdef0123456789"
new_case
export PLATFORM_BACKUP_DEADLINE_SECS=100
: > "$C/forget_jump"
run_real 'main nightly'
expect_eq "deadline exhausted during forget: failed_phase" "$(state 5)" "restic-forget"
expect_out_has "unlock keeps its own 120s bound with no deadline left" "phase=restic-unlock start timeout=120s"
expect_calls_has "unlock still called with the deadline exhausted" "restic unlock"
new_case
run_real 'main nightly'
expect_rc "positive control: time remaining" 0
expect_out_has "forget runs unclamped with time remaining" "phase=restic-forget start timeout=1800s"

# 13h. Volume inventory
new_case
hex="$(printf 'a%.0s' $(seq 1 64))"
printf 'platform-data-postgres\nplatform-data-redis\nmyapp_data\n%s\n' "$hex" > "$C/volumes"
run_real 'main nightly'
expect_rc "an unknown volume is only a warning" 0
expect_eq "unknown volume: state ok" "$(state 3)" "ok"
expect_text_has "unknown volume: not backed up warning names it" "$(payload)" "not backed up: myapp_data"
expect_text_lacks "anonymous 64-hex volume is not reported" "$(payload)" "$hex"
expect_text_lacks "the data volumes are not reported" "$(payload)" "platform-data-postgres"
new_case
printf '1' > "$C/fail_volumes"
run_real 'main nightly'
expect_rc "a failing volume listing is only a warning" 0
expect_text_has "volume listing failure is warned" "$(payload)" "volume inventory failed"

# 13i. App volumes: backed up by mountpoint, no longer a warn-only inventory
new_case
run_real 'main nightly'
expect_rc "no app volumes: the run succeeds" 0
expect_out_has "no app volumes: the phase ran" "phase=app-volumes-ls end rc=0"
expect_out_has "no app volumes: the count is logged" "state app_volumes=0"
expect_calls_lacks "no app volumes: nothing is inspected" "docker volume inspect"
expect_present "no app volumes: the (empty) manifest is staged" "$C/staging-volumes-manifest"
expect_absent_or_empty "no app volumes: the manifest is empty" "$C/staging-volumes-manifest"
new_case
printf 'app_alpha_files alpha\napp_alpha_cache alpha\napp_beta_data beta\n' > "$C/app_volumes"
printf 'platform-data-postgres\nplatform-data-redis\napp_alpha_files\napp_alpha_cache\napp_beta_data\n' > "$C/volumes"
run_real 'main nightly'
expect_rc "app volumes: the run succeeds" 0
expect_calls_has "app volumes: the listing filters on the platform.app label" "docker volume ls --filter label=platform.app"
expect_calls_has "app volumes: each mountpoint comes from docker volume inspect" "docker volume inspect --format {{.Mountpoint}} app_alpha_files"
expect_calls_has "app volumes: restic backs up the first mountpoint" "/var/lib/docker/volumes/app_alpha_files/_data"
expect_calls_has "app volumes: restic backs up the second mountpoint" "/var/lib/docker/volumes/app_alpha_cache/_data"
expect_calls_has "app volumes: the third volume too" "/var/lib/docker/volumes/app_beta_data/_data"
expect_out_has "app volumes: the count is logged" "state app_volumes=3"
expect_text_lacks "app volumes: backed-up volumes are not reported as not backed up" "$(payload)" "not backed up"
expect_eq "app volumes: the manifest holds name, app and mountpoint" "$(grep -c "^app_alpha_files	alpha	/var/lib/docker/volumes/app_alpha_files/_data\$" "$C/staging-volumes-manifest")" "1"
new_case
printf 'app_alpha_files beta\nnotapp_x alpha\napp_Bad_x bad\napp_alpha_files\n' > "$C/app_volumes"
printf 'platform-data-postgres\nplatform-data-redis\napp_alpha_files\n' > "$C/volumes"
run_real 'main nightly'
expect_rc "a mismatching label or name is skipped, not fatal" 0
expect_out_has "mismatches are logged" "app-volumes: skipping"
expect_calls_lacks "mismatching volumes are never inspected" "docker volume inspect"
expect_out_has "mismatches count zero" "state app_volumes=0"
expect_text_has "a mismatching volume is still reported as not backed up" "$(payload)" "not backed up: app_alpha_files"
new_case
printf 'app_alpha_files alpha\n' > "$C/app_volumes"
printf '1' > "$C/fail_app_volumes"
run_real 'main nightly'
expect_rc "a failing app-volume listing fails the run" 1
expect_eq "listing failure: failed_phase=app-volumes" "$(state 5)" "app-volumes"
expect_text_has "listing failure: the failure notice goes to the hub" "$(payload)" "FAILED at phase app-volumes"
expect_calls_lacks "listing failure: restic backup never ran" "restic backup"
new_case
printf 'app_alpha_files alpha\napp_alpha_cache alpha\n' > "$C/app_volumes"
: > "$C/gone_app_alpha_files"
run_real 'main nightly'
expect_rc "a volume removed between listing and inspect is skipped" 0
expect_out_has "the removed volume is logged" "app-volumes: app_alpha_files was removed before it could be inspected; skipped"
expect_calls_has "the surviving volume is backed up" "/var/lib/docker/volumes/app_alpha_cache/_data"
expect_calls_lacks "the removed volume is not on the restic line" "/var/lib/docker/volumes/app_alpha_files/_data"
expect_out_has "only the surviving volume is counted" "state app_volumes=1"
new_case
printf 'app_alpha_files alpha\napp_alpha_cache alpha\n' > "$C/app_volumes"
printf '1' > "$C/fail_inspect_app_alpha_files"
run_real 'main nightly'
expect_rc "any other inspect failure fails the run" 1
expect_eq "inspect failure: failed_phase=app-volumes" "$(state 5)" "app-volumes"
expect_calls_lacks "inspect failure: restic backup never ran" "restic backup"
new_case
printf 'app_alpha_files alpha\n' > "$C/app_volumes"
: > "$C/gone_app_alpha_files"
printf 'platform-data-postgres\nplatform-data-redis\napp_alpha_files\n' > "$C/volumes"
run_real 'main nightly'
expect_text_has "a removed volume that is still listed is reported not backed up" "$(payload)" "not backed up: app_alpha_files"

# 13j. Retention keeps working across a changed path set: the forget grouping is by host only
new_case
run_real 'main nightly'
expect_calls_has "forget keeps --group-by host" "restic forget --prune --host platform --tag platform --group-by host --keep-daily 7 --keep-weekly 4 --keep-monthly 6"

# ---------------------------------------------------------------------------------------------------------------
# 15. Drift between the backup defaults and the data stack (compose.yaml, install-data.sh): a rename on either side must
# fail here, not on the first night the backup cannot find its container or file.
COMPOSE="$here/../data/compose.yaml"
INSTALL_DATA="$here/../host/install-data.sh"
RESTORE_SCRIPT="$here/restore.sh"
compose_names="$(sed -n 's/^    container_name: //p' "$COMPOSE" | tr '\n' ' ')"
default_of() { sed -n "s/^  ov_name $2 PLATFORM_BACKUP_[A-Z_]* \(.*\)\$/\1/p" "$1"; }
default_path_of() { sed -n "s/^  ov_path $2 PLATFORM_BACKUP_[A-Z_]* \(.*\)\$/\1/p" "$1"; }
for script in "$SCRIPT" "$RESTORE_SCRIPT"; do
  b="$(basename "$script")"
  pgc="$(default_of "$script" PG_CONTAINER)"
  rdc="$(default_of "$script" REDIS_CONTAINER)"
  if [ -n "$pgc" ]; then _pass; else _fail "$b: the Postgres container default was read (drift check positive control)"; fi
  if [ -n "$rdc" ]; then _pass; else _fail "$b: the Redis container default was read (drift check positive control)"; fi
  expect_text_has "$b: the Postgres container default is a container_name in compose.yaml" "$compose_names" "$pgc "
  expect_text_has "$b: the Redis container default is a container_name in compose.yaml" "$compose_names" "$rdc "
  for pair in "PG_ADMIN_FILE /etc/platform/postgres-admin.password" "REDIS_ADMIN_FILE /etc/platform/redis-admin.password"; do
    var="${pair%% *}"
    want="${pair#* }"
    expect_eq "$b: $var default is the admin file compose.yaml mounts" "$(default_path_of "$script" "$var")" "$want"
    if grep -qF -- "- $want:$want:ro" "$COMPOSE"; then _pass; else _fail "compose.yaml mounts $want at the same path (drift check positive control)"; fi
  done
  expect_eq "$b: the secrets root default is install-data's" "$(default_path_of "$script" SECRETS_ROOT)" "/var/lib/platform/secrets"
  expect_eq "$b: the job-secrets root default is install-data's" "$(default_path_of "$script" JOB_SECRETS_ROOT)" "/var/lib/platform/job-secrets"
  expect_eq "$b: the runner password default is the install-jobs path" "$(default_path_of "$script" JOBS_REDIS_FILE)" "/etc/platform/jobs-redis.password"
done
expect_eq "backup.sh and restore.sh agree on the in-container Redis admin file" "$(grep -m1 '^REDIS_CTR_ADMIN_FILE=' "$SCRIPT")" "$(grep -m1 '^REDIS_CTR_ADMIN_FILE=' "$RESTORE_SCRIPT")"
expect_eq "the in-container Redis admin file is the path compose.yaml mounts" "$(sed -n 's/^REDIS_CTR_ADMIN_FILE=//p' "$SCRIPT")" "/etc/platform/redis-admin.password"
if grep -qF -- 'VAR_DIR="${INSTALL_DATA_VAR_DIR:-$ROOT/var/lib/platform}"' "$INSTALL_DATA" && grep -qF -- 'SECRETS_DIR="${INSTALL_DATA_SECRETS_ROOT:-$VAR_DIR/secrets}"' "$INSTALL_DATA"; then _pass; else _fail "install-data.sh creates the secrets root at /var/lib/platform/secrets"; fi
for pair in "PG:platform-data-postgres" "REDIS:platform-data-redis"; do
  if grep -qF -- "${pair%%:*}=\"\${INSTALL_DATA_${pair%%:*}_CONTAINER:-${pair#*:}}\"" "$INSTALL_DATA"; then _pass; else _fail "install-data.sh's ${pair%%:*} container default is ${pair#*:}"; fi
done

t_finish
