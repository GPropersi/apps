#!/usr/bin/env bash
# Stub tests for install-ingress.sh. Every host file lands under INSTALL_INGRESS_ROOT, the privilege prefix is a logging
# fakesudo, and docker/stat/getent/chown/ssh are stateful stubs on PATH (stat reports root ownership and the token gid
# unless a test overrides it; modes are real). No docker, firewall or network is touched.
#
# FIXTURES FLAGGED UNVERIFIED: the shapes of the stubbed `docker compose ps --format`, `docker port`, `docker inspect`
# (labels, mounts, networks, Env/Cmd), `docker network inspect` and `getent` output are reconstructed from the formats
# documented for those commands, not captured from a live host. After the first live run, replace them with sanitized
# real captures (follow-up listed in the plan); the mutation cases stay.
#
# No address literals and no real token: the fixture token below is a fake string. The hygiene check flags literals.
# SC2016: stub bodies and payload checks are single-quoted on purpose. SC1091: lib.sh is sourced by relative path.
# SC2154: $out and $rc are set by run_cmd in lib.sh.
# shellcheck disable=SC1091,SC2016,SC2034,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
script="$here/install-ingress.sh"
ingress_src="$here/../ingress"

t_init
STATE="$T_TMP/state"
export STATE

# ---- stubs ----

# mkstub / mkstub_bash <name>: body from stdin under /bin/sh / bash; the stub first logs "<name> <argv...>" to the call log.
# shellcheck source=stub-lib.sh
. "$here/stub-lib.sh"
priv_watch chown docker
# chk_deploy_dir restores dynamic.yml inside `perm_run root sh -c '... chown root:root "$2" ...'`: the sh carries the prefix.
priv_watch_exempt '^chown root:root .*/dynamic/\.zz-perm-restore-[0-9]+$' "chown inside a privileged sh -c"

# fakesudo: `test` runs as the shell builtin (the installer's many `priv test -e/-f/-d/-L/-s` probes), sparing an exec.
mkstub fakesudo <<'EOF'
case "${1:-}" in test) shift; test "$@"; exit ;; esac
exec "$@"
EOF

mkstub nosudo <<'EOF'
exit 1
EOF

# fakeasdeploy: stands in for `sudo -u deploy`. It runs the command, except where the sticky directory would stop a second
# uid: mv/rm touching dynamic.yml fail unless $STATE/deploy_can_<cmd> exists, touch fails with $STATE/deploy_no_create and
# rm of the probe file fails with $STATE/deploy_no_delete.
mkstub fakeasdeploy <<'EOF'
cmd="$1"
case "$cmd" in
  touch) [ ! -f "$STATE/deploy_no_create" ] || exit 1 ;;
  mv | rm)
    for a in "$@"; do
      case "$a" in */dynamic.yml) [ -f "$STATE/deploy_can_$cmd" ] || exit 1 ;; esac
    done
    [ "$cmd" != rm ] || [ ! -f "$STATE/deploy_no_delete" ] || exit 1 ;;
esac
exec "$@"
EOF

mkstub chown <<'EOF'
exit 0
EOF

# stat: real mode; owner root:root, except the token file (root:64321). A test lists "<basename> <uid:gid>" lines in
# $STATE/stat_override to change an owner. %g on the socket reports $STATE/docker_gid.
mkstub_bash stat <<'EOF'
fmt="$2"
path="${@: -1}"
base="$(basename "$path")"
if [ ! -e "$path" ] && [ ! -L "$path" ]; then exit 1; fi
ug="0:0"
[ "$base" != "cloudflared.token" ] || ug="0:64321"
[ "$base" != "dynamic" ] || ug="0:64330"
case "$base" in cloudflared.webhook | cloudflared-supervisor-blue | cloudflared-supervisor-green) ug="65532:65532" ;; esac
if [ -f "$STATE/stat_override" ]; then
  line="$(grep -F -- "$base " "$STATE/stat_override" | head -n1 || true)"
  [ -z "$line" ] || ug="${line##* }"
fi
case "$fmt" in
  '%g') if [ "$base" = "dsock" ]; then cat "$STATE/docker_gid"; else echo "${ug#*:}"; fi ;;
  '%u:%g %a') echo "$ug $(/usr/bin/stat -c '%a' -- "$path")" ;;
  '%u:%g %a %F') echo "$ug $(/usr/bin/stat -c '%a %F' -- "$path")" ;;
  *) /usr/bin/stat -c "$fmt" -- "$path" ;;
esac
EOF

# getent group 64321 / getent passwd: state files group_absent, group_members, passwd.
mkstub getent <<'EOF'
case "$1" in
  group)
    if [ "${2:-}" = "deploy" ]; then
      [ ! -f "$STATE/deploy_group_absent" ] || exit 2
      echo "deploy:x:64330:"
      exit 0
    fi
    if [ "${2:-}" = "64321" ] && [ ! -f "$STATE/group_absent" ]; then
      echo "cftoken:x:64321:$(cat "$STATE/group_members" 2>/dev/null)"
      exit 0
    fi
    if [ -z "${2:-}" ] && [ -f "$STATE/group_dup" ]; then
      echo "cftoken:x:64321:"
      echo "other:x:64321:claude"
      exit 0
    fi
    exit 2 ;;
  passwd) cat "$STATE/passwd" 2>/dev/null; exit 0 ;;
esac
exit 2
EOF

# date: the real one, except for the hold timestamp switches date_fail and date_bad.
mkstub date <<'EOF'
[ ! -f "$STATE/date_fail" ] || exit 1
if [ -f "$STATE/date_bad" ]; then echo "garbage"; exit 0; fi
exec /usr/bin/date "$@"
EOF

mkstub ssh <<'EOF'
cat > "$STATE/ssh_stdin"
exit 0
EOF

# docker: stateful. Install side: network ls/inspect/create, compose up/ps, port, inspect, exec nslookup.
# Live side: run/ps/exec (a curl that behaves like Traefik for the fixture hosts)/stop/start/logs/rm.
# Mutation switches are files in $STATE (see the live tests).
mkstub_bash docker <<'EOF'
S="$STATE"
sub="$1"
shift
friendly='<h1>This app is down or does not exist</h1>'
case "$sub" in
  network)
    case "$1" in
      ls)
        [ ! -f "$S/net_ls_fail" ] || exit 1
        case "$*" in
          *ingress-proxy*) [ ! -f "$S/legacy_network" ] || echo platform-ingress_ingress-proxy ;;
          *) [ ! -f "$S/network_exists" ] || echo platform ;;
        esac
        exit 0 ;;
      rm) [ ! -f "$S/net_rm_fail" ] || exit 1; rm -f "$S/legacy_network"; exit 0 ;;
      inspect) [ -f "$S/network_exists" ] || exit 1; cat "$S/network_desc" 2>/dev/null || echo "bridge false"; exit 0 ;;
      create) touch "$S/network_exists"; echo netid; exit 0 ;;
    esac
    exit 0 ;;
  compose)
    for a in "$@"; do
      case "$a" in
        up)
          [ ! -f "$S/up_fail" ] || exit 1
          # --remove-orphans removes a leftover socket-proxy container (unless the test says it stays)
          case "$*" in *--remove-orphans*) [ -f "$S/orphan_stays" ] || rm -f "$S/legacy_container" ;; esac
          # ... and the ps rows of every service listed in orphan_rows (an orphan connector row)
          case "$*" in
            *--remove-orphans*)
              if [ -f "$S/orphan_rows" ] && [ ! -f "$S/orphan_stays" ] && [ -f "$S/ps" ]; then
                awk -F'|' 'NR == FNR { gone[$1] = 1; next } !($2 in gone)' "$S/orphan_rows" "$S/ps" > "$S/ps.new" || true
                mv "$S/ps.new" "$S/ps"
              fi ;;
          esac
          touch "$S/stack_up"
          # a named connector in the up argv becomes running|healthy in the ps fixture (the only thing that changes ps
          # state on up); the no_up_flip switch disables it
          if [ ! -f "$S/no_up_flip" ]; then
            after=0
            for w in "$@"; do
              if [ "$after" = 1 ]; then
                case "$w" in
                  cloudflared*)
                    grep -v "|$w|" "$S/ps" > "$S/ps.new" || true
                    echo "platform-ingress-$w-1|$w|running|healthy" >> "$S/ps.new"
                    mv "$S/ps.new" "$S/ps" ;;
                esac
              fi
              [ "$w" != up ] || after=1
            done
          fi
          exit 0 ;;
        ps) [ ! -f "$S/ps_fail" ] || exit 1; [ -f "$S/stack_up" ] || exit 0; cat "$S/ps"; exit 0 ;;
      esac
    done
    exit 0 ;;
  port) cat "$S/port_$1" 2>/dev/null; exit 0 ;;
  inspect)
    fmt="$2"
    name="$3"
    [ ! -f "$S/inspect_fail_$name" ] || exit 1
    case "$fmt" in
      *Labels*) [ ! -f "$S/inspect_fail_labels_$name" ] || exit 1; cat "$S/labels_$name" 2>/dev/null ;;
      *Mounts*) [ ! -f "$S/inspect_fail_mounts_$name" ] || exit 1; cat "$S/mounts_$name" 2>/dev/null ;;
      *Networks*) cat "$S/networks_$name" 2>/dev/null ;;
      *Config.Env*) cat "$S/envcmd_$name" 2>/dev/null ;;
    esac
    exit 0 ;;
  run)
    name=""
    while [ $# -gt 0 ]; do
      case "$1" in --name) name="$2"; shift 2 ;; *) shift ;; esac
    done
    [ ! -f "$S/run_fail_$name" ] || exit 1
    touch "$S/created_$name"
    if [ -f "$S/bad_cid" ] && [ "$name" = "$(cat "$S/bad_cid")" ]; then echo "not-a-container-id"; exit 0; fi
    case "$name" in
      ingress-livetest) echo aaaaaaaaaaaa ;;
      ingress-livetest-sibling) echo bbbbbbbbbbbb ;;
      ingress-livetest-hostile) echo eeeeeeeeeeee ;;
      *) echo cccccccccccc ;;
    esac
    exit 0 ;;
  ps)
    all="$*"
    case "$all" in
      *label=platform.app=ingress-livetest*) [ ! -f "$S/ps_fail_label" ] || exit 1; cat "$S/live_existing_label" 2>/dev/null ;;
      *name=ingress-livetest*) [ ! -f "$S/ps_fail_name" ] || exit 1; cat "$S/live_existing_name" 2>/dev/null ;;
      *com.docker.compose.service=socket-proxy*) [ ! -f "$S/legacy_container" ] || echo ffffffffffff ;;
      *com.docker.compose.service=traefik*)
        [ ! -f "$S/ps_fail_traefik" ] || exit 1
        [ -f "$S/traefik_id_empty" ] || echo dddddddddddd ;;
    esac
    exit 0 ;;
  stop)
    [ "${*: -1}" = "ingress-livetest-hostile" ] && { [ ! -f "$S/hostile_stop_fail" ] || exit 1; exit 0; }
    touch "$S/stopped"; exit 0 ;;
  start)
    [ ! -f "$S/start_fail" ] || exit 1
    [ ! -f "$S/start_stale" ] || exit 0
    rm -f "$S/stopped" "$S/killed"; exit 0 ;;
  rm)
    for a in "$@"; do [ "$a" = "-f" ] || echo "$a" >> "$S/removed_ids"; done
    [ ! -f "$S/rm_fail" ] || exit 1
    rm -f "$S"/created_*
    exit 0 ;;
  logs)
    # Traefik's log: "--since <ts>" returns only the entries from the hold on (traefik_log_post); without it the whole
    # log. Stderr noise is emitted too, to prove the installer reads stdout only.
    since=""
    if [ "$1" = "--since" ]; then since="$2"; shift 2; fi
    case "$1" in
      dddddddddddd)
        [ ! -f "$S/tlog_fail" ] || exit 1
        echo "stderr-noise-from-traefik" >&2
        [ ! -f "$S/stderr_cf_line" ] || cat "$S/stderr_cf_line" >&2
        if [ -n "$since" ]; then cat "$S/traefik_log_post" 2>/dev/null; else cat "$S/traefik_log_pre" "$S/traefik_log_post" 2>/dev/null; fi ;;
      *) cat "$S/log_$1" 2>/dev/null ;;
    esac
    exit 0 ;;
  exec)
    name="$1"
    shift
    case "$name" in
      ingress-livetest)
        # the listener kill
        [ ! -f "$S/kill_fail" ] || exit 1
        touch "$S/killed"
        exit 0 ;;
      ingress-livetest-curl)
        shift # curl
        if [ -f "$S/kill_on_exec" ]; then
          n="$(cat "$S/exec_calls" 2>/dev/null || echo 0)"
          n=$((n + 1))
          echo "$n" > "$S/exec_calls"
          if [ "$n" -eq "$(cat "$S/kill_on_exec")" ]; then kill -TERM "$(cat "$S/installer_pid")"; exit 0; fi
        fi
        host=""
        fmt=""
        while [ $# -gt 1 ]; do
          case "$1" in
            -H) host="${2#Host: }"; shift 2 ;;
            -w) fmt=1; shift 2 ;;
            *) shift ;;
          esac
        done
        url="$1"
        rest="${url#http://}"
        hostport="${rest%%/*}"
        path="/${rest#*/}"
        port="${hostport##*:}"
        if [ "$port" != "80" ]; then exit "$(cat "$S/ping_rc" 2>/dev/null || echo 7)"; fi
        respond() { # code body
          printf '%s\n%s' "$2" "$1"
          exit 0
        }
        lower="$(printf '%s' "$path" | tr 'A-Z' 'a-z')"
        app_host="ingress-livetest.example.test"
        sib_host="ingress-livetest-sibling.example.test"
        # Traefik routes the fixture host only while its route file exists with the host rule (file provider).
        route="$INSTALL_INGRESS_ROOT/opt/platform/ingress/dynamic/app-ingress-livetest.yml"
        if [ "$host" = "$app_host" ] && [ -f "$S/created_ingress-livetest" ] && [ -f "$route" ] && grep -qF "Host(\`$app_host\`)" "$route"; then
          cp "$route" "$S/route_seen"
          if [ -f "$S/stopped" ]; then
            # the backend name no longer resolves: Bad Gateway with the friendly body (stop_503 simulates a lost route)
            if [ -f "$S/stop_503" ]; then respond 503 "$friendly"; fi
            respond 502 "$friendly"
          fi
          [ ! -f "$S/app_unrouted" ] || respond 404 "not found"
          case "$lower" in
            *jobs*)
              if [ -f "$S/jobs_leak" ]; then echo "url:$path" >> "$S/log_ingress-livetest"; respond 200 ok; fi
              ov="$(grep -F -- "$path " "$S/variant_override" 2>/dev/null | head -n1 || true)"
              if [ -n "$ov" ]; then
                code="${ov##* }"
                if [ "$code" = "503" ]; then respond 503 "$friendly"; fi
                respond "$code" "plain"
              fi
              case "$path" in
                /_jobs%*) respond 400 "Bad Request" ;;
              esac
              respond 503 "$friendly" ;;
          esac
          if [ -f "$S/killed" ] && [ ! -f "$S/kill_ineffective" ]; then
            if [ -f "$S/killed_503" ]; then respond 503 "$friendly"; fi
            respond 502 "$friendly"
          fi
          [ -f "$S/no_app_log" ] || echo "url:$path" >> "$S/log_ingress-livetest"
          respond 200 ok
        fi
        if [ "$host" = "ingress-livetest-hostile.example.test" ] && [ -f "$S/created_ingress-livetest-hostile" ]; then
          # labels route nothing: no route file, so the friendly 503 (hostile_routed simulates a Docker provider)
          if [ -f "$S/hostile_routed" ]; then echo "url:$path" >> "$S/log_ingress-livetest-hostile"; respond 200 ok; fi
          respond 503 "$friendly"
        fi
        if [ "$host" = "$sib_host" ]; then
          if [ -f "$S/sibling_routed" ]; then echo "url:$path" >> "$S/log_ingress-livetest-sibling"; respond 200 ok; fi
          respond 503 "$friendly"
        fi
        if [ -f "$S/unmatched_200" ]; then respond 200 ok; fi
        if [ -f "$S/no_friendly" ]; then respond 503 ""; fi
        respond 503 "$friendly" ;;
      *)
        # container DNS check
        exit "$(cat "$S/dns_rc" 2>/dev/null || echo 0)" ;;
    esac ;;
