#!/usr/bin/env bash
# Static checks for the status page and alerter image and compose project (compose.yaml, Dockerfile, route.yml.tmpl).
# Offline and fast: no docker. Each security property has a mutation case: a mutated copy of the tree must fail with a
# named reason, and the unmutated tree must pass.
#
# compose.yaml is read with yaml-subset.sh, which refuses anything outside a small regular YAML subset, so a file that
# drifts out of what the test understands fails here instead of being misread.
# shellcheck disable=SC1091,SC2016
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
# shellcheck source=../lib/yaml-subset-mem.sh
. "$here/../lib/yaml-subset-mem.sh"

t_init

jobs_dir="$here/../jobs"

# Mounts per service, exactly: container path -> mode (host and container paths are identical). The input directories
# are read-only directories, never single files; only the alerter has the one read-write mount.
page_ro="/var/lib/platform/status /var/lib/platform/backup-status /var/lib/platform/jobs-status /etc/platform/status-page"
page_rw=""
alerter_ro="/var/lib/platform/status /var/lib/platform/backup-status /var/lib/platform/jobs-status /var/lib/platform/notifs"
alerter_rw="/var/lib/platform/status-state"
page_input=/etc/platform/status-page
alerter_input=/var/lib/platform/notifs

REASONS=()
r() { REASONS+=("$*"); }

