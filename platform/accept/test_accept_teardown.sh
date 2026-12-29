#!/usr/bin/env bash
# Mocked test of the contract parsing and the teardown in accept-lib.sh (docker, make and git stubs switched by marker
# files). Rows: (a) a malformed hub block fails rc 2 naming the field; (b) a failure after N resources removes every labelled
# one and logs each rc; (c) TERM and INT during a blocked phase exit 143/130 with the same removal; (d) a foreign
# container, volume, network or image without the run's label is never touched.
# shellcheck disable=SC1090,SC1091,SC2016,SC2034
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"

LIB="$here/accept-lib.sh"
[ -f "$LIB" ] || { echo "FAIL: $LIB is missing"; exit 1; }
t_init

DK="$T_TMP/dk"
HUBDIR="$T_TMP/hubrepo"
mkdir -p "$DK" "$HUBDIR"

# docker: lists come from files named by kind and label; foreign ids sit under another label and must never be asked for.
cat >"$STUB_BIN/docker" <<'EOF'
#!/usr/bin/env bash
printf 'docker %s\n' "$*" >>"$CALL_LOG"
D="$T_TMP/dk"
lbl=""
for a in "$@"; do case "$a" in label=platform.accept=*) lbl="${a#label=platform.accept=}" ;; esac; done
# The throwaway cleanup container (uid 65532 in real life) can delete what the host user cannot: model it by unlocking the dirs.
case "$*" in
  *"--entrypoint find"*) chmod -R u+rwx "$T_TMP/st/tdtest/status" 2>/dev/null; exit 0 ;;
esac
case "$1 $2" in
  "ps -aq" | "volume ls" | "network ls" | "images -q")
    if [ -z "$lbl" ]; then echo "list without a label filter" >&2; exit 1; fi ;;
esac
case "$1 $2" in
  "ps -aq") cat "$D/ps-$lbl" 2>/dev/null ;;
  "volume ls") cat "$D/vol-$lbl" 2>/dev/null ;;
  "network ls") cat "$D/net-$lbl" 2>/dev/null ;;
  "images -q") cat "$D/img-$lbl" 2>/dev/null ;;
  "rmi -f") if [ -e "$D/rmi-fail" ]; then echo "image is in use" >&2; exit 1; fi ;;
esac
exit 0
EOF
chmod +x "$STUB_BIN/docker"

# make: harness-up writes the block chosen by $DK/mode (good, missing-key, empty-dak, wrong-app, block); harness-down logs.
cat >"$STUB_BIN/make" <<'EOF'
#!/usr/bin/env bash
printf 'make %s\n' "$*" >>"$CALL_LOG"
D="$T_TMP/dk"
out=""
for a in "$@"; do case "$a" in OUT=*) out="${a#OUT=}" ;; esac; done
[ "$3" = harness-up ] || exit 0
mode="$(cat "$D/mode" 2>/dev/null || echo good)"
if [ "$mode" = block ]; then
  echo $$ >"$D/blocked"
  exec sleep 30
fi
dak="k"
app="apps_dates"
[ "$mode" != empty-dak ] || dak=""
[ "$mode" != wrong-app ] || app="apps_other"
proj="tdtest"
[ "$mode" != wrong-project ] || proj="other-run"
{
  printf '{"project":"%s","hub_url":"http://127.0.0.1:1","hub_url_internal":"http://delivery-api:8080",' "$proj"
  if [ "$mode" != missing-key ]; then printf '"hub_network":"n",'; fi
  printf '"ntfy_url":"http://127.0.0.1:2","sink_discord_base":"https://test-sink:8443","sink_webhook_base":"https://test-sink:8443",'
  printf '"recorder_url":"http://127.0.0.1:3","ca_pem_path":"/x/ca.pem","app_id":"%s","dak_key":"%s"}\n' "$app" "$dak"
} >"$out"
exit 0
EOF
chmod +x "$STUB_BIN/make"