esac
exit 0
EOF

# ---- fixtures ----

TOKEN='FIXTURE-TUNNEL-TOKEN-NOT-A-REAL-SECRET-0123456789'
WEBHOOK='FIXTURE-WEBHOOK-NOT-A-REAL-URL-0123456789'
NAMES=(platform-ingress-cloudflared-blue-1 platform-ingress-cloudflared-green-1 platform-ingress-traefik-1 platform-ingress-down-page-1)
CF=platform-ingress-cloudflared-blue-1
GR=platform-ingress-cloudflared-green-1
TR=platform-ingress-traefik-1
DP=platform-ingress-down-page-1
PROBE_IP="$(t_ip4 203 0 113 7)"

# fresh: a clean root and clean state for the next scenario, all inputs valid.
fresh() {
  rm -rf "$T_TMP/root" "$STATE" "$T_TMP/dsock"
  mkdir -p "$T_TMP/root/etc/platform" "$STATE"
  t_reset_calls
  R="$T_TMP/root"
  printf '%s\n' "$TOKEN" > "$R/etc/platform/cloudflared.token"
  chmod 640 "$R/etc/platform/cloudflared.token"
  printf '%s\n' "$WEBHOOK" > "$R/etc/platform/cloudflared.webhook"
  chmod 600 "$R/etc/platform/cloudflared.webhook"
  printf '# comment\nPLATFORM_DOMAIN=example.test\n' > "$R/etc/platform/ingress.env"
  chmod 644 "$R/etc/platform/ingress.env"
  printf 'ACCESS_TEAM_DOMAIN=example.cloudflareaccess.com\nACCESS_AUD=%s\n' "$(printf '0%.0s' {1..64})" > "$R/etc/platform/access.env"
  chmod 644 "$R/etc/platform/access.env"
  : >"$T_TMP/dsock"
  echo 998 > "$STATE/docker_gid"
  printf '%s\n' 'root:x:0:0:root:/root:/bin/bash' 'admin:x:1000:1000::/home/admin:/bin/bash' 'claude:x:1002:1002::/home/claude:/usr/local/bin/claude-access' > "$STATE/passwd"
  printf '%s|cloudflared-blue|running|healthy\n%s|traefik|running|healthy\n%s|down-page|running|healthy\n' "$CF" "$TR" "$DP" > "$STATE/ps"
  local n
  for n in "${NAMES[@]}"; do
    printf 'com.docker.compose.project\ncom.docker.compose.service\n' > "$STATE/labels_$n"
    printf '/opt/platform/ingress/dynamic\n' > "$STATE/mounts_$n"
    printf 'platform\n' > "$STATE/networks_$n"
  done
  for n in "$CF" "$GR"; do
    printf '["TUNNEL_TOKEN_FILE=/run/cloudflared/token"] ["tunnel","--no-autoupdate","run"]\n' > "$STATE/envcmd_$n"
  done
  export INSTALL_INGRESS_ROOT="$R"
  export INSTALL_INGRESS_SUDO=fakesudo
  export INSTALL_INGRESS_AS_DEPLOY=fakeasdeploy
  export INSTALL_INGRESS_SOCKET="$T_TMP/dsock"
  export INSTALL_INGRESS_HEALTH_TIMEOUT=2
  export INSTALL_INGRESS_CONNECTOR_HEALTH_TIMEOUT=2
  export INSTALL_INGRESS_POLL=0.1
  export INSTALL_INGRESS_LIVE_SLEEP=0
  unset INSTALL_INGRESS_LIVE_LOCAL INSTALL_INGRESS_HOLD_TTY INSTALL_INGRESS_HOLD_TIMEOUT
}

ins() { run_cmd "$script" "$@"; }

# up_words: the service words of every logged `compose up -d --remove-orphans` call, one call per line.
up_words() { sed -n 's/^docker .* up -d --remove-orphans\(.*\)$/\1/p' "$CALL_LOG" | sed 's/^ *//'; }

# expect_up_names <label> <name>...: exactly one up call, whose service words (whole words) are exactly <name>... in
# order. A bare up (no service words) fails.
expect_up_names() {
  local label="$1" want got n
  shift
  want="$*"
  got="$(up_words)"
  n="$(grep -c . <<<"$got" || true)"
  if [ "$n" != "1" ]; then _fail "$label" "want one up call, got $n"
  elif [ -z "$got" ]; then _fail "$label" "bare up: no service names"
  elif [ "$got" = "$want" ]; then _pass
  else _fail "$label" "up named '$got', want '$want'"; fi
}

# expect_up_not <label> <name>: some up call exists and none names <name> as a whole word (and none is bare).
expect_up_not() {
  local label="$1" got line w
  got="$(up_words)"
  [ -n "$got" ] || { _fail "$label" "no up call with service names"; return 0; }
  while IFS= read -r line; do
    for w in $line; do
      [ "$w" != "$2" ] || { _fail "$label" "up names $2: $line"; return 0; }
    done
  done <<<"$got"
  _pass
}

# expect_no_up <label>: no compose up call at all.
expect_no_up() {
  if grep -qE ' up -d' "$CALL_LOG"; then _fail "$1" "an up call ran: $(grep -E ' up -d' "$CALL_LOG" | head -n1)"; else _pass; fi
}

# expect_no_forbidden_compose: no restart, --force-recreate or down (whole-word, so down-page does not match).
expect_no_forbidden_compose() {
  expect_calls_lacks "no compose restart" " restart"
  expect_calls_lacks "no --force-recreate" "--force-recreate"
  if grep -qE ' down( |$)' "$CALL_LOG"; then _fail "no compose down" "a down call ran"; else _pass; fi
}

no_docker_calls() { # label: no docker command ran, with or without privilege
  if grep -qE '^(fakesudo )?docker ' "$CALL_LOG"; then _fail "$1" "a docker command ran: $(grep -E '^(fakesudo )?docker ' "$CALL_LOG" | head -n1)"; else _pass; fi
}

REPO_COMPOSE="$ingress_src/compose.yaml"
REPO_DYNAMIC="$ingress_src/dynamic.yml"
REPO_INDEX="$ingress_src/down-page/index.html"
INST="/opt/platform/ingress"

# ---- usage ----

fresh
ins bogus
expect_rc "unknown argument is a usage error" 2
ins status --hold
expect_rc "--hold without --live is a usage error" 2
ins install --live
expect_rc "--live with install is a usage error" 2
ins verify --live
expect_rc "--live without --host is a usage error" 2
ins status --host -oProxyCommand=x
expect_rc "an option-looking --host is refused" 2
ins status --host
expect_rc "--host without a value is a usage error" 2
expect_out_has "--host without a value is named" "missing value for --host"
ins status --host ""
expect_rc "an empty --host value is a usage error" 2
INSTALL_INGRESS_HEALTH_TIMEOUT=abc ins install
expect_rc "a non-numeric health timeout is a usage error" 2
expect_out_has "the health timeout message names the variable" "INSTALL_INGRESS_HEALTH_TIMEOUT must be a whole number"
no_docker_calls "a bad health timeout runs no docker command"
ins --help
expect_rc "--help succeeds" 0
expect_out_has "--help shows the usage" "Usage: install-ingress.sh"
expect_out_lacks "--help stops before the code" "set -euo"

# streaming: the script itself goes over one ssh call
fresh
ins install --host alias
expect_rc "streaming install" 0
expect_calls_has "streams with bash -s" "ssh -o BatchMode=yes -- alias bash -s -- install"
expect_eq "streams this very script" "$(cmp -s "$STATE/ssh_stdin" "$script" && echo same)" "same"
# an ssh failure passes through with ssh's own status (the stub is restored right after)
mkstub ssh <<'EOF'
cat > /dev/null
exit 255
EOF
ins status --host alias
expect_rc "an unreachable host passes ssh's status 255 through" 255
mkstub ssh <<'EOF'
cat > "$STATE/ssh_stdin"
exit 0
EOF

# no usable privilege
fresh
INSTALL_INGRESS_SUDO=nosudo ins install
expect_rc "install without privilege" 1
expect_out_has "names the missing privilege" "no usable privilege"
no_docker_calls "no privilege: no docker command"

# ---- precondition failures: rc 1, a message naming the cause, no secret, no docker command ----

precond() { # label, setup function, expected message
  fresh
  "$2"
  ins install
  expect_rc "precondition: $1" 1
  expect_out_has "precondition message: $1" "$3"
  expect_out_lacks "precondition output never shows the token: $1" "$TOKEN"
  no_docker_calls "precondition runs no docker command: $1"
  expect_eq "precondition installs nothing: $1" "$(find "$R/opt" 2>/dev/null | wc -l)" "0"
  expect_eq "precondition creates no state dir: $1" "$(find "$R/var/lib" -maxdepth 1 -name 'cloudflared-supervisor-*' 2>/dev/null | wc -l)" "0"
  expect_out_lacks "precondition output never shows the webhook value: $1" "$WEBHOOK"
}
c_wh_missing() { rm "$R/etc/platform/cloudflared.webhook"; }
c_wh_empty() { : > "$R/etc/platform/cloudflared.webhook"; }
c_wh_symlink() { mv "$R/etc/platform/cloudflared.webhook" "$R/etc/platform/real.webhook"; ln -s real.webhook "$R/etc/platform/cloudflared.webhook"; }
c_wh_dir() { rm "$R/etc/platform/cloudflared.webhook"; mkdir "$R/etc/platform/cloudflared.webhook"; }
c_wh_owner_root() { echo "cloudflared.webhook 0:0" > "$STATE/stat_override"; }
c_wh_owner_user() { echo "cloudflared.webhook 1000:1000" > "$STATE/stat_override"; }
c_wh_mode_0640() { chmod 640 "$R/etc/platform/cloudflared.webhook"; }
c_wh_mode_0644() { chmod 644 "$R/etc/platform/cloudflared.webhook"; }
c_wh_mode_0400() { chmod 400 "$R/etc/platform/cloudflared.webhook"; }
c_wh_mode_0660() { chmod 660 "$R/etc/platform/cloudflared.webhook"; }
c_tok_missing() { rm "$R/etc/platform/cloudflared.token"; }
c_tok_empty() { : > "$R/etc/platform/cloudflared.token"; }
c_tok_blank() { printf ' \n\n' > "$R/etc/platform/cloudflared.token"; }
c_tok_owner() { echo "cloudflared.token 1000:64321" > "$STATE/stat_override"; }
c_tok_group() { echo "cloudflared.token 0:0" > "$STATE/stat_override"; }
c_tok_mode_0600() { chmod 600 "$R/etc/platform/cloudflared.token"; }
c_tok_mode_0644() { chmod 644 "$R/etc/platform/cloudflared.token"; }
c_tok_mode_0400() { chmod 400 "$R/etc/platform/cloudflared.token"; }
c_tok_mode_0660() { chmod 660 "$R/etc/platform/cloudflared.token"; }
c_tok_symlink() { mv "$R/etc/platform/cloudflared.token" "$R/etc/platform/real.token"; ln -s real.token "$R/etc/platform/cloudflared.token"; }
c_env_missing() { rm "$R/etc/platform/ingress.env"; }
c_env_gw() { chmod 664 "$R/etc/platform/ingress.env"; }
c_env_ww() { chmod 666 "$R/etc/platform/ingress.env"; }
c_env_owner() { echo "ingress.env 1000:0" > "$STATE/stat_override"; }
c_dom_missing() { printf '# nothing\n' > "$R/etc/platform/ingress.env"; }
c_dom_twice() { printf 'PLATFORM_DOMAIN=example.test\nPLATFORM_DOMAIN=other.test\n' > "$R/etc/platform/ingress.env"; }
c_dom_upper() { printf 'PLATFORM_DOMAIN=Example.Test\n' > "$R/etc/platform/ingress.env"; }
c_dom_single() { printf 'PLATFORM_DOMAIN=localhost\n' > "$R/etc/platform/ingress.env"; }
c_dom_under() { printf 'PLATFORM_DOMAIN=a_b.example.test\n' > "$R/etc/platform/ingress.env"; }
c_dom_quote() { printf 'PLATFORM_DOMAIN="example.test"\n' > "$R/etc/platform/ingress.env"; }
c_dom_dot() { printf 'PLATFORM_DOMAIN=example.test.\n' > "$R/etc/platform/ingress.env"; }
c_dom_space() { printf 'PLATFORM_DOMAIN=example.test \n' > "$R/etc/platform/ingress.env"; }
c_dom_empty() { printf 'PLATFORM_DOMAIN=\n' > "$R/etc/platform/ingress.env"; }
c_grp_absent() { touch "$STATE/group_absent"; }
c_grp_member() { echo "claude" > "$STATE/group_members"; }
c_grp_primary() { echo 'svc:x:1100:64321::/home/svc:/bin/false' >> "$STATE/passwd"; }
c_grp_docker() { echo 64321 > "$STATE/docker_gid"; }
c_grp_noaccts() { : > "$STATE/passwd"; }
precond "token file missing" c_tok_missing "token file missing"
precond "token file empty" c_tok_empty "token file is empty"
precond "token file blank" c_tok_blank "no non-blank content"
precond "token file wrong owner" c_tok_owner "uid:gid/mode is '1000:64321 640'"
precond "token file wrong group" c_tok_group "uid:gid/mode is '0:0 640'"
precond "token file mode 0600" c_tok_mode_0600 "uid:gid/mode is '0:64321 600'"
precond "token file mode 0644" c_tok_mode_0644 "uid:gid/mode is '0:64321 644'"
precond "token file mode 0400" c_tok_mode_0400 "uid:gid/mode is '0:64321 400'"
precond "token file mode 0660" c_tok_mode_0660 "uid:gid/mode is '0:64321 660'"
precond "token file is a symlink" c_tok_symlink "token file is a symlink"
precond "webhook file missing" c_wh_missing "webhook file missing"
precond "webhook file empty" c_wh_empty "webhook file is empty"
precond "webhook file is a symlink" c_wh_symlink "webhook file is a symlink"
precond "webhook file is a directory" c_wh_dir "webhook file is not a regular file"
precond "webhook file owner root" c_wh_owner_root "uid:gid/mode is '0:0 600'"
precond "webhook file owner 1000" c_wh_owner_user "uid:gid/mode is '1000:1000 600'"
precond "webhook file mode 0640" c_wh_mode_0640 "uid:gid/mode is '65532:65532 640'"
precond "webhook file mode 0644" c_wh_mode_0644 "uid:gid/mode is '65532:65532 644'"
precond "webhook file mode 0400" c_wh_mode_0400 "uid:gid/mode is '65532:65532 400'"
precond "webhook file mode 0660" c_wh_mode_0660 "uid:gid/mode is '65532:65532 660'"
fresh
c_wh_missing
ins install
expect_out_has "missing webhook prints the install instruction" "sudo install -m 0600 -o 65532 -g 65532 /dev/null /etc/platform/cloudflared.webhook"
precond "env file missing" c_env_missing "ingress env file missing"
precond "env file group writable" c_env_gw "group or world writable"
precond "env file world writable" c_env_ww "group or world writable"
precond "env file not root owned" c_env_owner "not owned by root"
precond "domain missing" c_dom_missing "exactly one PLATFORM_DOMAIN="
precond "domain twice" c_dom_twice "exactly one PLATFORM_DOMAIN="
precond "domain uppercase" c_dom_upper "not a lowercase DNS name"
precond "domain single label" c_dom_single "not a lowercase DNS name"
precond "domain underscore" c_dom_under "not a lowercase DNS name"
precond "domain quoted" c_dom_quote "not a lowercase DNS name"
precond "domain trailing dot" c_dom_dot "not a lowercase DNS name"
precond "domain trailing space" c_dom_space "not a lowercase DNS name"
precond "domain empty" c_dom_empty "not a lowercase DNS name"
precond "token group does not resolve" c_grp_absent "no group with gid 64321 exists"
precond "token group has a member" c_grp_member "has members"
precond "token gid is an account's primary gid" c_grp_primary "an account's primary group"
precond "token gid equals the docker gid" c_grp_docker "the Docker socket's group"
precond "accounts cannot be listed" c_grp_noaccts "cannot list accounts"
c_grp_dup() { touch "$STATE/group_dup"; }
precond "a second group entry shares the token gid" c_grp_dup "more than one group entry carries gid 64321"
expect_out_has "a second group entry with a member is reported too" "a group entry with gid 64321 has members; it must have none"
fresh
rm "$R/etc/platform/cloudflared.token"
ins install
expect_out_has "missing token prints the exact chown instruction" "sudo chown root:64321 /etc/platform/cloudflared.token"
expect_out_has "missing token prints the chmod instruction" "sudo chmod 0640 /etc/platform/cloudflared.token"
expect_out_has "the instructions create the group at the fixed gid" "groupadd --gid 64321"
expect_out_has "the instructions explain the domain value" "PLATFORM_DOMAIN="
fresh
ins install
expect_calls_lacks "the installer never edits the group database" "groupadd"
expect_calls_lacks "the installer never edits accounts" "useradd"