# check_dockerfile <file>: base images pinned by digest, the builder equal to the jobs runner's, the COPY list in step
# with the source files.
check_dockerfile() {
  local file="$1" dir gov line n_from=0 builder_tag src jobs_builder own_builder f
  dir="$(dirname "$file")"
  if [ ! -s "$file" ]; then r "Dockerfile: file is missing"; return; fi
  gov="$(tr -d '[:space:]' < "$jobs_dir/GO_VERSION" 2>/dev/null)"
  jobs_builder="$(grep -E '^FROM[[:space:]]+golang:' "$jobs_dir/Dockerfile" | head -n 1 | sed -E 's/^FROM[[:space:]]+([^[:space:]]+).*/\1/')"
  own_builder="$(grep -E '^FROM[[:space:]]+golang:' "$file" | head -n 1 | sed -E 's/^FROM[[:space:]]+([^[:space:]]+).*/\1/')"
  [ -n "$jobs_builder" ] && [ "$own_builder" = "$jobs_builder" ] || r "Dockerfile: the golang builder ($own_builder) must equal platform/jobs/Dockerfile's ($jobs_builder)"
  while IFS= read -r line; do
    n_from=$((n_from + 1))
    if ! [[ "$line" =~ ^FROM[[:space:]]+(golang:[0-9.]+|gcr\.io/distroless/static-debian12:nonroot)@sha256:[0-9a-f]{64}([[:space:]]+AS[[:space:]]+[a-z]+)?$ ]]; then
      r "Dockerfile: base image is not a pinned golang or distroless/static-debian12:nonroot with a sha256 digest ($line)"
    fi
    if [[ "$line" =~ ^FROM[[:space:]]+golang:([0-9.]+)@ ]]; then
      builder_tag="${BASH_REMATCH[1]}"
      [ "$builder_tag" = "$gov" ] || r "Dockerfile: builder golang:$builder_tag differs from GO_VERSION $gov"
    fi
  done < <(grep -E '^FROM[[:space:]]' "$file")
  [ "$n_from" -eq 2 ] || r "Dockerfile: want exactly two FROM stages (builder, final), got $n_from"
  grep -E '^FROM[[:space:]]' "$file" | head -n 1 | grep -q 'golang:' || r "Dockerfile: the first stage must be the golang builder"
  grep -E '^FROM[[:space:]]' "$file" | tail -n 1 | grep -q 'gcr.io/distroless/static-debian12:nonroot@' || r "Dockerfile: the final stage must be gcr.io/distroless/static-debian12:nonroot by digest"
  grep -qxF 'USER 65532:65532' "$file" || r "Dockerfile: USER must be 65532:65532"
  grep -qF 'CGO_ENABLED=0' "$file" || r "Dockerfile: CGO_ENABLED=0 is required"
  grep -qF -- '-trimpath' "$file" || r "Dockerfile: -trimpath is required"
  grep -qxE 'ARG VERSION(=.*)?' "$file" || r "Dockerfile: ARG VERSION is required"
  grep -qF -- '-X main.version=${VERSION}' "$file" || r "Dockerfile: the version must be set with -X main.version=\${VERSION}"
  grep -qE '^COPY --from=build ' "$file" || r "Dockerfile: the final stage must copy the binary from the build stage"
  grep -qxF 'ENTRYPOINT ["/status"]' "$file" || r "Dockerfile: ENTRYPOINT must be [\"/status\"]"
  # Every COPY source must exist and be a file.
  while IFS= read -r line; do
    [[ "$line" == COPY\ --from=* ]] && continue
    while IFS= read -r src; do
      [ -e "$dir/$src" ] || r "Dockerfile: COPY source '$src' does not exist (the COPY list and the files drifted)"
      [[ "$src" == */ || "$src" == . || -d "$dir/$src" ]] && r "Dockerfile: COPY must name files, not the directory '$src'"
    done < <(awk '{ for (i = 2; i < NF; i++) if ($i !~ /^--/) print $i }' <<<"$line")
  done < <(grep -E '^COPY[[:space:]]' "$file")
  # Every non-test Go file and every embedded asset must be in the COPY list, or the image build breaks.
  for f in "$dir"/*.go "$dir"/internal/platform/*.go "$dir"/templates/page.html "$dir"/static/status.css "$dir"/static/status.js; do
    [ -e "$f" ] || continue
    [[ "$f" == *_test.go ]] && continue
    src="${f#"$dir"/}"
    grep -E '^COPY[[:space:]]' "$file" | awk '{ for (i = 2; i < NF; i++) print $i }' | grep -qxF "$src" \
      || r "Dockerfile: COPY list does not name $src (the build would miss it)"
  done
}

# check_service <flat> <svc> <ro mounts> <rw mounts> <expected group_add: yes|no> <mem> <gomem> <other input dir> <command>
check_service() {
  local cf="$1" s="$2" ro="$3" rw="$4" grp="$5" mem="$6" gomem="$7" other_input="$8" cmd="$9" k v m mounts want

  v="$(ys_get "$cf" "services/$s/image")"
  [[ "$v" =~ ^platform-status:\$\{STATUS_TAG(:\?[^}]*)?\}$ ]] || r "$s: image '$v' must be platform-status:\${STATUS_TAG} (a locally built image tagged by source hash)"
  [ "$(ys_get "$cf" "services/$s/pull_policy")" = never ] || r "$s: pull_policy must be never"
  [ "$(ys_get "$cf" "services/$s/container_name")" = "$s" ] || r "$s: container_name must be $s"
  [ "$(ys_list "$cf" "services/$s/command" | tr '\n' ' ')" = "$cmd " ] || r "$s: command must be exactly: $cmd"
  for k in ports expose privileged network_mode cap_add labels pid ipc devices; do
    ys_has "$cf" "services/$s/$k" && r "$s: $k is not allowed (nothing is published, no labels, no extra privileges)"
  done
  ys_list "$cf" "services/$s/cap_drop" | grep -qxF ALL || r "$s: cap_drop must contain ALL"
  [ "$(ys_get "$cf" "services/$s/mem_limit")" = "$mem" ] || r "$s: mem_limit must be $mem"
  [ "$(ys_get "$cf" "services/$s/restart")" = unless-stopped ] || r "$s: restart must be unless-stopped"
  [ "$(ys_list "$cf" "services/$s/security_opt" | tr '\n' ' ')" = "no-new-privileges:true " ] || r "$s: security_opt must contain no-new-privileges:true and nothing else (no seccomp or apparmor loosening)"
  # Allowlist of service keys: anything else (env_file, entrypoint, volumes_from, sysctls, userns_mode, ...) loosens the
  # sandbox or injects values the other checks never see.
  allowed_keys=" image pull_policy container_name command environment volumes tmpfs user group_add networks restart mem_limit cap_drop security_opt read_only healthcheck "
  while IFS= read -r k; do
    case "$allowed_keys" in
      *" $k "*) ;;
      *) r "$s: key '$k' is not allowed (the service keys are an exact allowlist)" ;;
    esac
  done < <(ys_children "$cf" "services/$s")
  [ "$(ys_get "$cf" "services/$s/read_only")" = true ] || r "$s: read_only must be true"
  [ "$(ys_list "$cf" "services/$s/tmpfs" | tr '\n' ' ')" = "/tmp " ] || r "$s: tmpfs must include /tmp and nothing else (read-only root)"
  [ "$(ys_get "$cf" "services/$s/user")" = "65532:65532" ] || r "$s: user must be 65532:65532"
  if [ "$grp" = yes ]; then
    [ "$(ys_list "$cf" "services/$s/group_add" | tr '\n' ' ')" = "64324 " ] || r "$s: group_add must be exactly the hub key directory gid 64324"
  else
    ys_has "$cf" "services/$s/group_add" && r "$s: group_add is not allowed (only the alerter reads the hub key directory)"
  fi
  [ "$(ys_list "$cf" "services/$s/networks" | tr '\n' ' ')" = "platform " ] || r "$s: networks must be exactly platform (got: $(ys_list "$cf" "services/$s/networks" | tr '\n' ' '))"
  ys_has "$cf" "services/$s/depends_on" && r "$s: depends_on is not allowed (a page that cannot start must still be alerted on)"
  local hc_want="CMD /status healthcheck"
  [ "$s" = platform-status ] && hc_want="$hc_want page" || hc_want="$hc_want alerter"
  [ "$(ys_list "$cf" "services/$s/healthcheck/test" | tr '\n' ' ')" = "$hc_want " ] || r "$s: healthcheck must be $hc_want"
  for k in interval:30s timeout:5s retries:3 start_period:30s; do
    [ "$(ys_get "$cf" "services/$s/healthcheck/${k%%:*}")" = "${k#*:}" ] || r "$s: healthcheck ${k%%:*} must be ${k#*:}"
  done

  # -- environment: exactly GOMEMLIMIT and PLATFORM_DOMAIN, nothing secret-looking
  while IFS= read -r k; do
    v="${k^^}"
    if [[ "$v" =~ (PASSWORD|AUTH|SECRET|TOKEN|WEBHOOK|KEY) && "$v" != *_FILE ]]; then r "$s: a secret in the environment ($k): secrets are mounted files"; fi
  done < <(ys_children "$cf" "services/$s/environment")
  if awk -F '\t' -v pre="services/$s/environment/" 'index($1, pre) == 1 && ($2 ~ /eyJ/ || $2 ~ /[0-9a-fA-F]{32}/ || $2 ~ /webhooks/ || $2 ~ /:\/\/[^\/]*@/) { f = 1 } END { exit f ? 0 : 1 }' "$cf"; then
    r "$s: an inline token or credential-looking value in the environment"
  fi
  [ "$(ys_children "$cf" "services/$s/environment" | sort | tr '\n' ' ')" = "GOMEMLIMIT PLATFORM_DOMAIN " ] || r "$s: environment must be exactly GOMEMLIMIT and PLATFORM_DOMAIN"
  [ "$(ys_get "$cf" "services/$s/environment/GOMEMLIMIT")" = "$gomem" ] || r "$s: GOMEMLIMIT must be $gomem (75% of mem_limit)"
  [[ "$(ys_get "$cf" "services/$s/environment/PLATFORM_DOMAIN")" =~ ^\$\{PLATFORM_DOMAIN(:\?[^}]*)?\}$ ]] || r "$s: PLATFORM_DOMAIN must come from the installer's \${PLATFORM_DOMAIN}"

  # -- mounts: the exact set, same path in and out, read-only except the alerter's state
  mounts="$(ys_list "$cf" "services/$s/volumes")"
  while IFS= read -r v; do
    [ -n "$v" ] || continue
    if [[ "$v" == *docker.sock* ]]; then r "$s: the docker socket is mounted ($v)"; fi
    if [[ "$v" == "$other_input"* ]]; then r "$s: mounts $other_input, the other container's input directory"; fi
    if [[ "$v" == /etc/platform/status-page/* || "$v" == /var/lib/platform/notifs/* || "${v%%:*}" =~ \.[A-Za-z]+$ ]]; then
      r "$s: single-file mount ($v): inputs are mounted as read-only directories (a rename-replaced file leaves a single-file mount stale)"
    fi
  done <<<"$mounts"
  for m in $ro; do
    grep -qxF "$m:$m:ro" <<<"$mounts" || r "$s: $m must be mounted read-only as $m:$m:ro"
  done
  for m in $rw; do
    grep -qxF "$m:$m" <<<"$mounts" || r "$s: $m must be mounted read-write as $m:$m"
  done
  want=$(( $(wc -w <<<"$ro") + $(wc -w <<<"$rw") ))
  [ "$(grep -c . <<<"$mounts")" = "$want" ] || r "$s: volumes must be exactly the $want expected mounts (got $(grep -c . <<<"$mounts"))"
}

# run_checks <dir>: fill REASONS (empty means the tree passes).
run_checks() {
  local dir="$1" cf err got k rt
  REASONS=()
  cf="$T_TMP/c-flat"
  err="$(ys_flatten < "$dir/compose.yaml" 2>&1 > "$cf")" || { r "compose.yaml is outside the YAML subset the test understands: $err"; : > "$cf"; }
  # Read the flat file once; the getters below answer from memory (yaml-subset-mem.sh).
  ys_load "$cf" || r "cannot load the flattened compose.yaml"

  got="$(ys_children "$cf" services | sort | tr '\n' ' ')"
  [ "$got" = "platform-alerter platform-status " ] || r "service set is not exactly: platform-status platform-alerter (got: $got)"
  [ "$(ys_get "$cf" name)" = platform-status ] || r "compose project name must be platform-status"

  check_service "$cf" platform-status "$page_ro" "$page_rw" no 48m 36MiB "$alerter_input" serve
  check_service "$cf" platform-alerter "$alerter_ro" "$alerter_rw" yes 32m 24MiB "$page_input" alert

  ys_has "$cf" volumes && r "no top-level named volumes (every mount is a host path)"
  [ "$(ys_get "$cf" networks/platform/external)" = true ] || r "network platform must be external: true"
  [ "$(ys_children "$cf" networks | sort | tr '\n' ' ')" = "platform " ] || r "unexpected network set (only platform)"
  for k in ipam enable_ipv6 driver_opts; do
    ys_has "$cf" "networks/platform/$k" && r "networks: $k is not allowed (no subnet or address literals, IPv6 off)"
  done

  check_dockerfile "$dir/Dockerfile"

  # -- route template: one router and one service for status.${PLATFORM_DOMAIN}, health-checked on /healthz, and no
  # router of its own for /healthz (the route is the only way in)
  rt="$dir/route.yml.tmpl"
  if [ ! -s "$rt" ]; then r "route.yml.tmpl: file is missing"; else
    grep -qxF '      rule: Host(`status.${PLATFORM_DOMAIN}`)' "$rt" || r "route.yml.tmpl: the rule must be Host(\`status.\${PLATFORM_DOMAIN}\`)"
    grep -qxF '          - url: http://platform-status:8080' "$rt" || r "route.yml.tmpl: the service must be http://platform-status:8080"
    grep -qxF '          path: /healthz' "$rt" || r "route.yml.tmpl: the service health check path must be /healthz"
    grep -qxF '      entryPoints: [web]' "$rt" || r "route.yml.tmpl: entryPoints must be [web]"
    grep -qxF '    status:' "$rt" || r "route.yml.tmpl: the router and service must be named status"
    [ "$(grep -cE '^    [A-Za-z0-9_-]+:$' "$rt")" = 2 ] || r "route.yml.tmpl: must define exactly the router status and the service status (no extra router, none for /healthz)"
    grep -qE 'PathPrefix|Path\(|/healthz`' "$rt" && r "route.yml.tmpl: no router may match a path (/healthz is not given its own public router)"
    grep -qE '^      middlewares:|priority:' "$rt" && r "route.yml.tmpl: no middlewares or priority (the shape deploy.sh renders)"
  fi
}

# ---- mutation helpers (same awk helper as test_jobs_stack.sh) ----

m_edit() {
  # m_edit <file> <mode> <regex> [text]: mode replace|delete|after|before|dropkey|sub
  local file="$1" mode="$2" re="$3" text="${4:-}"
  M_MODE="$mode" M_RE="$re" M_TEXT="$text" awk -v ind="${M_IND:-2}" '
    function indent_of(s) { match(s, /^ */); return RLENGTH }
    BEGIN { mode = ENVIRON["M_MODE"]; re = ENVIRON["M_RE"]; text = ENVIRON["M_TEXT"]; svc = ENVIRON["M_SVC"]
            gsub(/\\n/, "\n", text); inscope = (svc == ""); dropping = 0 }
    {
      ind_now = indent_of($0)
      if (svc != "" && $0 !~ /^ *#/ && $0 !~ /^ *$/ && ind_now == ind && $0 ~ /^ *[A-Za-z0-9_-]+:/) {
        inscope = ($0 ~ ("^ *" svc ":"))
      } else if (svc != "" && $0 !~ /^ *$/ && ind_now < ind) { inscope = 0 }
      if (dropping) { if ($0 ~ /^ *$/ || ind_now > dropind) next; dropping = 0 }
      if (inscope && $0 ~ re) {
        if (mode == "replace") { print text; next }
        if (mode == "delete") next
        if (mode == "after") { print; print text; next }
        if (mode == "before") { print text; print; next }
        if (mode == "sub") { sub(re, text); print; next }
        if (mode == "dropkey") { dropping = 1; dropind = ind_now; next }
      }
      print
    }
  ' "$file" > "${file}-new" && mv "${file}-new" "$file"
}