# A hub repo whose worktree add / remove / prune calls are logged: git is wrapped so only these verbs are faked.
REAL_GIT="$(command -v git)"
cat >"$STUB_BIN/git" <<EOF
#!/usr/bin/env bash
case "\$*" in
  *"worktree add"*)
    printf 'git %s\n' "\$*" >>"\$CALL_LOG"
    wt=""
    prev=""
    for a in "\$@"; do if [ "\$prev" = "--detach" ]; then wt="\$a"; fi; prev="\$a"; done
    mkdir -p "\$wt"
    exit 0 ;;
  *"worktree remove"*) printf 'git %s\n' "\$*" >>"\$CALL_LOG"; for a in "\$@"; do wt="\$a"; done; rm -rf "\$wt"; exit 0 ;;
  *"worktree prune"*) printf 'git %s\n' "\$*" >>"\$CALL_LOG"; exit 0 ;;
esac
exec "$REAL_GIT" "\$@"
EOF
chmod +x "$STUB_BIN/git"

PIN="$T_TMP/pin"
printf '%s\n' "$(printf 'c%.0s' {1..40})" >"$PIN"
# The pin checks need a repo that answers; test_accept_pin.sh covers them against a real scratch repo, so here the body
# skips accept_check_pin and sets the sha directly.

BODY_COMMON='ACCEPT_HUB_SHA=$(cat "$ACCEPT_PIN_FILE"); ACCEPT_HUB_REPO_RESOLVED="$ACCEPT_HUB_REPO";'

# drive <body>: fresh shell, init, traps, then the body.
drive() {
  run_cmd env ACCEPT_TESTING=1 ACCEPT_HUB_REPO="$HUBDIR" ACCEPT_PIN_FILE="$PIN" ACCEPT_STATE_DIR="$T_TMP/st" ACCEPT_ID_OVERRIDE=tdtest \
    ACCEPT_EXEC_TIMEOUT=5 bash -c '. "$1"; accept_init; accept_install_traps; '"$BODY_COMMON $1" _ "$LIB"
}

reset_world() {
  t_reset_calls
  rm -rf "$DK" "$T_TMP/st"
  mkdir -p "$DK"
  printf 'good\n' >"$DK/mode"
  printf 'ctr1\nctr2\nctr3\n' >"$DK/ps-tdtest"
  printf 'foreign-ctr\n' >"$DK/ps-someoneelse"
  printf 'foreign-ctr\n' >"$DK/ps-"
  printf 'vol1\n' >"$DK/vol-tdtest"
  printf 'foreign-vol\n' >"$DK/vol-someoneelse"
  printf 'foreign-vol\n' >"$DK/vol-"
  printf 'net1\n' >"$DK/net-tdtest"
  printf 'foreign-net\n' >"$DK/net-someoneelse"
  printf 'foreign-net\n' >"$DK/net-"
  printf 'img1\nimg2\n' >"$DK/img-tdtest"
  printf 'unlabelled-img\n' >"$DK/img-"
}

# ---- (a) contract parsing ----
for mode in missing-key empty-dak wrong-app wrong-project; do
  reset_world
  printf '%s\n' "$mode" >"$DK/mode"
  drive 'accept_hub_up apps_dates; echo REACHED'
  expect_rc "$mode fails rc 2" 2
  expect_out_lacks "$mode never reaches the body" "REACHED"
  case "$mode" in
    missing-key) expect_out_has "a missing key names the field" "'hub_network' is missing" ;;
    empty-dak) expect_out_has "an empty key names the field" "'dak_key' is empty" ;;
    wrong-app) expect_out_has "a wrong app_id names the field" "'app_id' is 'apps_other'" ;;
    wrong-project) expect_out_has "a project other than the run id names the field" "'project' is 'other-run', want 'tdtest'" ;;
  esac
  expect_calls_has "$mode still ran teardown's hub-down" "harness-down PROJECT=tdtest"