# ---- install: happy path, exact argv ----

fresh
ins install
expect_rc "install on a clean host" 0
expect_out_has "install reports the placed compose file" "changed: $R$INST/compose.yaml"
expect_out_has "install reports done" "install-ingress: done"
expect_out_lacks "install never prints the token" "$TOKEN"
expect_eq "compose.yaml is the tracked source, byte for byte" "$(cmp -s "$R$INST/compose.yaml" "$REPO_COMPOSE" && echo same)" "same"
expect_eq "dynamic.yml lands in the mounted dynamic/ directory" "$(cmp -s "$R$INST/dynamic/dynamic.yml" "$REPO_DYNAMIC" && echo same)" "same"
expect_eq "index.html lands in down-page/" "$(cmp -s "$R$INST/down-page/index.html" "$REPO_INDEX" && echo same)" "same"
expect_eq "no docker-gid.env is written" "$([ -e "$R$INST/docker-gid.env" ] && echo present || echo absent)" "absent"
expect_eq "compose.yaml mode" "$(stat -c %a "$R$INST/compose.yaml")" "644"
expect_calls_has "files are chowned to root" "chown root:root $R$INST/compose.yaml.new"
expect_calls_has "exact network create argv (bridge, IPv6 off)" "docker network create --driver bridge --ipv6=false platform"
expect_calls_has "exact compose up argv (named services)" "docker compose -p platform-ingress -f $R$INST/compose.yaml --env-file $R/etc/platform/ingress.env up -d --remove-orphans traefik down-page cloudflared-blue"
expect_out_has "install logs which services up named" "changed: stack started (up: traefik down-page cloudflared-blue)"
expect_up_names "a clean host starts traefik, down-page and blue only" traefik down-page cloudflared-blue
expect_no_forbidden_compose
expect_calls_has "container health is polled through compose ps" "ps --all --format"
for bad in iptables ip6tables nft ufw docker-user.rules firewall; do
  expect_calls_lacks "install never touches the firewall ($bad)" "$bad"
done
expect_calls_lacks "install does not touch /etc/group or accounts" "usermod"

expect_eq "install leaves the webhook bytes identical" "$(printf '%s\n' "$WEBHOOK" | cmp -s - "$R/etc/platform/cloudflared.webhook" && echo same)" "same"
expect_out_lacks "install never prints the webhook value" "$WEBHOOK"
expect_calls_lacks "the call log never holds the webhook value" "$WEBHOOK"
expect_calls_lacks "install never writes the webhook path" "cloudflared.webhook.new"
for rd in cat head tail grep; do
  expect_calls_lacks "install never reads the webhook with $rd" "$rd $R/etc/platform/cloudflared.webhook"
done
for sd in blue green; do
  expect_out_has "install creates the $sd state dir" "changed: $R/var/lib/cloudflared-supervisor-$sd/"
  expect_calls_has "the $sd state dir is chowned to the container user" "chown 65532:65532 $R/var/lib/cloudflared-supervisor-$sd"
  expect_eq "the $sd state dir mode is 755" "$(stat -c %a "$R/var/lib/cloudflared-supervisor-$sd")" "755"
done
expect_eq "both state dirs are chowned before the first compose call" "$(awk '/^chown 65532:65532/ {c++} /docker compose/ {print c; exit}' "$CALL_LOG")" "2"

# a second run changes nothing
t_reset_calls
ins install
expect_rc "second install" 0
expect_out_lacks "second install changes nothing" "changed:"
expect_out_has "second install: compose.yaml already" "already: $R$INST/compose.yaml"
expect_out_has "second install: dynamic.yml already" "already: $R$INST/dynamic/dynamic.yml"
expect_out_has "second install: index.html already" "already: $R$INST/down-page/index.html"
expect_out_has "second install: no gid file already" "already: no $INST/docker-gid.env"
expect_out_has "second install: no retired network already" "already: no platform-ingress_ingress-proxy network"
expect_out_has "second install: network already" "already: network platform"
expect_calls_lacks "second install: no compose up" " up -d"
expect_calls_lacks "second install: no network create" "network create"
expect_calls_lacks "second install: no copy" "fakesudo cp"
expect_calls_lacks "second install: no move" "fakesudo mv"
expect_calls_lacks "second install: no stop, restart or removal" "docker rm"
expect_out_has "second install: blue state dir already" "already: $R/var/lib/cloudflared-supervisor-blue/"
expect_out_has "second install: green state dir already" "already: $R/var/lib/cloudflared-supervisor-green/"

# drifted state dirs are repaired (mode 0700, owner 0:0), never deleted
chmod 700 "$R/var/lib/cloudflared-supervisor-blue"
echo "cloudflared-supervisor-green 0:0" > "$STATE/stat_override"
touch "$R/var/lib/cloudflared-supervisor-blue/keep"
t_reset_calls
ins install
expect_rc "install repairs drifted state dirs" 0
expect_out_has "a repair on a host with a running connector logs the connector-free up" "changed: stack started (up: traefik down-page)"
expect_up_names "a repair on a host with a running connector names no connector" traefik down-page
expect_out_has "the drifted blue state dir is repaired" "changed: $R/var/lib/cloudflared-supervisor-blue/"
expect_out_has "the wrongly owned green state dir is repaired" "changed: $R/var/lib/cloudflared-supervisor-green/"
expect_eq "the repaired blue state dir is mode 755" "$(stat -c %a "$R/var/lib/cloudflared-supervisor-blue")" "755"
expect_eq "a repair never empties a state dir" "$([ -e "$R/var/lib/cloudflared-supervisor-blue/keep" ] && echo kept || echo lost)" "kept"
rm -f "$STATE/stat_override"

# a symlinked state dir is refused before any docker call
fresh
mkdir -p "$R/var/lib/elsewhere"
ln -s elsewhere "$R/var/lib/cloudflared-supervisor-blue"
ins install
expect_rc "a symlinked state dir is refused" 1
expect_out_has "the symlinked state dir is named" "state directory is a symlink"
no_docker_calls "a symlinked state dir runs no docker command"

# a symlinked parent of the state dirs is refused before any docker call
fresh
mkdir -p "$R/var/real-lib"
rm -rf "$R/var/lib"
ln -s real-lib "$R/var/lib"
ins install
expect_rc "a symlinked state dir parent is refused" 1
expect_out_has "the symlinked state dir parent is named" "state directory parent is a symlink"
no_docker_calls "a symlinked state dir parent runs no docker command"

# ---- installer stamp ----
STAMP_PATH="$R/opt/platform/stamps/ingress"
STAMP_VALUE="$(sed -n 's/^readonly INSTALLER_STAMP=//p' "$script")"
fresh
ins install
expect_rc "stamp: fresh install succeeds" 0
if [[ "$STAMP_VALUE" =~ ^[0-9a-f]{16}$ ]]; then _pass; else _fail "the installer carries a 16-hex stamp" "$STAMP_VALUE"; fi
expect_eq "stamp file holds the installer stamp and a newline" "$(od -An -c "$STAMP_PATH" | tr -d ' \n')" "$(printf '%s\n' "$STAMP_VALUE" | od -An -c | tr -d ' \n')"
expect_eq "stamp file mode" "$(stat -c %a "$STAMP_PATH")" "644"
expect_eq "stamps dir mode" "$(stat -c %a "$(dirname "$STAMP_PATH")")" "755"
expect_calls_has "stamp is chowned root:root before the rename" "chown root:root $STAMP_PATH.new"
expect_calls_has "stamps directory chown root:root" "chown root:root $(dirname "$STAMP_PATH")"
# the stamp is written after every other placed file: its mv is the last mv in the call log
last_mv="$(grep -n '^fakesudo mv -f' "$CALL_LOG" | tail -n1 | cut -d: -f2-)"
expect_eq "the stamp is the last file placed" "$last_mv" "fakesudo mv -f -- $STAMP_PATH.new $STAMP_PATH"
# second install: already, nothing changes
t_reset_calls
ins install
expect_out_has "stamp: second install reports already" "already: $STAMP_PATH"
expect_out_lacks "stamp: second install changes nothing" "changed:"
# every payload matches but the stamp is missing: the no-op path still writes it, without touching the stack
rm -f "$STAMP_PATH"
t_reset_calls
ins install
expect_rc "stamp: install with only the stamp missing succeeds" 0
expect_out_has "stamp: the missing stamp is written" "changed: $STAMP_PATH"
expect_eq "stamp: rewritten stamp content" "$(cat "$STAMP_PATH")" "$STAMP_VALUE"
expect_calls_lacks "stamp: a missing stamp does not recreate the stack" " up -d"
expect_calls_lacks "stamp: a missing stamp makes no compose up call" "compose up"
expect_out_lacks "stamp: a missing stamp does not report a changed stack" "changed: stack"
# a stamp with different content is replaced
printf 'ffffffffffffffff\n' > "$STAMP_PATH"
ins install
expect_out_has "stamp: a different stamp is replaced" "changed: $STAMP_PATH"
expect_eq "stamp: replaced stamp content" "$(cat "$STAMP_PATH")" "$STAMP_VALUE"
# verify: passes when it matches, FAILs for a wrong or missing stamp
ins verify
expect_rc "stamp: verify passes with a matching stamp" 0
expect_out_has "stamp: verify reports the matching stamp" "PASS: installer stamp matches this installer"
printf '%s\n\n' "$STAMP_VALUE" > "$STAMP_PATH"
ins verify
expect_rc "stamp: verify fails for a stamp with an extra trailing blank line" 1
expect_out_has "stamp: verify names the padded stamp" "stamp $STAMP_PATH differs from this installer (run install)"
printf '%s' "$STAMP_VALUE" > "$STAMP_PATH"
ins verify
expect_rc "stamp: verify fails for a stamp without its newline" 1
printf 'ffffffffffffffff\n' > "$STAMP_PATH"
ins verify
expect_rc "stamp: verify fails for a wrong stamp" 1
expect_out_has "stamp: verify names the wrong stamp" "stamp $STAMP_PATH differs from this installer (run install)"
rm -f "$STAMP_PATH"
ins verify
expect_rc "stamp: verify fails for a missing stamp" 1
expect_out_has "stamp: verify names the missing stamp" "stamp $STAMP_PATH differs from this installer (run install)"
# a failed install (compose up fails) leaves the previous stamp untouched
fresh
mkdir -p "$(dirname "$STAMP_PATH")"
printf 'ffffffffffffffff\n' > "$STAMP_PATH"
touch "$STATE/up_fail"
ins install
expect_rc "stamp: failed install exits non-zero" 1
expect_eq "stamp: a failed install leaves the old stamp" "$(cat "$STAMP_PATH")" "ffffffffffffffff"
fresh
touch "$STATE/up_fail"
ins install
if [ -e "$STAMP_PATH" ]; then _fail "a failed first install writes no stamp"; else _pass; fi
# the stamp is written only after wait_healthy: an unhealthy stack leaves the old stamp, or none
fresh
mkdir -p "$(dirname "$STAMP_PATH")"
printf 'ffffffffffffffff\n' > "$STAMP_PATH"
printf '%s|cloudflared-blue|running|healthy\n%s|traefik|running|unhealthy\n%s|down-page|running|healthy\n' "$CF" "$TR" "$DP" > "$STATE/ps"
INSTALL_INGRESS_HEALTH_TIMEOUT=1 ins install
expect_rc "stamp: an unhealthy stack fails the install" 1
expect_out_has "stamp: the unhealthy container is named" "$TR is unhealthy"
expect_eq "stamp: an unhealthy install leaves the old stamp" "$(cat "$STAMP_PATH")" "ffffffffffffffff"
fresh
printf '%s|cloudflared-blue|running|healthy\n%s|traefik|running|unhealthy\n%s|down-page|running|healthy\n' "$CF" "$TR" "$DP" > "$STATE/ps"
INSTALL_INGRESS_HEALTH_TIMEOUT=1 ins install
expect_rc "stamp: an unhealthy first install fails" 1
if [ -e "$STAMP_PATH" ]; then _fail "an unhealthy first install writes no stamp"; else _pass; fi
# verify: a symlink to a file with the correct content is not a valid stamp
fresh
ins install
expect_rc "stamp: install before the symlink case succeeds" 0
printf '%s\n' "$STAMP_VALUE" > "$R/stamp-real"
rm -f "$STAMP_PATH"
ln -s "$R/stamp-real" "$STAMP_PATH"
ins verify
expect_rc "stamp: verify fails for a symlinked stamp with the right content" 1
expect_out_has "stamp: verify names the symlinked stamp" "stamp $STAMP_PATH differs from this installer (run install)"

# an upgrade from the socket-proxy layout: the retired docker-gid.env and ingress-proxy network are removed, the stack
# is brought up with --remove-orphans (which removes the live socket-proxy container), all logged, idempotent
fresh
ins install
mkdir -p "$R$INST"
echo "DOCKER_GID=998" > "$R$INST/docker-gid.env"
touch "$STATE/legacy_network" "$STATE/legacy_container"
t_reset_calls
ins install
expect_rc "install over the socket-proxy layout" 0
expect_out_has "the retired gid file removal is logged" "changed: removed retired $INST/docker-gid.env"
expect_out_has "the retired network removal is logged" "changed: removed retired network platform-ingress_ingress-proxy"
expect_eq "the retired gid file is gone" "$([ -e "$R$INST/docker-gid.env" ] && echo present || echo absent)" "absent"
expect_eq "the retired network is gone" "$([ -e "$STATE/legacy_network" ] && echo present || echo absent)" "absent"
expect_eq "the socket-proxy container is gone" "$([ -e "$STATE/legacy_container" ] && echo present || echo absent)" "absent"
expect_calls_has "the upgrade brings the stack up with --remove-orphans" " up -d --remove-orphans"
expect_up_names "the upgrade names no connector (one is running)" traefik down-page
expect_calls_has "the retired network is removed with docker network rm" "docker network rm platform-ingress_ingress-proxy"
t_reset_calls
ins install
expect_rc "install after the upgrade" 0
expect_out_lacks "a second install after the upgrade changes nothing" "changed:"
expect_calls_lacks "no second network removal" "network rm"