mutn=0
# mutate <label> <expected reason substring> <file> <svc|-> <ind|-> <mode> <regex> [text]
# file: compose, dockerfile or route.
mutate() {
  local label="$1" wantr="$2" which="$3" svc="$4" ind="$5" mode="$6" re="$7" text="${8:-}" dir target hit=0 r_ changed=0
  mutn=$((mutn + 1))
  dir="$T_TMP/mut-$mutn"
  cp -R "$here" "$dir"
  case "$which" in
    compose) target="$dir/compose.yaml" ;;
    dockerfile) target="$dir/Dockerfile" ;;
    route) target="$dir/route.yml.tmpl" ;;
  esac
  cp "$target" "$T_TMP/before-mut"
  M_SVC=; M_IND=2
  [ "$svc" = - ] || M_SVC="$svc"
  [ "$ind" = - ] || M_IND="$ind"
  export M_SVC M_IND
  m_edit "$target" "$mode" "$re" "$text"
  cmp -s "$T_TMP/before-mut" "$target" || changed=1
  unset M_SVC M_IND
  if [ "$changed" = 0 ]; then
    _fail "mutation '$label' did not change the file" "regex: $re"
    return
  fi
  run_checks "$dir"
  for r_ in "${REASONS[@]}"; do [[ "$r_" == *"$wantr"* ]] && hit=1; done
  if [ "$hit" = 1 ]; then _pass; else _fail "mutation '$label' was not caught with a reason containing '$wantr'" "got: ${REASONS[*]:-no failure at all}"; fi
}

