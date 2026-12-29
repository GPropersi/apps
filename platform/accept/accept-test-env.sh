#!/usr/bin/env bash
# Sourced by the mocked verb tests (test_accept_call.sh, test_accept_seed.sh, test_accept_run_job.sh, test_accept_interp.sh), never executed and not a
# test itself. After t_init it provides: stub docker and curl on PATH, response queues (resp_set), and vdrive, which runs a body
# in a fresh bash that sources the lib, the up helpers and the verbs with a fake running stack.
#
# Stubs log argv to $CALL_LOG and every stdin they are given to a file, so a test can prove where a secret travelled.
#   curl (host): the answer is the next file of $T_TMP/resp/<url key>/ (code on line 1, body after it); the last one repeats.
#   docker run <access image> mint: prints the fake token (exits 1 with a message when $DK/mint-fail exists; exits 124 once when $DK/mint-timeout-once exists, always when $DK/mint-timeout does; prints a non-JWS string when $DK/mint-badjws exists).
#     docker run <curl image> ...: the app call, answered from the same queues keyed by its URL, formatted as curl -w would
#     ('\nHTTP <code>\n'); exits 7 with a message when $DK/call-fail exists.
#   docker exec -i <pg>: answers the uid select and the destinations insert from $DK/uid and $DK/localid.
#   docker exec -i <redis>: LLEN answers $DK/qlen; a depth read (ZCARD) pops a "q p d dead" line of $DK/depth (the last repeats)
#     and counts itself in $DK/depth-reads; an LPUSH appends $DK/on-push.tsv to the runner's runs file (the rows the push causes);
#     the Nth depth read first appends $DK/on-depth-N.tsv (a row that lands late).
#     a pg exec whose stdin holds DELETE FROM exits 1 when $DK/pg-fail-delete exists.
#   Any other docker call exits 97 with "unexpected docker call", logged as UNEXPECTED in the call log.
# shellcheck disable=SC2016,SC2034,SC1090,SC1091,SC2154

VT_TOKEN="eyJtokAAAAAAAAAA.payloadBBBBBBBBBB.sigCCCCCCCCCCCC"
VT_DAK="dak_Zk3Qm8Lp2Vx7Rt5Nb9Wc4Yh6"
VT_PW="ntfypw-Qx7-Lm29-Vt48-Zk63-Wr15"
VT_REDISPW="redis-Zq7Lm2Xv9Kd4Rt8Wc3Yb6Nh5"
DK="$T_TMP/dk"
RESP="$T_TMP/resp"
VT_ST="$T_TMP/st/vt"
mkdir -p "$DK" "$RESP" "$T_TMP/in"

