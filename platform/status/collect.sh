#!/bin/bash -p
# collect.sh: the host-side collector of the status page. Run by a root systemd timer every 30 s, it turns docker, procfs and
# the existing platform files into three small TSV snapshots that the page and the alerter read (read-only; no container
# ever needs the docker socket). The format is the "Snapshot files" contract of the status-page plan:
#
#   host.tsv      one line: collected_at (UTC ISO 8601 Z), mem_total_kb, mem_available_kb, pg_conns, pg_max_conns, app_count
#   apps.tsv      one line per registered app: app, state, docker_health, probe, tag, deployed_at, mem_current_b, mem_cap_b,
#                 hostname (the served host label: the optional hostname, else the app name), display_name, notifs_app_id
#                 (display_name: the app.yaml value when it has one of the validated shape, else `-`; notifs_app_id:
#                 `apps_<notifs_id>` only when app.yaml has `notifs: true`, else `-`)
#   services.tsv  one line per service: name (postgres|redis|platform-status|platform-alerter), state (up|down|-), detail
#
# A value that could not be read is `-`, never `0`. A source that fails leaves `-` in exactly its own fields and the rest stay
# correct. All three files are written atomically (temp file in the same directory, then rename), services.tsv and apps.tsv
# first and host.tsv LAST, so a fresh collected_at means every source was attempted and a run killed part way leaves the
# previous complete files. Every external call runs under `timeout` and under one whole-run deadline (20 s, below the unit's
# TimeoutStartSec=25): a phase that would start after the deadline is skipped (rc=124) and its fields are `-`.
#
# Readers may see the new services.tsv or apps.tsv beside the previous host.tsv for a moment (host.tsv is renamed last), so
# one transient sample where app_count and the apps.tsv line count differ is expected; it briefly shows on the page as a
# source error (the alerter freezes the per-app rules for that sample). The registry and deploy trees are controlled by other users: a symlinked app directory, app.yaml,
# current/ or tag file is never followed and a FIFO never opened, and only values of the expected shape are published.
# The symlink checks on $DEPLOY_ROOT/$app, current and safe_file are check-then-read, so they are TOCTOU. That residual
# risk is accepted: only strictly regex-validated values are published and nothing is written to those paths.
# `set -e` is deliberately off: phase() returns its rc in PH_RC and every failure is handled where it happens.
#
# Logging: each phase logs `phase=<name> rc=<n> dur=<ms>` (plus the error text of a failed call, never a secret: the
# collector reads none) on stderr and through `logger -t platform-status-collect`.
#
# Redis liveness is a PING as the passwordless `health` user, the same invocation as the platform-data-redis healthcheck
# in platform/data/compose.yaml; the Redis admin password file is never read.
#
# Exit: 0 snapshots written | 1 the output directory is unusable.
#
# Env overrides (tests only, honoured only with COLLECT_TESTING=1; otherwise dropped with a warning naming them, never their
# values): COLLECT_OUT_DIR, COLLECT_REGISTRY_ROOT, COLLECT_DEPLOY_ROOT, COLLECT_MEMINFO, COLLECT_CGROUP_ROOT,
# COLLECT_NETWORK, COLLECT_PG_CONTAINER, COLLECT_REDIS_CONTAINER, COLLECT_DEADLINE, COLLECT_EXEC_TIMEOUT,
# COLLECT_PROBE_TIMEOUT, COLLECT_PROBE_BOUND.
set -uo pipefail

export LC_ALL=C

if [ "${COLLECT_TESTING:-}" != "1" ]; then
  dropped=""
  for v in $(compgen -v COLLECT_); do
    unset "$v"
    dropped="$dropped $v"
  done
  if [ -n "$dropped" ]; then echo "WARN: ignoring test overrides without COLLECT_TESTING=1:$dropped" >&2; fi
  unset dropped v
fi