done

# A bad url shape names its field too.
reset_world
printf '{"project":"tdtest","hub_url":"https://elsewhere:1","hub_url_internal":"http://u:1","hub_network":"n","ntfy_url":"http://127.0.0.1:2","sink_discord_base":"s","sink_webhook_base":"s","recorder_url":"http://127.0.0.1:3","ca_pem_path":"c","app_id":"apps_dates","dak_key":"k"}\n' >"$T_TMP/bad-url.json"
drive 'accept_parse_hub "'"$T_TMP"'/bad-url.json" apps_dates; echo REACHED'
expect_rc "a non-loopback hub_url fails rc 2" 2
expect_out_has "a non-loopback hub_url names the field" "'hub_url'"

# Strict JSON: a number, null, a non-JSON last line, a duplicate key and a non-finite number each fail rc 2; a pretty-printed
# block still parses.
good_json='"project":"tdtest","hub_url":"http://127.0.0.1:1","hub_url_internal":"http://u:1","hub_network":"n","ntfy_url":"http://127.0.0.1:2","sink_discord_base":"s","sink_webhook_base":"s","recorder_url":"http://127.0.0.1:3","ca_pem_path":"c","app_id":"apps_dates"'
json_case() { # <label> <file text> <want message fragment>
  reset_world
  printf '%s\n' "$2" >"$T_TMP/case.json"
  drive 'accept_parse_hub "'"$T_TMP"'/case.json" apps_dates; echo REACHED'
  expect_rc "$1 fails rc 2" 2
  expect_out_lacks "$1 never reaches the body" "REACHED"
  expect_out_has "$1 names the problem" "$3"
}
json_case "a numeric dak_key" "{$good_json,\"dak_key\":5}" "'dak_key' is not a string"
json_case "a null dak_key" "{$good_json,\"dak_key\":null}" "'dak_key' is not a string"
json_case "a numeric project" "{\"project\":7,${good_json#\"project\":\"tdtest\",},\"dak_key\":\"k\"}" "'project' is not a string"
json_case "a non-JSON last line" "starting hub... ready" "not valid JSON"
json_case "a truncated block" "{$good_json,\"dak_key\":" "not valid JSON"
json_case "a duplicate key" "{$good_json,\"dak_key\":\"k\",\"dak_key\":\"j\"}" "duplicate key dak_key"
json_case "a non-finite number" "{$good_json,\"dak_key\":NaN}" "not valid JSON"
json_case "an array" "[1,2]" "not a JSON object"
bad_net="${good_json/\"hub_network\":\"n\"/\"hub_network\":\"Bad Net\"}"
bad_int="${good_json/\"hub_url_internal\":\"http:\/\/u:1\"/\"hub_url_internal\":\"https:\/\/x\/y\"}"
json_case "a bad hub_network" "{$bad_net,\"dak_key\":\"k\"}" "'hub_network'"
json_case "a bad hub_url_internal" "{$bad_int,\"dak_key\":\"k\"}" "'hub_url_internal'"
reset_world
printf '{\n  %s,\n  "dak_key": "k"\n}\n' "$good_json" >"$T_TMP/pretty.json"
drive 'accept_parse_hub "'"$T_TMP"'/pretty.json" apps_dates; echo "KEY=$HUB_DAK_KEY"'
expect_rc "a pretty-printed block parses" 0
expect_out_has "a pretty-printed block yields its fields" "KEY=k"