cat >"$STUB_BIN/docker" <<'EOF'
#!/usr/bin/env bash
printf 'docker %s\n' "$*" >>"$CALL_LOG"
D="$T_TMP/dk"
RESP="$T_TMP/resp"
n="$(find "$T_TMP/in" -type f | wc -l)"
case "$1" in
  ps | images | volume | network)
    # The teardown sweeps list by label (ps -aq, images -q, volume ls -q, network ls -q): nothing is left over in the fake world.
    case "$*" in *" rm "* | *" rmi "*) ;; *) exit 0 ;; esac ;;
  run)
    case "$*" in
      *" mint "*)
        cat >"$T_TMP/in/mint-$n"
        if [ -e "$D/mint-fail" ]; then echo "mint boom: key rejected" >&2; exit 1; fi
        if [ -e "$D/mint-timeout-once" ]; then rm -f "$D/mint-timeout-once"; exit 124; fi
        if [ -e "$D/mint-timeout" ]; then exit 124; fi
        if [ -e "$D/mint-badjws" ]; then printf '%s' "not-a-jws"; exit 0; fi
        printf '%s' "eyJtokAAAAAAAAAA.payloadBBBBBBBBBB.sigCCCCCCCCCCCC"; exit 0 ;;
      *curlfake*)
        cat >"$T_TMP/in/call-$n"
        if [ -e "$D/call-fail" ]; then echo "curl: (7) Failed to connect" >&2; exit 7; fi
        url="${@: -1}"
        key="$(printf '%s' "$url" | tr -c 'A-Za-z0-9' _)"
        ;;
    esac ;;
  exec)
    if [ "$2" = "-i" ]; then
      f="$T_TMP/in/exec-$n"
      cat >"$f"
      case "$*" in
        *vt-pg*)
          if [ -e "$D/pg-fail-delete" ] && grep -q 'DELETE FROM' "$f"; then echo "psql: reset boom" >&2; exit 1; fi
          if grep -q 'SELECT id FROM users' "$f"; then cat "$D/uid" 2>/dev/null || echo 7; fi
          if grep -q 'INSERT INTO destinations' "$f"; then cat "$D/localid" 2>/dev/null || echo 11; echo "INSERT 0 1"; fi
          exit 0 ;;
        *vt-redis*)
          if grep -q '^ZCARD' "$f"; then
            reads=$(($(cat "$D/depth-reads" 2>/dev/null || echo 0) + 1))
            echo "$reads" >"$D/depth-reads"
            if [ -f "$D/on-depth-$reads.tsv" ]; then
              cat "$D/on-depth-$reads.tsv" >>"$T_TMP/st/vt/status/$(cat "$D/on-push-file" 2>/dev/null || echo runs-2026-12-28.tsv)"
            fi
            line="$(head -n 1 "$D/depth" 2>/dev/null || echo '0 0 0 0')"
            [ "$(wc -l <"$D/depth" 2>/dev/null || echo 0)" -le 1 ] || sed -i 1d "$D/depth"
            for v in $line; do echo "$v"; done
          elif grep -q '^LPUSH' "$f"; then
            echo 1
            cat "$D/on-push.tsv" >>"$T_TMP/st/vt/status/$(cat "$D/on-push-file" 2>/dev/null || echo runs-2026-12-28.tsv)" 2>/dev/null
          else
            cat "$D/qlen" 2>/dev/null || echo 0
          fi
          exit 0 ;;
      esac
    fi ;;
esac
if [ -n "${key:-}" ]; then
  q="$RESP/$key"
  first="$(ls "$q" 2>/dev/null | sort -n | head -n 1)"
  [ -n "$first" ] || { printf '\nHTTP 599\n'; exit 0; }
  code="$(head -n 1 "$q/$first")"
  tail -n +2 "$q/$first"
  printf '\nHTTP %s\n' "$code"
  [ "$(ls "$q" | wc -l)" -le 1 ] || rm -f "$q/$first"
  exit 0
fi
echo "unexpected docker call: $*" >&2
echo "UNEXPECTED docker $*" >>"$CALL_LOG"
exit 97
EOF
chmod +x "$STUB_BIN/docker"

cat >"$STUB_BIN/curl" <<'EOF'
#!/usr/bin/env bash
printf 'curl %s\n' "$*" >>"$CALL_LOG"
RESP="$T_TMP/resp"
n="$(find "$T_TMP/in" -type f | wc -l)"
out=""
url=""
stdin=0
prev=""
for a in "$@"; do
  case "$prev" in
    -o) out="$a" ;;
    --url) url="$a" ;;
    -H) [ "$a" = "@-" ] && stdin=1 ;;
    -K) [ "$a" = "-" ] && stdin=1 ;;
    --data-binary) case "$a" in @*) cp "${a#@}" "$T_TMP/in/data-$n" 2>/dev/null ;; esac ;;
  esac
  prev="$a"
done
[ "$stdin" -eq 0 ] || cat >"$T_TMP/in/curl-$n"
key="$(printf '%s' "$url" | tr -c 'A-Za-z0-9' _)"
q="$RESP/$key"
first="$(ls "$q" 2>/dev/null | sort -n | head -n 1)"
if [ -z "$first" ]; then
  [ -z "$out" ] || : >"$out"
  printf '599'
  exit 0