# a leftover socket-proxy container alone (nothing else changed) still forces the stack up so it is removed
touch "$STATE/legacy_container"
t_reset_calls
ins install
expect_rc "install with only a leftover socket-proxy container" 0
expect_calls_has "a leftover socket-proxy container forces compose up" " up -d --remove-orphans"
expect_eq "the leftover container is removed" "$([ -e "$STATE/legacy_container" ] && echo present || echo absent)" "absent"
# ... and an install that cannot remove it fails loudly
touch "$STATE/legacy_container" "$STATE/orphan_stays"
ins install
expect_rc "a socket-proxy container that survives compose up fails the install" 1
expect_out_has "the surviving socket-proxy container is named" "a socket-proxy container still exists after compose up"
rm -f "$STATE/legacy_container" "$STATE/orphan_stays"

# a stack that is down is started even when no file changed
rm "$STATE/stack_up"
t_reset_calls
ins install
expect_calls_has "a stopped stack is started again" " up -d"
expect_up_names "a stopped stack (no connector present) starts blue only" traefik down-page cloudflared-blue

# network exists but wrong
wrong_net() {
  fresh
  touch "$STATE/network_exists"
  echo "$1" > "$STATE/network_desc"
  ins install
  expect_rc "network exists as '$1'" 1
  expect_out_has "wrong network names the cause: $1" "exists but is '$1'"
  expect_calls_lacks "wrong network is not recreated: $1" "network create"
  expect_calls_lacks "wrong network: the stack is not started: $1" " up -d"
}
wrong_net "bridge true"
wrong_net "overlay false"
wrong_net "macvlan false"
fresh
touch "$STATE/network_exists"
ins install
expect_rc "an existing correct network is reused" 0
expect_calls_lacks "an existing correct network is not recreated" "network create"
fresh
touch "$STATE/net_ls_fail"
ins install
expect_rc "docker network ls failing" 1
expect_out_has "docker network ls failure is named" "cannot list docker networks"
fresh
touch "$STATE/up_fail"
ins install
expect_rc "compose up failing" 1
expect_out_has "compose up failure is named" "docker compose up failed"

# bounded health wait
fresh
printf '%s|cloudflared-blue|running|healthy\n%s|traefik|running|unhealthy\n%s|down-page|running|healthy\n' "$CF" "$TR" "$DP" > "$STATE/ps"
start=$SECONDS
INSTALL_INGRESS_HEALTH_TIMEOUT=1 ins install
elapsed=$((SECONDS - start))
expect_rc "stack never healthy" 1
expect_out_has "unhealthy container is named" "$TR is unhealthy"
expect_out_lacks "healthy containers are not named" "$CF is"
if [ "$elapsed" -le 8 ]; then _pass; else _fail "the health wait is bounded" "took ${elapsed}s with a 1s timeout"; fi
fresh
printf '%s|cloudflared-blue|running|healthy\n%s|traefik|running|starting\n' "$CF" "$TR" > "$STATE/ps"
INSTALL_INGRESS_HEALTH_TIMEOUT=1 ins install
expect_rc "a missing container is not healthy" 1
expect_out_has "a missing container is named" "service down-page has no container"
expect_out_has "a starting container is named" "$TR is starting"

# ---- token gid constant equals the compose group_add ----

gid_mismatch() { # script path: prints MISMATCH lines when the two numbers differ
  local file="$1" const gids g count=0
  const="$(sed -n 's/^readonly TOKEN_GID=\([0-9][0-9]*\)$/\1/p' "$file")"
  # one gid per connector service (-blue, -green): a mismatch in any one fails
  gids="$(awk '/^payload_compose_yaml\(\)/ { on = 1 } on && /^  [a-z-]+:$/ { cf = ($0 ~ /^  cloudflared-(blue|green):$/); ga = 0 } on && cf && /group_add:/ { ga = 1; next } on && cf && ga && /^ *- "[0-9]+"$/ { gsub(/[^0-9]/, ""); print; ga = 0 }' "$file")"
  for g in $gids; do
    count=$((count + 1))
    [ "$const" = "$g" ] || echo "MISMATCH: TOKEN_GID=$const but compose group_add=$g"
  done
  if [ -z "$const" ] || [ "$count" -ne 2 ]; then echo "MISMATCH: cannot read the gid constant ($const) or both connector group_add gids ($count read)"; fi
}
expect_eq "the token gid constant equals the compose group_add gid" "$(gid_mismatch "$script")" ""
sed 's/^readonly TOKEN_GID=64321$/readonly TOKEN_GID=64322/' "$script" > "$T_TMP/mut-const.sh"
expect_out_has_text "$(gid_mismatch "$T_TMP/mut-const.sh")" "MISMATCH: TOKEN_GID=64322 but compose group_add=64321" "mutation: changing the constant fails the gid check"
sed 's/^      - "64321"$/      - "64399"/' "$script" > "$T_TMP/mut-compose.sh"
expect_out_has_text "$(gid_mismatch "$T_TMP/mut-compose.sh")" "MISMATCH: TOKEN_GID=64321 but compose group_add=64399" "mutation: changing the embedded compose group_add fails the gid check"
sed '/^  cloudflared-green:$/,/^      - "64321"$/ s/^      - "64321"$/      - "64399"/' "$script" > "$T_TMP/mut-green.sh"
expect_out_has_text "$(gid_mismatch "$T_TMP/mut-green.sh")" "MISMATCH: TOKEN_GID=64321 but compose group_add=64399" "mutation: a group_add mismatch in cloudflared-green alone fails the gid check"
expect_eq "mutation: the green-only mutation leaves exactly one mismatch" "$(gid_mismatch "$T_TMP/mut-green.sh" | grep -c MISMATCH)" "1"
expect_eq "the tracked compose.yaml also carries the same group_add gid" "$(grep -c '^      - "64321"$' "$REPO_COMPOSE")" "2"

# ---- status / verify ----

installed() { fresh; ins install; t_reset_calls; }

installed
ins status
expect_rc "status after install" 0
expect_out_lacks "a clean status has no FAIL" "FAIL"
expect_out_has "a clean status says so" "all checks passed"
ins verify
expect_rc "verify after install" 0
expect_out_lacks "verify output never has the token" "$TOKEN"

# status never exits non-zero, verify exits 1 on each failing check, and the message names the cause
vcase() { # label, setup function, expected FAIL fragment
  installed
  "$2"
  ins status
  expect_rc "status stays rc 0: $1" 0
  expect_out_has "status shows the failure: $1" "$3"
  ins verify
  expect_rc "verify fails: $1" 1
  expect_out_has "verify names the cause: $1" "$3"
  expect_out_lacks "verify never prints the token: $1" "$TOKEN"
  expect_out_lacks "verify never prints the webhook value: $1" "$WEBHOOK"
}
v_port() { echo "8080/tcp" > "$STATE/port_$TR"; }
v_sock_traefik() { printf '/var/run/docker.sock\n' > "$STATE/mounts_$TR"; }
v_sock_other() { printf '/var/run/docker.sock\n' > "$STATE/mounts_$DP"; }
v_docker_env() { printf 'TRAEFIK_PROVIDERS_DOCKER_ENDPOINT=tcp://x:2375\n' > "$STATE/envcmd_$TR"; }
v_legacy_container() { touch "$STATE/legacy_container"; }
v_legacy_network() { touch "$STATE/legacy_network"; }
v_legacy_gid_file() { echo "DOCKER_GID=998" > "$R$INST/docker-gid.env"; }
v_label() { printf 'platform.app\n' > "$STATE/labels_$DP"; }
v_unhealthy() { printf '%s|cloudflared-blue|running|healthy\n%s|traefik|running|unhealthy\n%s|down-page|running|healthy\n' "$CF" "$TR" "$DP" > "$STATE/ps"; }
v_exited() { printf '%s|cloudflared-blue|exited|\n%s|traefik|running|healthy\n%s|down-page|running|healthy\n' "$CF" "$TR" "$DP" > "$STATE/ps"; }
v_no_net() { rm "$STATE/network_exists"; }
v_net_v6() { echo "bridge true" > "$STATE/network_desc"; }
v_token_env() { printf '["TUNNEL_TOKEN=%s"] ["tunnel"]\n' "$TOKEN" > "$STATE/envcmd_$CF"; }
v_token_cmd() { printf '["A=b"] ["tunnel","--token","%s","run"]\n' "$TOKEN" > "$STATE/envcmd_$CF"; }
v_group_member() { echo "claude" > "$STATE/group_members"; }
v_traefik_net() { printf 'other\n' > "$STATE/networks_$TR"; }
v_dns() { echo 1 > "$STATE/dns_rc"; }
v_drift() { echo "# drift" >> "$R$INST/compose.yaml"; }
v_mode() { chmod 600 "$R$INST/dynamic/dynamic.yml"; }
v_missing_file() { rm "$R$INST/down-page/index.html"; }
v_ps_fail() { touch "$STATE/ps_fail"; }
v_token_perm() { chmod 600 "$R/etc/platform/cloudflared.token"; }
v_wh_mode() { chmod 640 "$R/etc/platform/cloudflared.webhook"; }
v_wh_owner() { echo "cloudflared.webhook 0:0" > "$STATE/stat_override"; }
v_wh_missing() { rm "$R/etc/platform/cloudflared.webhook"; }
v_sd_missing() { rmdir "$R/var/lib/cloudflared-supervisor-green"; }
v_sd_owner() { echo "cloudflared-supervisor-blue 0:0" > "$STATE/stat_override"; }
v_wh_empty() { : > "$R/etc/platform/cloudflared.webhook"; }
v_sd_symlink() { mv "$R/var/lib/cloudflared-supervisor-blue" "$R/var/lib/real-blue"; ln -s real-blue "$R/var/lib/cloudflared-supervisor-blue"; }
vcase "the webhook file is empty" v_wh_empty "webhook file: webhook file is empty"
vcase "a state dir is a symlink" v_sd_symlink "state directory is a symlink: /var/lib/cloudflared-supervisor-blue"
vcase "the webhook mode drifted" v_wh_mode "webhook file: webhook file uid:gid/mode is '65532:65532 640'"
vcase "the webhook owner drifted" v_wh_owner "webhook file: webhook file uid:gid/mode is '0:0 600'"
vcase "the webhook file is missing" v_wh_missing "webhook file: webhook file missing"
vcase "a state dir is missing" v_sd_missing "state directory missing: /var/lib/cloudflared-supervisor-green"
vcase "a state dir has the wrong owner" v_sd_owner "state directory /var/lib/cloudflared-supervisor-blue uid:gid/mode is '0:0 755'"
vcase "a container publishes a port" v_port "FAIL: $TR publishes a port"
vcase "traefik mounts the docker socket" v_sock_traefik "FAIL: $TR mounts the Docker socket"
vcase "another container mounts the docker socket" v_sock_other "FAIL: $DP mounts the Docker socket"
vcase "traefik has a Docker provider variable" v_docker_env "FAIL: $TR has a TRAEFIK_PROVIDERS_DOCKER_* variable"
vcase "a socket-proxy container still exists" v_legacy_container "no retired socket-proxy pieces: a socket-proxy container still exists"
vcase "the retired ingress-proxy network still exists" v_legacy_network "no retired socket-proxy pieces: retired network still present: platform-ingress_ingress-proxy"
vcase "the retired docker-gid.env still exists" v_legacy_gid_file "no retired socket-proxy pieces: retired file still present"
vcase "an ingress container carries platform.app" v_label "FAIL: $DP carries the platform.app label"
vcase "an unhealthy container" v_unhealthy "FAIL: $TR is unhealthy"
vcase "the only connector is exited" v_exited "FAIL: no running connector"
vcase "the platform network is missing" v_no_net "network platform is missing"
vcase "the platform network has IPv6 on" v_net_v6 "network platform is 'bridge true'"
vcase "the token appears in Env" v_token_env "the tunnel token appears in the Env or Cmd of $CF"
vcase "the token appears in Cmd" v_token_cmd "the tunnel token appears in the Env or Cmd of $CF"
vcase "the token group has a member" v_group_member "token group is private: token group (gid 64321) has members"
vcase "traefik is off the platform network" v_traefik_net "traefik is not on the platform network"
vcase "container DNS cannot resolve the edge" v_dns "egress-allow.cidrs"
vcase "compose.yaml drifted from the payload" v_drift "compose.yaml bytes differ from the embedded payload"
vcase "dynamic.yml has the wrong mode" v_mode "dynamic.yml uid:gid/mode is '0:0 600'"
vcase "a payload file is missing" v_missing_file "down-page index.html missing"
vcase "the compose project cannot be read" v_ps_fail "cannot read the state of the compose project"
vcase "the token file mode drifted" v_token_perm "token file: token file uid:gid/mode is '0:64321 600'"

# ---- the connector model: active, idle, overlap ----

# mkps <svc|state|health>...: the ps fixture is the two healthy base services plus these connector rows, and the stack
# counts as already created (the stub's ps returns nothing until stack_up exists).
mkps() {
  printf '%s|traefik|running|healthy\n%s|down-page|running|healthy\n' "$TR" "$DP" > "$STATE/ps"
  local e
  for e in "$@"; do echo "platform-ingress-${e%%|*}-1|$e" >> "$STATE/ps"; done
  touch "$STATE/stack_up"
}
v_blue_unhealthy() { mkps "cloudflared-blue|running|unhealthy"; }
v_unknown_service() { mkps "cloudflared-blue|running|healthy" "cloudflared-purple|running|healthy"; }
v_token_green() { mkps "cloudflared-blue|running|healthy" "cloudflared-green|exited|"; printf '["TUNNEL_TOKEN=%s"] ["tunnel"]\n' "$TOKEN" > "$STATE/envcmd_$GR"; }
v_token_exited_blue() { mkps "cloudflared-green|running|healthy" "cloudflared-blue|exited|"; printf '["TUNNEL_TOKEN=%s"] ["tunnel"]\n' "$TOKEN" > "$STATE/envcmd_$CF"; }
v_overlap_status() { mkps "cloudflared-blue|running|healthy" "cloudflared-green|running|healthy"; }
vcase "(f) blue is running but unhealthy" v_blue_unhealthy "FAIL: $CF is unhealthy"
vcase "(f) an unhealthy only connector leaves no healthy one" v_blue_unhealthy "FAIL: no running connector"
vcase "(h) an unknown cloudflared-purple row" v_unknown_service "FAIL: unexpected service cloudflared-purple"
vcase "(i) the token in the Env of green" v_token_green "the tunnel token appears in the Env or Cmd of $GR"
vcase "(o) an exited blue with the token in its Env" v_token_exited_blue "the tunnel token appears in the Env or Cmd of $CF"
installed
v_overlap_status
ins status
expect_rc "(d) status with two running connectors" 0
expect_out_has "(d) the overlap line" "overlap: cloudflared-blue cloudflared-green"
expect_out_lacks "(d) overlap is not a failure" "FAIL"

# conn_install <label> <ps rows...>: a fresh host whose ps fixture holds these connector rows, then install.
conn_install() {
  fresh
  mkps "${@:2}"
  ins install
}

# (a) fresh host, no connector container: up names blue only
fresh
printf '%s|traefik|running|healthy\n%s|down-page|running|healthy\n' "$TR" "$DP" > "$STATE/ps"
ins install
expect_rc "(a) fresh host starts and passes" 0
expect_up_names "(a) up names traefik, down-page and blue" traefik down-page cloudflared-blue
expect_up_not "(a) up does not name green" cloudflared-green
expect_out_has "(a) the up service list is logged" "changed: stack started (up: traefik down-page cloudflared-blue)"
expect_no_forbidden_compose