readonly APP_RE='^[a-z][a-z0-9-]{1,30}$'
# The validator's display_name shape (platform/registry/validate-app-yaml.sh): 1-60 of letters, digits, space and . , ' ! & + -
readonly DISPLAY_RE="^[A-Za-z0-9][-A-Za-z0-9 .,'!&+]{0,59}\$"
OUT_DIR="${COLLECT_OUT_DIR:-/var/lib/platform/status}"
REG_ROOT="${COLLECT_REGISTRY_ROOT:-/var/lib/platform/registry}"
DEPLOY_ROOT="${COLLECT_DEPLOY_ROOT:-/var/lib/platform/deploy}"
MEMINFO="${COLLECT_MEMINFO:-/proc/meminfo}"
CGROUP_ROOT="${COLLECT_CGROUP_ROOT:-/sys/fs/cgroup}"
NETWORK="${COLLECT_NETWORK:-platform}"
PG="${COLLECT_PG_CONTAINER:-platform-data-postgres}"
REDIS="${COLLECT_REDIS_CONTAINER:-platform-data-redis}"
DEADLINE="${COLLECT_DEADLINE:-20}"
EXEC_TIMEOUT="${COLLECT_EXEC_TIMEOUT:-5}"
PROBE_TIMEOUT="${COLLECT_PROBE_TIMEOUT:-3}"
PROBE_BOUND="${COLLECT_PROBE_BOUND:-8}"
for n in DEADLINE EXEC_TIMEOUT PROBE_TIMEOUT PROBE_BOUND; do
  [[ "${!n}" =~ ^[1-9][0-9]{0,3}$ ]] || { echo "collect: $n must be a positive whole number" >&2; exit 1; }
done

START=$SECONDS
WORK=""
ERRF=""
PH_OUT=""
PH_RC=0
PH_SKIPPED=0
DOCKER_OK=0

# shellcheck disable=SC2329,SC2317 # invoked through the EXIT trap
cleanup() {
  local p
  for p in $(jobs -p); do kill "$p" 2>/dev/null; done
  [ -z "$WORK" ] || rm -rf -- "$WORK"
  return 0
}

log() {
  printf '%s collect %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2
  logger -t platform-status-collect -- "$*" 2>/dev/null || true
}

remaining() { echo $((DEADLINE - (SECONDS - START))); }

# phase <name> <timeout-s> <cmd...>: runs the command under timeout (clamped to the whole-run deadline) with stdin closed.
# Sets PH_OUT (stdout) and PH_RC (124 = timed out or skipped because the deadline passed). Never exits.
phase() {
  local name="$1" t="$2" rem a b errtext
  shift 2
  rem="$(remaining)"
  PH_SKIPPED=0
  if [ "$rem" -le 0 ]; then
    PH_OUT=""
    PH_RC=124
    PH_SKIPPED=1
    : >"$ERRF"
    log "phase=$name rc=124 dur=0ms skipped: whole-run deadline of ${DEADLINE}s passed"
    return 0
  fi
  [ "$t" -le "$rem" ] || t="$rem"
  : >"$ERRF"
  a="${EPOCHREALTIME/./}"
  PH_RC=0
  PH_OUT="$(timeout --kill-after=1 "$t" "$@" 2>"$ERRF" </dev/null)" || PH_RC=$?
  b="${EPOCHREALTIME/./}"
  if [ "$PH_RC" -eq 0 ]; then
    log "phase=$name rc=0 dur=$(((b - a) / 1000))ms"
  else
    errtext="$(head -c 300 "$ERRF" | tr '\n\t' '  ')"
    log "phase=$name rc=$PH_RC dur=$(((b - a) / 1000))ms err=${errtext:-none}"
  fi
  return 0
}

# is_timeout_rc <rc>: 124 (timeout), 137 (killed after the grace) and 143 (terminated) all mean "did not answer in time".
is_timeout_rc() { case "$1" in 124 | 137 | 143) return 0 ;; *) return 1 ;; esac; }

# safe_file <path>: a regular file that is not a symlink (a registry or deploy-user controlled path is never followed by
# root, and a FIFO or device never opens).
safe_file() { [ -f "$1" ] && [ ! -L "$1" ]; }

# read_value <file> <regex>: the first line (at most 200 bytes) of a safe file when it matches the regex, else empty.
read_value() {
  local v
  safe_file "$1" || return 0
  v="$(timeout 2 head -c 200 -- "$1" 2>/dev/null)" || return 0
  v="${v%%$'\n'*}" # first line, without a second head in a pipe: that pipeline lost the value under CPU load
  if [[ "$v" =~ $2 ]]; then printf '%s' "$v"; fi
}

