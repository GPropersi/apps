#!/usr/bin/env bash
# Static checks for the admin portal image build (platform/access/Dockerfile). Offline and fast: no docker. Each
# property has a mutation case: a mutated copy of the tree must fail with a named reason, and the unmutated tree must
# pass. This file checks the Dockerfile, compose.yaml and the route template.
# shellcheck disable=SC1091,SC2016
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
# shellcheck source=../lib/yaml-subset-mem.sh
. "$here/../lib/yaml-subset-mem.sh"

t_init

jobs_dir="$here/../jobs"
status_dir="$here/../status"
module_prefix="github.com/gpropersi/apps/platform/access/"

REASONS=()
r() { REASONS+=("$*"); }

# stage_copies <Dockerfile>: "<stage>\t<source>" for every COPY source (not COPY --from) in every stage.
stage_copies() {
  awk '
    /^FROM[ \t]/ { stage = ($3 == "AS" || $3 == "as") ? $4 : $2; next }
    /^COPY[ \t]/ && $2 !~ /^--from=/ { for (i = 2; i < NF; i++) if ($i !~ /^--/) print stage "\t" $i }
  ' "$1"
}

# module_deps <dir> <pkg dir...>: every module-internal package the given package directories import, transitively,
# as paths relative to <dir> (the starting directories included).
module_deps() {
  local dir="$1" seen=" " todo p f imp
  shift
  todo=("$@")
  while [ "${#todo[@]}" -gt 0 ]; do
    p="${todo[0]}"
    todo=("${todo[@]:1}")
    case "$seen" in *" $p "*) continue ;; esac
    seen="$seen$p "
    for f in "$dir/$p"/*.go; do
      [ -e "$f" ] || continue
      [[ "$f" == *_test.go ]] && continue
      while IFS= read -r imp; do
        todo+=("${imp#"$module_prefix"}")
      done < <(grep -oE "\"${module_prefix}[^\"]+\"" "$f" | tr -d '"')
    done
  done
  tr ' ' '\n' <<<"$seen" | grep -v '^$'
}

# check_dockerfile <dir>
check_dockerfile() {
  local dir="$1" file="$1/Dockerfile" gov jobs_builder own_builder status_final own_final line stage src f p base
  local copies build_copies
  if [ ! -s "$file" ]; then r "Dockerfile: file is missing"; return; fi
  gov="$(tr -d '[:space:]' < "$jobs_dir/GO_VERSION" 2>/dev/null)"
  jobs_builder="$(grep -E '^FROM[[:space:]]+golang:' "$jobs_dir/Dockerfile" | head -n 1 | awk '{ print $2 }')"
  own_builder="$(grep -E '^FROM[[:space:]]+golang:' "$file" | head -n 1 | awk '{ print $2 }')"
  [ -n "$jobs_builder" ] && [ "$own_builder" = "$jobs_builder" ] || r "Dockerfile: the golang builder ($own_builder) must equal platform/jobs/Dockerfile's ($jobs_builder)"
  [[ "$own_builder" == golang:"$gov"@sha256:* ]] || r "Dockerfile: builder $own_builder differs from GO_VERSION $gov"
  grep -E '^FROM[[:space:]]' "$file" | head -n 1 | grep -qE '^FROM golang:[0-9.]+@sha256:[0-9a-f]{64} AS build$' || r "Dockerfile: the first stage must be the pinned golang builder named build"
  while IFS= read -r line; do
    [[ "$line" =~ ^FROM[[:space:]]+(golang:[0-9.]+@sha256:[0-9a-f]{64}|gcr\.io/distroless/static-debian12:nonroot@sha256:[0-9a-f]{64}|build|scratch)([[:space:]]+AS[[:space:]]+[a-z-]+)?$ ]] \
      || r "Dockerfile: base image is not a pinned golang or distroless/static-debian12:nonroot with a sha256 digest ($line)"
  done < <(grep -E '^FROM[[:space:]]' "$file")
  for stage in build cli-build portal-build cli-export portal; do
    grep -qE "^FROM .* AS $stage\$" "$file" || r "Dockerfile: stage $stage is missing"
  done
  status_final="$(grep -E '^FROM[[:space:]]+gcr\.io/distroless/' "$status_dir/Dockerfile" | tail -n 1 | awk '{ print $2 }')"
  own_final="$(grep -E '^FROM[[:space:]]' "$file" | tail -n 1 | awk '{ print $2 }')"
  [[ "$own_final" == gcr.io/distroless/static-debian12:nonroot@sha256:* ]] || r "Dockerfile: the final stage must be gcr.io/distroless/static-debian12:nonroot by digest"
  [ -n "$status_final" ] && [ "$own_final" = "$status_final" ] || r "Dockerfile: the distroless digest ($own_final) must equal platform/status/Dockerfile's ($status_final)"
  grep -E '^FROM[[:space:]]' "$file" | tail -n 1 | grep -qE ' AS portal$' || r "Dockerfile: the final stage must be the portal stage"
  grep -qxF 'USER 65532:65532' "$file" || r "Dockerfile: USER must be 65532:65532"
  grep -qxF 'ENTRYPOINT ["/admin-portal"]' "$file" || r "Dockerfile: ENTRYPOINT must be [\"/admin-portal\"]"
  grep -qxF 'COPY --from=portal-build /out/admin-portal /admin-portal' "$file" || r "Dockerfile: the portal stage must copy /admin-portal from portal-build"
  grep -qxF 'COPY --from=cli-build /out/access-user /access-user' "$file" || r "Dockerfile: the cli-export stage must still copy /access-user from cli-build"
  grep -qxE 'FROM scratch AS cli-export' "$file" || r "Dockerfile: the cli-export stage must exist (FROM scratch AS cli-export)"
  grep -E '^RUN .*-o /out/admin-portal ' "$file" | grep -qF 'CGO_ENABLED=0' || r "Dockerfile: CGO_ENABLED=0 is required for the portal build"
  grep -E '^RUN .*-o /out/admin-portal ' "$file" | grep -qF -- '-trimpath' || r "Dockerfile: -trimpath is required for the portal build"
  grep -E '^RUN .*-o /out/admin-portal ' "$file" | grep -qF -- '-X main.version=${VERSION}' || r "Dockerfile: the portal version must be set with -X main.version=\${VERSION}"
  if grep -E '^RUN .*-o /out/admin-portal ' "$file" | grep -qF 'GOARCH'; then r "Dockerfile: the portal build must not set GOARCH (it builds natively)"; fi
  awk '/^FROM .* AS portal-build$/ { f = 1; next } /^FROM / { f = 0 } f && /^ARG VERSION(=.*)?$/ { ok = 1 } END { exit ok ? 0 : 1 }' "$file" || r "Dockerfile: ARG VERSION is required in portal-build"

  copies="$(stage_copies "$file")"
  build_copies="$(awk -F '\t' '$1 == "build" || $1 == "portal-build" { print $2 }' <<<"$copies")"

  # Every COPY source exists and is a file.
  while IFS=$'\t' read -r stage src; do
    [ -n "$src" ] || continue
    [ -e "$dir/$src" ] || r "Dockerfile: COPY source '$src' does not exist (the COPY list and the files drifted)"
    if [[ "$src" == */ || "$src" == . || -d "$dir/$src" ]]; then r "Dockerfile: COPY must name files, not the directory '$src'"; fi
  done <<<"$copies"

  # Every non-test Go file and embedded asset of the portal, and of each module package it imports, is copied in build
  # or portal-build, or the image build breaks.
  while IFS= read -r p; do
    for f in "$dir/$p"/*.go; do
      [ -e "$f" ] || continue
      [[ "$f" == *_test.go ]] && continue
      src="${f#"$dir"/}"
      grep -qxF "$src" <<<"$build_copies" || r "Dockerfile: build/portal-build COPY list does not name $src (the portal build would miss it)"
    done
  done < <(module_deps "$dir" cmd/admin-portal)
  for src in cmd/admin-portal/templates/page.html cmd/admin-portal/static/portal.css cmd/admin-portal/static/portal.js; do
    grep -qxF "$src" <<<"$build_copies" || r "Dockerfile: build/portal-build COPY list does not name $src (the portal build would miss it)"
  done

  # The portal image carries the shared member-change code, but never the CLI itself: no cmd/access-user source
  # reaches build or portal-build, and the audit and membership sources must be there (mutate.go imports them).
  while IFS= read -r src; do
    [ -n "$src" ] || continue
    case "$src" in
      cmd/access-user/*) r "Dockerfile: build/portal-build copies the CLI-only source $src (cmd/access-user)" ;;
    esac
  done <<<"$build_copies"
  for src in internal/audit/audit.go internal/membership/membership.go cmd/admin-portal/mutate.go; do
    grep -qxF "$src" <<<"$build_copies" || r "Dockerfile: build/portal-build COPY list does not name $src (the portal build would miss it)"
  done

  # Embed uniqueness: no two COPY sources in build+portal-build share a basename.
  while IFS= read -r base; do
    [ -n "$base" ] || continue
    r "Dockerfile: two COPY sources in build/portal-build share the basename $base (embedded payloads are named by basename)"
  done < <(while IFS= read -r src; do [ -n "$src" ] && basename "$src"; done <<<"$build_copies" | sort | uniq -d)
}

# check_compose <flat>: the single platform-admin service, every hardening property and the exact mounts.
check_compose() {
  local cf="$1" s=platform-admin k v m mounts want allowed_keys got drain
  local ro="/etc/platform/admin-portal /etc/platform/access-token" rw="/var/lib/platform/access"

  got="$(ys_children "$cf" services | sort | tr '\n' ' ')"
  [ "$got" = "platform-admin " ] || r "service set is not exactly: platform-admin (got: $got)"
  [ "$(ys_get "$cf" name)" = platform-admin ] || r "compose project name must be platform-admin"

  v="$(ys_get "$cf" "services/$s/image")"
  [[ "$v" =~ ^platform-admin:\$\{ADMIN_TAG(:\?[^}]*)?\}$ ]] || r "$s: image '$v' must be platform-admin:\${ADMIN_TAG} (a locally built image tagged by source hash)"
  [ "$(ys_get "$cf" "services/$s/pull_policy")" = never ] || r "$s: pull_policy must be never"
  [ "$(ys_get "$cf" "services/$s/container_name")" = "$s" ] || r "$s: container_name must be $s"
  [ "$(ys_list "$cf" "services/$s/command" | tr '\n' ' ')" = "serve " ] || r "$s: command must be exactly: serve"
  for k in ports expose privileged network_mode cap_add labels pid ipc devices depends_on; do
    ys_has "$cf" "services/$s/$k" && r "$s: $k is not allowed (nothing is published, no labels, no extra privileges)"
  done
  ys_list "$cf" "services/$s/cap_drop" | grep -qxF ALL || r "$s: cap_drop must contain ALL"
  [ "$(ys_get "$cf" "services/$s/mem_limit")" = 48m ] || r "$s: mem_limit must be 48m"
  [ "$(ys_get "$cf" "services/$s/restart")" = unless-stopped ] || r "$s: restart must be unless-stopped"
  [ "$(ys_list "$cf" "services/$s/security_opt" | tr '\n' ' ')" = "no-new-privileges:true " ] || r "$s: security_opt must contain no-new-privileges:true and nothing else (no seccomp or apparmor loosening)"
  # The grace period must outlast the portal's shutdown drain (shutdownDrain in server.go) by 5 s, so docker never
  # kills a change that is still finishing.
  v="$(ys_get "$cf" "services/$s/stop_grace_period")"
  drain="$(sed -n 's/^const shutdownDrain = \([0-9][0-9]*\) \* time\.Second$/\1/p' "$here/cmd/admin-portal/server.go")"
  if [[ ! "$v" =~ ^([0-9]+)s$ ]]; then
    r "$s: stop_grace_period must be set in whole seconds (e.g. 20s), got '$v'"
  elif [ -z "$drain" ]; then
    r "$s: shutdownDrain not found in cmd/admin-portal/server.go"
  elif [ "${BASH_REMATCH[1]}" -lt $((drain + 5)) ]; then
    r "$s: stop_grace_period ($v) must be at least shutdownDrain + 5s ($((drain + 5))s)"
  fi
  allowed_keys=" image pull_policy container_name command environment volumes tmpfs user group_add networks restart stop_grace_period mem_limit cap_drop security_opt read_only healthcheck "
  while IFS= read -r k; do
    case "$allowed_keys" in
      *" $k "*) ;;
      *) r "$s: key '$k' is not allowed (the service keys are an exact allowlist)" ;;
    esac
  done < <(ys_children "$cf" "services/$s")
  [ "$(ys_get "$cf" "services/$s/read_only")" = true ] || r "$s: read_only must be true"
  [ "$(ys_list "$cf" "services/$s/tmpfs" | tr '\n' ' ')" = "/tmp " ] || r "$s: tmpfs must include /tmp and nothing else (read-only root)"
  [ "$(ys_get "$cf" "services/$s/user")" = "65532:65532" ] || r "$s: user must be 65532:65532"
  [ "$(ys_list "$cf" "services/$s/group_add" | tr '\n' ' ')" = "64325 " ] || r "$s: group_add must be exactly the access gid 64325"
  [ "$(ys_list "$cf" "services/$s/networks" | tr '\n' ' ')" = "platform " ] || r "$s: networks must be exactly platform (got: $(ys_list "$cf" "services/$s/networks" | tr '\n' ' '))"
  [ "$(ys_list "$cf" "services/$s/healthcheck/test" | tr '\n' ' ')" = "CMD /admin-portal healthcheck " ] || r "$s: healthcheck must be CMD /admin-portal healthcheck"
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
  [ "$(ys_get "$cf" "services/$s/environment/GOMEMLIMIT")" = 36MiB ] || r "$s: GOMEMLIMIT must be 36MiB (75% of mem_limit)"
  [[ "$(ys_get "$cf" "services/$s/environment/PLATFORM_DOMAIN")" =~ ^\$\{PLATFORM_DOMAIN(:\?[^}]*)?\}$ ]] || r "$s: PLATFORM_DOMAIN must come from the installer's \${PLATFORM_DOMAIN}"

  # -- mounts: the exact set of directories, same path in and out, read-only except the state directory
  mounts="$(ys_list "$cf" "services/$s/volumes")"
  while IFS= read -r v; do
    [ -n "$v" ] || continue
    if [[ "$v" == *docker.sock* ]]; then r "$s: the docker socket is mounted ($v)"; fi
    if [[ "$v" == /etc/platform/admin-portal/* || "$v" == /etc/platform/access-token/* || "$v" == /var/lib/platform/access/* || "${v%%:*}" =~ \.[A-Za-z]+$ ]]; then
      r "$s: single-file mount ($v): inputs are mounted as directories (a rename-replaced file leaves a single-file mount stale)"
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

  ys_has "$cf" volumes && r "no top-level named volumes (every mount is a host path)"
  [ "$(ys_get "$cf" networks/platform/external)" = true ] || r "network platform must be external: true"
  [ "$(ys_children "$cf" networks | sort | tr '\n' ' ')" = "platform " ] || r "unexpected network set (only platform)"
  for k in ipam enable_ipv6 driver_opts; do
    ys_has "$cf" "networks/platform/$k" && r "networks: $k is not allowed (no subnet or address literals, IPv6 off)"
  done
}

# check_route <file> <compose container_name>
check_route() {
  local rt="$1" cname="$2" host
  if [ ! -s "$rt" ]; then r "admin-route.yml.tmpl: file is missing"; return; fi
  grep -qxF '      rule: Host(`admin.${PLATFORM_DOMAIN}`)' "$rt" || r "admin-route.yml.tmpl: the rule must be Host(\`admin.\${PLATFORM_DOMAIN}\`)"
  grep -qxF '          - url: http://platform-admin:8080' "$rt" || r "admin-route.yml.tmpl: the service must be http://platform-admin:8080"
  grep -qxF '          path: /healthz' "$rt" || r "admin-route.yml.tmpl: the service health check path must be /healthz"
  grep -qxF '      entryPoints: [web]' "$rt" || r "admin-route.yml.tmpl: entryPoints must be [web]"
  grep -qxF '    admin:' "$rt" || r "admin-route.yml.tmpl: the router and service must be named admin"
  grep -qxF '      service: admin' "$rt" || r "admin-route.yml.tmpl: the router must use the service admin"
  [ "$(grep -cE '^    [A-Za-z0-9_-]+:$' "$rt")" = 2 ] || r "admin-route.yml.tmpl: must define exactly the router admin and the service admin (no extra router)"
  grep -qE 'PathPrefix|Path\(|/healthz`' "$rt" && r "admin-route.yml.tmpl: no router may match a path (/healthz is not given its own public router)"
  grep -qE '^      middlewares:|priority:' "$rt" && r "admin-route.yml.tmpl: no middlewares or priority (the shape deploy.sh renders)"
  [ -n "$(tail -c1 "$rt")" ] && r "admin-route.yml.tmpl: must end with a newline (embed rule)"
  host="$(sed -nE 's#^ *- url: http://([^:/]+):[0-9]+$#\1#p' "$rt")"
  [ -n "$cname" ] && [ "$host" = "$cname" ] || r "cross-file: compose container_name '$cname' must equal the route server host '$host'"
}

run_checks() {
  local dir="$1" cf err
  REASONS=()
  check_dockerfile "$dir"
  cf="$T_TMP/c-flat"
  err="$(ys_flatten < "$dir/compose.yaml" 2>&1 > "$cf")" || { r "compose.yaml is outside the YAML subset the test understands: $err"; : > "$cf"; }
  # Read the flat file once; the getters below answer from memory (yaml-subset-mem.sh).
  ys_load "$cf" || r "cannot load the flattened compose.yaml"
  check_compose "$cf"
  check_route "$dir/admin-route.yml.tmpl" "$(ys_get "$cf" services/platform-admin/container_name)"
}

m_edit() {
  # m_edit <file> <mode> <regex> [text]: mode replace|delete|after|before|sub
  local file="$1" mode="$2" re="$3" text="${4:-}"
  M_MODE="$mode" M_RE="$re" M_TEXT="$text" awk '
    function indent_of(s) { match(s, /^ */); return RLENGTH }
    BEGIN { mode = ENVIRON["M_MODE"]; re = ENVIRON["M_RE"]; text = ENVIRON["M_TEXT"]; gsub(/\\n/, "\n", text); dropping = 0 }
    {
      ind_now = indent_of($0)
      if (dropping) { if ($0 ~ /^ *$/ || ind_now > dropind) next; dropping = 0 }
      if ($0 ~ re) {
        if (mode == "dropkey") { dropping = 1; dropind = ind_now; next }
        if (mode == "replace") { print text; next }
        if (mode == "delete") next
        if (mode == "after") { print; print text; next }
        if (mode == "before") { print text; print; next }
        if (mode == "sub") { sub(re, text); print; next }
      }
      print
    }
  ' "$file" > "${file}-new" && mv "${file}-new" "$file"
}