# (c) blue running, green exited
conn_install "(c)" "cloudflared-blue|running|healthy" "cloudflared-green|exited|"
expect_rc "(c) blue running: install passes" 0
expect_up_names "(c) up names no connector" traefik down-page
expect_out_has "(c) the idle connector is reported" "idle: cloudflared-green"
ins status
expect_out_lacks "(c) status has no FAIL" "FAIL"

# (c-green) green running, blue exited
conn_install "(c-green)" "cloudflared-blue|exited|" "cloudflared-green|running|healthy"
expect_rc "(c-green) green running: install passes" 0
expect_up_names "(c-green) up names no connector" traefik down-page
expect_out_has "(c-green) the idle connector is reported" "idle: cloudflared-blue"
ins status
expect_out_lacks "(c-green) status has no FAIL" "FAIL"

# (c2) blue in state created is idle, so install passes and starts no connector
conn_install "(c2)" "cloudflared-blue|created|" "cloudflared-green|exited|"
expect_rc "(c2) a created blue is idle: install passes" 0
expect_up_names "(c2) up names blue only" traefik down-page cloudflared-blue

# (c3) a connector row with an empty state is present and fails closed (not idle, not running)
conn_install "(c3)" "cloudflared-blue||" "cloudflared-green|exited|"
expect_rc "(c3) an empty connector state fails closed" 1
expect_out_has "(c3) the problem is named" "no running connector"

# (d) blue and green both running and healthy
conn_install "(d)" "cloudflared-blue|running|healthy" "cloudflared-green|running|healthy"
expect_rc "(d) overlap: install passes" 0
expect_out_has "(d) the overlap line" "overlap: cloudflared-blue cloudflared-green"
expect_up_names "(d) up names no connector" traefik down-page

# (e) no connector running after install: a named problem, and the connector deadline is the one reported
fresh
touch "$STATE/no_up_flip"
printf '%s|traefik|running|healthy\n%s|down-page|running|healthy\n' "$TR" "$DP" > "$STATE/ps"
INSTALL_INGRESS_HEALTH_TIMEOUT=1 INSTALL_INGRESS_CONNECTOR_HEALTH_TIMEOUT=3 ins install
expect_rc "(e) no connector appears: install fails" 1
expect_up_names "(e) blue was started" traefik down-page cloudflared-blue
expect_out_has "(e) the problem is named" "no running connector"
expect_out_has "(e) the timeout message carries the connector knob's number" "after 3s (INSTALL_INGRESS_CONNECTOR_HEALTH_TIMEOUT)"
ins status
expect_rc "(e) status stays rc 0" 0
expect_out_has "(e) status FAILs" "FAIL: no running connector"
ins verify
expect_rc "(e) verify fails" 1

# base deadline: no connector started (one present), a base service never healthy
fresh
mkps "cloudflared-blue|running|healthy"
printf '%s|traefik|running|unhealthy\n' "$TR" >> "$STATE/ps"
grep -v '|traefik|running|healthy' "$STATE/ps" > "$STATE/ps.new"
mv "$STATE/ps.new" "$STATE/ps"
INSTALL_INGRESS_HEALTH_TIMEOUT=1 INSTALL_INGRESS_CONNECTOR_HEALTH_TIMEOUT=3 ins install
expect_rc "(base deadline) a base service never healthy: install fails" 1
expect_up_names "(base deadline) no connector was started" traefik down-page
expect_out_has "(base deadline) the timeout message carries the base knob's number" "after 1s (INSTALL_INGRESS_HEALTH_TIMEOUT)"
INSTALL_INGRESS_CONNECTOR_HEALTH_TIMEOUT=abc ins install
expect_rc "a non-numeric connector health timeout is a usage error" 2
expect_out_has "the connector timeout message names the variable" "INSTALL_INGRESS_CONNECTOR_HEALTH_TIMEOUT must be a whole number"

# (g) green restarting: FAIL, blue is not started
fresh
mkps "cloudflared-green|restarting|"
INSTALL_INGRESS_HEALTH_TIMEOUT=1 INSTALL_INGRESS_CONNECTOR_HEALTH_TIMEOUT=1 ins install
expect_rc "(g) a restarting green fails the install" 1
expect_out_has "(g) green is named" "$GR is restarting"
expect_up_names "(g) install does not start blue" traefik down-page

# (n) a connector in each odd state is present and fails; install never starts blue
for st in paused dead removing weird-state; do
  fresh
  mkps "cloudflared-green|$st|"
  INSTALL_INGRESS_HEALTH_TIMEOUT=1 INSTALL_INGRESS_CONNECTOR_HEALTH_TIMEOUT=1 ins install
  expect_rc "(n) state $st fails the install" 1
  expect_out_has "(n) state $st is named" "$GR is $st"
  expect_up_not "(n) state $st: install does not start blue" cloudflared-blue
  expect_up_not "(n) state $st: install does not start green" cloudflared-green
done

# (p) a leftover stopped legacy connector (an orphan once compose no longer defines it): the unexpected service forces an
# up with --remove-orphans that names no connector and removes it
installed
mkps "cloudflared|exited|" "cloudflared-blue|running|healthy"
echo cloudflared > "$STATE/orphan_rows"
t_reset_calls
ins status
expect_out_has "(p) status reports the leftover as unexpected" "FAIL: unexpected service cloudflared"
t_reset_calls
ins install
expect_rc "(p) a leftover legacy connector: install passes" 0
expect_up_names "(p) up names no connector" traefik down-page
expect_calls_has "(p) the up carries --remove-orphans" " up -d --remove-orphans"
ins status
expect_rc "(p) status" 0
expect_out_lacks "(p) status has no FAIL once the orphan is gone" "FAIL"

# (q) the legacy container survives the up: install fails naming it and writes no stamp
installed
mkps "cloudflared|exited|" "cloudflared-blue|running|healthy"
printf 'cloudflared\n' > "$STATE/orphan_rows"
touch "$STATE/orphan_stays"
rm -f "$STAMP_PATH"
INSTALL_INGRESS_HEALTH_TIMEOUT=1 ins install
expect_rc "(q) a surviving legacy container fails the install" 1
expect_out_has "(q) the survivor is named" "unexpected service cloudflared"
if [ -e "$STAMP_PATH" ]; then _fail "(q) a failed install writes no stamp"; else _pass; fi
ins status
expect_out_has "(q) status keeps reporting it (fail closed)" "FAIL: unexpected service cloudflared"
ins verify
expect_rc "(q) verify fails" 1
expect_out_has "(q) verify names it" "FAIL: unexpected service cloudflared"
rm -f "$STATE/orphan_rows" "$STATE/orphan_stays"

# source guard: the connector model is exactly blue and green
expect_eq "the installer's CONNECTORS line is blue and green only" "$(grep '^readonly CONNECTORS=' "$script")" "readonly CONNECTORS=(cloudflared-blue cloudflared-green)"

# (k) compose ps itself fails: die before any up. A fresh project (rc 0, empty output) is (a).
fresh
touch "$STATE/ps_fail"
ins install
expect_rc "(k) an unreadable ps stops the install" 1
expect_out_has "(k) the ps failure is named" "docker compose ps failed"
expect_no_up "(k) nothing is started"

# (l) repeat install on an unchanged host with a running healthy connector: no up at all
installed
ins install
expect_rc "(l) repeat install" 0
expect_no_up "(l) no up on an unchanged host with a running connector"
expect_out_lacks "(l) no stack started line" "stack started"
expect_out_has "(l) already running" "already: stack running"

# (m) unchanged host, every connector exited: up runs and names blue only
installed
mkps "cloudflared-blue|exited|" "cloudflared-green|exited|"
ins install
expect_rc "(m) install" 0
expect_up_names "(m) up names blue only" traefik down-page cloudflared-blue
expect_out_has "(m) the up service list is logged" "changed: stack started (up: traefik down-page cloudflared-blue)"

# the dynamic directory is root:deploy 1775, and the deploy user's rights on it are probed as the deploy user
v_dyn_mode() { chmod 755 "$R$INST/dynamic"; }
v_dyn_group() { echo "dynamic 0:0" > "$STATE/stat_override"; }
v_dp_replace() { touch "$STATE/deploy_can_mv"; }
v_dp_delete() { touch "$STATE/deploy_can_rm"; }
v_dp_create() { touch "$STATE/deploy_no_create"; }
v_dp_ownrm() { touch "$STATE/deploy_no_delete"; }
v_no_dgroup() { touch "$STATE/deploy_group_absent"; }
vcase "the dynamic directory lost its sticky group-writable mode" v_dyn_mode "dynamic directory uid:gid/mode is '0:64330 755', want '0:64330 1775'"
vcase "the dynamic directory has the wrong group" v_dyn_group "dynamic directory uid:gid/mode is '0:0 1775', want '0:64330 1775'"
vcase "the deploy user can replace dynamic.yml" v_dp_replace "deploy user permissions on the dynamic directory: the deploy user could replace dynamic.yml"
installed
v_dp_delete
ins verify
expect_rc "verify fails: the deploy user can delete dynamic.yml" 1
expect_out_has "verify names the cause: the deploy user can delete dynamic.yml" "the deploy user could delete dynamic.yml (operation: rm succeeded)"
vcase "the deploy user cannot create a route file" v_dp_create "the deploy user cannot create a route file"
vcase "the deploy user cannot delete its own route file" v_dp_ownrm "the deploy user cannot delete its own route file (operation: delete)"
vcase "the deploy group is missing" v_no_dgroup "the deploy group does not exist"
installed
ins verify
expect_calls_has "verify probes as the deploy user: create" "fakeasdeploy touch -- $R$INST/dynamic/app-zz-perm-probe-"
expect_calls_has "verify probes as the deploy user: mv over dynamic.yml" "fakeasdeploy mv -f -- $R$INST/dynamic/app-zz-perm-probe-"
expect_calls_has "verify probes as the deploy user: rm of dynamic.yml" "fakeasdeploy rm -f -- $R$INST/dynamic/dynamic.yml"
expect_out_has "the deploy-user probe passes on the clean fixture" "PASS: deploy user permissions on the dynamic directory"
expect_eq "the probe leaves no file behind" "$(find "$R$INST/dynamic" -name 'app-*' | wc -l)" "0"
expect_eq "the dynamic directory is mode 1775" "$(stat -c %a "$R$INST/dynamic")" "1775"

# the dynamic/ shape check: only app-<valid-name>.yml files in exactly the shape platform deploy renders
good_route() { # app [health_path] [host_label] [domain]: a route file as render_route writes it (health check when a path is given; label defaults to the app, domain to the env file's example.test)
  printf '# Generated by platform deploy for %s. Do not edit; removed by platform rm-db.\nhttp:\n  routers:\n    app-%s:\n      rule: Host(`%s.%s`)\n      entryPoints: [web]\n      service: app-%s\n  services:\n    app-%s:\n      loadBalancer:\n' "$1" "$1" "${3:-$1}" "${4:-example.test}" "$1" "$1"
  if [ -n "${2:-}" ]; then
    printf '        healthCheck:\n          path: %s\n          interval: 5s\n          timeout: 3s\n' "$2"
  fi
  printf '        servers:\n          - url: http://%s:8080\n' "$1"
}
installed
good_route demo > "$R$INST/dynamic/app-demo.yml"
ins verify
expect_rc "verify passes with a conforming route file" 0
expect_out_has "a conforming route file passes the shape check" "PASS: dynamic directory holds only rendered route files"
installed
good_route demo /healthz > "$R$INST/dynamic/app-demo.yml"
ins verify
expect_rc "verify passes with a route file that has the rendered health check" 0
expect_out_has "a route file with the rendered health check passes the shape check" "PASS: dynamic directory holds only rendered route files"
installed
good_route demo "/a_b-c.d~e/f%20g" > "$R$INST/dynamic/app-demo.yml"
ins verify
expect_rc "verify passes with every character validate-app-yaml.sh allows in a health path" 0
installed
good_route demo "/x y" > "$R$INST/dynamic/app-demo.yml"
ins verify
expect_rc "verify fails on a health path with a space" 1
expect_out_has "the health path with a space is reported" "app-demo.yml line 12 is not part of the shape platform deploy renders"
installed
good_route demo "http://evil.example/x" > "$R$INST/dynamic/app-demo.yml"
ins verify
expect_rc "verify fails on a health path that is not a plain path" 1
installed
good_route demo /healthz | sed 's/^          timeout: 3s$/          timeout: 3s\n          scheme: https/' > "$R$INST/dynamic/app-demo.yml"
ins verify
expect_rc "verify fails on any other health check key" 1
expect_out_has "the extra health check key is reported" "is not part of the shape platform deploy renders"
installed
good_route demo > "$R$INST/dynamic/rogue.yml"
ins verify
expect_rc "verify fails on a rogue file name" 1
expect_out_has "the rogue file name is reported" "unexpected file in the dynamic directory: 'rogue.yml'"
# The platform's own status.yml: accepted only when its whole body equals the rendered template (fail closed otherwise)
status_route() { sed 's/\${PLATFORM_DOMAIN}/'"${1:-example.test}"'/g' "$here/../status/route.yml.tmpl"; }
STATUS_PASS="PASS: dynamic directory holds only rendered route files"
installed
status_route > "$R$INST/dynamic/status.yml"
chmod 644 "$R$INST/dynamic/status.yml"
good_route demo > "$R$INST/dynamic/app-demo.yml"
ins verify
expect_rc "verify accepts the rendered status route beside an app route" 0
expect_out_has "the status route passes the dynamic-files check" "$STATUS_PASS"
installed
status_route > "$R$INST/dynamic/status.yml"
chmod 644 "$R$INST/dynamic/status.yml"
printf 'status.yml 1000:1000\n' > "$STATE/stat_override"
ins verify
expect_rc "verify fails on a deploy-owned status route with the exact bytes" 1
expect_out_has "the wrong-owner status route is reported" "status.yml owner/mode/type is '1000:1000 644 regular file'"
rm -f "$STATE/stat_override"
installed
status_route > "$T_TMP/status-target.yml"
ln -s "$T_TMP/status-target.yml" "$R$INST/dynamic/status.yml"
ins verify
expect_rc "verify fails on a symlinked status route with the exact bytes" 1
expect_out_has "the symlinked status route is reported" "status.yml owner/mode/type is"
installed
status_route foreign.test > "$R$INST/dynamic/status.yml"
ins verify
expect_rc "verify fails on a status route for another domain" 1
expect_out_has "the wrong-domain status route is reported" "status.yml is not the route platform install-status renders"
installed
{ status_route; printf '      priority: 99999\n'; } > "$R$INST/dynamic/status.yml"
ins verify
expect_rc "verify fails on a status route with an extra key" 1
expect_out_has "the extra-key status route is reported" "status.yml is not the route platform install-status renders"
installed
status_route | sed 's#http://platform-status:8080#http://evil:8080#' > "$R$INST/dynamic/status.yml"
ins verify
expect_rc "verify fails on a status route pointing at another service" 1
installed
: > "$R$INST/dynamic/status.yml"
ins verify
expect_rc "verify fails on an empty status route" 1
installed
status_route > "$R$INST/dynamic/status.yaml"
ins verify
expect_rc "verify fails on a status route with another file name" 1
expect_out_has "the other status file name is an unexpected file" "unexpected file in the dynamic directory: 'status.yaml'"
installed
status_route > "$R$INST/dynamic/app-status.yml"
ins verify
expect_rc "verify fails on app-status.yml (status is a reserved name)" 1
expect_out_has "the app-status route is reported" "app-status.yml"
sed '/^# BEGIN-PAYLOAD platform\/status\/route.yml.tmpl$/,/^# END-PAYLOAD platform\/status\/route.yml.tmpl$/d' "$script" > "$T_TMP/no-status-tmpl.sh"
chmod +x "$T_TMP/no-status-tmpl.sh"
installed
status_route > "$R$INST/dynamic/status.yml"
run_cmd "$T_TMP/no-status-tmpl.sh" verify
expect_rc "verify fails closed when the embedded status template is missing" 1
expect_out_has "the missing status template is reported" "cannot check status.yml: the embedded status route template is missing or empty"
# The platform's own admin.yml: same exact-body rule against platform/access/admin-route.yml.tmpl
admin_route() { sed 's/\${PLATFORM_DOMAIN}/'"${1:-example.test}"'/g' "$here/../access/admin-route.yml.tmpl"; }
admin_embed="$(sed -n '/^# BEGIN-PAYLOAD platform\/access\/admin-route.yml.tmpl$/,/^# END-PAYLOAD platform\/access\/admin-route.yml.tmpl$/p' "$script" | sed -e '1,3d' -e '$d' | sed '$d' | sed '$d')"
expect_eq "the embedded admin route payload equals the tracked template" "$([ "$admin_embed" = "$(cat "$here/../access/admin-route.yml.tmpl")" ] && echo same)" "same"
installed
admin_route > "$R$INST/dynamic/admin.yml"
chmod 644 "$R$INST/dynamic/admin.yml"
status_route > "$R$INST/dynamic/status.yml"
chmod 644 "$R$INST/dynamic/status.yml"
good_route demo > "$R$INST/dynamic/app-demo.yml"
ins verify
expect_rc "verify accepts the rendered admin route beside an app route and status.yml" 0
expect_out_has "the admin route passes the dynamic-files check" "$STATUS_PASS"
installed
admin_route > "$R$INST/dynamic/admin.yml"
chmod 644 "$R$INST/dynamic/admin.yml"
printf 'admin.yml 1000:1000\n' > "$STATE/stat_override"
ins verify
expect_rc "verify fails on a deploy-owned admin route with the exact bytes" 1
expect_out_has "the wrong-owner admin route is reported" "admin.yml owner/mode/type is '1000:1000 644 regular file'"
rm -f "$STATE/stat_override"
installed
admin_route > "$T_TMP/admin-target.yml"
ln -s "$T_TMP/admin-target.yml" "$R$INST/dynamic/admin.yml"
ins verify
expect_rc "verify fails on a symlinked admin route with the exact bytes" 1
expect_out_has "the symlinked admin route is reported" "admin.yml owner/mode/type is"
installed
admin_route foreign.test > "$R$INST/dynamic/admin.yml"
ins verify
expect_rc "verify fails on an admin route for another domain" 1
expect_out_has "the wrong-domain admin route is reported" "admin.yml is not the route platform install-admin renders"
installed
{ admin_route; printf '      priority: 99999\n'; } > "$R$INST/dynamic/admin.yml"
ins verify
expect_rc "verify fails on an admin route with an extra key" 1
expect_out_has "the extra-key admin route is reported" "admin.yml is not the route platform install-admin renders"
installed
admin_route | sed 's#http://platform-admin:8080#http://evil:8080#' > "$R$INST/dynamic/admin.yml"
ins verify
expect_rc "verify fails on an admin route pointing at another service" 1
installed
: > "$R$INST/dynamic/admin.yml"
ins verify
expect_rc "verify fails on an empty admin route" 1
installed
admin_route > "$R$INST/dynamic/admin.yaml"
ins verify
expect_rc "verify fails on an admin route with another file name" 1
expect_out_has "the other admin file name is an unexpected file" "unexpected file in the dynamic directory: 'admin.yaml'"
installed
admin_route > "$R$INST/dynamic/app-admin.yml"
ins verify
expect_rc "verify fails on app-admin.yml (admin is a reserved name)" 1
expect_out_has "the app-admin route is reported" "app-admin.yml"
installed
admin_route > "$R$INST/dynamic/status.yml"
chmod 644 "$R$INST/dynamic/status.yml"
ins verify
expect_rc "verify fails on the admin body in status.yml" 1
expect_out_has "the admin body in status.yml is reported" "status.yml is not the route platform install-status renders"
installed
status_route > "$R$INST/dynamic/admin.yml"
chmod 644 "$R$INST/dynamic/admin.yml"
ins verify
expect_rc "verify fails on the status body in admin.yml" 1
expect_out_has "the status body in admin.yml is reported" "admin.yml is not the route platform install-admin renders"
sed '/^# BEGIN-PAYLOAD platform\/access\/admin-route.yml.tmpl$/,/^# END-PAYLOAD platform\/access\/admin-route.yml.tmpl$/d' "$script" > "$T_TMP/no-admin-tmpl.sh"
chmod +x "$T_TMP/no-admin-tmpl.sh"
installed
admin_route > "$R$INST/dynamic/admin.yml"
run_cmd "$T_TMP/no-admin-tmpl.sh" verify
expect_rc "verify fails closed when the embedded admin template is missing" 1
expect_out_has "the missing admin template is reported" "cannot check admin.yml: the embedded admin route template is missing or empty"
installed
ins verify
expect_rc "a dynamic directory without admin.yml (rollback) still verifies" 0
installed
good_route demo > "$R$INST/dynamic/app-demo.yml"
printf '      priority: 99999\n' >> "$R$INST/dynamic/app-demo.yml"
ins verify
expect_rc "verify fails on a route file with a priority key" 1
expect_out_has "the priority line is reported" "app-demo.yml line 13 is not part of the shape platform deploy renders"
installed
good_route demo | sed 's/^    app-demo:$/    app-other:/' > "$R$INST/dynamic/app-demo.yml"
ins verify
expect_rc "verify fails on a router that is not the app's own" 1
expect_out_has "the foreign router is reported" "app-demo.yml line 4 is not part of the shape"