# yaml_get <file> <key>: a top-level scalar of an app.yaml, quotes and a trailing comment removed.
yaml_get() {
  # shellcheck disable=SC2016 # $0 belongs to awk, not the shell
  timeout 2 awk -v k="$2" '
    index($0, k ":") == 1 {
      v = substr($0, length(k) + 2)
      sub(/^[ ]+/, "", v); sub(/[ ]+#.*$/, "", v); sub(/[ ]+$/, "", v)
      if (v ~ /^".*"$/ || v ~ /^\047.*\047$/) v = substr(v, 2, length(v) - 2)
      print v
      exit
    }' "$1"
}

# write_atomic <name>: stdin becomes $OUT_DIR/<name> (0644) by temp file plus rename in the same directory.
write_atomic() {
  local tmp
  tmp="$(mktemp "$OUT_DIR/.$1.XXXXXX")" || return 1
  cat >"$tmp" || { rm -f -- "$tmp"; return 1; }
  if chmod 0644 "$tmp" && mv -f -T -- "$tmp" "$OUT_DIR/$1"; then return 0; fi
  rm -f -- "$tmp"
  return 1
}

# inspect <container>: sets IN_CLASS (ok|absent|unknown) and, when ok, IN_STATE IN_HEALTH IN_ID IN_IP.
# Health is the healthcheck status, or `none` when the container defines no healthcheck.
inspect() {
  local fmt
  # shellcheck disable=SC2016 # a Go template, not shell
  fmt='{{.State.Status}} {{if index .State "Health"}}{{.State.Health.Status}}{{else}}none{{end}} {{.Id}} {{with index .NetworkSettings.Networks "'"$NETWORK"'"}}{{.IPAddress}}{{end}}'
  IN_CLASS="unknown"
  IN_STATE="-"
  IN_HEALTH="-"
  IN_ID=""
  IN_IP=""
  [ "$DOCKER_OK" -eq 1 ] || return 0
  phase "inspect-$1" "$EXEC_TIMEOUT" docker container inspect --format "$fmt" -- "$1"
  if [ "$PH_RC" -eq 0 ]; then
    # shellcheck disable=SC2034
    read -r IN_STATE IN_HEALTH IN_ID IN_IP <<<"$PH_OUT"
    [[ "$IN_IP" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || IN_IP=""
    case "$IN_STATE" in
      created | running | paused | restarting | removing | exited | dead) IN_CLASS="ok" ;;
      *) IN_STATE="-" ;;
    esac
    case "$IN_HEALTH" in healthy | unhealthy | starting | none) ;; *) IN_HEALTH="-"; IN_CLASS="unknown" ;;
    esac
  elif [ "$PH_RC" -ne 124 ] && grep -qiF "No such container" "$ERRF"; then
    IN_CLASS="absent"
  fi
  if [ "$IN_CLASS" = "ok" ] && [ -z "$IN_ID" ]; then IN_CLASS="unknown"; fi
  if [ "$IN_CLASS" != "ok" ]; then
    IN_STATE="-"
    IN_HEALTH="-"
  fi
  return 0
}

# mem_bytes <full container id>: the cgroup memory.current in bytes, or `-` (one unreadable cgroup never affects another).
mem_bytes() {
  local id="$1" f v
  [[ "$id" =~ ^[0-9a-f]{12,64}$ ]] || { echo "-"; return 0; }
  for f in "$CGROUP_ROOT/system.slice/docker-$id.scope/memory.current" "$CGROUP_ROOT/docker/$id/memory.current"; do
    if [ -r "$f" ]; then
      v="$(head -c 32 "$f" 2>/dev/null | tr -d '[:space:]')"
      if [[ "$v" =~ ^[0-9]+$ ]]; then echo "$v"; return 0; fi
    fi
  done
  echo "-"
}

# probe_one <app> <ip> <port> <path>: the app's own 3 s HTTP check; writes ok|fail|- to $WORK/probe.<app>. Runs in a subshell.
probe_one() {
  local app="$1" url="http://$2:$3$4" res="-"
  ERRF="$WORK/err.$app"
  phase "probe-$app" "$((PROBE_TIMEOUT + 1))" curl -fsS --noproxy "*" --proto =http -o /dev/null --max-time "$PROBE_TIMEOUT" -- "$url"
  case "$PH_RC" in
    0) res="ok" ;;
    124 | 137 | 143 | 28) res="-" ;; # timed out or skipped: not completed
    *) res="fail" ;;
  esac
  printf '%s\n' "$res" >"$WORK/probe.$app"
}