mutn=0
# mutate <label> <expected reason substring> <mode> <regex> [text]: a mutated copy of the Dockerfile.
mutate() {
  local label="$1" wantr="$2" mode="$3" re="$4" text="${5:-}" dir hit=0 r_
  mutn=$((mutn + 1))
  dir="$T_TMP/mut-$mutn"
  cp -R "$here" "$dir"
  cp "$dir/Dockerfile" "$T_TMP/before-mut"
  m_edit "$dir/Dockerfile" "$mode" "$re" "$text"
  if cmp -s "$T_TMP/before-mut" "$dir/Dockerfile"; then
    _fail "mutation '$label' did not change the file" "regex: $re"
    return
  fi
  run_checks "$dir"
  for r_ in "${REASONS[@]}"; do [[ "$r_" == *"$wantr"* ]] && hit=1; done
  if [ "$hit" = 1 ]; then _pass; else _fail "mutation '$label' was not caught with a reason containing '$wantr'" "got: ${REASONS[*]:-no failure at all}"; fi
}

# mutate_f <label> <reason> <compose|route> <mode> <regex> [text]: a mutated copy of compose.yaml or the route template.
mutate_f() {
  local label="$1" wantr="$2" which="$3" mode="$4" re="$5" text="${6:-}" dir target hit=0 r_
  mutn=$((mutn + 1))
  dir="$T_TMP/mut-$mutn"
  cp -R "$here" "$dir"
  case "$which" in
    compose) target="$dir/compose.yaml" ;;
    route) target="$dir/admin-route.yml.tmpl" ;;
  esac
  cp "$target" "$T_TMP/before-mut"
  m_edit "$target" "$mode" "$re" "$text"
  if cmp -s "$T_TMP/before-mut" "$target"; then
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
  _fail "the unmutated admin portal build must pass every check"
  printf '  reason: %s\n' "${REASONS[@]}"