# ---- unmutated tree passes ----

run_checks "$here"
if [ "${#REASONS[@]}" -eq 0 ]; then _pass; else
  _fail "the unmutated status stack must pass every check"
  printf '  reason: %s\n' "${REASONS[@]}"
fi

P=platform-status
A=platform-alerter

# ---- mutation cases: mounts ----

mutate "a writable page status mount" "$P: /var/lib/platform/status must be mounted read-only" compose $P 2 replace '^      - /var/lib/platform/status:' '      - /var/lib/platform/status:/var/lib/platform/status'
mutate "a writable page backup mount" "$P: /var/lib/platform/backup-status must be mounted read-only" compose $P 2 sub 'backup-status:ro$' 'backup-status'
mutate "a writable page jobs mount" "$P: /var/lib/platform/jobs-status must be mounted read-only" compose $P 2 sub 'jobs-status:ro$' 'jobs-status'
mutate "a writable page input directory" "$P: /etc/platform/status-page must be mounted read-only" compose $P 2 sub 'status-page:ro$' 'status-page'
mutate "an extra page write mount" "$P: volumes must be exactly the 4 expected mounts" compose $P 2 after '^      - /etc/platform/status-page' '      - /var/lib/platform/status-state:/var/lib/platform/status-state'
mutate "the docker socket on the page" "$P: the docker socket is mounted" compose $P 2 after '^      - /etc/platform/status-page' '      - /var/run/docker.sock:/var/run/docker.sock:ro'
mutate "the docker socket on the alerter" "$A: the docker socket is mounted" compose $A 2 after '^      - /var/lib/platform/notifs' '      - /var/run/docker.sock:/var/run/docker.sock:ro'
mutate "the page mounts the hub key directory" "$P: mounts /var/lib/platform/notifs, the other container's input directory" compose $P 2 after '^      - /etc/platform/status-page' '      - /var/lib/platform/notifs:/var/lib/platform/notifs:ro'
mutate "the alerter mounts the page input directory" "$A: mounts /etc/platform/status-page, the other container's input directory" compose $A 2 after '^      - /var/lib/platform/notifs' '      - /etc/platform/status-page:/etc/platform/status-page:ro'
mutate "a writable hub key directory" "$A: /var/lib/platform/notifs must be mounted read-only" compose $A 2 sub 'notifs:ro$' 'notifs'
mutate "a read-only alerter state mount" "$A: /var/lib/platform/status-state must be mounted read-write" compose $A 2 sub 'status-state$' 'status-state:ro'
mutate "the alerter state mount removed" "$A: /var/lib/platform/status-state must be mounted read-write" compose $A 2 delete '^      - /var/lib/platform/status-state'
mutate "a writable alerter status mount" "$A: /var/lib/platform/status must be mounted read-only" compose $A 2 replace '^      - /var/lib/platform/status:' '      - /var/lib/platform/status:/var/lib/platform/status'
mutate "a single-file access.env mount on the page" "$P: single-file mount" compose $P 2 replace '^      - /etc/platform/status-page:' '      - /etc/platform/status-page/access.env:/etc/platform/status-page/access.env:ro'
mutate "a single-file key mount on the alerter" "$A: single-file mount" compose $A 2 replace '^      - /var/lib/platform/notifs:' '      - /var/lib/platform/notifs/notifs-key:/var/lib/platform/notifs/notifs-key:ro'
mutate "a single-file mount outside the input directories" "$A: single-file mount" compose $A 2 after '^      - /var/lib/platform/notifs' '      - /etc/platform/other.env:/etc/platform/other.env:ro'