# svc_from_container <name> <inspect results already set>: prints the services.tsv state and detail for a docker-derived row.
svc_row() {
  local name="$1" state detail
  inspect "$name"
  case "$IN_CLASS" in
    unknown) state="-"; detail="-" ;;
    absent) state="down"; detail="absent" ;;
    *)
      if [ "$IN_STATE" != "running" ]; then
        state="down"
        detail="$IN_STATE"
      else
        case "$IN_HEALTH" in
          healthy) state="up"; detail="healthy" ;;
          unhealthy) state="down"; detail="unhealthy" ;;
          starting) state="up"; detail="starting" ;;
          none) state="up"; detail="none" ;;
          *) state="-"; detail="-" ;;
        esac
      fi
      ;;
  esac
  printf '%s\t%s\t%s\n' "$name" "$state" "$detail"
}

main() {
  local app dir yaml cap port hpath hostname_v tag dep memc probe_state
  local mem_total="-" mem_avail="-" pg_conns="-" pg_max="-" app_count="-" running=0 now x
  local pg_state="-" pg_detail="-" rd_state="-" rd_detail="-"
  local -a APPS=()
  local -A A_STATE A_HEALTH A_ID A_IP A_YAML_OK A_CAP A_PORT A_HPATH A_HOST A_PROBE A_DISP A_NAPP
  local disp nflag nstem

  [ -d "$OUT_DIR" ] && [ ! -L "$OUT_DIR" ] && [ -w "$OUT_DIR" ] || { echo "collect: output directory $OUT_DIR is missing, a symlink or not writable" >&2; exit 1; }
  WORK="$(mktemp -d)"
  ERRF="$WORK/err.main"
  trap cleanup EXIT
  trap 'exit 143' TERM INT HUP
  umask 022
  # A run killed between mktemp and rename leaves a dot-temp; sweep the old ones (never a live run's: those are minutes younger).
  find "$OUT_DIR" -maxdepth 1 -type f \( -name '.host.tsv.*' -o -name '.apps.tsv.*' -o -name '.services.tsv.*' \) -mmin +5 -delete 2>/dev/null || true
  log "start deadline=${DEADLINE}s"

  # Host memory.
  if [ -r "$MEMINFO" ]; then
    mem_total="$(awk '$1 == "MemTotal:" && $2 ~ /^[0-9]+$/ { print $2; exit }' "$MEMINFO")"
    mem_avail="$(awk '$1 == "MemAvailable:" && $2 ~ /^[0-9]+$/ { print $2; exit }' "$MEMINFO")"
    [[ "$mem_total" =~ ^[0-9]+$ ]] && [ "$mem_total" -gt 0 ] || { mem_total="-"; mem_avail="-"; }
    [[ "$mem_avail" =~ ^[0-9]+$ ]] || mem_avail="-"
    [ "$mem_total" != "-" ] || mem_avail="-"
  fi
  if [ "$mem_total" = "-" ]; then
    log "phase=meminfo rc=1 err=MemTotal unreadable in the meminfo file"
  else
    log "phase=meminfo rc=0 total=$mem_total avail=$mem_avail"
  fi

  # The app list: `-` when the registry directory cannot be listed, else the count of valid app directories.
  if [ -d "$REG_ROOT" ] && [ -r "$REG_ROOT" ] && [ -x "$REG_ROOT" ]; then
    for dir in "$REG_ROOT"/*/; do
      [ -d "$dir" ] || continue
      [ ! -L "${dir%/}" ] || continue # a symlinked app directory is refused, as the registry README requires
      app="$(basename "$dir")"
      [[ "$app" =~ $APP_RE ]] || continue
      [[ "$app" != *-test ]] || continue # a throwaway test instance is never an app on the status page (no "is down" alert)
      APPS+=("$app")
    done
    app_count="${#APPS[@]}"
    log "phase=registry rc=0 apps=$app_count"
  else
    log "phase=registry rc=1 err=registry directory unreadable"
  fi

  # Docker reachable? One cheap daemon call decides between "no container" and "cannot read".
  phase "docker-ping" "$EXEC_TIMEOUT" docker version --format '{{.Server.Version}}'
  if [ "$PH_RC" -eq 0 ] && [ -n "$PH_OUT" ]; then DOCKER_OK=1; fi

  # services.tsv
  { # Postgres: container state, then pg_isready; connection counts only while it is up.
    inspect "$PG"
    case "$IN_CLASS" in
      unknown) pg_state="-"; pg_detail="-" ;;
      absent) pg_state="down"; pg_detail="absent" ;;
      *)
        if [ "$IN_STATE" != "running" ]; then
          pg_state="down"; pg_detail="$IN_STATE"
        else
          # The in-container tools carry their own bounds (-t, connect and statement timeouts) so a wedged server does not
          # leave a stuck client behind every 30 s (the local `timeout` only kills the docker client).
          phase "pg-isready" "$EXEC_TIMEOUT" docker exec "$PG" pg_isready -t 3 -U postgres
          if [ "$PH_RC" -eq 0 ]; then
            pg_state="up"; pg_detail="ready"
            phase "pg-conns" "$EXEC_TIMEOUT" docker exec -e PGCONNECT_TIMEOUT=3 -e "PGOPTIONS=-c statement_timeout=3000" "$PG" psql -X -U postgres -d postgres -At -c "SELECT count(*) || '|' || current_setting('max_connections') FROM pg_stat_activity"
            if [ "$PH_RC" -eq 0 ] && [[ "$PH_OUT" =~ ^([0-9]+)\|([0-9]+)$ ]]; then
              pg_conns="${BASH_REMATCH[1]}"
              pg_max="${BASH_REMATCH[2]}"
            fi
          elif [ "$PH_SKIPPED" -eq 1 ]; then
            pg_state="-"; pg_detail="-"
          elif is_timeout_rc "$PH_RC"; then
            pg_state="down"; pg_detail="timeout"
          else
            pg_state="down"; pg_detail="not ready"
          fi
        fi
        ;;
    esac
    inspect "$REDIS"
    case "$IN_CLASS" in
      unknown) rd_state="-"; rd_detail="-" ;;
      absent) rd_state="down"; rd_detail="absent" ;;
      *)
        if [ "$IN_STATE" != "running" ]; then
          rd_state="down"; rd_detail="$IN_STATE"
        else
          phase "redis-ping" "$EXEC_TIMEOUT" docker exec "$REDIS" redis-cli --user health --pass placeholder --no-auth-warning ping
          if [ "$PH_RC" -eq 0 ] && [ "$PH_OUT" = "PONG" ]; then
            rd_state="up"; rd_detail="pong"
          elif [ "$PH_SKIPPED" -eq 1 ]; then
            rd_state="-"; rd_detail="-"
          elif is_timeout_rc "$PH_RC"; then
            rd_state="down"; rd_detail="timeout"
          else
            rd_state="down"; rd_detail="no pong"
          fi
        fi
        ;;
    esac
    printf 'postgres\t%s\t%s\n' "$pg_state" "$pg_detail"
    printf 'redis\t%s\t%s\n' "$rd_state" "$rd_detail"
    svc_row "platform-status"
    svc_row "platform-alerter"
  } >"$WORK/services.tsv"

  # Per app: registry facts, deploy facts, container state.
  for app in "${APPS[@]}"; do
    yaml="$REG_ROOT/$app/app.yaml"
    A_YAML_OK[$app]=0
    A_CAP[$app]="-"
    A_PORT[$app]=""
    A_HPATH[$app]=""
    A_HOST[$app]="-"
    A_DISP[$app]="-"
    A_NAPP[$app]="-"
    if safe_file "$yaml"; then
      A_YAML_OK[$app]=1
      cap="$(yaml_get "$yaml" memory_cap)"
      if [[ "$cap" =~ ^([1-9][0-9]{0,2})m$ ]]; then A_CAP[$app]=$((BASH_REMATCH[1] * 1048576)); fi
      port="$(yaml_get "$yaml" port)"
      if [[ "$port" =~ ^[0-9]{1,5}$ ]] && [ "$((10#$port))" -ge 1 ] && [ "$((10#$port))" -le 65535 ]; then A_PORT[$app]="$((10#$port))"; fi
      hpath="$(yaml_get "$yaml" health_path)"
      if [ -n "$hpath" ]; then
        # An unusable path is kept as "?" so the probe is `-` (not completed), never `na`.
        if [[ "$hpath" =~ ^/[A-Za-z0-9._~/%-]*$ ]]; then A_HPATH[$app]="$hpath"; else A_HPATH[$app]="?"; fi
      fi
      hostname_v="$(yaml_get "$yaml" hostname)"
      if [ -z "$hostname_v" ]; then hostname_v="$app"; fi
      if [[ "$hostname_v" =~ $APP_RE ]]; then A_HOST[$app]="$hostname_v"; fi
      # display_name: written whenever app.yaml has a value of the validated shape, else `-` (no tab or markup ever passes).
      disp="$(yaml_get "$yaml" display_name)"
      if [[ "$disp" =~ $DISPLAY_RE ]]; then A_DISP[$app]="$disp"; fi
      # notifs_app_id: the full hub app_id, only for an app with `notifs: true` and a valid notifs_id; the id is never the name.
      nflag="$(yaml_get "$yaml" notifs)"
      nstem="$(yaml_get "$yaml" notifs_id)"
      if [ "$nflag" = "true" ] && [[ "$nstem" =~ ^[a-z0-9][a-z0-9_]{0,57}$ ]]; then A_NAPP[$app]="apps_$nstem"; fi
    fi
    inspect "app-$app"
    A_STATE[$app]="$IN_STATE"
    A_HEALTH[$app]="$IN_HEALTH"
    A_ID[$app]="$IN_ID"
    A_IP[$app]="$IN_IP"
    if [ "$IN_CLASS" = "absent" ]; then A_STATE[$app]="absent"; A_HEALTH[$app]="-"; fi
  done

  # Probes: bounded concurrency, all under the whole-run deadline (a probe not finished or not started by then stays `-`).
  for app in "${APPS[@]}"; do
    if [ "${A_YAML_OK[$app]}" -ne 1 ]; then A_PROBE[$app]="-"; continue; fi
    if [ -z "${A_HPATH[$app]}" ]; then A_PROBE[$app]="na"; continue; fi
    A_PROBE[$app]="-"
    [ "${A_HPATH[$app]}" != "?" ] && [ -n "${A_PORT[$app]}" ] && [ "${A_STATE[$app]}" = "running" ] && [ -n "${A_IP[$app]}" ] || continue
    while [ "$running" -ge "$PROBE_BOUND" ]; do
      wait -n 2>/dev/null || true
      [ "$running" -le 0 ] || running=$((running - 1))
    done
    if [ "$(remaining)" -le 0 ]; then
      log "phase=probe-$app rc=124 dur=0ms skipped: whole-run deadline of ${DEADLINE}s passed"
      continue
    fi
    probe_one "$app" "${A_IP[$app]}" "${A_PORT[$app]}" "${A_HPATH[$app]}" &
    running=$((running + 1))
  done
  wait
  for app in "${APPS[@]}"; do
    if [ -s "$WORK/probe.$app" ]; then
      probe_state="$(head -n1 "$WORK/probe.$app")"
      case "$probe_state" in ok | fail) A_PROBE[$app]="$probe_state" ;; *) A_PROBE[$app]="-" ;; esac
    fi
  done

  # apps.tsv
  : >"$WORK/apps.tsv"
  for app in "${APPS[@]}"; do
    tag="-"
    dep="-"
    # The deploy tree is deploy-user controlled: root never follows a symlinked directory or file there, and only values
    # of the expected shape are published (anything else stays `-`).
    if [ ! -L "$DEPLOY_ROOT/$app" ] && [ ! -L "$DEPLOY_ROOT/$app/current" ]; then
      x="$(read_value "$DEPLOY_ROOT/$app/current/tag" '^[A-Za-z0-9._:@/+-]{1,128}$')"
      [ -z "$x" ] || tag="$x"
      x="$(read_value "$DEPLOY_ROOT/$app/current/deployed-at" '^[0-9T:Z.+-]{1,40}$')"
      [ -z "$x" ] || dep="$x"
    fi
    memc="-"
    [ -z "${A_ID[$app]}" ] || memc="$(mem_bytes "${A_ID[$app]}")"
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$app" "${A_STATE[$app]}" "${A_HEALTH[$app]}" "${A_PROBE[$app]}" \
      "$tag" "$dep" "$memc" "${A_CAP[$app]}" "${A_HOST[$app]}" "${A_DISP[$app]}" "${A_NAPP[$app]}" >>"$WORK/apps.tsv"
  done

  # Write: services, apps, then host.tsv last.
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  write_atomic services.tsv <"$WORK/services.tsv" || { log "phase=write-services rc=1"; exit 1; }
  write_atomic apps.tsv <"$WORK/apps.tsv" || { log "phase=write-apps rc=1"; exit 1; }
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$now" "$mem_total" "$mem_avail" "$pg_conns" "$pg_max" "$app_count" | write_atomic host.tsv || { log "phase=write-host rc=1"; exit 1; }
  log "end rc=0 dur=$((SECONDS - START))s apps=$app_count docker=$DOCKER_OK"
}

main "$@"