# Host label rules: the label may differ from the app name, but is pinned to the host's domain, unreserved and unique
HOST_PASS="PASS: dynamic directory holds only rendered route files"
route_case() { # label, expected rc, then "name:label" pairs (app name and Host label of each route file)
  local label="$1" want="$2" pair
  shift 2
  installed
  for pair in "$@"; do good_route "${pair%%:*}" "" "${pair#*:}" > "$R$INST/dynamic/app-${pair%%:*}.yml"; done
  ins verify
  expect_rc "$label: rc" "$want"
}
route_case "a hostname route (label differs from the app name)" 0 "demo:dates"
expect_out_has "a hostname route passes" "$HOST_PASS"
route_case "two files with distinct labels" 0 "demo:dates" "other:birthdays"
expect_out_has "two distinct labels pass" "$HOST_PASS"
route_case "two files whose label equals their own app name" 0 "demo:demo" "other:other"
expect_out_has "own-name routes pass" "$HOST_PASS"
route_case "one hostname file plus several name-only files" 0 "demo:dates" "alpha:alpha" "beta:beta" "gamma:gamma"
expect_out_has "mixed hostname and name-only routes pass" "$HOST_PASS"
route_case "a reserved label different from the file's own name" 1 "demo:www"
expect_out_has "the reserved label is reported" "app-demo.yml Host label 'www' is reserved"
expect_out_lacks "no pass line with a reserved label" "$HOST_PASS"
route_case "a reserved own-name route" 1 "www:www"
expect_out_has "the reserved own-name label is reported" "app-www.yml Host label 'www' is reserved"
route_case "a live-test fixture own-name route" 1 "ingress-livetest:ingress-livetest"
expect_out_has "the live-test fixture label is reported as reserved" "app-ingress-livetest.yml Host label 'ingress-livetest' is reserved"
route_case "an uppercase label" 1 "demo:Dates"
expect_out_has "the uppercase label gets the shape message" "app-demo.yml line 5 is not part of the shape"
route_case "a label equal to another file's app name" 1 "demo:other" "other:other"
expect_out_has "the claimed label is reported on the hostname file" "app-demo.yml Host label 'other' is also claimed by app-other.yml"
expect_out_has "the owner of the name is reported too" "app-other.yml Host label 'other' is also claimed by app-demo.yml"
route_case "two files with the same label" 1 "demo:dates" "other:dates"
expect_out_has "the shared label is reported on the first file" "app-demo.yml Host label 'dates' is also claimed by app-other.yml"
expect_out_has "the shared label is reported on the second file" "app-other.yml Host label 'dates' is also claimed by app-demo.yml"
installed
good_route demo "" demo foreign.test > "$R$INST/dynamic/app-demo.yml"
ins verify
expect_rc "verify fails on a foreign parent domain" 1
expect_out_has "the foreign domain gets the shape message" "app-demo.yml line 5 is not part of the shape"
installed
good_route demo "" xx demo.example.test > "$R$INST/dynamic/app-demo.yml"
ins verify
expect_rc "verify fails on a nested domain" 1
expect_out_has "the nested domain gets the shape message" "app-demo.yml line 5 is not part of the shape"
installed
good_route demo > "$R$INST/dynamic/app-demo.yml"
: > "$R/etc/platform/ingress.env"
ins verify
expect_rc "verify fails with no PLATFORM_DOMAIN" 1
expect_out_has "the missing domain is reported by the Host check" "cannot check Host rules: PLATFORM_DOMAIN is missing or invalid"
expect_out_lacks "no pass line without a domain" "$HOST_PASS"
printf 'PLATFORM_DOMAIN=Not_A_Domain\n' > "$R/etc/platform/ingress.env"
ins verify
expect_out_has "an invalid domain is reported by the Host check" "cannot check Host rules: PLATFORM_DOMAIN is missing or invalid"
expect_out_lacks "no pass line with an invalid domain" "$HOST_PASS"

# an empty or missing embedded reserved list fails closed (one line, whatever the route files are)
sed '/^# BEGIN-PAYLOAD platform\/registry\/reserved-names.txt$/,/^# END-PAYLOAD platform\/registry\/reserved-names.txt$/d' "$script" > "$T_TMP/no-reserved.sh"
chmod +x "$T_TMP/no-reserved.sh"
awk '/^# BEGIN-PAYLOAD platform\/registry\/reserved-names.txt$/ { reg = 1 }
  /^# END-PAYLOAD platform\/registry\/reserved-names.txt$/ { reg = 0 }
  reg && /^  cat <</ { body = 1; print; next }
  reg && /^PLATFORM_PAYLOAD_EOF$/ { body = 0 }
  body && !/^#/ { next }
  { print }' "$script" > "$T_TMP/comment-reserved.sh"
chmod +x "$T_TMP/comment-reserved.sh"
for variant in no-reserved comment-reserved; do
  installed
  good_route demo > "$R$INST/dynamic/app-demo.yml"
  good_route other "" dates > "$R$INST/dynamic/app-other.yml"
  run_cmd "$T_TMP/$variant.sh" verify
  expect_rc "$variant: verify fails" 1
  expect_eq "$variant: exactly one reserved-list line" "$(grep -c 'cannot check Host rules: the embedded reserved-name list is missing or empty' <<<"$out")" "1"
  expect_out_lacks "$variant: no pass line" "$HOST_PASS"
done

# a misconfigured directory (not sticky) is never probed destructively: dynamic.yml survives even if the deploy user could mv/rm
installed
dyn_before="$(cat "$R$INST/dynamic/dynamic.yml")"
v_dyn_mode
v_dp_replace
v_dp_delete
t_reset_calls
ins verify
expect_rc "verify fails on a non-sticky dynamic directory" 1
expect_eq "dynamic.yml is intact after probing a misconfigured directory" "$(cat "$R$INST/dynamic/dynamic.yml")" "$dyn_before"
expect_calls_lacks "no replace attempt on a misconfigured directory" "fakeasdeploy mv -f -- $R$INST/dynamic/app-zz-perm-probe-"
expect_calls_lacks "no delete attempt on dynamic.yml on a misconfigured directory" "fakeasdeploy rm -f -- $R$INST/dynamic/dynamic.yml"
fresh
ins install
expect_calls_has "install chowns the dynamic directory to the deploy group" "chown root:64330 $R$INST/dynamic"

# install refuses, before placing anything, when the deploy group does not exist
fresh
touch "$STATE/deploy_group_absent"
ins install
expect_rc "install without the deploy group" 1
expect_out_has "the missing deploy group is named with the fix" "the deploy group does not exist; run"
no_docker_calls "no deploy group: no docker command"
expect_eq "no deploy group: nothing installed" "$(find "$R/opt" 2>/dev/null | wc -l)" "0"

# the access env file: checked like the ingress env file, values never printed
v_acc_missing() { rm "$R/etc/platform/access.env"; }
v_acc_gw() { chmod 664 "$R/etc/platform/access.env"; }
v_acc_owner() { echo "access.env 1000:0" > "$STATE/stat_override"; }
v_acc_symlink() { mv "$R/etc/platform/access.env" "$R/etc/platform/real.env"; ln -s real.env "$R/etc/platform/access.env"; }
v_acc_aud() { printf 'ACCESS_TEAM_DOMAIN=example.cloudflareaccess.com\nACCESS_AUD=bad-aud-VALUE123\n' > "$R/etc/platform/access.env"; }
v_acc_team() { printf 'ACCESS_TEAM_DOMAIN=evil.example.test\nACCESS_AUD=%s\n' "$(printf '0%.0s' {1..64})" > "$R/etc/platform/access.env"; }
v_acc_noaud() { printf 'ACCESS_TEAM_DOMAIN=example.cloudflareaccess.com\n' > "$R/etc/platform/access.env"; }
v_acc_twice() { printf 'ACCESS_TEAM_DOMAIN=example.cloudflareaccess.com\nACCESS_TEAM_DOMAIN=other.cloudflareaccess.com\nACCESS_AUD=%s\n' "$(printf '0%.0s' {1..64})" > "$R/etc/platform/access.env"; }
vcase "the access env file is missing" v_acc_missing "access env file: access env file missing"
vcase "the access env file is group writable" v_acc_gw "access env file is group or world writable"
vcase "the access env file is not root owned" v_acc_owner "access env file is not owned by root"
vcase "the access env file is a symlink" v_acc_symlink "access env file is a symlink"
vcase "ACCESS_AUD is malformed" v_acc_aud "exactly one valid ACCESS_AUD= line"
vcase "ACCESS_TEAM_DOMAIN is not a cloudflareaccess.com name" v_acc_team "exactly one valid ACCESS_TEAM_DOMAIN= line"
vcase "ACCESS_AUD is absent" v_acc_noaud "exactly one valid ACCESS_AUD= line"
vcase "ACCESS_TEAM_DOMAIN twice" v_acc_twice "exactly one valid ACCESS_TEAM_DOMAIN= line"
installed
v_acc_aud
ins verify
expect_out_lacks "a malformed ACCESS_AUD value is never printed" "VALUE123"

# fail-closed container_checks branches: an unreadable property is a FAIL, never a pass
v_inspect_labels() { touch "$STATE/inspect_fail_labels_$TR"; }
v_inspect_mounts() { touch "$STATE/inspect_fail_mounts_$DP"; }
v_inspect_all() { touch "$STATE/inspect_fail_$DP"; }
v_envcmd_inspect() { touch "$STATE/inspect_fail_$CF"; }
v_envcmd_empty() { : > "$STATE/envcmd_$CF"; }
vcase "the labels of a container cannot be inspected" v_inspect_labels "FAIL: cannot inspect the labels of $TR"
vcase "the mounts of a container cannot be inspected" v_inspect_mounts "FAIL: cannot inspect the mounts of $DP"
vcase "a container cannot be inspected at all (labels)" v_inspect_all "FAIL: cannot inspect the labels of $DP"
vcase "a container cannot be inspected at all (mounts)" v_inspect_all "FAIL: cannot inspect the mounts of $DP"
vcase "the Env and Cmd of cloudflared cannot be inspected" v_envcmd_inspect "FAIL: cannot compare the token with the Env and Cmd of $CF"
vcase "the Env and Cmd of cloudflared come back empty" v_envcmd_empty "FAIL: cannot compare the token with the Env and Cmd of $CF"
installed
v_inspect_labels
ins verify
expect_out_lacks "an uninspectable container is not reported as clean" "PASS: $TR carries no platform.app label"