# ---- mutation cases: group_add and user ----

mutate "group_add on the page" "$P: group_add is not allowed" compose $P 2 after '^    user:' '    group_add:\n      - "64324"'
mutate "the alerter group_add missing" "$A: group_add must be exactly" compose $A 2 dropkey '^    group_add:'
mutate "the alerter group_add wrong" "$A: group_add must be exactly" compose $A 2 replace '^      - "64324"' '      - "64322"'
mutate "page user missing" "$P: user must be 65532:65532" compose $P 2 delete '^    user:'
mutate "alerter user missing" "$A: user must be 65532:65532" compose $A 2 delete '^    user:'
mutate "page root user" "$P: user must be 65532:65532" compose $P 2 replace '^    user:' '    user: "0:0"'
mutate "alerter root user" "$A: user must be 65532:65532" compose $A 2 replace '^    user:' '    user: "0:0"'

# ---- mutation cases: hardening, per container ----

mutate "page read_only missing" "$P: read_only must be true" compose $P 2 delete '^    read_only:'
mutate "alerter read_only false" "$A: read_only must be true" compose $A 2 replace '^    read_only:' '    read_only: false'
mutate "page cap_drop missing" "$P: cap_drop must contain ALL" compose $P 2 dropkey '^    cap_drop:'
mutate "alerter cap_drop missing" "$A: cap_drop must contain ALL" compose $A 2 dropkey '^    cap_drop:'
mutate "page no-new-privileges missing" "$P: security_opt must contain no-new-privileges:true" compose $P 2 dropkey '^    security_opt:'
mutate "alerter no-new-privileges missing" "$A: security_opt must contain no-new-privileges:true" compose $A 2 dropkey '^    security_opt:'
mutate "page mem_limit missing" "$P: mem_limit must be 48m" compose $P 2 delete '^    mem_limit:'
mutate "alerter mem_limit changed" "$A: mem_limit must be 32m" compose $A 2 replace '^    mem_limit:' '    mem_limit: 512m'
mutate "page published port" "$P: ports is not allowed" compose $P 2 after '^    container_name:' '    ports:\n      - "8080:8080"'
mutate "alerter published port" "$A: ports is not allowed" compose $A 2 after '^    container_name:' '    ports:\n      - "8081:8081"'
mutate "page expose" "$P: expose is not allowed" compose $P 2 after '^    container_name:' '    expose:\n      - "8080"'
mutate "page env_file" "$P: key 'env_file' is not allowed" compose $P 2 after '^    container_name:' '    env_file:\n      - /etc/platform/other.env'
mutate "page seccomp unconfined" "$P: security_opt must contain no-new-privileges:true and nothing else" compose $P 2 after '^      - no-new-privileges:true' '      - seccomp:unconfined'
mutate "alerter volumes_from" "$A: key 'volumes_from' is not allowed" compose $A 2 after '^    container_name:' '    volumes_from:\n      - platform-status'
mutate "alerter extra tmpfs" "$A: tmpfs must include /tmp and nothing else" compose $A 2 after '^      - /tmp$' '      - /run'
mutate "page network_mode host" "$P: network_mode is not allowed" compose $P 2 after '^    container_name:' '    network_mode: host'
mutate "alerter devices" "$A: devices is not allowed" compose $A 2 after '^    container_name:' '    devices:\n      - /dev/mem:/dev/mem'
mutate "page privileged" "$P: privileged is not allowed" compose $P 2 after '^    container_name:' '    privileged: true'
mutate "alerter cap_add" "$A: cap_add is not allowed" compose $A 2 after '^    container_name:' '    cap_add:\n      - NET_ADMIN'
mutate "page label" "$P: labels is not allowed" compose $P 2 after '^    container_name:' '    labels:\n      platform.app: status'
mutate "page no tmpfs" "$P: tmpfs must include /tmp" compose $P 2 dropkey '^    tmpfs:'
mutate "page restart removed" "$P: restart must be unless-stopped" compose $P 2 delete '^    restart:'
mutate "alerter restart removed" "$A: restart must be unless-stopped" compose $A 2 delete '^    restart:'
mutate "page second network" "$P: networks must be exactly platform" compose $P 2 after '^      - platform$' '      - other'
mutate "second network declared" "unexpected network set" compose - - after '^    external: true' '  other:\n    internal: true'
mutate "platform network not external" "platform must be external" compose - - replace '^    external: true' '    external: false'
mutate "network ipam" "ipam is not allowed" compose - - after '^    external: true' '    ipam:\n      driver: default'
mutate "alerter depends_on the page" "$A: depends_on is not allowed" compose $A 2 after '^    container_name:' '    depends_on:\n      - platform-status'
mutate "a third service" "service set is not exactly" compose - - before '^networks:' '  extra:\n    image: docker.io/library/busybox:1.37.0\n'