fi

# ---- mutation cases: Dockerfile ----

mutate "builder digest differs from the jobs runner's" "must equal platform/jobs/Dockerfile's" sub 'golang:1.26.0@sha256:[0-9a-f]+' 'golang:1.26.0@sha256:0000000000000000000000000000000000000000000000000000000000000000'
mutate "builder tag differs from GO_VERSION" "differs from GO_VERSION" sub 'golang:[0-9.]+@' 'golang:1.25.0@'
mutate "non-digest builder" "base image is not a pinned" sub '^(FROM golang:[0-9.]+)@sha256:[0-9a-f]+' 'FROM golang:1.26.0'
mutate "final image not distroless" "base image is not a pinned" sub 'gcr\.io/distroless/static-debian12:nonroot' 'docker.io/library/alpine:3.20'
mutate "final image digest differs from the status image's" "must equal platform/status/Dockerfile's" sub 'static-debian12:nonroot@sha256:[0-9a-f]+' 'static-debian12:nonroot@sha256:0000000000000000000000000000000000000000000000000000000000000000'
mutate "final image not pinned by digest" "base image is not a pinned" sub 'nonroot@sha256:[0-9a-f]+' 'nonroot'
mutate "portal image root user" "USER must be 65532:65532" replace '^USER ' 'USER 0:0'
mutate "portal entrypoint changed" "ENTRYPOINT must be" replace '^ENTRYPOINT' 'ENTRYPOINT ["/bin/sh"]'
mutate "portal without CGO_ENABLED=0" "CGO_ENABLED=0 is required" sub 'CGO_ENABLED=0 GOOS=linux go build' 'CGO_ENABLED=1 GOOS=linux go build'
mutate "portal without -trimpath" "-trimpath is required" sub '-trimpath -ldflags "-s -w -X main.version=[$][{]VERSION[}]" -o /out/admin-portal' '-ldflags "-s -w -X main.version=${VERSION}" -o /out/admin-portal'
mutate "portal version not injected" "-X main.version" sub '-X main.version=[$][{]VERSION[}]" -o /out/admin-portal' '-X main.version=dev" -o /out/admin-portal'
mutate "portal build sets GOARCH" "must not set GOARCH" sub 'CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags "-s -w -X main.version=[$][{]VERSION[}]" -o /out/admin-portal' 'CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/admin-portal'
mutate "portal-build without ARG VERSION" "ARG VERSION is required" delete '^ARG VERSION=dev$' 
mutate "COPY of a whole directory" "COPY must name files, not the directory" after '^COPY go.mod' 'COPY . .'
mutate "COPY names a missing file" "does not exist" after '^COPY go.mod' 'COPY internal/nonexistent.go ./internal/'
mutate "portal COPY list misses a portal source" "does not name cmd/admin-portal/server.go" sub ' cmd/admin-portal/server.go' ''
mutate "portal COPY list misses an imported package file" "does not name internal/adminset/adminset.go" delete '^COPY internal/adminset/adminset.go'
mutate "portal COPY list misses an embedded asset" "does not name cmd/admin-portal/static/portal.css" delete '^COPY cmd/admin-portal/static/portal.css'
mutate "portal COPY list misses the script" "does not name cmd/admin-portal/static/portal.js" sub ' cmd/admin-portal/static/portal.js' ''
mutate "portal COPY list misses the template" "does not name cmd/admin-portal/templates/page.html" delete '^COPY cmd/admin-portal/templates/page.html'
mutate "portal build copies the CLI main" "copies the CLI-only source cmd/access-user/main.go" after '^COPY internal/adminset/adminset.go' 'COPY cmd/access-user/main.go ./cmd/access-user/'
mutate "portal COPY list misses internal/audit" "does not name internal/audit/audit.go" delete '^COPY internal/audit/audit.go ./internal/audit/$'
mutate "portal COPY list misses internal/membership" "does not name internal/membership/membership.go" delete '^COPY internal/membership/membership.go ./internal/membership/$'
mutate "two sources share a basename" "share the basename fs.go" after '^COPY internal/adminset/adminset.go' 'COPY internal/hostfs/fs.go ./x/'
mutate "cli-export stage removed" "the cli-export stage must exist" delete '^FROM scratch AS cli-export$'
mutate "cli-export copies from the wrong stage" "must still copy /access-user from cli-build" replace '^COPY --from=cli-build ' 'COPY --from=portal-build /out/access-user /access-user'
mutate "portal stage copies the wrong binary" "must copy /admin-portal from portal-build" replace '^COPY --from=portal-build /out/admin-portal' 'COPY --from=cli-build /out/admin-portal /admin-portal'
mutate "portal stage no longer last" "the final stage must be the portal stage" replace '^FROM gcr.io/distroless' 'FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab AS other'