fi
code="$(head -n 1 "$q/$first")"
[ -z "$out" ] || tail -n +2 "$q/$first" >"$out"
printf '%s' "$code"
[ "$(ls "$q" | wc -l)" -le 1 ] || rm -f "$q/$first"
exit 0
EOF
chmod +x "$STUB_BIN/curl"

# resp_set <url> <code> <body>: appends one answer to the queue of the URL (the last one repeats forever).
resp_set() {
  local key d n
  key="$(printf '%s' "$1" | tr -c 'A-Za-z0-9' _)"
  d="$RESP/$key"
  mkdir -p "$d"
  n=$(($(find "$d" -type f | wc -l) + 1))
  printf '%s\n%s' "$2" "$3" >"$d/$n"
}

# vt_reset: clean world between cases.
vt_reset() {
  t_reset_calls
  rm -rf "$DK" "$RESP" "$T_TMP/in" "$T_TMP/st"
  mkdir -p "$DK" "$RESP" "$T_TMP/in"
}

VT_APP_URL="http://birthdays-test:8080"
VT_HUB="http://127.0.0.1:1"

# vdrive <body>: a fresh bash with the lib, up helpers and verbs sourced and a fake running stack, then the body.
vdrive_keep() { VT_KEEP=1 vdrive "$@"; }
vdrive() {
  [ "${VT_KEEP:-0}" = 1 ] || rm -rf "$T_TMP/st"
  run_cmd env ACCEPT_TESTING=1 ACCEPT_STATE_DIR="$T_TMP/st" ACCEPT_ID_OVERRIDE=vt ACCEPT_KEEP_STATE=1 ACCEPT_EXEC_TIMEOUT=10 \
    ACCEPT_POLL=0.05 ACCEPT_SETTLE_DEADLINE="${VT_DEADLINE:-3}" bash -c '
      set -uo pipefail
      here="$1"; shift
      . "$here/accept-lib.sh"; . "$here/accept-up.sh"; . "$here/accept-verbs.sh"; . "$here/accept-scenarios.sh"
      if [ "${VT_KEEP:-0}" = 1 ]; then ACCEPT_STATE="$ACCEPT_STATE_DIR/vt"; ACCEPT_ID=vt; else accept_init; fi
      ACCEPT_APP=birthdays; ACCEPT_INST=birthdays-test; ACCEPT_NET=vt-net; ACCEPT_PG=vt-pg; ACCEPT_REDIS=vt-redis
      ACCEPT_TEAM=ti-x.cloudflareaccess.com; ACCEPT_AUD=aud; ACCEPT_CURL_IMAGE=curlfake:1; ACCEPT_APP_PORT=8080
      HUB_HUB_URL='"$VT_HUB"'; HUB_DAK_KEY='"$VT_DAK"'; HUB_APP_ID=apps_dates
      HUB_SINK_DISCORD_BASE=https://test-sink:8443; HUB_SINK_WEBHOOK_BASE=https://test-sink:8443
      HUB_RECORDER_URL=http://127.0.0.1:3; HUB_NTFY_URL=http://127.0.0.1:2
      mkdir -p "$ACCEPT_STATE/status" "$ACCEPT_STATE/secrets" "$ACCEPT_STATE/access" "$ACCEPT_STATE/registry/birthdays-test"
      printf "%s\n" "'"$VT_REDISPW"'" >"$ACCEPT_STATE/secrets/redis-password"
      : >"$ACCEPT_STATE/access/jwt-key.pem"
      printf "jobs:\n  - name: reminder-scan\n    timeout: 55s\n  - name: send-reminder\n    timeout: 45s\n" >"$ACCEPT_STATE/registry/birthdays-test/app.yaml"
      '"$1"'
    ' _ "$here"
}