# ---- mutation cases: healthchecks ----

mutate "page healthcheck missing" "$P: healthcheck must be CMD /status healthcheck page" compose $P 2 dropkey '^    healthcheck:'
mutate "alerter healthcheck missing" "$A: healthcheck must be CMD /status healthcheck alerter" compose $A 2 dropkey '^    healthcheck:'
mutate "alerter healthcheck calls the page check" "$A: healthcheck must be CMD /status healthcheck alerter" compose $A 2 replace '^        - alerter' '        - page'
mutate "page healthcheck interval changed" "$P: healthcheck interval must be 30s" compose $P 2 replace '^      interval:' '      interval: 5s'
mutate "alerter healthcheck timeout changed" "$A: healthcheck timeout must be 5s" compose $A 2 replace '^      timeout:' '      timeout: 60s'
mutate "page healthcheck retries changed" "$P: healthcheck retries must be 3" compose $P 2 replace '^      retries:' '      retries: 30'
mutate "alerter healthcheck start_period changed" "$A: healthcheck start_period must be 30s" compose $A 2 replace '^      start_period:' '      start_period: 1s'

# ---- mutation cases: image, command and environment ----

mutate "page floating image tag" "$P: image 'platform-status:latest'" compose $P 2 replace '^    image:' '    image: platform-status:latest'
mutate "alerter unpinned image" "$A: image 'docker.io/library/busybox'" compose $A 2 replace '^    image:' '    image: docker.io/library/busybox'
mutate "page pull_policy removed" "$P: pull_policy must be never" compose $P 2 delete '^    pull_policy:'
mutate "page container_name changed" "$P: container_name must be platform-status" compose $P 2 replace '^    container_name:' '    container_name: status'
mutate "alerter command changed" "$A: command must be exactly: alert" compose $A 2 replace '^      - alert' '      - serve'
mutate "a secret name in the environment" "a secret in the environment (NOTIFS_KEY)" compose $A 2 after '^      GOMEMLIMIT:' '      NOTIFS_KEY: x'
mutate "a secret-looking value in the environment" "inline token or credential-looking value" compose $P 2 after '^      GOMEMLIMIT:' "      LOG_LEVEL: $(printf '%s%s' ey JhbGciOiJIUzI1NiJ9)"
mutate "an extra environment key" "$P: environment must be exactly GOMEMLIMIT and PLATFORM_DOMAIN" compose $P 2 after '^      GOMEMLIMIT:' '      LOG_LEVEL: debug'
mutate "GOMEMLIMIT changed" "$A: GOMEMLIMIT must be 24MiB" compose $A 2 replace '^      GOMEMLIMIT:' '      GOMEMLIMIT: 48MiB'
mutate "PLATFORM_DOMAIN hard-coded" "$P: PLATFORM_DOMAIN must come from" compose $P 2 replace '^      PLATFORM_DOMAIN:' '      PLATFORM_DOMAIN: example.test'
mutate "compose leaves the YAML subset" "outside the YAML subset" compose $P 2 replace '^    cap_drop:' '    cap_drop: [ALL]'