# installer drift repair: a drifted payload, a wrong mode and a symlinked directory are put right by a second install
installed
echo "# drift" >> "$R$INST/compose.yaml"
chmod 600 "$R$INST/dynamic/dynamic.yml"
rm -rf "$R$INST/down-page"
ln -s "$R$INST/dynamic" "$R$INST/down-page"
ins install
expect_rc "install repairs drift" 0
expect_out_has "the drifted compose.yaml is reported changed" "changed: $R$INST/compose.yaml"
expect_out_has "the wrong-mode dynamic.yml is reported changed" "changed: $R$INST/dynamic/dynamic.yml"
expect_out_has "the symlinked directory is reported changed" "changed: $R$INST/down-page/"
expect_out_has "the file in the replaced directory is placed again" "changed: $R$INST/down-page/index.html"
expect_out_has "the absent gid file stays already" "already: no $INST/docker-gid.env"
expect_eq "compose.yaml bytes are restored" "$(cmp -s "$R$INST/compose.yaml" "$REPO_COMPOSE" && echo same)" "same"
expect_eq "dynamic.yml mode is restored" "$(stat -c %a "$R$INST/dynamic/dynamic.yml")" "644"
expect_eq "down-page is a real directory again" "$([ -d "$R$INST/down-page" ] && [ ! -L "$R$INST/down-page" ] && echo dir)" "dir"
expect_eq "index.html is back in down-page" "$(cmp -s "$R$INST/down-page/index.html" "$REPO_INDEX" && echo same)" "same"
expect_calls_has "repairing drift brings the stack up again" " up -d"
ins verify
expect_rc "verify passes after the repair" 0

# the token comparison passes on the clean fixture (above) and the failing case's output lacked the token (vcase)
# status on a host with nothing installed still exits 0
fresh
ins status
expect_rc "status on an empty host" 0
expect_out_has "status on an empty host reports FAILs" "FAIL"
ins verify
expect_rc "verify on an empty host" 1

# ---- verify --live ----

# live_run's privilege is the remote `sudo -n` in its ssh command; INSTALL_INGRESS_LIVE_LOCAL runs the command bare here.
priv_watch_off "verify --live runs its sudo -n commands locally without the prefix"

APP_HOST="ingress-livetest.example.test"
header_variants() { awk '/^# variants-begin$/ { on = 1; next } /^# variants-end$/ { on = 0 } on && !/^# variant \| code$/' "$REPO_DYNAMIC" | sed 's/^# //'; }
live_fresh() {
  fresh
  mkdir -p "$R$INST/dynamic"
  chmod 1775 "$R$INST/dynamic"
  cp "$REPO_DYNAMIC" "$R$INST/dynamic/dynamic.yml"
  export INSTALL_INGRESS_LIVE_LOCAL=1
  printf '{"msg":"start"}\n' > "$STATE/traefik_log_pre"
  : > "$STATE/traefik_log_post"
}
live() { run_cmd "$script" verify --live "$@"; }
removed_all() { # label
  expect_eq "$1: all four containers removed by id" "$(sort "$STATE/removed_ids" 2>/dev/null | tr '\n' ' ')" "aaaaaaaaaaaa bbbbbbbbbbbb cccccccccccc eeeeeeeeeeee "
  expect_eq "$1: no fixture left" "$(find "$STATE" -maxdepth 1 -name 'created_*' | wc -l)" "0"
  expect_eq "$1: no test route file left" "$(find "$R$INST/dynamic" -name 'app-ingress-livetest*' 2>/dev/null | wc -l)" "0"
}

# nothing is created without --live
live_fresh
ins verify
expect_calls_lacks "verify without --live creates no container" "run -d"
expect_calls_lacks "verify without --live removes nothing" "docker rm"
expect_calls_lacks "verify without --live starts no curl probe" "docker exec ingress-livetest-curl curl"

# happy path
live_fresh
live
expect_rc "verify --live passes" 0
expect_out_has "verify --live says so" "all live checks passed"
removed_all "happy path"
HARDEN_ARGS="--cap-drop ALL --security-opt no-new-privileges:true --memory 32m --pids-limit 64 --user 65534:65534 --tmpfs /tmp"
expect_calls_has "labelled app: exact argv (hardened, labelled, one exposed port)" "docker run -d --name ingress-livetest --network platform $HARDEN_ARGS --label platform.app=ingress-livetest --expose 8080 docker.io/library/busybox:1.37.0@sha256:"
# every fixture is hardened, not just the labelled app
while IFS= read -r l; do
  [[ "$l" == *"$HARDEN_ARGS"* ]] || { _fail "every live fixture carries the hardening flags" "not hardened: ${l:0:120}"; continue; }
  _pass
done < <(grep '^docker run ' "$CALL_LOG")
sibling_line="$(grep -F -- '--name ingress-livetest-sibling' "$CALL_LOG" | head -n1)"
expect_eq "the sibling carries no platform.app label" "$(grep -c 'platform.app' <<<"$sibling_line")" "0"
curl_line="$(grep -F -- '--name ingress-livetest-curl' "$CALL_LOG" | head -n1)"
expect_eq "the curl container carries no platform.app label" "$(grep -c 'platform.app' <<<"$curl_line")" "0"
expect_eq "the curl container is the pinned curl image" "$(grep -c 'docker.io/curlimages/curl:8.23.0@sha256:' <<<"$curl_line")" "1"
runs_ok=yes
while IFS= read -r l; do
  [[ "$l" =~ @sha256:[0-9a-f]{64} ]] || runs_ok="no: $l"
done < <(grep '^docker run ' "$CALL_LOG")
expect_eq "every created container image is pinned by tag and digest" "$runs_ok" "yes"
expect_eq "four containers were created" "$(grep -c '^docker run ' "$CALL_LOG")" "4"
expect_eq "the test app image is the busybox pin compose.yaml already uses" "$(grep -c "$(sed -n 's/^readonly LIVE_IMAGE="\(.*\)"$/\1/p' "$script")" "$REPO_COMPOSE")" "1"
expect_eq "the curl image pin has an exact tag and digest" "$(sed -n 's/^readonly CURL_IMAGE="\(.*\)"$/\1/p' "$script" | grep -cE '^[a-z0-9.-]+/[a-z0-9._/-]+:[0-9]+\.[0-9]+\.[0-9]+@sha256:[0-9a-f]{64}$')" "1"
expect_out_has "the live run proves the deploy user's rights on the dynamic directory" "PASS: deploy user permissions on the dynamic directory"
expect_out_has "positive control passes" "PASS: positive control: a normal path reaches the labelled app (200)"
expect_out_has "positive control log check passes" "PASS: positive control: the request appears in the app's own log"
while IFS=' ' read -r vname _ vcode; do
  expect_out_has "variant $vname passes" "PASS: /_jobs variant $vname answers the recorded $vcode"
  expect_out_has "variant $vname is absent from the app log" "PASS: /_jobs variant $vname is absent from the app's log"
done < <(header_variants)
expect_out_has "ping refusal passes" "PASS: the Traefik ping port refuses a connection from a sibling container"
expect_out_has "killed listener passes" "PASS: a killed listener in a running container answers the friendly 502"
expect_out_has "stop-then-down passes" "PASS: a stopped app with a route answers the friendly 502 on /"
expect_out_has "stop-then-down non-root passes" "PASS: a stopped app with a route answers the friendly 502 on a non-root path"
expect_out_has "the test route files are removed" "PASS: test route files removed"
# the route file is written in the shape platform deploy writes, with the fixture's own host and backend
expect_eq "the route file has the deploy shape" "$(grep -c -e '^http:$' -e '^    app-ingress-livetest:$' -e 'rule: Host(`ingress-livetest.example.test`)' -e 'entryPoints: \[web\]' -e '^      service: app-ingress-livetest$' -e 'url: http://ingress-livetest:8080$' "$STATE/route_seen")" "7"
expect_eq "no temp route file is left behind" "$(find "$R$INST/dynamic" -name '*.new' | wc -l)" "0"
expect_out_lacks "a normal run never holds" "HOLD:"
curl_total="$(grep -c '^docker exec ingress-livetest-curl curl' "$CALL_LOG")"
ping_total="$(grep -c 'http://traefik:8082/' "$CALL_LOG")"
expect_eq "exactly one call targets the ping port" "$ping_total" "1"
expect_eq "every non-ping probe goes to traefik:80" "$(grep -c 'http://traefik:80/' "$CALL_LOG")" "$((curl_total - ping_total))"
expect_eq "the ping probe is a curl from the curl container" "$(grep -c '^docker exec ingress-livetest-curl curl .*http://traefik:8082/' "$CALL_LOG")" "1"

# the same probe set goes through ssh with sudo when not local
live_fresh
unset INSTALL_INGRESS_LIVE_LOCAL
mkstub ssh <<'EOF'
cat > /dev/null
exit 255
EOF
run_cmd "$script" verify --live --host alias
expect_rc "live over an unreachable ssh fails" 1
expect_calls_has "live commands run through ssh with BatchMode" "ssh -o BatchMode=yes -o ConnectTimeout=10"
expect_calls_has "live docker commands run under sudo -n" "-- alias sudo -n cat"
live_fresh

# stale leftovers refuse the run and create nothing
live_fresh
echo "0123456789ab" > "$STATE/live_existing_label"
live
expect_rc "a labelled leftover refuses the run" 1
expect_out_has "the stale-leftover message gives the removal command" "sudo docker rm -f ingress-livetest ingress-livetest-sibling ingress-livetest-curl"
expect_calls_lacks "a labelled leftover: nothing created" "run -d"
live_fresh
echo "0123456789ab" > "$STATE/live_existing_name"
live
expect_rc "a same-name leftover refuses the run" 1
expect_out_has "same-name leftover gives the removal command" "sudo docker rm -f ingress-livetest ingress-livetest-sibling ingress-livetest-curl"
expect_calls_lacks "a same-name leftover: nothing created" "run -d"

# one mutated failure per probe: rc 1, a distinct message, and everything is still removed
lfail() { # label, switch file, expected message
  live_fresh
  touch "$STATE/$2"
  live
  expect_rc "live probe fails: $1" 1
  expect_out_has "live failure message: $1" "$3"
  removed_all "after the failure ($1)"
}
lfail "deploy user can replace dynamic.yml" deploy_can_mv "FAIL: deploy user permissions on the dynamic directory: the deploy user could replace dynamic.yml"
lfail "deploy user cannot create a route file" deploy_no_create "FAIL: deploy user permissions on the dynamic directory: the deploy user cannot create a route file"
lfail "app not routed" app_unrouted "FAIL: positive control: a normal path reaches the labelled app (200): status 404, want 200"
lfail "app log blind" no_app_log "the request does not appear in the app's log"
lfail "unmatched host served" unmatched_200 "FAIL: unmatched host answers the friendly 503 on /: status 200, want 503"
lfail "unmatched host without the friendly body" no_friendly "unmatched host answers the friendly 503 on /: status 503 as wanted but the friendly body is missing"
lfail "sibling routed" sibling_routed "FAIL: unlabelled sibling name answers the friendly 503 on /"
lfail "sibling reached" sibling_routed "the unlabelled sibling received a request"
lfail "a variant reaches the app" jobs_leak "/_jobs variant sub reached the app"
lfail "killed listener still served" kill_ineffective "a killed listener in a running container answers the friendly 502: status 200, want 502"
lfail "killed listener answered 503" killed_503 "a killed listener in a running container answers the friendly 502: status 503, want 502"
lfail "listener could not be killed" kill_fail "could not kill the test app's listener"
lfail "stopped app answers 503 instead of 502" stop_503 "FAIL: a stopped app with a route answers the friendly 502 on /: status 503, want 502"
live_fresh
touch "$STATE/rm_fail"
live
expect_rc "containers that cannot be removed fail the run" 1
expect_out_has "the removal failure is reported" "FAIL: could not remove the test containers"
expect_out_has "the manual removal command is printed" "remove them by hand: ssh <alias> sudo docker rm -f ingress-livetest ingress-livetest-sibling ingress-livetest-curl"

lfail_val() { # label, ping_rc value, expected message
  live_fresh
  echo "$2" > "$STATE/ping_rc"
  live
  expect_rc "ping probe fails: $1" 1
  expect_out_has "ping probe message: $1" "$3"
  removed_all "after the ping failure ($1)"
}
lfail_val "the ping port answers" 0 "the Traefik ping port answered a sibling container"
lfail_val "the ping port times out" 28 "timed out instead of refusing"
lfail_val "the ping probe fails another way" 6 "ended with curl exit 6, want 7"

# a variant answered with another code than the recorded one
live_fresh
echo "/_jobs%2Fx 200" > "$STATE/variant_override"
live
expect_rc "a variant with an unexpected code fails" 1
expect_out_has "the variant is named with both codes" "FAIL: /_jobs variant enc-slash answers the recorded 400: status 200, want 400"
removed_all "after the variant code failure"
live_fresh
echo "/_jobs 502" > "$STATE/variant_override"
live
expect_out_has "a 503 variant answering 502 fails" "FAIL: /_jobs variant exact answers the recorded 503 with the friendly body: status 502, want 503"

# the probe table's codes come from the dynamic.yml header block, never from this script
live_fresh
sed 's/^# exact | 503$/# exact | 400/' "$script" > "$T_TMP/mut-header.sh"
chmod +x "$T_TMP/mut-header.sh"
run_cmd "$T_TMP/mut-header.sh" verify --live
expect_rc "a changed header code fails the run" 1
expect_out_has "the changed variant is named" "FAIL: /_jobs variant exact answers the recorded 400: status 503, want 400"
removed_all "after the header mutation"
live_fresh
sed '/^# upper | 503$/d' "$script" > "$T_TMP/mut-header2.sh"
chmod +x "$T_TMP/mut-header2.sh"
run_cmd "$T_TMP/mut-header2.sh" verify --live
expect_rc "a missing header row fails the run" 1
expect_out_has "the variant without a recorded code is named" "FAIL: /_jobs variant upper: no recorded code in the dynamic.yml variants block"
expect_eq "the script never retypes a recorded variant code" "$(grep -cE '^ *"?(exact|upper|sub)"? *\| *[0-9]{3}' "$script")" "0"

# a container that cannot be created: what exists is removed
live_fresh
touch "$STATE/run_fail_ingress-livetest-curl"
live
expect_rc "the curl container cannot be created" 1
expect_out_has "the creation failure is named" "could not create a test container"
expect_eq "the two containers already created and the failed name are removed" "$(sort "$STATE/removed_ids" | tr '\n' ' ')" "aaaaaaaaaaaa bbbbbbbbbbbb ingress-livetest-curl "

# a failed run that still created a container, and an unusable container id: the fixed name is force-removed too
live_fresh
echo "ingress-livetest-sibling" > "$STATE/bad_cid"
live
expect_rc "a malformed container id fails the run" 1
expect_out_has "the malformed container id is named" "docker run returned an unexpected container id"
expect_out_has "the manual removal command lists every fixture" "sudo docker rm -f ingress-livetest ingress-livetest-sibling ingress-livetest-curl ingress-livetest-hostile"
expect_eq "the tracked id and the possibly created name are removed" "$(sort "$STATE/removed_ids" | tr '\n' ' ')" "aaaaaaaaaaaa ingress-livetest-sibling "
expect_calls_has "a failed start force-removes the fixed container name" "docker rm -f ingress-livetest-sibling"