# ---- mutation cases: compose ----

A=platform-admin
mutate_f "writable config copy mount" "$A: /etc/platform/admin-portal must be mounted read-only" compose sub 'admin-portal:ro$' 'admin-portal'
mutate_f "writable token mount" "$A: /etc/platform/access-token must be mounted read-only" compose sub 'access-token:ro$' 'access-token'
mutate_f "read-only state mount" "$A: /var/lib/platform/access must be mounted read-write" compose sub 'platform/access$' 'platform/access:ro'
mutate_f "state mount removed" "$A: /var/lib/platform/access must be mounted read-write" compose delete '^      - /var/lib/platform/access:'
mutate_f "extra mount" "$A: volumes must be exactly the 3 expected mounts" compose after '^      - /var/lib/platform/access:' '      - /var/lib/platform/status:/var/lib/platform/status:ro'
mutate_f "docker socket mount" "$A: the docker socket is mounted" compose after '^      - /var/lib/platform/access:' '      - /var/run/docker.sock:/var/run/docker.sock:ro'
mutate_f "single-file token mount" "$A: single-file mount" compose replace '^      - /etc/platform/access-token:' '      - /etc/platform/access-token/token:/etc/platform/access-token/token:ro'
mutate_f "single-file env mount" "$A: single-file mount" compose replace '^      - /etc/platform/admin-portal:' '      - /etc/platform/admin-access.env:/etc/platform/admin-access.env:ro'
mutate_f "group_add missing" "$A: group_add must be exactly" compose dropkey '^    group_add:'
mutate_f "group_add wrong" "$A: group_add must be exactly" compose replace '^      - "64325"' '      - "64324"'
mutate_f "group_add extra" "$A: group_add must be exactly" compose after '^      - "64325"' '      - "64324"'
mutate_f "user missing" "$A: user must be 65532:65532" compose delete '^    user:'
mutate_f "root user" "$A: user must be 65532:65532" compose replace '^    user:' '    user: "0:0"'
mutate_f "read_only missing" "$A: read_only must be true" compose delete '^    read_only:'
mutate_f "stop_grace_period missing" "$A: stop_grace_period must be set" compose delete '^    stop_grace_period:'
mutate_f "stop_grace_period too short" "must be at least shutdownDrain + 5s" compose sub 'stop_grace_period: 20s' 'stop_grace_period: 15s'
mutate_f "cap_drop missing" "$A: cap_drop must contain ALL" compose dropkey '^    cap_drop:'
mutate_f "no-new-privileges missing" "$A: security_opt must contain no-new-privileges:true" compose dropkey '^    security_opt:'
mutate_f "seccomp unconfined" "$A: security_opt must contain no-new-privileges:true and nothing else" compose after '^      - no-new-privileges:true' '      - seccomp:unconfined'
mutate_f "tmpfs missing" "$A: tmpfs must include /tmp" compose dropkey '^    tmpfs:'
mutate_f "extra tmpfs" "$A: tmpfs must include /tmp and nothing else" compose after '^      - /tmp$' '      - /run'
mutate_f "mem_limit changed" "$A: mem_limit must be 48m" compose replace '^    mem_limit:' '    mem_limit: 512m'
mutate_f "GOMEMLIMIT changed" "$A: GOMEMLIMIT must be 36MiB" compose replace '^      GOMEMLIMIT:' '      GOMEMLIMIT: 48MiB'
mutate_f "restart removed" "$A: restart must be unless-stopped" compose delete '^    restart:'
mutate_f "published port" "$A: ports is not allowed" compose after '^    container_name:' '    ports:\n      - "8080:8080"'
mutate_f "label" "$A: labels is not allowed" compose after '^    container_name:' '    labels:\n      platform.app: admin'
mutate_f "depends_on" "$A: depends_on is not allowed" compose after '^    container_name:' '    depends_on:\n      - platform-status'
mutate_f "env_file" "$A: key 'env_file' is not allowed" compose after '^    container_name:' '    env_file:\n      - /etc/platform/other.env'
mutate_f "privileged" "$A: privileged is not allowed" compose after '^    container_name:' '    privileged: true'
mutate_f "network_mode host" "$A: network_mode is not allowed" compose after '^    container_name:' '    network_mode: host'
mutate_f "second network" "$A: networks must be exactly platform" compose after '^      - platform$' '      - other'
mutate_f "platform network not external" "platform must be external" compose replace '^    external: true' '    external: false'
mutate_f "network ipam" "ipam is not allowed" compose after '^    external: true' '    ipam:\n      driver: default'
mutate_f "named volume" "no top-level named volumes" compose before '^networks:' 'volumes:\n  data:\n    driver: local\n'
mutate_f "a second service" "service set is not exactly" compose before '^networks:' '  extra:\n    image: docker.io/library/busybox:1.37.0\n'
mutate_f "floating image tag" "$A: image 'platform-admin:latest'" compose replace '^    image:' '    image: platform-admin:latest'
mutate_f "pull_policy removed" "$A: pull_policy must be never" compose delete '^    pull_policy:'
mutate_f "command changed" "$A: command must be exactly: serve" compose replace '^      - serve' '      - healthcheck'
mutate_f "secret name in environment" "a secret in the environment (CF_API_TOKEN)" compose after '^      GOMEMLIMIT:' '      CF_API_TOKEN: x'
mutate_f "extra environment key" "$A: environment must be exactly GOMEMLIMIT and PLATFORM_DOMAIN" compose after '^      GOMEMLIMIT:' '      LOG_LEVEL: debug'
mutate_f "PLATFORM_DOMAIN hard-coded" "$A: PLATFORM_DOMAIN must come from" compose replace '^      PLATFORM_DOMAIN:' '      PLATFORM_DOMAIN: example.test'
mutate_f "healthcheck missing" "$A: healthcheck must be CMD /admin-portal healthcheck" compose dropkey '^    healthcheck:'
mutate_f "healthcheck interval changed" "$A: healthcheck interval must be 30s" compose replace '^      interval:' '      interval: 5s'
mutate_f "healthcheck retries changed" "$A: healthcheck retries must be 3" compose replace '^      retries:' '      retries: 30'
mutate_f "project name changed" "compose project name must be platform-admin" compose replace '^name:' 'name: other'
mutate_f "container renamed (cross-file)" "cross-file: compose container_name" compose replace '^    container_name:' '    container_name: portal'
mutate_f "compose leaves the YAML subset" "outside the YAML subset" compose replace '^    cap_drop:' '    cap_drop: [ALL]'

# ---- mutation cases: route ----

mutate_f "route entryPoints changed" "entryPoints must be [web]" route replace '^      entryPoints:' '      entryPoints: [websecure]'
mutate_f "route host rule changed" "the rule must be Host" route replace '^      rule:' '      rule: Host(`other.${PLATFORM_DOMAIN}`)'
mutate_f "route url changed" "the service must be http://platform-admin:8080" route replace '^          - url:' '          - url: http://platform-admin:9090'
mutate_f "route health path changed" "the service health check path must be /healthz" route replace '^          path:' '          path: /'
mutate_f "route router renamed" "the router and service must be named admin" route replace '^    admin:$' '    portal:'
mutate_f "route public /healthz router" "no router may match a path" route after '^      service: admin' '    healthz:\n      rule: PathPrefix(`/healthz`)\n      service: admin'
mutate_f "route middlewares" "no middlewares or priority" route after '^      service: admin' '      middlewares: [x]'
mutate_f "route url host differs from compose" "cross-file: compose container_name" route replace '^          - url:' '          - url: http://portal:8080'

t_finish