# ---- mutation cases: Dockerfile ----

mutate "non-digest base image" "base image is not a pinned" dockerfile - - sub '@sha256:[0-9a-f]+' ''
mutate "non-digest final image" "base image is not a pinned" dockerfile - - sub 'nonroot@sha256:[0-9a-f]+' 'nonroot'
mutate "floating builder tag" "base image is not a pinned" dockerfile - - sub 'golang:[0-9.]+@' 'golang:latest@'
mutate "builder tag differs from GO_VERSION" "differs from GO_VERSION" dockerfile - - sub 'golang:[0-9.]+@' 'golang:1.25.0@'
mutate "builder digest differs from the jobs runner's" "must equal platform/jobs/Dockerfile's" dockerfile - - sub 'golang:1.26.0@sha256:[0-9a-f]+' 'golang:1.26.0@sha256:0000000000000000000000000000000000000000000000000000000000000000'
mutate "final image not distroless" "base image is not a pinned" dockerfile - - sub 'gcr\.io/distroless/static-debian12:nonroot' 'docker.io/library/alpine:3.20'
mutate "image root user" "USER must be 65532:65532" dockerfile - - replace '^USER ' 'USER 0:0'
mutate "image without CGO_ENABLED=0" "CGO_ENABLED=0 is required" dockerfile - - sub 'CGO_ENABLED=0' 'CGO_ENABLED=1'
mutate "image without -trimpath" "-trimpath is required" dockerfile - - sub '-trimpath' '-v'
mutate "image without the version arg" "ARG VERSION is required" dockerfile - - delete '^ARG VERSION'
mutate "image copies the whole context" "COPY must name files, not the directory" dockerfile - - after '^COPY go.mod' 'COPY . .'
mutate "image COPY names a missing file" "does not exist" dockerfile - - after '^COPY go.mod' 'COPY internal/nonexistent.go ./internal/'
mutate "image COPY list misses a source file" "COPY list does not name" dockerfile - - sub ' limits.go' ''
mutate "image entrypoint changed" "ENTRYPOINT must be" dockerfile - - replace '^ENTRYPOINT' 'ENTRYPOINT ["/bin/sh"]'

# ---- mutation cases: route ----

mutate "route entryPoints changed" "entryPoints must be [web]" route - - replace '^      entryPoints:' '      entryPoints: [websecure]'
mutate "route host rule changed" "the rule must be Host" route - - replace '^      rule:' '      rule: Host(`other.${PLATFORM_DOMAIN}`)'
mutate "route service url changed" "the service must be http://platform-status:8080" route - - replace '^          - url:' '          - url: http://platform-status:9090'
mutate "route health check removed" "the service health check path must be /healthz" route - - replace '^          path:' '          path: /'
mutate "route gets a public /healthz router" "no router may match a path" route - - after '^      service: status' '    healthz:\n      rule: PathPrefix(`/healthz`)\n      service: status'

t_finish