# ---- (b) failure after resources were created ----
reset_world
drive 'accept_hub_up apps_dates; accept_log "simulated failure"; exit 3'
expect_rc "the original failure rc is kept" 3
for id in ctr1 ctr2 ctr3; do expect_calls_has "container $id removed" "docker rm -f -v $id"; done
expect_calls_has "volume removed" "docker volume rm -f vol1"
expect_calls_has "network removed" "docker network rm net1"
expect_calls_has "labelled image img1 removed" "docker rmi -f img1"
expect_calls_has "labelled image img2 removed" "docker rmi -f img2"
expect_calls_has "the hub is taken down" "make -C $T_TMP/st/tdtest/hub harness-down PROJECT=tdtest"
expect_calls_has "the hub worktree is removed" "worktree remove --force $T_TMP/st/tdtest/hub"
expect_calls_has "worktrees are pruned" "worktree prune"
expect_out_has "each removal logs its rc" "phase=rm-image end rc=0"
expect_calls_lacks "an unlabelled image is never removed" "unlabelled-img"
if [ -e "$T_TMP/st/tdtest" ]; then _fail "state dir is removed"; else _pass; fi

# (d) foreign resources
expect_calls_lacks "a foreign container is never removed" "foreign-ctr"
expect_calls_lacks "a foreign volume is never removed" "foreign-vol"
expect_calls_lacks "a foreign network is never removed" "foreign-net"
expect_calls_has "containers are listed by the run's label" "docker ps -aq --filter label=platform.accept=tdtest"
expect_calls_has "volumes are listed by the run's label" "docker volume ls -q --filter label=platform.accept=tdtest"
expect_calls_has "networks are listed by the run's label" "docker network ls -q --filter label=platform.accept=tdtest"
expect_calls_has "images are listed by the run's label" "docker images -q --filter label=platform.accept=tdtest"

# Duplicate image ids (one id per tag) are removed once.
reset_world
printf 'img1\nimg1\n' >"$DK/img-tdtest"
drive 'accept_hub_up apps_dates; true'
expect_rc "duplicate image ids still end rc 0" 0
expect_eq "a duplicated image id is removed once" "$(grep -c 'docker rmi -f img1' "$CALL_LOG")" "1"

# A bad run id exits 2 without a docker call or any work under /hub.
reset_world
run_cmd env ACCEPT_TESTING=1 ACCEPT_ID_OVERRIDE=Bad_ID ACCEPT_STATE_DIR="$T_TMP/st" ACCEPT_HUB_REPO="$HUBDIR" \
  bash -c '. "$1"; accept_install_traps; accept_init; echo REACHED' _ "$LIB"
expect_rc "a bad run id fails rc 2" 2
expect_out_lacks "a bad run id never reaches the body" "REACHED"
expect_calls_lacks "a bad run id runs no docker call" "docker"
expect_calls_lacks "a bad run id touches nothing under /hub" "/hub"

# A state-dir collision exits 2 and leaves the other run's state alone.
reset_world
mkdir -p "$T_TMP/st/tdtest"
printf 'other\n' >"$T_TMP/st/tdtest/keep"
drive 'echo REACHED'
expect_rc "a state dir collision fails rc 2" 2
expect_out_lacks "a collision never reaches the body" "REACHED"
expect_file "a collision leaves the other run's state" "$T_TMP/st/tdtest/keep"
expect_calls_lacks "a collision runs no docker call" "docker"

# A failed removal is logged, teardown goes on, and a clean run's rc becomes 2.
reset_world
: >"$DK/rmi-fail"
drive 'accept_hub_up apps_dates; true'
expect_rc "a failed removal turns a clean rc into 2" 2
expect_out_has "the failed removal is logged with its rc and error" "phase=rm-image end rc=1"
expect_out_has "the error text is logged" "image is in use"
expect_calls_has "teardown went on to harness-down" "harness-down PROJECT=tdtest"

