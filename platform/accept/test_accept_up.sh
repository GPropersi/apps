#!/usr/bin/env bash
# Mocked test of `up` (accept-up.sh) driven through accept-run.sh up-only, with docker and make stubbed and a real scratch hub
# repo for the pin. Rows: up then teardown ends rc 0; every create carries the run's label and name prefix and publishes no
# host port; the registry entry has no schedule/catch_up and equals test-instance.sh derive_yaml's output; the app joins
# the hub network; a failing throwaway probe and a failing app-namespace probe each fail rc 2 naming the network and the
# side; the ACL rules passed to Redis are the ones in install-data.sh and new-db.sh (an altered copy changes them); the
# runner's env has every JOBS_* name, JOBS_NOTIFS_DIR maps to an empty dir and no hub key reaches the runner; each image
# build carries the label.
# shellcheck disable=SC1090,SC1091,SC2016,SC2034
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"

RUN="$here/accept-run.sh"
[ -x "$RUN" ] || { echo "FAIL: $RUN is missing or not executable"; exit 1; }
ROOT="$(cd "$here/../.." && pwd)"
t_init

DK="$T_TMP/dk"
HUB="$T_TMP/hubrepo"
ST="$T_TMP/st/uptest"
mkdir -p "$DK"

GIT=(git -c user.email=t@example.test -c user.name=tester -c commit.gpgsign=false)
git init -q -b main "$HUB"
printf 'harness-up:\n\t@true\n' >"$HUB/Makefile"
mkdir -p "$HUB/scripts"
: >"$HUB/scripts/harness.mjs"
git -C "$HUB" add -A
"${GIT[@]}" -C "$HUB" commit -q -m hub
PIN="$T_TMP/pin"
git -C "$HUB" rev-parse HEAD >"$PIN"

DAK="dak_secretvalue123"

# docker: answers what up asks; a curl container prints 200 unless a marker file says the probe from that side fails.
cat >"$STUB_BIN/docker" <<'EOF'
#!/usr/bin/env bash
printf 'docker %s\n' "$*" >>"$CALL_LOG"
D="$T_TMP/dk"
case "$1" in
  exec)
    case "$*" in
      *'select 1'*) echo 1 ;;
      *ping*) echo PONG ;;
      "exec -i "*)
        # Secrets travel on stdin: keep each exec's stdin as its own file for the assertions.
        mkdir -p "$T_TMP/stdin"
        f="$T_TMP/stdin/$(find "$T_TMP/stdin" -type f | wc -l)"
        cat >"$f"
        if grep -q 'ACL SETUSER' "$f"; then echo OK; fi ;;
    esac
    exit 0 ;;
  inspect) echo running; exit 0 ;;
  run)
    case "$*" in
      *curlimages*)
        net=""
        prev=""
        for a in "$@"; do if [ "$prev" = "--network" ]; then net="$a"; fi; prev="$a"; done
        if [ -e "$D/fail-throwaway" ] && [ "$net" = "uptest-hub" ]; then echo "curl: (7) connection refused" >&2; exit 7; fi
        if [ -e "$D/fail-app" ] && [ "${net#container:}" != "$net" ]; then echo "curl: (7) connection refused" >&2; exit 7; fi
        printf 200
        exit 0 ;;
      *" init -team "*)
        prev=""
        for a in "$@"; do
          case "$a" in *:/out) printf 'ca\n' >"${a%:/out}/ca.pem" ;; esac
        done
        exit 0 ;;
    esac ;;
esac
exit 0
EOF
chmod +x "$STUB_BIN/docker"