# input and listing errors stop the run before anything is created
live_fresh
rm "$R/etc/platform/ingress.env"
live
expect_rc "live: a missing env file fails" 1
expect_out_has "live: the unreadable env file is named" "cannot read /etc/platform/ingress.env"
expect_calls_lacks "live: a missing env file creates nothing" "run -d"
live_fresh
printf '# nothing\n' > "$R/etc/platform/ingress.env"
live
expect_rc "live: a missing PLATFORM_DOMAIN fails" 1
expect_out_has "live: the missing domain is named" "PLATFORM_DOMAIN on the host is missing or invalid"
expect_calls_lacks "live: a missing domain creates nothing" "run -d"
live_fresh
printf 'PLATFORM_DOMAIN=Not_A_Domain\n' > "$R/etc/platform/ingress.env"
live
expect_rc "live: an invalid PLATFORM_DOMAIN fails" 1
expect_out_has "live: the invalid domain is named" "PLATFORM_DOMAIN on the host is missing or invalid"
expect_calls_lacks "live: an invalid domain creates nothing" "run -d"
live_fresh
touch "$STATE/ps_fail_label"
live
expect_rc "live: docker ps failing (label listing) fails" 1
expect_out_has "live: the label listing failure is named" "cannot list containers over ssh as the administrator"
expect_calls_lacks "live: a failed label listing creates nothing" "run -d"
live_fresh
touch "$STATE/ps_fail_name"
live
expect_rc "live: docker ps failing (name listing) fails" 1
expect_out_has "live: the name listing failure is named" "cannot list containers over ssh as the administrator"
expect_calls_lacks "live: a failed name listing creates nothing" "run -d"

# the hostile-label probe: a competing high-priority traefik.* router must not let /_jobs through
live_fresh
live
expect_rc "hostile label: the run passes" 0
hostile_line="$(grep -F -- '--name ingress-livetest-hostile' "$CALL_LOG" | head -n1)"
hostile_problems() { # a docker run call-log line: prints what the hostile fixture is missing
  local l="$1" prio
  [[ "$l" == *"--label platform.app=ingress-livetest-hostile"* ]] || echo "no platform.app label"
  [[ "$l" == *'--label traefik.http.routers.ingress-livetest-hostile.rule=Host(`ingress-livetest-hostile.example.test`)'* ]] || echo "no competing Host rule label"
  prio="$(sed -n 's/.*traefik\.http\.routers\.ingress-livetest-hostile\.priority=\([0-9]*\).*/\1/p' <<<"$l")"
  { [[ "$prio" =~ ^[0-9]+$ ]] && [ "$prio" -ge 2000000000 ]; } || echo "priority '$prio' is not high"
}
expect_eq "hostile label: the fixture carries the platform.app label, a Host rule and a high priority" "$(hostile_problems "$hostile_line")" ""
expect_out_has "hostile label: /index.html is not routed (503)" "PASS: hostile-label app without a route file is not routed on /index.html"
expect_out_has "hostile label: /_jobs is not routed (503)" "PASS: hostile-label app without a route file is not routed on /_jobs"
expect_out_has "hostile label: the app's log shows no request" "PASS: hostile-label app: its log shows no routed request"
expect_calls_has "hostile label: the hostile app is stopped before any hold" "docker stop -t 1 ingress-livetest-hostile"
lfail "hostile labels get routed (Docker provider back)" hostile_routed "FAIL: hostile-label app without a route file is not routed on /index.html: status 200, want 503"
lfail "hostile app log shows a request" hostile_routed "hostile-label app: a request reached it"
lfail "hostile app cannot be stopped" hostile_stop_fail "could not stop the hostile-label app"
# the probe cannot be weakened unnoticed: a lower priority fails the fixture check, a wrong expected code fails the run
live_fresh
sed 's/^readonly HOSTILE_PRIORITY=.*$/readonly HOSTILE_PRIORITY=5/' "$script" > "$T_TMP/mut-hostile-prio.sh"
chmod +x "$T_TMP/mut-hostile-prio.sh"
run_cmd "$T_TMP/mut-hostile-prio.sh" verify --live
hostile_line="$(grep -F -- '--name ingress-livetest-hostile' "$CALL_LOG" | head -n1)"
expect_out_has_text "$(hostile_problems "$hostile_line")" "priority '5' is not high" "mutation: a lowered hostile priority is caught by the fixture check"
live_fresh
sed 's#"\$hostile_host" "/_jobs" 503 yes#"$hostile_host" "/_jobs" 200 yes#' "$script" > "$T_TMP/mut-hostile-code.sh"
chmod +x "$T_TMP/mut-hostile-code.sh"
run_cmd "$T_TMP/mut-hostile-code.sh" verify --live
expect_rc "mutation: expecting the wrong /_jobs code on the hostile app fails the run" 1
expect_out_has "mutation: the wrong expected code is named" "FAIL: hostile-label app without a route file is not routed on /_jobs: status 503, want 200"

# signals during the run still remove every container
live_bg() { # script args...; sets rc and out from the background run
  "$@" > "$T_TMP/bg.out" 2>&1 &
  BGPID=$!
  echo "$BGPID" > "$STATE/installer_pid"
  wait "$BGPID"
  rc=$?
  out="$(cat "$T_TMP/bg.out")"
}
live_fresh
echo 3 > "$STATE/kill_on_exec"
live_bg "$script" verify --live
expect_rc "TERM during the probes exits 143" 143
removed_all "after TERM during the probes"
live_fresh
echo 9 > "$STATE/kill_on_exec"
live_bg "$script" verify --live
expect_rc "TERM again, later in the run, exits 143" 143
removed_all "after a later TERM"

# --hold
traefik_line() { # host [with-ip: yes|no]
  if [ "${2:-no}" = "yes" ]; then
    printf '{"RequestHost":"%s","RequestPath":"/","request_Cf-Connecting-Ip":"%s","DownstreamStatus":200}\n' "$1" "$PROBE_IP"
  else
    printf '{"RequestHost":"%s","RequestPath":"/index.html","DownstreamStatus":200}\n' "$1"
  fi
}
hold_fresh() {
  live_fresh
  printf '\n' > "$T_TMP/tty-enter"
  export INSTALL_INGRESS_HOLD_TTY="$T_TMP/tty-enter"
  export INSTALL_INGRESS_HOLD_TIMEOUT=5
  traefik_line "$APP_HOST" no > "$STATE/traefik_log_pre"
}
hold_fresh
traefik_line "$APP_HOST" yes > "$STATE/traefik_log_post"
live --hold
expect_rc "hold: a tunnel entry with the right Host passes" 0
expect_out_has "hold: the public test hostname is printed" "https://$APP_HOST"
expect_out_has "hold: the tunnel entry passes" "PASS: hold: a request through the real tunnel (Cf-Connecting-Ip) was seen"
expect_out_has "hold: the Host check passes" "PASS: hold: the tunnel entry's Host equals the public test hostname"
expect_out_lacks "hold: the client address is never printed" "$PROBE_IP"
removed_all "after a passing hold"
expect_calls_has "hold: the stopped app is started again" "docker start ingress-livetest"

hold_fresh
traefik_line "$APP_HOST" no > "$STATE/traefik_log_post"
live --hold
expect_rc "hold: a probe-only log fails" 1
expect_out_has "hold: no Cf-Connecting-Ip entry is reported" "FAIL: hold: no request that carries Cf-Connecting-Ip arrived through the real tunnel"
removed_all "after a probe-only hold"

hold_fresh
{ traefik_line "$APP_HOST" yes; traefik_line "$APP_HOST" no; } > "$STATE/traefik_log_pre"
traefik_line "$APP_HOST" no > "$STATE/traefik_log_post"
live --hold
expect_rc "hold: a Cf-Connecting-Ip line from before the hold does not count" 1
expect_out_has "hold: the pre-hold entry is excluded" "FAIL: hold: no request that carries Cf-Connecting-Ip arrived"

hold_fresh
traefik_line "wrong.example.test" yes > "$STATE/traefik_log_post"
live --hold
expect_rc "hold: a wrong-Host tunnel entry fails" 1
expect_out_has "hold: the tunnel entry is still seen" "PASS: hold: a request through the real tunnel"
expect_out_has "hold: the Host check fails" "FAIL: hold: the tunnel entry's Host is not the public test hostname"
removed_all "after a wrong-Host hold"

hold_fresh
touch "$STATE/app_unrouted"
live --hold
expect_rc "hold: failed probes skip the hold" 1
expect_out_has "hold: the skip is reported" "hold skipped: automated probes failed"
expect_out_lacks "hold: no wait after failed probes" "HOLD:"

# without --hold the run never waits, even with a terminal that would block
hold_fresh
mkfifo "$T_TMP/blocking-tty"
export INSTALL_INGRESS_HOLD_TTY="$T_TMP/blocking-tty"
start=$SECONDS
run_cmd timeout 30 "$script" verify --live
elapsed=$((SECONDS - start))
expect_rc "no --hold: the run completes" 0
expect_out_lacks "no --hold: nothing is held" "HOLD:"
if [ "$elapsed" -lt 25 ]; then _pass; else _fail "no --hold: the run never waits" "took ${elapsed}s"; fi

# hold ended by the timeout: no readable terminal (timeout alone), then a terminal that stays silent
hold_fresh
traefik_line "$APP_HOST" yes > "$STATE/traefik_log_post"
export INSTALL_INGRESS_HOLD_TTY="$T_TMP/no-such-tty"
export INSTALL_INGRESS_HOLD_TIMEOUT=1
start=$SECONDS
live --hold
elapsed=$((SECONDS - start))
expect_rc "hold: ended by the timeout alone when no terminal is readable" 0
if [ "$elapsed" -ge 1 ] && [ "$elapsed" -lt 20 ]; then _pass; else _fail "hold: the timeout bounds the wait" "took ${elapsed}s"; fi
export INSTALL_INGRESS_HOLD_TTY="$T_TMP/blocking-tty"
rm -f "$STATE/removed_ids" "$STATE/stopped" "$STATE/killed"
( exec 9>"$T_TMP/blocking-tty"; sleep 8 ) &
holder=$!
start=$SECONDS
live --hold
elapsed=$((SECONDS - start))
kill "$holder" 2>/dev/null
wait "$holder" 2>/dev/null
expect_rc "hold: ended by the timeout when the terminal stays silent" 0
if [ "$elapsed" -ge 1 ] && [ "$elapsed" -lt 8 ]; then _pass; else _fail "hold: a silent terminal ends at the timeout" "took ${elapsed}s"; fi

# start_bg_hold: runs the held verify in the background (BGPID) and waits until it prints HOLD: (a signal sent earlier
# would hit a run that has created nothing). Returns 1, after one clear FAIL, when the run exits first or never gets
# there within 60 s; the caller then skips the signal and its assertions instead of cascading into a second FAIL.
start_bg_hold() {
  local waited=0
  : > "$T_TMP/bg.out"
  "$script" verify --live --hold > "$T_TMP/bg.out" 2>&1 &
  BGPID=$!
  while ! grep -q 'HOLD:' "$T_TMP/bg.out"; do
    if ! kill -0 "$BGPID" 2>/dev/null; then
      rc=0
      wait "$BGPID" || rc=$?
      out="$(cat "$T_TMP/bg.out")"
      _fail "the run exited (rc $rc) before it printed HOLD:"
      return 1
    fi
    if [ "$waited" -ge 600 ]; then
      kill -TERM "$BGPID" 2>/dev/null
      wait "$BGPID" 2>/dev/null
      out="$(cat "$T_TMP/bg.out")"
      _fail "the run never printed HOLD: within 60 s"
      return 1
    fi
    sleep 0.1
    waited=$((waited + 1))
  done
  _pass
}

# a signal during the hold still removes every container, promptly
hold_fresh
traefik_line "$APP_HOST" yes > "$STATE/traefik_log_post"
export INSTALL_INGRESS_HOLD_TTY="$T_TMP/no-such-tty"
export INSTALL_INGRESS_HOLD_TIMEOUT=60
if start_bg_hold; then
  start=$SECONDS
  kill -TERM "$BGPID"
  wait "$BGPID"
  rc=$?
  elapsed=$((SECONDS - start))
  out="$(cat "$T_TMP/bg.out")"
  expect_rc "TERM during the hold exits 143" 143
  removed_all "after TERM during the hold"
  if [ "$elapsed" -lt 20 ]; then _pass; else _fail "TERM during the hold is prompt" "took ${elapsed}s"; fi
fi
hold_fresh
traefik_line "$APP_HOST" yes > "$STATE/traefik_log_post"
export INSTALL_INGRESS_HOLD_TTY="$T_TMP/no-such-tty"
export INSTALL_INGRESS_HOLD_TIMEOUT=60
if start_bg_hold; then
  kill -HUP "$BGPID"
  wait "$BGPID"
  rc=$?
  out="$(cat "$T_TMP/bg.out")"
  expect_rc "HUP during the hold exits 129" 129
  removed_all "after HUP during the hold"
fi

# hold: the log window is a host-clock timestamp (docker logs --since), stdout only, and only the test host counts
hold_fresh
traefik_line "$APP_HOST" yes > "$STATE/traefik_log_post"
live --hold
expect_rc "hold since: a passing run" 0
expect_eq "hold since: the log is read once with --since an epoch timestamp" "$(grep -cE '^docker logs --since [0-9]+\.[0-9]+ dddddddddddd$' "$CALL_LOG")" "1"
expect_calls_has "hold since: the timestamp is the host's clock" "date -u +%s.%N"
hold_fresh
: > "$STATE/traefik_log_post"
traefik_line "$APP_HOST" yes > "$STATE/stderr_cf_line"
live --hold
expect_rc "hold stdout: a matching line on stderr does not count" 1
expect_out_has "hold stdout: the stderr line is ignored" "FAIL: hold: no request that carries Cf-Connecting-Ip arrived"
hold_fresh
printf '{"RequestHost":"other.example.test","RequestPath":"/api/x","request_Cf-Connecting-Ip":"%s"}\n' "$PROBE_IP" > "$STATE/traefik_log_post"
live --hold
expect_rc "hold foreign: tunnel traffic for another app alone fails" 1
expect_out_has "hold foreign: no entry for the test host or page" "none for the test hostname or its page"
expect_out_lacks "hold foreign: the foreign request does not pass the tunnel check" "PASS: hold: a request through the real tunnel"
hold_fresh
{ printf '{"RequestHost":"other.example.test","RequestPath":"/api/x","request_Cf-Connecting-Ip":"%s"}\n' "$PROBE_IP"; traefik_line "$APP_HOST" yes; } > "$STATE/traefik_log_post"
live --hold
expect_rc "hold foreign: the test host entry still passes next to foreign traffic" 0
expect_out_has "hold foreign: the Host check passes" "PASS: hold: the tunnel entry's Host equals the public test hostname"

# hold: failure branches
hold_case() { # label, switch file, expected message
  hold_fresh
  traefik_line "$APP_HOST" yes > "$STATE/traefik_log_post"
  touch "$STATE/$2"
  live --hold
  expect_rc "hold fails: $1" 1
  expect_out_has "hold failure message: $1" "$3"
  expect_out_lacks "hold failure: no wait after: $1" "HOLD:"
  removed_all "after the hold failure ($1)"
}
hold_case "the test app cannot be restarted" start_fail "FAIL: hold: could not restart the test app"
hold_case "the restarted app is never routed again" start_stale "FAIL: hold: the restarted test app is not routed again (last status 502)"
hold_case "the traefik container id is empty" traefik_id_empty "FAIL: hold: cannot find the traefik container"
hold_case "listing the traefik container fails" ps_fail_traefik "FAIL: hold: cannot find the traefik container"
hold_case "the host clock cannot be read" date_fail "FAIL: hold: cannot read the host clock"
hold_case "the host clock returns garbage" date_bad "FAIL: hold: the host clock returned an unusable timestamp"
hold_fresh
traefik_line "$APP_HOST" yes > "$STATE/traefik_log_post"
touch "$STATE/tlog_fail"
live --hold
expect_rc "hold fails: the traefik log cannot be read after the hold" 1
expect_out_has "hold failure message: the log read" "FAIL: hold: cannot read the traefik log after the hold"
removed_all "after the log read failure"

# the verify --live section ends here: every section after it is swept again
priv_watch_on

priv_watch_finish
t_finish