# A subdirectory a container made in a scratch dir (host user cannot delete it) is removed through a throwaway container.
reset_world
drive 'accept_hub_up apps_dates; mkdir -p "$ACCEPT_STATE/status/nested"; : >"$ACCEPT_STATE/status/nested/f"; chmod 555 "$ACCEPT_STATE/status/nested"; echo "curl:img" >"$ACCEPT_STATE/cleanup-image"; true'
expect_rc "a container-made nested dir does not turn a clean run into rc 2" 0
expect_out_has "the fallback is logged" "state dir removal needs the container fallback (image=curl:img)"
expect_calls_has "the fallback container is labelled, unprivileged and mounts only the scratch dir" "docker run --rm --label platform.accept=tdtest --network none --user 65532:65532"
expect_calls_has "the fallback mounts the status dir" "-v $T_TMP/st/tdtest/status:/d/status"
expect_calls_lacks "the fallback never mounts the state dir itself" "-v $T_TMP/st/tdtest:"
if [ -e "$T_TMP/st/tdtest" ]; then _fail "the nested state dir is removed after the fallback"; else _pass; fi
# Without a recorded cleanup image the removal still fails loudly (rc 2) instead of hiding the leftover.
reset_world
drive 'accept_hub_up apps_dates; mkdir -p "$ACCEPT_STATE/status/nested"; : >"$ACCEPT_STATE/status/nested/f"; chmod 555 "$ACCEPT_STATE/status/nested"; true'
expect_rc "an undeletable nested dir with no cleanup image fails rc 2" 2
chmod -R u+rwx "$T_TMP/st" 2>/dev/null

# ACCEPT_KEEP_STATE keeps the state dir.
reset_world
run_cmd env ACCEPT_TESTING=1 ACCEPT_HUB_REPO="$HUBDIR" ACCEPT_PIN_FILE="$PIN" ACCEPT_STATE_DIR="$T_TMP/st" ACCEPT_ID_OVERRIDE=tdtest ACCEPT_KEEP_STATE=1 \
  bash -c '. "$1"; accept_init; accept_install_traps; true' _ "$LIB"
expect_rc "keep-state run ends rc 0" 0
expect_file "ACCEPT_KEEP_STATE=1 keeps the state dir" "$T_TMP/st/tdtest"

# ---- (c) signals during a blocked phase ----
sig_case() { # <signal name> <want rc>
  local sig="$1" want="$2" pid i rcs=0 spid
  reset_world
  printf 'block\n' >"$DK/mode"
  ACCEPT_TESTING=1 ACCEPT_HUB_REPO="$HUBDIR" ACCEPT_PIN_FILE="$PIN" ACCEPT_STATE_DIR="$T_TMP/st" ACCEPT_ID_OVERRIDE=tdtest ACCEPT_EXEC_TIMEOUT=5 \
    env --default-signal=INT,HUP,QUIT setsid bash -c '. "$1"; accept_init; accept_install_traps; '"$BODY_COMMON"' accept_hub_up apps_dates' _ "$LIB" \
    >"$T_TMP/sig.out" 2>&1 &
  pid=$!
  for i in $(seq 1 300); do [ -s "$DK/blocked" ] && break; sleep 0.1; done
  if [ ! -s "$DK/blocked" ]; then _fail "$sig: the blocked phase started"; kill -KILL -- "-$pid" 2>/dev/null; return; fi
  spid="$(cat "$DK/blocked")"
  kill "-$sig" "$pid"
  wait "$pid" || rcs=$?
  out="$(cat "$T_TMP/sig.out")"
  rc=$rcs
  expect_rc "$sig during a blocked phase exits $want" "$want"
  for id in ctr1 ctr2 ctr3; do expect_calls_has "$sig: container $id removed" "docker rm -f -v $id"; done
  expect_calls_has "$sig: image removed" "docker rmi -f img1"
  expect_calls_has "$sig: hub taken down" "harness-down PROJECT=tdtest"
  expect_calls_has "$sig: worktree removed" "worktree remove --force"
  expect_calls_lacks "$sig: foreign container untouched" "foreign-ctr"
  if kill -0 "$spid" 2>/dev/null; then _fail "$sig: the blocked child is stopped"; else _pass; fi
  if [ -e "$T_TMP/st/tdtest" ]; then _fail "$sig: state dir is removed"; else _pass; fi
}
sig_case TERM 143
sig_case INT 130

t_finish