cat >"$STUB_BIN/make" <<EOF
#!/usr/bin/env bash
printf 'make %s\n' "\$*" >>"\$CALL_LOG"
out=""
for a in "\$@"; do case "\$a" in OUT=*) out="\${a#OUT=}" ;; esac; done
[ "\$3" = harness-up ] || exit 0
printf '{"project":"uptest","hub_url":"http://127.0.0.1:1","hub_url_internal":"http://delivery-api:8080","hub_network":"uptest-hub","ntfy_url":"http://127.0.0.1:2","sink_discord_base":"https://test-sink:8443","sink_webhook_base":"https://test-sink:8443","recorder_url":"http://127.0.0.1:3","ca_pem_path":"/x/ca.pem","app_id":"apps_dates","dak_key":"$DAK"}\n' >"\$out"
exit 0
EOF
chmod +x "$STUB_BIN/make"

# drive [env...]: accept-run.sh --app birthdays up-only with the scratch hub, pin and state; the state dir is kept for inspection.
drive() {
  t_reset_calls
  rm -rf "$T_TMP/st" "$T_TMP/stdin"
  run_cmd env ACCEPT_TESTING=1 ACCEPT_HUB_REPO="$HUB" ACCEPT_PIN_FILE="$PIN" ACCEPT_STATE_DIR="$T_TMP/st" ACCEPT_ID_OVERRIDE=uptest \
    ACCEPT_KEEP_STATE=1 ACCEPT_EXEC_TIMEOUT=10 ACCEPT_POLL=0.05 ACCEPT_UP_WAIT=2 ACCEPT_PROBE_WAIT=1 "$@" "$RUN" --app birthdays up-only
}

# ---- the happy path ----
drive
expect_rc "up-only (up, then teardown) ends rc 0" 0
expect_out_has "up reaches its end" "up ok app=birthdays"
expect_out_has "the hub probe from the app namespace ran" "phase=hub-probe-app end rc=0"
expect_out_has "teardown ran after up" "teardown end failed=0"
expect_calls_has "the hub is started under the run's project" "harness-up PROJECT=uptest"
expect_calls_has "the private network is created with the label" "docker network create --label platform.accept=uptest uptest-net"

# Every create carries the label and the run prefix; nothing is published; every container is memory-capped.
bad=""
creates=0
while IFS= read -r line; do
  case "$line" in
    "docker run "* | "docker create "*)
      case "$line" in *"--label platform.accept=uptest"*) ;; *) bad="$bad|nolabel: $line" ;; esac
      if [[ "$line" =~ (^|\ )(-p[\ =0-9]|--publish) ]]; then bad="$bad|published: $line"; fi
      if [[ "$line" =~ --memory\ ([^\ ]+)\ --memory-swap\ ([^\ ]+) ]] && [ "${BASH_REMATCH[1]}" = "${BASH_REMATCH[2]}" ]; then
        creates=$((creates + 1))
      else
        bad="$bad|nomemcap: $line"
      fi
      case "$line" in *"--name "*) case "$line" in *"--name uptest-"*) ;; *) bad="$bad|badname: $line" ;; esac ;; esac ;;
    "docker build "*) case "$line" in *"--label platform.accept=uptest"*) ;; *) bad="$bad|build nolabel: $line" ;; esac ;;
  esac
done <"$CALL_LOG"
expect_eq "every container create is labelled, prefixed, memory-capped and unpublished" "$bad" ""
if [ "$creates" -ge 8 ]; then _pass; else _fail "at least 8 capped creates were checked" "got $creates"; fi
expect_eq "three images are built (fakeaccess, app, runner), each labelled" "$(grep -c '^docker build .*--label platform.accept=uptest' "$CALL_LOG")" "3"
expect_calls_has "the app image is tagged with the run prefix" "-t uptest-app "
expect_calls_has "the app container has the app's memory cap" "--memory 40m --memory-swap 40m"
expect_calls_has "the app is the test instance" "PLATFORM_TEST_INSTANCE=1"
expect_calls_has "the app alias is <app>-test" "--network-alias birthdays-test"
expect_calls_has "the app joins the hub network" "docker network connect uptest-hub uptest-app"
expect_calls_has "fakeaccess uses the fake team as its alias" "--network-alias ti-"
stdin_all() { cat "$T_TMP"/stdin/* 2>/dev/null; }
sql="$(stdin_all)"
expect_out_has_text "$sql" "NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 3" "the postgres role is created like new-db.sh"
expect_out_has_text "$sql" "CREATE DATABASE \"birthdays\" OWNER \"birthdays\"" "the database is created with the role as owner"
expect_out_has_text "$sql" "GRANT CONNECT ON DATABASE \"birthdays\" TO \"birthdays\"" "the role is granted CONNECT like new-db.sh"
expect_calls_has "psql gets the database name (not the container) as its only argument" "sh -c PGPASSWORD=\"\$(cat /pgpw)\" exec psql -X -h 127.0.0.1 -U postgres -At -v ON_ERROR_STOP=1 -d \"\$1\" sh postgres"
expect_calls_lacks "no container name is passed to psql" " sh uptest-pg "
# Passwords travel on stdin only (like new-db.sh), never in a docker argv.
dbpw="$(cat "$ST/secrets/db-password" 2>/dev/null)"
apppw="$(cat "$ST/secrets/redis-password" 2>/dev/null)"
runpw="$(cat "$ST/jobs-redis.password" 2>/dev/null)"
adminpw="$(head -n 1 "$(grep -l 'ACL SETUSER runner' "$T_TMP"/stdin/* | head -n 1)")"
for pair in "db:$dbpw" "app redis:$apppw" "runner redis:$runpw" "redis admin:$adminpw"; do
  if [ -n "${pair#*:}" ] && [ "${#pair}" -gt 12 ]; then _pass; else _fail "the ${pair%%:*} password was read for the argv check"; fi
  expect_calls_lacks "the ${pair%%:*} password is in no docker argv" "${pair#*:}"
done
expect_out_has_text "$sql" "PASSWORD '$dbpw'" "the role password reaches psql on stdin"
expect_calls_lacks "no ACL rule is in a docker argv" "ACL SETUSER"
expect_calls_lacks "REDISCLI_AUTH is never given a value in a docker argv (docker exec -e)" " -e REDISCLI_AUTH"
expect_calls_has "the redis admin is entered by stdin" "exec -i uptest-redis sh -c IFS= read -r pw; REDISCLI_AUTH=\"\$pw\" exec redis-cli --user admin --no-auth-warning"
# The fakeaccess serve container gets only the TLS files and the jwks, never the signing key or the whole access dir.
serve="$(grep ' serve -dir /access' "$CALL_LOG")"
for f in tls.pem tls-key.pem jwks.json; do expect_out_has_text "$serve" "-v $ST/access/$f:/access/$f:ro" "serve mounts $f only"; done
case "$serve" in *jwt-key* | *"$ST/access:"*) _fail "the signing key and the access dir stay out of the serve mount" "$serve" ;; *) _pass ;; esac
expect_calls_has "the signing key is made readable by its owner uid only through a chmod container (init writes it 0600)" "--user 65532:65532 --memory 32m --memory-swap 32m --pids-limit 16 -v $ST/access:/out --entrypoint chmod"
win="$(cat "$ST/window/window.env")"
nl=$'\n'
win_re="^BACKUP_WINDOW_START=([0-9]{2}):([0-9]{2})${nl}BACKUP_WINDOW_END=([0-9]{2}):([0-9]{2})${nl}BACKUP_WINDOW_TZ=UTC\$"
if [[ "$win" =~ $win_re ]]; then
  w_start=$((10#${BASH_REMATCH[1]} * 60 + 10#${BASH_REMATCH[2]}))
  w_end=$((10#${BASH_REMATCH[3]} * 60 + 10#${BASH_REMATCH[4]}))
  w_now=$((10#$(date -u +%H) * 60 + 10#$(date -u +%M)))
  w_gap=$(((w_start - w_now + 1440) % 1440))
  [ "$w_gap" -le 720 ] || w_gap=$((1440 - w_gap))
  if [ "$w_end" -eq $((w_start + 1)) ]; then _pass; else _fail "the backup window is one minute long" "$win"; fi
  if [ "$w_gap" -ge 360 ]; then _pass; else _fail "the backup window is at least 6 hours from the current UTC time (never overlaps a run)" "gap=${w_gap}min $win"; fi
else
  _fail "the runner gets a valid one-minute UTC backup window (it refuses every run without one)" "$win"
fi
expect_calls_has "the throwaway probe asks the hub's /readyz on the internal url" "http://delivery-api:8080/readyz"

# Registry entry: no schedule or catch_up, and equal to derive_yaml's output.
reg="$ST/registry/birthdays-test/app.yaml"
expect_file "the registry entry is written" "$reg"
if grep -Eq '(schedule|catch_up):' "$reg"; then _fail "the registry entry has no schedule or catch_up"; else _pass; fi
fns="$T_TMP/derive.sh"
awk '/^derive_yaml\(\) \{/{p=1} p{print} p&&/^\}$/{exit}' "$ROOT/platform/host/test-instance.sh" >"$fns"
want="$(bash -c '. "$1"; derive_yaml birthdays-test <"$2"' _ "$fns" "$ROOT/apps/birthdays/app.yaml")"
expect_eq "the registry entry equals test-instance.sh derive_yaml output" "$(cat "$reg" 2>/dev/null)" "$want"
expect_out_lacks "no hub key in the output" "$DAK"

# The hub key reaches the app only as a file; the runner gets none of it.
expect_eq "the app's notifs-key file holds the hub key" "$(cat "$ST/secrets/notifs-key" 2>/dev/null)" "$DAK"
expect_eq "the app's notifs-base-url is the internal hub url" "$(cat "$ST/secrets/notifs-base-url" 2>/dev/null)" "http://delivery-api:8080"
runner="$(grep '^docker run .*--name uptest-runner ' "$CALL_LOG")"
for pair in "JOBS_REGISTRY_DIR=/var/lib/platform/registry|$ST/registry:/var/lib/platform/registry:ro" \
  "JOBS_STATUS_DIR=/var/lib/platform/jobs-status|$ST/status:/var/lib/platform/jobs-status" \
  "JOBS_STATE_DIR=/var/lib/platform/jobs-state|$ST/jobstate:/var/lib/platform/jobs-state" \
  "JOBS_SECRETS_DIR=/var/lib/platform/job-secrets|$ST/job-secrets:/var/lib/platform/job-secrets:ro" \
  "JOBS_REDIS_PASSWORD_FILE=/etc/platform/jobs-redis.password|$ST/jobs-redis.password:/etc/platform/jobs-redis.password:ro" \
  "JOBS_WINDOW_DIR=/opt/platform/backup|$ST/window:/opt/platform/backup:ro" \
  "JOBS_NOTIFS_DIR=/var/lib/platform/notifs|$ST/notifs-empty:/var/lib/platform/notifs:ro"; do
  expect_out_has_text "$runner" "-e ${pair%%|*} " "the runner env sets ${pair%%=*} to a mounted path"
  expect_out_has_text "$runner" "-v ${pair#*|}" "the runner mounts ${pair%%=*}'s directory at that path"
done
expect_out_has_text "$runner" "JOBS_REDIS_ADDR=uptest-redis:6379" "the runner reaches Redis by its container name"
expect_eq "the notifs dir given to the runner is empty" "$(find "$ST/notifs-empty" -mindepth 1 2>/dev/null | wc -l)" "0"
expect_calls_lacks "the hub key is on no docker command line" "$DAK"
expect_eq "the hub key is in no mounted runner dir" "$(grep -rl "$DAK" "$ST/job-secrets" "$ST/registry" "$ST/window" "$ST/notifs-empty" "$ST/status" "$ST/jobstate" 2>/dev/null | wc -l)" "0"
case "$runner" in *dak_* | *notifs-key* | *"$ST/secrets:"* | *delivery-api* | *uptest-hub*) _fail "no hub key, hub url or app secrets dir reaches the runner" "$runner" ;; *) _pass ;; esac
case "$runner" in *"--network uptest-net"*) _pass ;; *) _fail "the runner is on the private network" ;; esac
case "$runner" in *"--network uptest-net "*"--network "*) _fail "the runner is on one network only" ;; *) _pass ;; esac
expect_out_has_text "$runner" "--memory 64m --memory-swap 64m" "the runner is capped at 64m"
expect_calls_lacks "the hub network is never connected to the runner" "docker network connect uptest-hub uptest-runner"

# ---- hub probes ----
: >"$DK/fail-throwaway"
drive
expect_rc "a failing throwaway probe fails rc 2" 2
expect_out_has "it names the side and the hub network" "hub unreachable from throwaway on hub_network uptest-hub"
expect_out_has "the probe's error text is logged" "curl/docker failed rc=7"
expect_out_has "teardown still ran after the throwaway failure" "teardown end"
rm -f "$DK/fail-throwaway"
: >"$DK/fail-app"
drive
expect_rc "a failing app-namespace probe fails rc 2" 2
expect_out_has "it names the side and the hub network" "hub unreachable from app on hub_network uptest-hub"
expect_calls_has "the app probe shares the app's network namespace" "--network container:uptest-app"
expect_out_has "teardown still ran" "teardown end"
rm -f "$DK/fail-app"

# ---- the ACL rules come from the real files ----
drive
rule_line="$(stdin_all | grep 'ACL SETUSER runner ')"
app_line="$(stdin_all | grep 'ACL SETUSER birthdays-test ')"
runner_tail="$(sed -n "s/^readonly RUNNER_ACL_RULE='runner on resetpass ><password> \(.*\)'\$/\1/p" "$ROOT/platform/host/install-data.sh")"
expect_out_has_text "$rule_line" "$runner_tail" "the runner ACL rule is RUNNER_ACL_RULE from install-data.sh"
expect_out_has_text "$app_line" "~birthdays-test:*" "the app ACL rule is scoped to <app>-test:*"
expect_out_has_text "$app_line" "-scan -randomkey -dbsize" "the app ACL rule is the one new-db.sh builds"
acl_in="$(stdin_all)"
expect_out_lacks_text() { if grep -qF -- "$2" <<<"$1"; then _fail "$3" "unexpectedly has: $2"; else _pass; fi; }
expect_out_lacks_text "$acl_in" "<password>" "no <password> placeholder reaches Redis"
expect_out_lacks_text "$acl_in" '$REDIS_PW' "no \$REDIS_PW placeholder reaches Redis"
expect_out_lacks_text "$acl_in" '$APP' "no \$APP placeholder reaches Redis"
cp "$ROOT/platform/host/install-data.sh" "$T_TMP/install-data.alt"
cp "$ROOT/platform/data/new-db.sh" "$T_TMP/new-db.alt"
sed -i "s/^\(readonly RUNNER_ACL_RULE='.*\)'\$/\1 +zzrunnermarker'/" "$T_TMP/install-data.alt"
sed -i 's/^\(  rule="ACL SETUSER \$APP .*\)"$/\1 +zzappmarker"/' "$T_TMP/new-db.alt"
drive ACCEPT_INSTALL_DATA="$T_TMP/install-data.alt" ACCEPT_NEW_DB="$T_TMP/new-db.alt"
expect_rc "altered rule files still bring the stack up" 0
acl_in="$(stdin_all)"
expect_out_has_text "$acl_in" "+zzrunnermarker" "an altered install-data.sh rule reaches the runner's Redis user"
expect_out_has_text "$acl_in" "+zzappmarker" "an altered new-db.sh rule reaches the app's Redis user"

t_finish
