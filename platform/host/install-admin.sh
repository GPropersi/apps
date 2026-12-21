#!/usr/bin/env bash
# install-admin.sh: install and check the admin portal (run yourself, not Claude).
#
# One container, `platform-admin`, from the image platform-admin:<source hash> (built on the host from the embedded sources,
# `--target portal` of platform/access/Dockerfile; Compose project platform-admin in /opt/platform/admin, on the existing
# `platform` network, no port published, no platform.app label), and the Traefik route file
# /opt/platform/ingress/dynamic/admin.yml (rendered from platform/access/admin-route.yml.tmpl with ${PLATFORM_DOMAIN}; the
# ingress route guard admits it only by exact body). The Cloudflare Access gate in front of admin.<domain> is checked
# separately by `make host-verify-ingress`, never here (this installer does not curl the hostname).
#
# Host-side inputs (you create them; the installer never writes a secret):
#   /etc/platform/ingress.env        PLATFORM_DOMAIN=<domain> (make host-ingress)
#   /etc/platform/access.env         the wildcard ACCESS_TEAM_DOMAIN= and ACCESS_AUD= (make host-access-env)
#   /etc/platform/admin-access.env   ACCESS_TEAM_DOMAIN= and the ADMIN app's ACCESS_AUD= (make host-access-env, ACCESS_ADMIN_AUD)
#   /etc/platform/access-token       root:64325 0750: `token` and `group.env` root:64325 0640 (the Cloudflare API token and
#                                    the account, group and admin group ids; the portal reads them once at startup)
#   /var/lib/platform/access         root:64325 2770 holding audit.log and access.lock 0:64325 660 (make host-access-user ... init)
#   the group platform-access (gid 64325, no members, no account's primary group), the `platform` network and the ingress
#   stack (the dynamic/ directory)
# The installer itself creates (as root, explicit owners and modes, never relying on umask):
#   /opt/platform/admin               root:root 0755: compose.yaml 0644, inputs.sha256 0600
#   /etc/platform/admin-portal/       root:root 0755, holding admin-access.env root:64325 0640 (a copy of admin-access.env)
#   /opt/platform/ingress/dynamic/admin.yml   root:root 0644, placed only after the portal is healthy
# Every mount is a directory (the installer replaces files by temp file + rename; a single-file bind mount would keep the old
# inode), and every mount source exists before `compose up`, so Docker never creates one.
#
# The payloads below (BEGIN-PAYLOAD/END-PAYLOAD) are embedded because the host has no checkout: `platform/lint/embed-payloads.sh`
# regenerates them from the tracked sources (`make embed`), and `make lint` fails if they differ. The image tag is a hash of the
# build inputs (exactly the files the Dockerfile's `build` and `portal-build` stages COPY, plus the Dockerfile; never
# compose.yaml, which `compose up` applies, nor the route template, and never cmd/access-user; the portal image does carry internal/audit and internal/membership, the shared member-change code).
# This installer does NOT join the deploy gate (no stamp file is written, check-installer-stamps.sh is unchanged), as install-status.sh.
#
# Usage: install-admin.sh [install] [--host ALIAS]
#   install   checks every precondition first and reports all problems together; nothing is installed and no mutating
#             docker command runs until they all pass (the builder pull and module check run only when the image is
#             absent). Then it builds the image when absent (20 minute bound), creates the directories, places compose.yaml and
#             the admin-access.env copy, runs `compose up -d`, force-recreates the container when the copy, the token or
#             group.env differs from the record of what the running container was created with (inputs.sha256: `key=<sha256>` lines,
#             written LAST, so a half-failed install converges on the next run), waits up to 90 s for health, and only then
#             places admin.yml (so a first install never routes to a dead backend). Idempotent: a second run with unchanged
#             inputs prints only "already:" lines. Every build, pull, module download and compose call is bracketed by
#             timestamped `phase <name> start|end rc=<rc> dur=<s>s` lines on stderr.
#   status, verify   read-only checks of an installed portal (never a mutating call, never a secret value): the metas of the
#             install directory, copy directory, copy, compose.yaml, route file and inputs.sha256; compose.yaml and the route
#             equal their payloads (the route rendered); the copy equals its source; every install precondition again;
#             inputs.sha256 equals the wanted record; and `docker inspect` of the container (image tag is the current source
#             hash, no published port, no platform.app label, read-only root, user 65532:65532, group_add exactly 64325, exactly
#             the three directory mounts with RW false/false/true and no docker.sock, 48m memory limit, healthy). Each check
#             prints PASS or FAIL. `status` always exits 0; `verify` exits 1 when any check failed. FAIL on the image tag
#             means the source hash changed (rerun install).
#   --host    stream this script over one `ssh <alias> bash -s` call (BatchMode, no tty; passwordless sudo needed).
#
# Exit: 0 ok | 1 failed check, wrong state or unusable input | 2 usage error. ssh failures pass through ssh's status.
#
# Test overrides (env, honoured only with INSTALL_ADMIN_TESTING=1; otherwise dropped with a warning naming them, never
# their values): INSTALL_ADMIN_ROOT (path prefix for every host path), INSTALL_ADMIN_SUDO (the privilege prefix),
# INSTALL_ADMIN_HEALTH_TIMEOUT / _POLL / _BUILD_TIMEOUT / _NET_TIMEOUT (seconds), INSTALL_ADMIN_MIN_FREE_KB,
# INSTALL_ADMIN_DISK_PATH, INSTALL_ADMIN_NETWORK. INSTALL_ADMIN_SOURCE_ONLY=1 makes the script define its functions and
# return (the tests source it).
set -euo pipefail

export LC_ALL=C
# getent and friends live in /usr/sbin, which a non-root ssh user's PATH lacks
export PATH="$PATH:/usr/sbin:/sbin"

if [ "${INSTALL_ADMIN_TESTING:-}" != "1" ]; then
  dropped=""
  for v in $(compgen -v INSTALL_ADMIN_); do
    unset "$v"
    dropped="$dropped $v"
  done
  if [ -n "$dropped" ]; then echo "WARN: ignoring test overrides without INSTALL_ADMIN_TESTING=1:$dropped" >&2; fi
  unset dropped v
fi

# shellcheck disable=SC2034 # maintained by make embed; this installer writes no stamp file (see the header)
readonly INSTALLER_STAMP=aba166fd6ef2c54c
readonly ACCESS_GID=64325
readonly PROJECT="platform-admin"
readonly IMAGE_REPO="platform-admin"
readonly ADMIN_CTR="platform-admin"
readonly DOMAIN_RE='^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'
readonly UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
readonly HINT_INIT='make host-access-user HOST=<alias> ARGS="init"'
NETWORK="${INSTALL_ADMIN_NETWORK:-platform}"
[[ "$NETWORK" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || { printf '%s\n' "INSTALL_ADMIN_NETWORK must be a Docker network name (letters, digits, _ . -)" >&2; exit 2; }
readonly NETWORK
ROOT="${INSTALL_ADMIN_ROOT:-}"
INSTALL_DIR="$ROOT/opt/platform/admin"
ETC_DIR="$ROOT/etc/platform"
COPY_DIR="$ETC_DIR/admin-portal"
COPY_FILE="$COPY_DIR/admin-access.env"
ACCESS_SRC="$ETC_DIR/access.env"
ADMIN_SRC="$ETC_DIR/admin-access.env"
INGRESS_ENV="$ETC_DIR/ingress.env"
TOKEN_DIR="$ETC_DIR/access-token"
TOKEN_FILE="$TOKEN_DIR/token"
GROUP_ENV="$TOKEN_DIR/group.env"
STATE_DIR="$ROOT/var/lib/platform/access"
AUDIT_FILE="$STATE_DIR/audit.log"
LOCK_FILE="$STATE_DIR/access.lock"
DYNAMIC_DIR="$ROOT/opt/platform/ingress/dynamic"
ROUTE_FILE="$DYNAMIC_DIR/admin.yml"
RECORD="$INSTALL_DIR/inputs.sha256"
HEALTH_TIMEOUT="${INSTALL_ADMIN_HEALTH_TIMEOUT:-90}"
POLL="${INSTALL_ADMIN_POLL:-2}"
BUILD_TIMEOUT="${INSTALL_ADMIN_BUILD_TIMEOUT:-1200}"
NET_TIMEOUT="${INSTALL_ADMIN_NET_TIMEOUT:-300}"
MIN_FREE_KB="${INSTALL_ADMIN_MIN_FREE_KB:-1048576}"

if [ -n "${INSTALL_ADMIN_SUDO+set}" ]; then
  read -r -a SUDO <<<"$INSTALL_ADMIN_SUDO"
elif [ "$EUID" -eq 0 ]; then
  SUDO=()
else
  SUDO=(sudo -n)
fi

CHANGED=0
TMP=""
ADMIN_TAG=""
DOMAIN=""
COPY_HASH=""
TOKEN_HASH=""
GROUP_HASH=""
FAILURES=0

info() { printf '%s\n' "$1"; }
pass() { printf 'PASS: %s\n' "$1"; }
fail() { printf 'FAIL: %s\n' "$1"; FAILURES=$((FAILURES + 1)); }
err() { printf '%s\n' "$1" >&2; }
die() { err "install-admin: $1"; exit "${2:-1}"; }

# shellcheck disable=SC2329,SC2317 # invoked through the EXIT trap
cleanup() {
  [ -z "$TMP" ] || rm -rf "$TMP"
  return 0
}
trap cleanup EXIT

# priv <cmd...>: run with privilege; stdin is never forwarded (this script may itself be read from stdin).
priv() { "${SUDO[@]}" "$@" </dev/null; }
dk() { priv docker "$@"; }

require_privilege() {
  priv true || die "no usable privilege (sudo -n failed). Over --host the account needs passwordless sudo; otherwise copy this script to the host and run it there directly"
}

# phase <name> <logfile> <cmd...>: run the command with its output in <logfile>, bracketed by timestamped start and end lines
# (rc and duration) on stderr, so a hang or failure names its step. Returns the command's status.
phase() {
  local name="$1" log="$2" start rc=0
  shift 2
  start="$SECONDS"
  err "$(date -u +%Y-%m-%dT%H:%M:%SZ) phase $name start"
  "$@" >"$log" 2>&1 || rc=$?
  err "$(date -u +%Y-%m-%dT%H:%M:%SZ) phase $name end rc=$rc dur=$((SECONDS - start))s"
  return "$rc"
}

# ---- embedded payloads (regenerated by platform/lint/embed-payloads.sh; do not edit between the markers) ----

# BEGIN-PAYLOAD platform/access/go.mod
payload_go_mod() {
  cat <<'PLATFORM_PAYLOAD_EOF'
module github.com/gpropersi/apps/platform/access

go 1.26

toolchain go1.26.0

require github.com/coreos/go-oidc/v3 v3.14.1

require (
	github.com/go-jose/go-jose/v4 v4.0.5 // indirect
	golang.org/x/crypto v0.36.0 // indirect
	golang.org/x/oauth2 v0.28.0 // indirect
)
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/go.mod

# BEGIN-PAYLOAD platform/access/go.sum
payload_go_sum() {
  cat <<'PLATFORM_PAYLOAD_EOF'
github.com/coreos/go-oidc/v3 v3.14.1 h1:9ePWwfdwC4QKRlCXsJGou56adA/owXczOzwKdOumLqk=
github.com/coreos/go-oidc/v3 v3.14.1/go.mod h1:HaZ3szPaZ0e4r6ebqvsLWlk2Tn+aejfmrfah6hnSYEU=
github.com/davecgh/go-spew v1.1.1 h1:vj9j/u1bqnvCEfJOwUhtlOARqs3+rkHYY13jYWTU97c=
github.com/davecgh/go-spew v1.1.1/go.mod h1:J7Y8YcW2NihsgmVo/mv3lAwl/skON4iLHjSsI+c5H38=
github.com/go-jose/go-jose/v4 v4.0.5 h1:M6T8+mKZl/+fNNuFHvGIzDz7BTLQPIounk/b9dw3AaE=
github.com/go-jose/go-jose/v4 v4.0.5/go.mod h1:s3P1lRrkT8igV8D9OjyL4WRyHvjB6a4JSllnOrmmBOA=
github.com/google/go-cmp v0.6.0 h1:ofyhxvXcZhMsU5ulbFiLKl/XBFqE1GSq7atu8tAmTRI=
github.com/google/go-cmp v0.6.0/go.mod h1:17dUlkBOakJ0+DkrSSNjCkIjxS6bF9zb3elmeNGIjoY=
github.com/pmezard/go-difflib v1.0.0 h1:4DBwDE0NGyQoBHbLQYPwSUPoCMWR5BEzIk/f1lZbAQM=
github.com/pmezard/go-difflib v1.0.0/go.mod h1:iKH77koFhYxTK1pcRnkKkqfTogsbg7gZNVY4sRDYZ/4=
github.com/stretchr/testify v1.10.0 h1:Xv5erBjTwe/5IxqUQTdXv5kgmIvbHo3QQyRwhJsOfJA=
github.com/stretchr/testify v1.10.0/go.mod h1:r2ic/lqez/lEtzL7wO/rwa5dbSLXVDPFyf8C91i36aY=
golang.org/x/crypto v0.36.0 h1:AnAEvhDddvBdpY+uR+MyHmuZzzNqXSe/GvuDeob5L34=
golang.org/x/crypto v0.36.0/go.mod h1:Y4J0ReaxCR1IMaabaSMugxJES1EpwhBHhv2bDHklZvc=
golang.org/x/oauth2 v0.28.0 h1:CrgCKl8PPAVtLnU3c+EDw6x11699EWlsDeWNWKdIOkc=
golang.org/x/oauth2 v0.28.0/go.mod h1:onh5ek6nERTohokkhCD/y2cV4Do3fxFHFuAejCkRWT8=
gopkg.in/yaml.v3 v3.0.1 h1:fxVm/GzAzEWqLHuvctI91KS9hhNmmWOoWu0XTYJS7CA=
gopkg.in/yaml.v3 v3.0.1/go.mod h1:K4uyk7z7BCEPqu6E+C64Yfv1cQ7kz7rIZviUmN+EgEM=
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/go.sum

# BEGIN-PAYLOAD platform/access/Dockerfile
payload_Dockerfile() {
  cat <<'PLATFORM_PAYLOAD_EOF'
# Access tools build. Two products come from one module:
#   - the access-user CLI, run locally by `make host-access-user` (never installed as an image on the host): stage
#     `cli-export` holds only the static binary, exported with `docker build --target cli-export --output`;
#   - the admin portal image (`--target portal`), built on the host by install-admin.sh (tag: platform-admin:<hash>).
# The stages are split so the portal build needs only portal and shared sources: the host build context holds only the
# files the installer embeds, and `make embed` names each payload by basename, so two payloads with the same basename
# in one installer stop it (cmd/access-user/main.go would collide with cmd/admin-portal/main.go). The portal stage
# therefore never copies cmd/access-user. It does copy the shared add/remove and audit code (internal/audit,
# internal/membership), which only cmd/admin-portal/mutate.go imports and which can write only the member group.
# Both base images are pinned by multi-arch index digest; the builder must equal platform/jobs/Dockerfile's
# (check-go.sh enforces it) and the distroless digest platform/status/Dockerfile's (test_admin_stack.sh enforces it).
# The COPY lists are hand-kept and never copy a directory, so nothing else can enter the build context.
FROM golang:1.26.0@sha256:fb612b7831d53a89cbc0aaa7855b69ad7b0caf603715860cf538df854d047b84 AS build
ENV GOTOOLCHAIN=local
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY internal/cfgroup/client.go internal/cfgroup/email.go internal/cfgroup/group.go internal/cfgroup/rules.go ./internal/cfgroup/
COPY internal/hostfs/fs.go internal/hostfs/hostfs.go ./internal/hostfs/

FROM build AS cli-build
ARG GOARCH
ARG VERSION=dev
COPY cmd/access-user/main.go ./cmd/access-user/
COPY internal/audit/audit.go ./internal/audit/
COPY internal/membership/membership.go ./internal/membership/
RUN CGO_ENABLED=0 GOOS=linux GOARCH=$GOARCH go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/access-user ./cmd/access-user

FROM build AS portal-build
ARG VERSION=dev
COPY cmd/admin-portal/config.go cmd/admin-portal/guard.go cmd/admin-portal/main.go cmd/admin-portal/mutate.go cmd/admin-portal/pages.go cmd/admin-portal/result.go cmd/admin-portal/server.go ./cmd/admin-portal/
COPY cmd/admin-portal/templates/page.html ./cmd/admin-portal/templates/
COPY cmd/admin-portal/static/portal.css cmd/admin-portal/static/portal.js ./cmd/admin-portal/static/
COPY internal/platform/access.go internal/platform/support.go ./internal/platform/
COPY internal/adminset/adminset.go ./internal/adminset/
COPY internal/audit/audit.go ./internal/audit/
COPY internal/membership/membership.go ./internal/membership/
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/admin-portal ./cmd/admin-portal

FROM scratch AS cli-export
COPY --from=cli-build /out/access-user /access-user

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab AS portal
COPY --from=portal-build /out/admin-portal /admin-portal
USER 65532:65532
ENTRYPOINT ["/admin-portal"]
CMD ["serve"]
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/Dockerfile

# BEGIN-PAYLOAD platform/access/cmd/admin-portal/config.go
payload_config_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// domainRE is a portal-local copy of the status page's domain pattern. Unlike status, an empty domain is an error.
var domainRE = regexp.MustCompile(`^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$`)

// accessEnvFile is the portal's own copy of the Access settings; it never reads the wildcard access.env.
const accessEnvFile = "admin-access.env"

// ServeConfig is the environment-derived serve configuration.
type ServeConfig struct {
	AccessDir string
	Domain    string
	Addr      string
}

// def returns getenv(k), or d when it is empty.
func def(getenv func(string) string, k, d string) string {
	if v := getenv(k); v != "" {
		return v
	}
	return d
}

// LoadServeConfig reads PORTAL_ACCESS_DIR, PLATFORM_DOMAIN (required) and PORTAL_ADDR.
func LoadServeConfig(getenv func(string) string) (ServeConfig, error) {
	c := ServeConfig{
		AccessDir: def(getenv, "PORTAL_ACCESS_DIR", "/etc/platform/admin-portal"),
		Domain:    strings.ToLower(getenv("PLATFORM_DOMAIN")),
		Addr:      def(getenv, "PORTAL_ADDR", ":8080"),
	}
	if c.Domain == "" {
		return ServeConfig{}, errors.New("config: PLATFORM_DOMAIN is required")
	}
	if !domainRE.MatchString(c.Domain) {
		return ServeConfig{}, errors.New("config: PLATFORM_DOMAIN is not a valid domain")
	}
	return c, nil
}

// LoadAccessEnv reads ACCESS_TEAM_DOMAIN and ACCESS_AUD from <dir>/admin-access.env (strict KEY=VALUE lines). The
// error names a key or a line number, never a value.
func LoadAccessEnv(dir string) (team, aud string, err error) {
	b, err := os.ReadFile(filepath.Join(dir, accessEnvFile))
	if err != nil {
		return "", "", fmt.Errorf("%s: %w", accessEnvFile, err)
	}
	vals := map[string]string{}
	for i, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok || (k != "ACCESS_TEAM_DOMAIN" && k != "ACCESS_AUD") {
			return "", "", fmt.Errorf("%s: line %d is not ACCESS_TEAM_DOMAIN=... or ACCESS_AUD=...", accessEnvFile, i+1)
		}
		if _, dup := vals[k]; dup {
			return "", "", fmt.Errorf("%s: line %d repeats %s", accessEnvFile, i+1, k)
		}
		vals[k] = strings.Trim(strings.TrimSpace(v), `"'`)
	}
	for _, k := range []string{"ACCESS_TEAM_DOMAIN", "ACCESS_AUD"} {
		if vals[k] == "" {
			return "", "", fmt.Errorf("%s: %s is missing", accessEnvFile, k)
		}
	}
	return vals["ACCESS_TEAM_DOMAIN"], vals["ACCESS_AUD"], nil
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/cmd/admin-portal/config.go

# BEGIN-PAYLOAD platform/access/cmd/admin-portal/guard.go
payload_guard_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package main

import (
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
)

// maxFormBody caps every form POST body.
const maxFormBody = 4 << 10

// plain writes a short text/plain, no-store refusal.
func plain(w http.ResponseWriter, status int, msg string) {
	h := w.Header()
	h.Set("Content-Type", "text/plain; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, msg)
}

// formGuard guards every form POST route (a port of templates/go-htmx's guard). Fail closed, in this order:
//  1. an Origin header, when present, must be origin (always checked, whatever Sec-Fetch-Site says);
//  2. Sec-Fetch-Site must be same-origin, or absent with a passing Origin (both headers missing is refused);
//  3. the body must be application/x-www-form-urlencoded (415), so an oversized JSON body is 415, not 413;
//  4. the body is capped at 4 KiB (413), by Content-Length up front or by the capped reader for a chunked body.
//
// origin is the configured "https://admin.<domain>", not r.Host. The guard parses the form itself: handlers read
// r.PostForm only and never parse the body. A refusal is a short text/plain no-store reply that never reaches the handler.
func formGuard(origin string, logf func(string), next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		refuse := func(status int, reason, msg string) {
			if logf != nil {
				origins := r.Header.Values("Origin")
				clipped := make([]string, len(origins))
				for i, o := range origins {
					clipped[i] = clipLog(o)
				}
				logf(fmt.Sprintf("form guard refused: %q %q status=%d reason=%s origin=%q sec-fetch-site=%q want-origin=%q content-type=%q",
					r.Method, r.URL.Path, status, reason, clipped, r.Header.Get("Sec-Fetch-Site"), origin, clipLog(r.Header.Get("Content-Type"))))
			}
			plain(w, status, msg)
		}
		if crossSite(r, origin) {
			refuse(http.StatusForbidden, "cross-site", "forbidden")
			return
		}
		if !sameOriginProven(r) {
			refuse(http.StatusForbidden, "same-origin-unproven", "forbidden")
			return
		}
		if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/x-www-form-urlencoded" {
			refuse(http.StatusUnsupportedMediaType, "content-type", "unsupported media type")
			return
		}
		if r.ContentLength > maxFormBody {
			refuse(http.StatusRequestEntityTooLarge, "content-length", "too large")
			return
		}
		// ParseForm also parses the URL query; handlers read PostForm only, so a stray or malformed query must not
		// turn a valid body into a 400. Parse against a URL copy without the query.
		u := *r.URL
		u.RawQuery = ""
		r.URL = &u
		r.Body = http.MaxBytesReader(w, r.Body, maxFormBody)
		if err := r.ParseForm(); err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				refuse(http.StatusRequestEntityTooLarge, "body-too-large", "too large")
				return
			}
			refuse(http.StatusBadRequest, "body-parse", "bad request")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// maxLoggedHeader bounds each client-controlled header value written to the refusal log.
const maxLoggedHeader = 200

// clipLog cuts s to maxLoggedHeader bytes, appending "..." when it cut.
func clipLog(s string) string {
	if len(s) <= maxLoggedHeader {
		return s
	}
	return s[:maxLoggedHeader] + "..."
}

// crossSite is true for a cross-site fetch or any Origin header that is not exactly origin (every Origin header is checked).
func crossSite(r *http.Request, origin string) bool {
	if r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		return true
	}
	for _, o := range r.Header.Values("Origin") {
		if o != origin {
			return true
		}
	}
	return false
}

// sameOriginProven is the positive half of the check (crossSite has already refused a foreign Origin or a cross-site
// fetch): Sec-Fetch-Site is same-origin, or it is absent and an Origin header was present. Both missing is false.
func sameOriginProven(r *http.Request) bool {
	switch r.Header.Get("Sec-Fetch-Site") {
	case "same-origin":
		return true
	case "":
		return len(r.Header.Values("Origin")) > 0
	default:
		return false
	}
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/cmd/admin-portal/guard.go

# BEGIN-PAYLOAD platform/access/cmd/admin-portal/main.go
payload_main_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
// Command admin-portal is the platform admin portal's web service: one binary with the subcommands `serve` and
// `healthcheck`. `serve` verifies the Cloudflare Access JWT and the admins group; `healthcheck` is the container
// health check (the distroless image has no curl).
package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/signal"
	"syscall"

	"github.com/gpropersi/apps/platform/access/internal/hostfs"
)

// version is set at build time with -X main.version.
var version = "dev"

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: admin-portal serve|healthcheck")
		os.Exit(2)
	}
	switch os.Args[1] {
	case "serve":
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer stop()
		if err := RunServe(ctx, os.Getenv, version, deps{FS: hostfs.OSFS{}}); err != nil {
			log.Printf("admin-portal: serve failed: %v", err)
			stop()
			os.Exit(1)
		}
	case "healthcheck":
		if err := RunHealthcheck(context.Background(), os.Getenv); err != nil {
			fmt.Fprintf(os.Stderr, "admin-portal: healthcheck failed: %v\n", err)
			os.Exit(1)
		}
	default:
		fmt.Fprintf(os.Stderr, "admin-portal: unknown subcommand %q\nusage: admin-portal serve|healthcheck\n", os.Args[1])
		os.Exit(2)
	}
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/cmd/admin-portal/main.go

# BEGIN-PAYLOAD platform/access/cmd/admin-portal/mutate.go
payload_mutate_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
	"github.com/gpropersi/apps/platform/access/internal/hostfs"
	"github.com/gpropersi/apps/platform/access/internal/membership"
	"github.com/gpropersi/apps/platform/access/internal/platform"
)

// This file is the only place in the portal that names internal/membership. It holds the member-group mutation
// plumbing, the review handlers and the confirm handlers.

// portalLockWait is how long a change waits for the state-dir lock. It is short so a busy lock answers inside the
// request budget (the CLI waits longer).
const portalLockWait = 2 * time.Second

// applyBudgetFloor is the least request budget that must remain before a change starts. Below it the handler reports
// a failure without taking the lock or calling Apply.
const applyBudgetFloor = 3 * time.Second

// mutator holds everything a member change needs. It embeds membership.Deps; it writes only the member group named by
// the Config (the admins group is never passed to it).
type mutator struct {
	membership.Deps
	// budgetFloor overrides applyBudgetFloor when non-zero (only the test helper direct() sets it).
	budgetFloor time.Duration
}

// newMutator builds the mutator. An empty lockPath or auditPath selects the host state-dir default.
func newMutator(client *cfgroup.Client, cfg hostfs.Config, lockPath, auditPath string, logf func(string)) *mutator {
	if lockPath == "" {
		lockPath = hostfs.LockFile
	}
	if auditPath == "" {
		auditPath = hostfs.AuditFile
	}
	return &mutator{Deps: membership.Deps{
		Client:    client,
		Config:    cfg,
		LockPath:  lockPath,
		AuditPath: auditPath,
		LockWait:  portalLockWait,
		Log:       logf,
	}}
}

// floor is the remaining-budget minimum before a change starts.
func (m *mutator) floor() time.Duration {
	if m.budgetFloor > 0 {
		return m.budgetFloor
	}
	return applyBudgetFloor
}

// maxConfirmBody is the largest urlencoded confirm form the review step will emit; it sits under the form guard's
// 4 KiB cap so a confirm POST never meets a 413.
const maxConfirmBody = 3584

// maxEmailField is the longest raw email value that is validated; a longer one counts as invalid.
const maxEmailField = 1024

// redirect answers a mutation with a 303 to the list carrying the signed result token.
func (s *Server) redirect(w http.ResponseWriter, res result) {
	h := w.Header()
	h.Set("Location", "/?r="+signResult(s.key, res, time.Now()))
	h.Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusSeeOther)
}

// expired is the landing for a form re-submitted after Access redirected its POST to a GET: it changes and reads
// nothing and sends the "sign-in expired" banner.
func (s *Server) expired(w http.ResponseWriter, _ *http.Request) {
	s.redirect(w, result{Code: codeExpired})
}

// reviewAdd and reviewRm are the two review routes (read-only previews).
func (s *Server) reviewAdd(w http.ResponseWriter, r *http.Request) { s.review(w, r, membership.OpAdd) }
func (s *Server) reviewRm(w http.ResponseWriter, r *http.Request)  { s.review(w, r, membership.OpRm) }

// refuse audits a refusal the portal decided itself. A failed append is logged only.
func (s *Server) refuse(op membership.Op, email, actor string, before int, detail string) {
	if err := membership.Refuse(s.mut.Deps, op, email, actor, before, detail); err != nil {
		log.Printf("admin-portal: audit append for a refusal failed op=%s: %v", op, err)
	}
}

// tokenFailure is the 503 page for a token that is missing or has loose permissions: the list kind with the alert
// right after #result. If the member list itself cannot be read the 502 read-failure page wins.
func (s *Server) tokenFailure(w http.ResponseWriter, r *http.Request, id platform.Identity, keep string, confirm bool) {
	d, status, err := s.listPage(r, id, keep)
	if err != nil {
		log.Printf("admin-portal: admin list during a review failed: %v", err)
		s.pages(true, confirm).Unavailable(w, id.Email)
		return
	}
	if status == http.StatusOK {
		status = http.StatusServiceUnavailable
		d.AlertTitle = "The portal's Cloudflare token is missing or has loose permissions."
		d.AlertBody = `Nothing was changed. Fix it on the host (make host-access-user ARGS="--check").`
	}
	renderPage(w, status, d)
}

// gate is the prelude both review and confirm run first: identity lookup, nil-mutator guard, actor, raw and kept email,
// host file system check and the token re-check. When ok is false it has already written the response.
func (s *Server) gate(w http.ResponseWriter, r *http.Request, op membership.Op, confirm bool) (id platform.Identity, actor, raw, keep string, ok bool) {
	id, found := platform.IdentityFrom(r.Context())
	if !found {
		platform.WriteSignInRequired(w)
		return id, "", "", "", false
	}
	if s.mut == nil {
		plain(w, http.StatusInternalServerError, "internal error")
		return id, "", "", "", false
	}
	actor = "portal:" + id.Email
	raw = r.PostForm.Get("email")
	if op == membership.OpAdd { // only the add routes keep the entered email: on /rm it is the removal target
		keep = raw
	}
	stage := "review"
	if confirm {
		stage = "confirm"
	}
	if s.fs == nil {
		log.Printf("admin-portal: %s %s: no host file system", op, stage)
		s.tokenFailure(w, r, id, keep, confirm)
		return id, actor, raw, keep, false
	}
	if _, err := hostfs.LoadPortalConfig(s.fs); err != nil {
		log.Printf("admin-portal: %s %s: token re-check failed: %v", op, stage, err)
		s.tokenFailure(w, r, id, keep, confirm)
		return id, actor, raw, keep, false
	}
	return id, actor, raw, keep, true
}

// review is the read-only preview for /add and /rm. Order (a host fault before a user typo): token re-check, email
// validation, refusals, Plan, then no-op, size and the confirm page. It never writes to Cloudflare.
func (s *Server) review(w http.ResponseWriter, r *http.Request, op membership.Op) {
	id, actor, raw, keep, ok := s.gate(w, r, op, false)
	if !ok {
		return
	}

	email, verr := "", error(cfgroup.ErrInvalidEmail)
	if len(raw) <= maxEmailField {
		email, verr = cfgroup.NormalizeEmail(raw)
	}
	if verr != nil {
		if op == membership.OpRm {
			s.redirect(w, result{Code: codeRejected})
			return
		}
		d, status, err := s.listPage(r, id, raw)
		if err != nil {
			log.Printf("admin-portal: admin list during a review failed: %v", err)
			s.pages(true, false).Unavailable(w, id.Email)
			return
		}
		if status == http.StatusOK {
			status, d.FieldErr = http.StatusUnprocessableEntity, true
		}
		renderPage(w, status, d)
		return
	}

	if op == membership.OpRm {
		if code, refused, err := s.removalRefusal(r, id, email); err != nil {
			log.Printf("admin-portal: admin list during a review failed: %v", err)
			s.pages(true, false).Unavailable(w, id.Email)
			return
		} else if refused {
			before := s.countBefore(r, op, email)
			s.refuse(op, email, actor, before, "refused at review: "+code)
			s.redirect(w, result{Code: code, Email: email})
			return
		}
	}

	p, err := membership.Plan(r.Context(), s.mut.Client, s.cfg, op, email)
	switch {
	case errors.Is(err, membership.ErrWouldEmpty):
		s.refuse(op, email, actor, len(p.Before), "refused at review: would leave the group with no email members")
		s.redirect(w, result{Code: codeRefusedLast, Email: email})
		return
	case err != nil:
		d := s.readFailurePage(pageData{Kind: kindList, Heading: "Access members", Email: id.Email, StatusURL: s.statusURL(), ShowStatusLink: true, AddEmail: keep}, err)
		renderPage(w, http.StatusBadGateway, d)
		return
	case !p.Changed:
		code := codeNoopAdd
		if op == membership.OpRm {
			code = codeNoopRm
		}
		s.redirect(w, result{Code: code, Email: email})
		return
	}

	form := url.Values{"email": {email}, "n": {strconv.Itoa(len(p.Before))}, "before": p.Before}
	if len(form.Encode()) > maxConfirmBody {
		s.redirect(w, result{Code: codeTooBig})
		return
	}
	d := pageData{Email: id.Email, StatusURL: s.statusURL(), Target: email, Before: p.Before, AfterN: len(p.After)}
	if op == membership.OpAdd {
		d.Kind, d.Heading = kindConfirmAdd, "Confirm: add a person"
	} else {
		d.Kind, d.Heading = kindConfirmRm, "Confirm: remove a person"
	}
	renderPage(w, http.StatusOK, d)
}

// removalRefusal reports the refusal for removing email, decided before Plan: the signed-in admin first, then any
// address in the admins group. An error means the admins group could not be read (nothing is decided).
func (s *Server) removalRefusal(r *http.Request, id platform.Identity, email string) (code string, refused bool, err error) {
	if self, nerr := cfgroup.NormalizeEmail(id.Email); nerr == nil && self == email {
		return codeRefusedSelf, true, nil
	}
	admins, err := s.adminset.Admins(r.Context())
	if err != nil {
		return "", false, err
	}
	if slices.Contains(admins, email) {
		return codeRefusedAdmin, true, nil
	}
	return "", false, nil
}

// confirmAdd and confirmRm are the two confirm routes (the only handlers that write to Cloudflare).
func (s *Server) confirmAdd(w http.ResponseWriter, r *http.Request) {
	s.confirm(w, r, membership.OpAdd)
}
func (s *Server) confirmRm(w http.ResponseWriter, r *http.Request) { s.confirm(w, r, membership.OpRm) }

// opCode picks the add or rm variant of a result code.
func opCode(op membership.Op, add, rm string) string {
	if op == membership.OpAdd {
		return add
	}
	return rm
}

// lockFailedPrefix is the fixed start of membership.Apply's Detail for a lock failure that is not a busy lock.
const lockFailedPrefix = "lock failed"

// outcomeCode maps an Apply outcome to its result code and count. Rows are evaluated in order and the first match
// wins; the last row is the fail-closed default. ctxErr is the apply context's error read after Apply.
func outcomeCode(op membership.Op, res membership.Result, err error, ctxErr error) (string, int) {
	switch {
	case errors.Is(err, membership.ErrBusy):
		return opCode(op, codeBusyAdd, codeBusyRm), 0
	case err != nil:
		return codeUnknown, 0
	case res.Code == membership.CodeError && strings.HasPrefix(res.Detail, lockFailedPrefix):
		return opCode(op, codeErrorLockAdd, codeErrorLockRm), 0
	case ctxErr != nil && (res.Code == membership.CodeError || res.Code == membership.CodeMismatch):
		return codeUnknown, 0
	case res.Code == membership.CodeOK:
		return opCode(op, codeAdded, codeRemoved), res.After
	case res.Code == membership.CodeNoop:
		return opCode(op, codeNoopAdd, codeNoopRm), 0
	case res.Code == membership.CodeStale:
		return codeStale, 0
	case res.Code == membership.CodeRefused:
		return codeRefusedLast, 0
	case res.Code == membership.CodeError:
		return opCode(op, codeErrorAdd, codeErrorRm), 0
	case res.Code == membership.CodeMismatch:
		return codeUnknown, 0
	case res.Code == membership.CodeAuditFailed:
		return opCode(op, codeAuditFailedAdd, codeAuditFailedRm), 0
	}
	return codeUnknown, 0
}

// confirm applies the change a review page proposed. Order (a host fault before a user typo): token re-check, hidden
// field parsing, email normalization, refusals, remaining budget, then Apply under the lock.
func (s *Server) confirm(w http.ResponseWriter, r *http.Request, op membership.Op) {
	id, actor, raw, _, ok := s.gate(w, r, op, true)
	if !ok {
		return
	}

	// The reviewed member list. A missing or mismatched n is a malformed form: no member-group call.
	before := r.PostForm["before"]
	n, nerr := strconv.Atoi(r.PostForm.Get("n"))
	if nerr != nil || n != len(before) {
		plain(w, http.StatusBadRequest, "bad request")
		return
	}
	if before == nil {
		before = []string{} // Apply skips the stale check for nil
	}
	if len(raw) > maxEmailField {
		plain(w, http.StatusBadRequest, "bad request")
		return
	}
	email, verr := cfgroup.NormalizeEmail(raw)
	if verr != nil {
		plain(w, http.StatusBadRequest, "bad request")
		return
	}

	if op == membership.OpRm {
		if code, refused, err := s.removalRefusal(r, id, email); err != nil {
			log.Printf("admin-portal: admin list during a confirm failed: %v", err)
			s.pages(true, true).Unavailable(w, id.Email)
			return
		} else if refused {
			s.refuse(op, email, actor, s.countBefore(r, op, email), "refused at confirm: "+code)
			s.redirect(w, result{Code: code, Email: email})
			return
		}
	}

	dl, hasDL := r.Context().Deadline()
	if !hasDL || time.Until(dl) < s.mut.floor() {
		log.Printf("admin-portal: %s confirm: budget-floor: too little request budget left, nothing attempted", op)
		s.redirect(w, result{Code: opCode(op, codeErrorAdd, codeErrorRm), Email: email})
		return
	}
	// Apply is not cancelled by server shutdown, only bounded by the request's own deadline.
	applyCtx, cancel := context.WithDeadline(context.WithoutCancel(r.Context()), dl)
	defer cancel()
	res, err := membership.Apply(applyCtx, s.mut.Deps, op, email, actor, before)
	code, count := outcomeCode(op, res, err, applyCtx.Err())
	log.Printf("admin-portal: %s confirm: code=%s apply=%s ctxErr=%v err=%v", op, code, res.Code, applyCtx.Err(), err)
	s.redirect(w, result{Code: code, Email: email, Count: count})
}

// countBefore is the member count for a refusal's audit line, from one lock-free read; 0 when that read fails.
func (s *Server) countBefore(r *http.Request, op membership.Op, email string) int {
	p, _ := membership.Plan(r.Context(), s.mut.Client, s.cfg, op, email)
	return len(p.Before)
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/cmd/admin-portal/mutate.go

# BEGIN-PAYLOAD platform/access/cmd/admin-portal/pages.go
payload_pages_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package main

import (
	"bytes"
	_ "embed"
	"errors"
	"html/template"
	"io"
	"log"
	"net/http"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
	"github.com/gpropersi/apps/platform/access/internal/platform"
)

//go:embed templates/page.html
var pageSource string

//go:embed static/portal.css
var portalCSS string

//go:embed static/portal.js
var portalJS string

var pageTemplate = template.Must(template.New("page").Parse(pageSource))

// Page kinds. The template switches on them.
const (
	kindList        = "list"
	kindForbidden   = "forbidden"
	kindUnavailable = "unavailable"
	kindSignin      = "signin"
	kindConfirmAdd  = "confirm-add"
	kindConfirmRm   = "confirm-rm"
)

// mutationPaths are the four POST routes whose missing or invalid sign-in gets the HTML "Sign in again" page.
var mutationPaths = map[string]bool{"/add": true, "/rm": true, "/add/confirm": true, "/rm/confirm": true}

// denyUnauthenticated is the RequireAccess denial writer: the HTML 401 for a POST to a mutation path, plain text
// for everything else.
func denyUnauthenticated(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPost && mutationPaths[r.URL.Path] {
		renderPage(w, http.StatusUnauthorized, pageData{Kind: kindSignin, Heading: "Sign in again"})
		return
	}
	platform.WriteSignInRequired(w)
}

type pageData struct {
	Kind           string
	Heading        string
	Email          string
	StatusURL      string
	ShowStatusLink bool

	// List page only.
	Rows       []memberRow
	Count      int
	Warnings   []string
	ReadFailed bool
	// AlertTitle and AlertBody render a role=alert block right after the empty #result live region.
	AlertTitle string
	AlertBody  string
	// AddEmail re-fills the Add input.
	AddEmail string
	// Banner is the status-region message for a valid result token (nil otherwise). ClearR sets data-clear-r="true".
	Banner *banner
	ClearR bool
	// FieldErr marks the Add input invalid (the 422 page): aria-invalid, the error text and autofocus.
	FieldErr bool

	// Post marks a denial page reached from a POST ("Nothing was changed."); Confirm adds the review sentence for the
	// two confirm routes.
	Post, Confirm bool

	// Confirm pages only. Target is the normalized email; Before is the member list in Preview.Before order.
	Target string
	Before []string
	AfterN int
}

// BeforeN is the member count before the change.
func (d pageData) BeforeN() int { return len(d.Before) }

// memberRow is one member of the group; Admin and Self rows cannot be removed here.
type memberRow struct {
	Email string
	Admin bool
	Self  bool
}

// renderPage renders into a buffer first so a template error is a clean 500 instead of a half-written page.
func renderPage(w http.ResponseWriter, status int, d pageData) {
	var buf bytes.Buffer
	if err := pageTemplate.Execute(&buf, d); err != nil {
		log.Printf("admin-portal: render failed kind=%s: %v", d.Kind, err)
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = io.WriteString(w, "internal error")
		return
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	if status == http.StatusServiceUnavailable {
		h.Set("Retry-After", "60")
	}
	w.WriteHeader(status)
	_, _ = w.Write(buf.Bytes())
}

func (s *Server) statusURL() string { return "https://status." + s.domain + "/" }

// pages is the set of denial pages RequireAdmin needs. post marks pages reached from a POST (they add "Nothing was
// changed."); confirm adds the review sentence for the confirm routes. DenyPages receive no request, so the caller
// that builds each RequireAdmin wrapper picks the flags.
func (s *Server) pages(post, confirm bool) platform.DenyPages {
	return platform.DenyPages{
		Forbidden: func(w http.ResponseWriter, email string) {
			renderPage(w, http.StatusForbidden, pageData{Kind: kindForbidden, Heading: "Not an admin", Email: email, StatusURL: s.statusURL(), Post: post, Confirm: confirm})
		},
		Unavailable: func(w http.ResponseWriter, email string) {
			renderPage(w, http.StatusServiceUnavailable, pageData{Kind: kindUnavailable, Heading: "Admin check unavailable", Email: email, StatusURL: s.statusURL(), Post: post, Confirm: confirm})
		},
	}
}

// readFailure maps a failed member-group read to the alert title and the HTTP-status class for the log. A Cloudflare
// 401 or 403 means the token is refused, 404 a missing group, anything else (other statuses, transport, timeout,
// unparseable) an unreachable Cloudflare.
func readFailure(err error) (title, class string) {
	var api *cfgroup.APIError
	if errors.As(err, &api) {
		switch api.Status {
		case http.StatusUnauthorized, http.StatusForbidden:
			return "Cloudflare refused the portal's token.", "refused"
		case http.StatusNotFound:
			return "The member group was not found.", "not-found"
		}
	}
	return "Couldn't reach Cloudflare.", "unreachable"
}

const readFailureBody = "The member list was left unchanged. Try again in a minute; if it keeps failing, use the CLI."

// list serves the member list. It is reached only after RequireAccess and RequireAdmin.
func (s *Server) list(w http.ResponseWriter, r *http.Request) {
	id, ok := platform.IdentityFrom(r.Context())
	if !ok {
		platform.WriteSignInRequired(w)
		return
	}
	d, status, err := s.listPage(r, id, "")
	if err != nil {
		// Same as RequireAdmin: an admin list that cannot be read denies.
		log.Printf("admin-portal: admin list for the member page failed: %v", err)
		s.pages(false, false).Unavailable(w, id.Email)
		return
	}
	if status == http.StatusOK {
		s.applyResult(r, &d)
	}
	renderPage(w, status, d)
}

// listPage reads the member group (lock-free) and builds the list page data: status 200, or 502 with the read-failure
// page when the member read fails. A non-nil error means the admins group could not be read and the caller must render
// the 503 admin-check page. addEmail re-fills the Add input.
func (s *Server) listPage(r *http.Request, id platform.Identity, addEmail string) (pageData, int, error) {
	base := pageData{Kind: kindList, Heading: "Access members", Email: id.Email, StatusURL: s.statusURL(), ShowStatusLink: true, AddEmail: addEmail}
	g, err := s.client.Get(r.Context(), s.cfg.AccountID, s.cfg.GroupID)
	if err != nil {
		return s.readFailurePage(base, err), http.StatusBadGateway, nil
	}
	admins, err := s.adminset.Admins(r.Context())
	if err != nil {
		return pageData{}, 0, err
	}
	isAdmin := make(map[string]bool, len(admins))
	for _, a := range admins {
		isAdmin[a] = true
	}
	self, _ := cfgroup.NormalizeEmail(id.Email)

	emails := cfgroup.Emails(g)
	base.Rows = make([]memberRow, 0, len(emails))
	for _, e := range emails {
		base.Rows = append(base.Rows, memberRow{Email: e, Admin: isAdmin[e], Self: self != "" && e == self})
	}
	base.Count = len(emails)
	base.Warnings = cfgroup.Warnings(g)
	return base, http.StatusOK, nil
}

// readFailurePage turns a failed member-group read into the read-failure list data (the caller sends 502) and logs the
// class, status and codes only.
func (s *Server) readFailurePage(base pageData, err error) pageData {
	title, class := readFailure(err)
	var api *cfgroup.APIError
	status, codes := 0, []int(nil)
	if errors.As(err, &api) {
		status, codes = api.Status, api.Codes
	}
	log.Printf("admin-portal: member list read failed class=%s status=%d codes=%v", class, status, codes)
	base.ReadFailed, base.AlertTitle, base.AlertBody = true, title, readFailureBody
	return base
}

// applyResult adds the banner or alert for a valid r token to the list page. A missing token adds nothing; a bad,
// expired or unknown one adds nothing and logs the class only. At most one banner per response.
func (s *Server) applyResult(r *http.Request, d *pageData) {
	token := r.URL.Query().Get("r")
	if token == "" {
		return
	}
	res, ok := readResult(s.key, token, time.Now())
	if !ok {
		log.Printf("admin-portal: result token rejected class=invalid")
		return
	}
	v := viewOf(res)
	d.Banner, d.ClearR, d.AddEmail = v.Banner, v.ClearR, v.AddEmail
	d.AlertTitle, d.AlertBody = v.AlertTitle, v.AlertBody
}

func serveCSS(w http.ResponseWriter, _ *http.Request) {
	h := w.Header()
	h.Set("Content-Type", "text/css; charset=utf-8")
	h.Set("Cache-Control", "no-cache")
	_, _ = io.WriteString(w, portalCSS)
}

func serveJS(w http.ResponseWriter, _ *http.Request) {
	h := w.Header()
	h.Set("Content-Type", "text/javascript; charset=utf-8")
	h.Set("Cache-Control", "no-cache")
	_, _ = io.WriteString(w, portalJS)
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/cmd/admin-portal/pages.go

# BEGIN-PAYLOAD platform/access/cmd/admin-portal/result.go
payload_result_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
)

// The result carrier: a mutation answers with a 303 to /?r=<token>, where the token is a signed, short-lived record of
// what happened. There are no cookies. A forged, tampered, expired or unknown token shows no banner.

const (
	// resultTTL is how long a token is accepted after it was signed.
	resultTTL = 10 * time.Minute
	// resultSkew is how far in the future a token's timestamp may be (clock drift inside one process is nil; this is slack).
	resultSkew = time.Minute
	// resultKeyLen is the HMAC key size.
	resultKeyLen = 32
)

// Result codes. The set is closed: readResult rejects anything else.
const (
	codeAdded          = "added"
	codeRemoved        = "removed"
	codeNoopAdd        = "noop-add"
	codeNoopRm         = "noop-rm"
	codeRefusedSelf    = "refused-self"
	codeRefusedAdmin   = "refused-admin"
	codeRefusedLast    = "refused-last"
	codeTooBig         = "too-big"
	codeStale          = "stale"
	codeExpired        = "expired"
	codeRejected       = "rejected"
	codeBusyAdd        = "busy-add"
	codeBusyRm         = "busy-rm"
	codeErrorAdd       = "error-add"
	codeErrorRm        = "error-rm"
	codeErrorLockAdd   = "error-lock-add"
	codeErrorLockRm    = "error-lock-rm"
	codeUnknown        = "unknown"
	codeAuditFailedAdd = "audit-failed-add"
	codeAuditFailedRm  = "audit-failed-rm"
)

// clearCodes are the codes whose banner is spent once announced: portal.js removes r from the URL for them.
var clearCodes = []string{
	codeAdded, codeRemoved, codeNoopAdd, codeNoopRm, codeRefusedSelf, codeRefusedAdmin, codeRefusedLast, codeTooBig,
	codeStale, codeExpired, codeRejected, codeBusyAdd, codeBusyRm, codeErrorAdd, codeErrorRm, codeErrorLockAdd,
	codeErrorLockRm,
}

// keepCodes are the alerts the user must act on: r stays in the URL so a reload still shows them until the TTL.
var keepCodes = []string{codeUnknown, codeAuditFailedAdd, codeAuditFailedRm}

// resultCodes is the allowlist, built from the two lists so a code cannot exist without choosing a side.
var resultCodes = func() map[string]bool {
	m := make(map[string]bool, len(clearCodes)+len(keepCodes))
	for _, c := range clearCodes {
		m[c] = true
	}
	for _, c := range keepCodes {
		m[c] = true
	}
	return m
}()

// clearsR reports whether r is removed from the URL after the banner is announced. Only an explicit clear-list entry
// is true; everything else (a code added later, a bogus code, the empty string) keeps r.
func clearsR(code string) bool {
	for _, c := range clearCodes {
		if c == code {
			return true
		}
	}
	return false
}

// result is what a mutation reports to the next GET /.
type result struct {
	Code  string
	Email string
	Count int
}

// newResultKey returns 32 random bytes for one process. An error means the portal must not listen.
func newResultKey() ([]byte, error) {
	k := make([]byte, resultKeyLen)
	if _, err := rand.Read(k); err != nil {
		return nil, fmt.Errorf("result key: %w", err)
	}
	return k, nil
}

var tokenEnc = base64.RawURLEncoding

func macOf(key, payload []byte) []byte {
	m := hmac.New(sha256.New, key)
	m.Write(payload)
	return m.Sum(nil)
}

// signResult encodes r as base64url(payload) + "." + base64url(HMAC-SHA256(key, payload)).
func signResult(key []byte, r result, now time.Time) string {
	payload := []byte(r.Code + "\n" + r.Email + "\n" + strconv.Itoa(r.Count) + "\n" + strconv.FormatInt(now.Unix(), 10))
	return tokenEnc.EncodeToString(payload) + "." + tokenEnc.EncodeToString(macOf(key, payload))
}

// readResult verifies token and returns the result it carries. Any defect (malformed, bad MAC, unknown code, bad
// email, expired, from the future) is ok == false. The email is returned normalized.
func readResult(key []byte, token string, now time.Time) (result, bool) {
	if len(key) == 0 {
		return result{}, false
	}
	p, m, found := strings.Cut(token, ".")
	if !found || p == "" || m == "" {
		return result{}, false
	}
	payload, err := tokenEnc.DecodeString(p)
	if err != nil {
		return result{}, false
	}
	mac, err := tokenEnc.DecodeString(m)
	if err != nil || !hmac.Equal(mac, macOf(key, payload)) {
		return result{}, false
	}
	parts := strings.Split(string(payload), "\n")
	if len(parts) != 4 || !resultCodes[parts[0]] {
		return result{}, false
	}
	email := parts[1]
	if email != "" {
		n, err := cfgroup.NormalizeEmail(email)
		if err != nil {
			return result{}, false
		}
		email = n
	}
	count, err := strconv.Atoi(parts[2])
	if err != nil || count < 0 {
		return result{}, false
	}
	secs, err := strconv.ParseInt(parts[3], 10, 64)
	if err != nil {
		return result{}, false
	}
	at := time.Unix(secs, 0)
	if now.Sub(at) > resultTTL || at.Sub(now) > resultSkew {
		return result{}, false
	}
	return result{Code: parts[0], Email: email, Count: count}, true
}

// banner is a status-region message; Class is "", "ok" or "warn".
type banner struct {
	Class string
	Title string
	Body  string
}

// resultView is the page content for one valid result.
type resultView struct {
	Banner *banner
	// AlertTitle and AlertBody are set instead of Banner for the role=alert codes.
	AlertTitle, AlertBody string
	// AddEmail re-fills the Add input (busy-add, error-add, error-lock-add only).
	AddEmail string
	ClearR   bool
}

func members(n int) string {
	if n == 1 {
		return "1 member."
	}
	return strconv.Itoa(n) + " members."
}

const (
	cliHint       = "Use the CLI (make host-access-user)"
	lockTitle     = "The portal could not take the change lock."
	lockBody      = `Nothing was changed. Tell the platform operator, who can check the host with make host-access-user ARGS="--check".`
	unchangedBody = "The member list was left unchanged. "
)

// viewOf maps a valid result to its copy. The copy comes only from this table, never from the token's text beyond
// the validated email and count. An unrecognised code (unreachable past readResult) renders as unknown.
func viewOf(r result) resultView {
	e := r.Email
	v := resultView{ClearR: clearsR(r.Code)}
	warn := func(title, body string) { v.Banner = &banner{Class: "warn", Title: title, Body: body} }
	alert := func(title, body string) { v.AlertTitle, v.AlertBody = title, body }
	switch r.Code {
	case codeAdded:
		v.Banner = &banner{Class: "ok", Title: "Added " + e + ".", Body: "They can sign in now. " + members(r.Count)}
	case codeRemoved:
		v.Banner = &banner{Class: "ok", Title: "Removed " + e + ".", Body: members(r.Count) + ` Their access ends when their current sign-in expires; to cut it off now, use "Revoke user session" in the Cloudflare dashboard.`}
	case codeNoopAdd:
		v.Banner = &banner{Title: e + " is already a member.", Body: "Nothing was changed."}
	case codeNoopRm:
		v.Banner = &banner{Title: e + " is not a member.", Body: "Nothing was changed."}
	case codeRefusedSelf:
		warn("You can't remove yourself here.", "Nothing was changed. Use the CLI (make host-access-user) to change your own access.")
	case codeRefusedAdmin:
		warn(e+" is a platform admin and can't be removed here.", "Nothing was changed. Use the CLI (make host-access-user) to remove an admin's member access.")
	case codeRefusedLast:
		warn(e+" is the last member.", "The portal never empties the group, so nothing was changed. Use the CLI (make host-access-user) if the group really must be emptied.")
	case codeTooBig:
		warn("The member list is too long to change here.", "Nothing was changed. "+cliHint+".")
	case codeStale:
		warn("The member list changed since you reviewed it.", "Nothing was changed. Review the list and try again.")
	case codeExpired:
		warn("Your sign-in expired before the change was made.", "Nothing was changed. Review it again.")
	case codeRejected:
		warn("That request could not be processed.", "Nothing was changed. Review it again from the list.")
	case codeBusyAdd:
		alert("Another change is in progress.", unchangedBody+"Wait a few seconds, then press Review add again.")
		v.AddEmail = e
	case codeBusyRm:
		alert("Another change is in progress.", unchangedBody+"Wait a few seconds, then press Remove again.")
	case codeErrorAdd:
		alert("Couldn't reach Cloudflare.", readFailureBody)
		v.AddEmail = e
	case codeErrorRm:
		alert("Couldn't reach Cloudflare.", readFailureBody)
	case codeErrorLockAdd:
		alert(lockTitle, lockBody)
		v.AddEmail = e
	case codeErrorLockRm:
		alert(lockTitle, lockBody)
	case codeAuditFailedAdd:
		alert("Added "+e+", but the audit log could not be written.", "The change was made. Tell the platform operator so the record can be fixed.")
	case codeAuditFailedRm:
		alert("Removed "+e+", but the audit log could not be written.", "The change was made. Tell the platform operator so the record can be fixed.")
	default:
		v.ClearR = false
		alert("The change may or may not have been made.", "Cloudflare did not confirm it. Check the list below before trying again.")
	}
	return v
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/cmd/admin-portal/result.go

# BEGIN-PAYLOAD platform/access/cmd/admin-portal/server.go
payload_server_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/adminset"
	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
	"github.com/gpropersi/apps/platform/access/internal/hostfs"
	"github.com/gpropersi/apps/platform/access/internal/platform"
)

// contentSecurityPolicy is sent on every response.
const contentSecurityPolicy = "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'"

// referrerPolicy is sent on every response. It must not be no-referrer: under that policy a browser serializes the Origin
// of a same-origin form POST as "null" (Fetch spec; seen on iOS Safari), which the form guard refuses as cross-site.
// same-origin keeps the real Origin on our own POSTs and sends no referrer to any other site.
const referrerPolicy = "same-origin"

// writeTimeout is the http.Server WriteTimeout. The admin-group fetch deadline stays below it so the 503 page is delivered.
const writeTimeout = 15 * time.Second

// deps carries what tests replace. In production only FS is set (to hostfs.OSFS{}); every other field is nil.
type deps struct {
	// FS is the host file system the token and group.env are read from.
	FS hostfs.FS
	// CFOptions configure the Cloudflare client (e.g. cfgroup.WithBaseURL).
	CFOptions []cfgroup.Option
	// AccessOptions configure the JWT verifier (e.g. platform.WithJWKSURL).
	AccessOptions []platform.AccessOption
	// Listener, when set, is served instead of listening on ServeConfig.Addr.
	Listener net.Listener
	// WrapHandler, when set, wraps the finished handler (tests add a blocked route).
	WrapHandler func(http.Handler) http.Handler
	// LockPath and AuditPath, when set, replace the state-dir lock and audit files (tests only).
	LockPath  string
	AuditPath string
	// BeforeCancelSrv, when set, runs after the stop signal and before the server-lifetime context is cancelled.
	BeforeCancelSrv func()
}

// shutdownDrain is how long shutdown waits for in-flight requests, so a change under way finishes. It is above
// requestBudget, so the request budget (not the drain) ends a slow change.
const shutdownDrain = 13 * time.Second

// requestBudget bounds the whole authenticated request (JWKS fetch plus admin fetch); it sits below writeTimeout so
// the page is still delivered.
const requestBudget = 12 * time.Second

// Server is the portal's request handling state.
type Server struct {
	verifier *platform.AccessVerifier
	adminset *adminset.Set
	// client reads the member group (lock-free); cfg names it. fs is the host file system the review and confirm handlers
	// re-check the token against.
	client *cfgroup.Client
	cfg    hostfs.Config
	fs     hostfs.FS
	domain string
	// origin is the configured "https://admin." + domain the form guard compares Origin to.
	origin string
	// mut applies member changes (mutate.go).
	mut *mutator
	// logf receives the form guard's refusal lines; nil logs nothing (tests).
	logf func(string)
	// key signs the result tokens (32 random bytes per process).
	key []byte
	// budget overrides requestBudget when non-zero (tests only).
	budget time.Duration
	// life is the server-lifetime context; cancelling it ends every in-flight request's context. go-oidc detaches its
	// key fetch from the verifier's context (context.WithoutCancel), so this is what ends a stuck sign-in at shutdown.
	life context.Context
}

// Handler serves /healthz openly, /assets/portal.css behind RequireAccess, and everything else behind RequireAccess
// then RequireAdmin. All of it except /healthz runs under the request budget.
func (s *Server) Handler() http.Handler {
	inner := http.NewServeMux()
	inner.HandleFunc("GET /{$}", s.list)
	inner.HandleFunc("GET /add", s.expired)
	inner.HandleFunc("GET /rm", s.expired)
	inner.Handle("POST /add", formGuard(s.origin, s.logf, http.HandlerFunc(s.reviewAdd)))
	inner.Handle("POST /rm", formGuard(s.origin, s.logf, http.HandlerFunc(s.reviewRm)))
	inner.HandleFunc("GET /add/confirm", s.expired)
	inner.HandleFunc("GET /rm/confirm", s.expired)
	inner.Handle("POST /add/confirm", formGuard(s.origin, s.logf, http.HandlerFunc(s.confirmAdd)))
	inner.Handle("POST /rm/confirm", formGuard(s.origin, s.logf, http.HandlerFunc(s.confirmRm)))
	// DenyPages receive no request, so each admin-check wrapper is built with its own flags: GET and every other
	// method use the cached check; every POST re-reads the admins group (IsAdminFresh) and its denial pages say
	// nothing was changed (the confirm routes also point back to the list).
	cached := platform.RequireAdmin(s.adminset.IsAdmin, s.pages(false, false), inner)
	freshReview := platform.RequireAdmin(s.adminset.IsAdminFresh, s.pages(true, false), inner)
	freshConfirm := platform.RequireAdmin(s.adminset.IsAdminFresh, s.pages(true, true), inner)
	routed := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/assets/portal.css":
			serveCSS(w, r)
		case r.Method == http.MethodGet && r.URL.Path == "/assets/portal.js":
			serveJS(w, r)
		case r.Method != http.MethodPost:
			cached.ServeHTTP(w, r)
		case strings.HasSuffix(r.URL.Path, "/confirm"):
			freshConfirm.ServeHTTP(w, r)
		default:
			freshReview.ServeHTTP(w, r)
		}
	})
	budget := s.budget
	if budget <= 0 {
		budget = requestBudget
	}
	access := platform.RequireAccess(s.verifier, routed, platform.WithDenied(denyUnauthenticated))
	protected := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), budget)
		defer cancel()
		if s.life != nil {
			defer context.AfterFunc(s.life, cancel)()
		}
		access.ServeHTTP(w, r.WithContext(ctx))
	})

	// No ServeMux at the top: it answers an unclean path (//x, /a/../b) with an unauthenticated 301 before any auth runs.
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", contentSecurityPolicy)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", referrerPolicy)
		if r.Method == http.MethodGet && r.URL.Path == "/healthz" {
			h.Set("Content-Type", "text/plain; charset=utf-8")
			h.Set("Cache-Control", "no-store")
			_, _ = io.WriteString(w, "ok")
			return
		}
		protected.ServeHTTP(w, r)
	})
}

// RunServe loads every config source and returns the first error before it listens. On cancel of ctx it drains
// in-flight requests for up to shutdownDrain.
func RunServe(ctx context.Context, getenv func(string) string, version string, d deps) error {
	// The server-lifetime context is not derived from ctx: ctx is cancelled first and must not abort fetches before the drain.
	srvCtx, cancelSrv := context.WithCancel(context.Background())
	defer cancelSrv()

	cfg, err := LoadServeConfig(getenv)
	if err != nil {
		return err
	}
	team, aud, err := LoadAccessEnv(cfg.AccessDir)
	if err != nil {
		return err
	}
	v, err := platform.NewAccessVerifier(srvCtx, team, aud, d.AccessOptions...)
	if err != nil {
		return err
	}
	if d.FS == nil {
		return errors.New("config: no host file system")
	}
	hc, err := hostfs.LoadPortalConfig(d.FS)
	if err != nil {
		return err
	}
	logf := func(s string) { log.Printf("admin-portal: %s", s) }
	copts := append([]cfgroup.Option{cfgroup.WithLog(logf)}, d.CFOptions...)
	client := cfgroup.NewClient(hc.Token, copts...)
	set := adminset.New(client, hc.AccountID, hc.AdminGroupID,
		adminset.WithBaseContext(srvCtx), adminset.WithLog(logf))

	key, err := newResultKey()
	if err != nil {
		return err
	}
	s := &Server{verifier: v, adminset: set, client: client, cfg: hc, fs: d.FS, mut: newMutator(client, hc, d.LockPath, d.AuditPath, logf), domain: cfg.Domain, origin: "https://admin." + cfg.Domain, key: key, life: srvCtx, logf: logf}
	handler := s.Handler()
	if d.WrapHandler != nil {
		handler = d.WrapHandler(handler)
	}
	srv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      writeTimeout,
		IdleTimeout:       60 * time.Second,
	}
	ln := d.Listener
	if ln == nil {
		ln, err = net.Listen("tcp", cfg.Addr)
		if err != nil {
			return err
		}
	}
	errc := make(chan error, 1)
	go func() { errc <- srv.Serve(ln) }()
	log.Printf("admin-portal: serve start version=%s addr=%s", version, ln.Addr())
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
		log.Printf("admin-portal: serve stopping")
		if d.BeforeCancelSrv != nil {
			d.BeforeCancelSrv()
		}
		cancelSrv()
		shutdown, cancel := context.WithTimeout(context.Background(), shutdownDrain)
		defer cancel()
		if err := srv.Shutdown(shutdown); err != nil {
			_ = srv.Close()
			return fmt.Errorf("shutdown: %w", err)
		}
		return nil
	}
}

// RunHealthcheck succeeds when PORTAL_HEALTHZ_URL answers 200. When unset, the
// URL is http://127.0.0.1:<port>/healthz with the port taken from PORTAL_ADDR (default :8080).
func RunHealthcheck(ctx context.Context, getenv func(string) string) error {
	port := "8080"
	if _, p, err := net.SplitHostPort(def(getenv, "PORTAL_ADDR", ":8080")); err == nil && p != "" {
		port = p
	}
	url := def(getenv, "PORTAL_HEALTHZ_URL", "http://127.0.0.1:"+port+"/healthz")
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("GET /healthz: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("/healthz answered %d", resp.StatusCode)
	}
	return nil
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/cmd/admin-portal/server.go

# BEGIN-PAYLOAD platform/access/cmd/admin-portal/templates/page.html
payload_page_html() {
  cat <<'PLATFORM_PAYLOAD_EOF'
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{{.Heading}} - Admin portal</title>
<link rel="stylesheet" href="/assets/portal.css">
<script src="/assets/portal.js" defer></script>
</head>
<body>
<header><div class="bar"><h1 tabindex="-1"{{if or (eq .Kind "confirm-add") (eq .Kind "confirm-rm")}} data-focus{{end}}>{{.Heading}}</h1>{{if .Email}}<span class="who">{{.Email}}{{if .ShowStatusLink}} · <a href="{{.StatusURL}}">Status page</a>{{end}} · <a href="/cdn-cgi/access/logout">Sign out</a></span>{{end}}</div></header>
<main>
<div role="status" id="result"{{if .ClearR}} data-clear-r="true"{{end}}>{{with .Banner}}<div class="banner{{if .Class}} {{.Class}}{{end}}"><strong>{{.Title}}</strong> {{.Body}}</div>{{end}}</div>
{{- if eq .Kind "list"}}
{{- if .AlertTitle}}
  <div class="alert" role="alert"><strong>{{.AlertTitle}}</strong> {{.AlertBody}}</div>
{{- end}}
  <section aria-labelledby="h-add"><h2 id="h-add">Add a person</h2>
    <form class="add" method="post" action="/add" novalidate><label for="email">Email address</label>
      <input type="email" id="email" name="email" autocomplete="off"{{if .FieldErr}} aria-invalid="true" aria-describedby="email-err email-hint" autofocus data-focus{{else}} aria-describedby="email-hint"{{end}}{{if .AddEmail}} value="{{.AddEmail}}"{{end}}>
      <button class="primary">Review add</button>
{{- if .FieldErr}}
      <p class="fielderr" id="email-err">Enter one full email address, like name@example.com.</p>
{{- end}}
      <p class="hint" id="email-hint">They can sign in to every family app once added. You confirm on the next page.</p></form></section>
{{- if .ReadFailed}}
  <section aria-labelledby="h-mem"><h2 id="h-mem">Members</h2>
    <p class="empty">The member list could not be loaded.</p></section>
{{- else}}
  <section aria-labelledby="h-mem"><h2 id="h-mem">Members ({{.Count}})</h2>
{{- range .Warnings}}
    <p class="meta">{{.}}</p>
{{- end}}
{{- if .Rows}}
    <ul class="items">
{{- range .Rows}}
      <li><div class="row"><span>{{.Email}}{{if .Self}} <span class="tag">· you · admin</span>{{else if .Admin}} <span class="tag">· admin</span>{{end}}</span>
{{- if or .Self .Admin}}<span class="tag">Remove with the CLI</span>
{{- else}}<form method="post" action="/rm"><input type="hidden" name="email" value="{{.Email}}"><button class="danger" aria-label="Remove {{.Email}}">Remove</button></form>
{{- end}}</div></li>
{{- end}}
    </ul>
    <p class="meta">Removing someone ends their access when their current sign-in expires. For an urgent removal also use "Revoke user session" in the Cloudflare dashboard.</p>
{{- else}}
    <p class="empty">No one has been added yet. Add the first person above.</p>
{{- end}}</section>
{{- end}}
{{- else if eq .Kind "signin"}}
  <section aria-labelledby="h-e"><h2 id="h-e">Your sign-in expired</h2>
    <p>Nothing was changed. Sign in again, then review the change once more.</p>
    <p><a class="button" href="/">Back to the member list</a></p></section>
{{- else if eq .Kind "confirm-add"}}
  <section aria-labelledby="h-c"><h2 id="h-c">This change</h2>
    <p class="diff"><span class="plus"><span aria-hidden="true">+</span> <span class="sr-only">Add: </span>{{.Target}}</span></p>
    <p>Members go from {{.BeforeN}} to {{.AfterN}}.</p>
    <form class="actions" method="post" action="/add/confirm"><input type="hidden" name="email" value="{{.Target}}"><input type="hidden" name="n" value="{{.BeforeN}}">
{{- range .Before}}<input type="hidden" name="before" value="{{.}}">{{end}}
      <button class="primary">Add {{.Target}}</button><a class="button" href="/">Cancel</a></form></section>
{{- else if eq .Kind "confirm-rm"}}
  <section aria-labelledby="h-c"><h2 id="h-c">This change</h2>
    <p class="diff"><span class="minus"><span aria-hidden="true">&minus;</span> <span class="sr-only">Remove: </span>{{.Target}}</span></p>
    <p>Members go from {{.BeforeN}} to {{.AfterN}}.</p>
    <div class="banner warn"><strong>Access does not end immediately.</strong> {{.Target}} keeps access until their current sign-in expires. To cut it off now, also use "Revoke user session" in the Cloudflare dashboard.</div>
    <form class="actions" method="post" action="/rm/confirm"><input type="hidden" name="email" value="{{.Target}}"><input type="hidden" name="n" value="{{.BeforeN}}">
{{- range .Before}}<input type="hidden" name="before" value="{{.}}">{{end}}
      <button class="danger">Remove {{.Target}}</button><a class="button" href="/">Cancel</a></form></section>
{{- else if eq .Kind "forbidden"}}
  <section aria-labelledby="h-f"><h2 id="h-f">This page is for platform admins</h2>
{{- if .Post}}
    <p>Nothing was changed.{{if .Confirm}} Review the change again from the list.{{end}}</p>
{{- end}}
    <p>You are signed in as {{.Email}}, which is not on the admin list. Nothing here is available to you.</p>
    <p class="meta">If you were just added, wait a minute and reload.</p>
    <p><a class="button" href="{{.StatusURL}}">Go to the status page</a></p></section>
{{- else}}
  <div class="alert" role="alert"><strong>Your admin access could not be confirmed.</strong> The admin list could not be read, so nothing here is available right now.{{if .Post}} Nothing was changed.{{if .Confirm}} Review the change again from the list.{{end}}{{end}}</div>
  <section aria-labelledby="h-u"><h2 id="h-u">What to do</h2>
    <p>Try again in a minute. If it keeps failing, the admins group may need fixing by the platform operator; check the portal logs. The CLI still works for member changes.</p>
    <p class="actions"><a class="button" href="/">Try again</a><a class="button" href="{{.StatusURL}}">Go to the status page</a></p></section>
{{- end}}
</main>
</body>
</html>
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/cmd/admin-portal/templates/page.html

# BEGIN-PAYLOAD platform/access/cmd/admin-portal/static/portal.css
payload_portal_css() {
  cat <<'PLATFORM_PAYLOAD_EOF'
/* Admin portal styles: tokens and base rules from platform/status/static/status.css plus the portal's .who a and a.button rules. */
:root {
  color-scheme: light dark;
  --bg: #f4f4f5; --text: #18181b; --surface: #ffffff; --border: #d4d4d8; --muted: #52525b;
  --btn-bg: #18181b; --btn-text: #f4f4f5; --btn2-bg: #e4e4e7; --error: #b91c1c; --ok: #15803d; --warn: #a16207; --focus: #18181b;
}
@media (prefers-color-scheme: dark) {
  :root { --bg: #18181b; --text: #f4f4f5; --surface: #27272a; --border: #3f3f46; --muted: #a1a1aa;
    --btn-bg: #f4f4f5; --btn-text: #18181b; --btn2-bg: #3f3f46; --error: #fca5a5; --ok: #86efac; --warn: #fcd34d; --focus: #f4f4f5; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font-family: system-ui, sans-serif; line-height: 1.5; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
.bar { max-width: 44rem; margin: 0 auto; padding: 0.75rem 1rem; display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; align-items: center; justify-content: space-between; }
h1 { font-size: 1.25rem; margin: 0; }
.who { color: var(--muted); font-size: 0.875rem; overflow-wrap: anywhere; min-width: 0; }
.who a { display: inline-flex; align-items: center; min-height: 2.75rem; color: var(--text); }
main { max-width: 44rem; margin: 0 auto; padding: 1.5rem 1rem; display: grid; gap: 1.5rem; }
section { background: var(--surface); border: 1px solid var(--border); border-radius: 0.5rem; padding: 1rem; min-width: 0; }
h2 { font-size: 1.0625rem; margin: 0 0 0.5rem; }
p { margin: 0.25rem 0; overflow-wrap: anywhere; }
.meta { font-size: 0.8125rem; color: var(--muted); }
.empty { color: var(--muted); }
.alert { border: 1px solid var(--error); border-radius: 0.5rem; padding: 0.75rem 1rem; background: var(--surface); overflow-wrap: anywhere; }
a.button { display: inline-flex; align-items: center; min-height: 2.75rem; padding: 0 1rem; border-radius: 0.375rem; background: var(--btn2-bg); color: var(--text); text-decoration: none; }
.banner { border: 1px solid var(--border); border-radius: 0.5rem; padding: 0.75rem 1rem; background: var(--surface); overflow-wrap: anywhere; }
.banner.ok { border-color: var(--ok); }
.banner.warn { border-color: var(--warn); }
ul.items { list-style: none; margin: 0; padding: 0; }
ul.items > li { padding: 0.5rem 0; border-bottom: 1px solid var(--border); }
ul.items > li:last-child { border-bottom: 0; }
.row { display: flex; flex-wrap: wrap; gap: 0.25rem 0.75rem; align-items: center; justify-content: space-between; overflow-wrap: anywhere; }
button { min-height: 2.75rem; min-width: 2.75rem; max-width: 100%; border: 0; border-radius: 0.375rem; padding: 0.5rem 1rem; overflow-wrap: anywhere; font: inherit; background: var(--btn2-bg); color: var(--text); cursor: pointer; }
button.primary { background: var(--btn-bg); color: var(--btn-text); }
button.danger { font-weight: 600; border: 1px solid var(--error); background: var(--surface); color: var(--error); }
form.add { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
label { flex-basis: 100%; font-weight: 600; }
input[type=email] { flex: 1 1 12rem; min-width: 0; min-height: 2.75rem; font-size: 1rem; padding: 0.5rem 0.75rem; border: 1px solid var(--border); border-radius: 0.375rem; background: var(--bg); color: var(--text); }
input[aria-invalid=true] { border-color: var(--error); }
.hint { flex-basis: 100%; margin: 0; font-size: 0.875rem; color: var(--muted); }
.fielderr { flex-basis: 100%; margin: 0; font-size: 0.875rem; color: var(--error); }
.tag { font-size: 0.8125rem; color: var(--muted); }
.diff { font-family: ui-monospace, monospace; font-size: 0.9375rem; overflow-wrap: anywhere; }
.diff .plus { color: var(--ok); }
.diff .minus { color: var(--error); }
.actions { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.75rem; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
div[role=status]:empty { display: none; }
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/cmd/admin-portal/static/portal.css

# BEGIN-PAYLOAD platform/access/cmd/admin-portal/static/portal.js
payload_portal_js() {
  cat <<'PLATFORM_PAYLOAD_EOF'
// portal.js: moves focus and re-announces results on the admin portal. Every page works without it: it only adds
// focus placement, a live-region re-announcement, a double-submit lock and the removal of the signed `r` result
// parameter from the URL. It never uses innerHTML; it only moves existing nodes.
(function (root) {
  'use strict';

  function create(env) {
    var doc = env.document;

    // focusTarget: [data-focus] wins, else the page heading.
    function focusTarget() {
      var el = doc.querySelector('[data-focus]') || doc.querySelector('h1[tabindex="-1"]');
      if (el && typeof el.focus === 'function') { el.focus(); }
    }

    // reinsert empties each live region now and puts its children back on the next tick, so assistive tech announces
    // the content as new.
    function reinsert(el) {
      if (!el || !el.childNodes || !el.childNodes.length) { return function () {}; }
      var kids = Array.prototype.slice.call(el.childNodes);
      el.replaceChildren();
      return function () { el.replaceChildren.apply(el, kids); };
    }

    // splitR returns the query string without the `r` parameter (every other parameter kept byte for byte) and
    // whether `r` was present.
    function splitR(search) {
      var had = false;
      var kept = String(search || '').replace(/^\?/, '').split('&').filter(function (kv) {
        if (kv === '') { return false; }
        var name = kv.split('=')[0];
        try { name = decodeURIComponent(name.replace(/\+/g, ' ')); } catch (e) { /* keep the raw name */ }
        if (name === 'r') { had = true; return false; }
        return true;
      });
      return { had: had, query: kept.length ? '?' + kept.join('&') : '' };
    }

    // clearR strips `r` only when the server marked the result as clearable with exactly data-clear-r="true".
    function clearR(result) {
      var loc = env.location;
      var hist = env.history;
      if (!result || !loc || !hist || typeof hist.replaceState !== 'function') { return; }
      if (result.getAttribute('data-clear-r') !== 'true') { return; }
      var sp = splitR(loc.search);
      if (!sp.had) { return; }
      hist.replaceState(null, '', loc.pathname + sp.query + String(loc.hash || ''));
    }

    function announce() {
      var result = doc.getElementById('result');
      var restores = [reinsert(result)];
      Array.prototype.slice.call(doc.querySelectorAll('[role=alert]')).forEach(function (a) { restores.push(reinsert(a)); });
      env.setTimeout(function () {
        restores.forEach(function (f) { f(); });
        clearR(result);
      }, 0);
    }

    function lockForms() {
      Array.prototype.slice.call(doc.querySelectorAll('form')).forEach(function (form) {
        form.addEventListener('submit', function (ev) {
          var btn = form.querySelector('button');
          if (!btn) { return; }
          if (btn.getAttribute('aria-disabled') === 'true') {
            ev.preventDefault();
            return;
          }
          btn.setAttribute('aria-disabled', 'true');
        });
      });
    }

    function unlock() {
      Array.prototype.slice.call(doc.querySelectorAll('button[aria-disabled]')).forEach(function (b) {
        b.removeAttribute('aria-disabled');
      });
    }

    function init() {
      focusTarget();
      announce();
      lockForms();
      if (env.window && typeof env.window.addEventListener === 'function') {
        env.window.addEventListener('pageshow', function (ev) {
          if (ev && ev.persisted) {
            unlock();
            focusTarget();
          }
        });
        // A submit that never leaves the page (network failure, aborted navigation) must not leave the button locked:
        // clear on pagehide, and when the tab becomes visible again without a navigation.
        env.window.addEventListener('pagehide', unlock);
      }
      if (typeof doc.addEventListener === 'function') {
        doc.addEventListener('visibilitychange', function () {
          if (doc.visibilityState === 'visible') { unlock(); }
        });
      }
    }

    function start() {
      if (doc.readyState === 'loading') {
        doc.addEventListener('DOMContentLoaded', init);
      } else {
        init();
      }
    }

    return { start: start, init: init, focusTarget: focusTarget, announce: announce, unlock: unlock };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { create: create };
  } else {
    create({
      document: root.document, window: root, history: root.history, location: root.location,
      setTimeout: root.setTimeout.bind(root)
    }).start();
  }
})(typeof window !== 'undefined' ? window : globalThis);
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/cmd/admin-portal/static/portal.js

# BEGIN-PAYLOAD platform/access/internal/platform/access.go
payload_access_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package platform

import (
	"context"
	"errors"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
)

// Reason classes for a rejected request. They are the only detail logged: never the token or the email.
const (
	ReasonMissing         = "missing"
	ReasonBadSignature    = "bad signature"
	ReasonExpired         = "expired"
	ReasonNotYetValid     = "not yet valid"
	ReasonWrongIssuer     = "wrong iss"
	ReasonWrongAudience   = "wrong aud"
	ReasonNoEmail         = "no email"
	ReasonKeysUnavailable = "keys unavailable"
	ReasonInvalid         = "invalid token"
)

const (
	accessHeader = "Cf-Access-Jwt-Assertion"
	fetchTimeout = 10 * time.Second
	iatLeeway    = time.Minute

	defaultMinRefetch = 30 * time.Second
)

var errRefetchThrottled = errors.New("certs refetch throttled")

// throttledTransport lets at most one certs request through per gap. The first request is always allowed.
type throttledTransport struct {
	base http.RoundTripper
	gap  time.Duration
	now  func() time.Time

	mu   sync.Mutex
	last time.Time
}

func (t *throttledTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if t.gap > 0 {
		t.mu.Lock()
		now := t.now()
		if !t.last.IsZero() && now.Sub(t.last) < t.gap {
			t.mu.Unlock()
			return nil, errRefetchThrottled
		}
		t.last = now
		t.mu.Unlock()
	}
	base := t.base
	if base == nil {
		base = http.DefaultTransport
	}
	return base.RoundTrip(r)
}

// Identity is the signed-in user, as proven by a validated Access JWT.
type Identity struct {
	Email string
}

type identityKey struct{}

// IdentityFrom returns the identity RequireAccess stored in the request context.
func IdentityFrom(ctx context.Context) (Identity, bool) {
	id, ok := ctx.Value(identityKey{}).(Identity)
	return id, ok
}

func withIdentity(ctx context.Context, id Identity) context.Context {
	return context.WithValue(ctx, identityKey{}, id)
}

// AccessError is a rejected token. Reason is one of the Reason* classes.
type AccessError struct {
	Reason string
	Err    error
}

func (e *AccessError) Error() string { return "access: " + e.Reason }
func (e *AccessError) Unwrap() error { return e.Err }

type accessOptions struct {
	jwksURL    string
	client     *http.Client
	now        func() time.Time
	minRefetch time.Duration
}

// AccessOption customises NewAccessVerifier. They exist for tests and are never fed from the environment.
type AccessOption func(*accessOptions)

// WithJWKSURL overrides the certs URL (default https://<team>/cdn-cgi/access/certs).
func WithJWKSURL(u string) AccessOption { return func(o *accessOptions) { o.jwksURL = u } }

// WithHTTPClient overrides the client that fetches the certs. A client without a timeout gets the 10 s default.
func WithHTTPClient(c *http.Client) AccessOption { return func(o *accessOptions) { o.client = c } }

// WithClock overrides the clock used for the exp/nbf/iat checks.
func WithClock(now func() time.Time) AccessOption { return func(o *accessOptions) { o.now = now } }

// WithMinRefetchInterval sets the minimum time between certs requests (default 30 s; 0 disables the throttle).
func WithMinRefetchInterval(d time.Duration) AccessOption {
	return func(o *accessOptions) { o.minRefetch = d }
}

// AccessVerifier validates Cloudflare Access login JWTs.
type AccessVerifier struct {
	verifier *oidc.IDTokenVerifier
	now      func() time.Time
}

// NewAccessVerifier builds a verifier for an Access team domain and application audience tag. It does no network
// I/O: the certs are fetched on the first validation (and again on an unknown kid, at most once per minimum refetch
// interval, so a flood of random kids cannot turn into a flood of requests to Cloudflare). go-oidc keeps ctx and
// uses it (with its HTTP client) for every key fetch, so the startup ctx governs the fetches: cancelling it fails them.
// The client timeout bounds each fetch.
func NewAccessVerifier(ctx context.Context, teamDomain, aud string, opts ...AccessOption) (*AccessVerifier, error) {
	if !teamRE.MatchString(teamDomain) {
		return nil, &ConfigError{Key: "ACCESS_TEAM_DOMAIN", Problem: "is missing or invalid"}
	}
	if aud == "" {
		return nil, &ConfigError{Key: "ACCESS_AUD", Problem: "is missing"}
	}
	o := accessOptions{now: time.Now, minRefetch: defaultMinRefetch}
	for _, opt := range opts {
		opt(&o)
	}
	issuer := "https://" + teamDomain
	if o.jwksURL == "" {
		o.jwksURL = issuer + "/cdn-cgi/access/certs"
	}
	client := &http.Client{Timeout: fetchTimeout}
	if o.client != nil {
		c := *o.client
		if c.Timeout == 0 {
			c.Timeout = fetchTimeout
		}
		client = &c
	}
	client.Transport = &throttledTransport{base: client.Transport, gap: o.minRefetch, now: o.now}
	keys := oidc.NewRemoteKeySet(oidc.ClientContext(ctx, client), o.jwksURL)
	v := oidc.NewVerifier(issuer, keys, &oidc.Config{
		ClientID:             aud,
		SupportedSigningAlgs: []string{oidc.RS256},
		Now:                  o.now,
	})
	return &AccessVerifier{verifier: v, now: o.now}, nil
}

// Verify validates one Cf-Access-Jwt-Assertion value and returns the identity. Every failure is an *AccessError.
func (a *AccessVerifier) Verify(ctx context.Context, token string) (Identity, error) {
	if token == "" {
		return Identity{}, &AccessError{Reason: ReasonMissing}
	}
	idt, err := a.verifier.Verify(ctx, token)
	if err != nil {
		return Identity{}, &AccessError{Reason: classify(err), Err: err}
	}
	if idt.IssuedAt.IsZero() || idt.IssuedAt.After(a.now().Add(iatLeeway)) {
		return Identity{}, &AccessError{Reason: ReasonNotYetValid}
	}
	var claims struct {
		Email string `json:"email"`
	}
	if err := idt.Claims(&claims); err != nil {
		return Identity{}, &AccessError{Reason: ReasonInvalid, Err: err}
	}
	email := strings.ToLower(strings.TrimSpace(claims.Email))
	if email == "" {
		return Identity{}, &AccessError{Reason: ReasonNoEmail}
	}
	return Identity{Email: email}, nil
}

// fetchCause names why the certs could not be fetched, as a fixed word. The library's error text can carry response
// bodies, so it is never logged.
func fetchCause(err error) string {
	var ne net.Error
	msg := err.Error()
	// go-oidc formats the fetch error with %v, which drops the error chain, so the text is matched too.
	switch {
	case errors.Is(err, errRefetchThrottled), strings.Contains(msg, errRefetchThrottled.Error()):
		return "throttled"
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &ne) && ne.Timeout(),
		strings.Contains(msg, "Client.Timeout"), strings.Contains(msg, "deadline exceeded"):
		return "timeout"
	case strings.Contains(msg, "unable to read response body"), strings.Contains(msg, "unmarshal"):
		return "bad response"
	default:
		return "fetch failed"
	}
}

// classify maps a go-oidc verification error to a reason class. It matches go-oidc v3.14.1 messages; the tests
// exercise every class, so a library bump that changes a message fails them. Anything unrecognised is rejected as
// ReasonInvalid.
func classify(err error) string {
	var expired *oidc.TokenExpiredError
	msg := err.Error()
	// Anchored prefixes: the messages embed the token's own iss/aud text after the prefix, so a substring match could
	// be spoofed by a crafted claim.
	switch {
	case errors.As(err, &expired):
		return ReasonExpired
	case strings.HasPrefix(msg, "oidc: current time"):
		return ReasonNotYetValid
	case strings.HasPrefix(msg, "oidc: id token issued by a different provider"):
		return ReasonWrongIssuer
	case strings.HasPrefix(msg, "oidc: expected audience"):
		return ReasonWrongAudience
	case strings.HasPrefix(msg, "failed to verify signature: fetching keys"):
		return ReasonKeysUnavailable
	case strings.HasPrefix(msg, "failed to verify signature"), strings.HasPrefix(msg, "oidc: malformed jwt"):
		return ReasonBadSignature
	default:
		return ReasonInvalid
	}
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/internal/platform/access.go

# BEGIN-PAYLOAD platform/access/internal/platform/support.go
payload_support_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
// Package platform holds the admin portal's Cloudflare Access check. access.go is a byte-identical copy of
// templates/go-react/internal/platform/access.go (platform/lint/check-template-copies.sh enforces it); this file holds
// the two small declarations that copy needs from the template's config.go, plus the portal-specific middleware.
// There is no dev identity bypass in this build: access_dev.go and middleware.go are not copied.
package platform

import (
	"context"
	"errors"
	"log"
	"net/http"
	"regexp"
)

var teamRE = regexp.MustCompile(`^[a-z0-9-]+\.cloudflareaccess\.com$`)

// ConfigError names the key that is missing or invalid and why. It never carries the value.
type ConfigError struct {
	Key     string
	Problem string
}

func (e *ConfigError) Error() string { return "config: " + e.Key + " " + e.Problem }

// SignInRequired is the body of every 401: text only, no data.
const SignInRequired = "Sign-in required"

func WriteSignInRequired(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusUnauthorized)
	_, _ = w.Write([]byte(SignInRequired))
}

// RequireOption configures RequireAccess.
type RequireOption func(*requireConfig)

type requireConfig struct {
	denied func(w http.ResponseWriter, r *http.Request)
}

// WithDenied sets the writer for a missing or invalid JWT (the Verify-failure branch only; the budget-expired or
// cancelled denial stays plain text). It must write a 401 with no member data.
func WithDenied(f func(w http.ResponseWriter, r *http.Request)) RequireOption {
	return func(c *requireConfig) { c.denied = f }
}

// RequireAccess answers 401 "Sign-in required" with no data on any Verify error (a service token with no email is
// ReasonNoEmail and is a 401 too), and otherwise puts the validated Identity in the request context. Only the reason
// class is logged, never the token or the email.
func RequireAccess(v *AccessVerifier, next http.Handler, opts ...RequireOption) http.Handler {
	var cfg requireConfig
	for _, o := range opts {
		o(&cfg)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Verify runs in a goroutine so the request context bounds the JWKS fetch even though the key set was built
		// with the server-lifetime context. The buffered channel lets an abandoned goroutine end on its own.
		type outcome struct {
			id  Identity
			err error
		}
		ctx, token := r.Context(), r.Header.Get(accessHeader)
		res := make(chan outcome, 1)
		go func() {
			defer func() {
				if p := recover(); p != nil {
					res <- outcome{err: &AccessError{Reason: ReasonInvalid}}
				}
			}()
			id, err := v.Verify(ctx, token)
			res <- outcome{id, err}
		}()
		ctxDenied := func() {
			reason := "canceled"
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				reason = "budget"
			}
			log.Printf("admin-portal: access denied path=%q reason=%q", r.URL.Path, reason)
			WriteSignInRequired(w)
		}
		var id Identity
		var err error
		select {
		case o := <-res:
			id, err = o.id, o.err
		case <-ctx.Done():
			ctxDenied()
			return
		}
		if err != nil {
			if ctx.Err() != nil {
				ctxDenied()
				return
			}
			reason := ReasonInvalid
			if ae, ok := err.(*AccessError); ok {
				reason = ae.Reason
			}
			log.Printf("admin-portal: access denied path=%q reason=%q", r.URL.Path, reason)
			if cfg.denied != nil {
				cfg.denied(w, r)
				return
			}
			WriteSignInRequired(w)
			return
		}
		next.ServeHTTP(w, r.WithContext(withIdentity(r.Context(), id)))
	})
}

// AdminCheck reports whether the email belongs to an admin. Any error means the answer is unknown.
type AdminCheck func(ctx context.Context, email string) (bool, error)

// DenyPages renders the two denial pages. Forbidden is a real non-admin (403); Unavailable is an unknown answer (503).
type DenyPages struct {
	Forbidden, Unavailable func(w http.ResponseWriter, email string)
}

// errorClass names a failed admin check for the log: a classed error's own class first (even when it wraps a context
// error), then canceled for a bare context cancel or deadline, otherwise unknown. Never empty.
func errorClass(err error) string {
	var classed interface{ Class() string }
	if errors.As(err, &classed) {
		if c := classed.Class(); c != "" {
			return c
		}
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return "canceled"
	}
	return "unknown"
}

// RequireAdmin runs after RequireAccess. Only (true, nil) reaches next: false is the Forbidden page, any error the
// Unavailable page, and a missing identity (a wiring mistake) a 401. The log line never carries an email.
func RequireAdmin(check AdminCheck, pages DenyPages, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, ok := IdentityFrom(r.Context())
		if !ok {
			log.Printf("admin-portal: access denied path=%q reason=%q", r.URL.Path, "no identity")
			WriteSignInRequired(w)
			return
		}
		admin, err := check(r.Context(), id.Email)
		if err != nil {
			log.Printf("admin-portal: admin check failed path=%q class=%q", r.URL.Path, errorClass(err))
			pages.Unavailable(w, id.Email)
			return
		}
		if !admin {
			pages.Forbidden(w, id.Email)
			return
		}
		next.ServeHTTP(w, r)
	})
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/internal/platform/support.go

# BEGIN-PAYLOAD platform/access/internal/adminset/adminset.go
payload_adminset_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
// Package adminset answers "is this email an admin?" from the Cloudflare admins Access group. The answer is cached for
// at most 60 s, concurrent callers share one fetch, and every failure denies. It imports cfgroup only and holds a
// read-only Getter, so it has no way to write a group.
package adminset

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
)

const (
	// MaxTTL is the longest an answer is cached; WithTTL clamps to it.
	MaxTTL = 60 * time.Second
	// DefaultFetchTimeout is the fetch deadline New uses.
	DefaultFetchTimeout = 8 * time.Second
	// MaxFetchTimeout is the largest WithFetchTimeout value; larger values are clamped to it.
	MaxFetchTimeout = 10 * time.Second
	// DefaultNegativeTTL is how long a failed fetch is remembered.
	DefaultNegativeTTL = 5 * time.Second
	// requestMargin is left of the caller's request deadline after the fetch.
	requestMargin = time.Second
)

// Error classes returned by Error.Class.
const (
	ClassUnsupportedRules = "unsupported_rules"
	ClassNoAdmins         = "no_admins"
	ClassTimeout          = "timeout"
	ClassReadFailed       = "read_failed"
	ClassCanceled         = "canceled"
)

// ErrNoAdmins means the group has no exact email include rule, so nobody is an admin.
var ErrNoAdmins = errors.New("admin group has no email members")

// Error is a classed admin-check failure. It never carries an email or the token.
type Error struct {
	class string
	err   error
}

func (e *Error) Error() string { return "admin check failed (" + e.class + "): " + e.err.Error() }
func (e *Error) Unwrap() error { return e.err }

// Class is the short error class that RequireAdmin logs.
func (e *Error) Class() string { return e.class }

// Getter is the only Cloudflare access the set has: a read.
type Getter interface {
	Get(ctx context.Context, accountID, groupID string) (cfgroup.Group, error)
}

// Option configures New.
type Option func(*Set)

// WithTTL sets the success cache lifetime (default and maximum 60 s).
func WithTTL(d time.Duration) Option { return func(s *Set) { s.ttl = d } }

// WithFetchTimeout sets the fetch deadline (default 8 s, clamped to 10 s).
func WithFetchTimeout(d time.Duration) Option { return func(s *Set) { s.fetchTimeout = d } }

// WithNegativeTTL sets how long a failed fetch is remembered (default 5 s, never above the TTL).
func WithNegativeTTL(d time.Duration) Option { return func(s *Set) { s.negTTL = d } }

// WithBaseContext sets the server-lifetime context every fetch derives from.
func WithBaseContext(ctx context.Context) Option { return func(s *Set) { s.base = ctx } }

// WithClock injects the clock that drives cache expiry.
func WithClock(f func() time.Time) Option { return func(s *Set) { s.now = f } }

// WithLog sends one line per fetch phase to f (never emails).
func WithLog(f func(string)) Option { return func(s *Set) { s.logf = f } }

type call struct {
	done   chan struct{}
	admins map[string]struct{}
	err    error
}

// Set is the cached admin list.
type Set struct {
	getter       Getter
	accountID    string
	groupID      string
	ttl          time.Duration
	fetchTimeout time.Duration
	negTTL       time.Duration
	base         context.Context
	now          func() time.Time
	logf         func(string)

	mu        sync.Mutex
	admins    map[string]struct{}
	fetchedAt time.Time
	hasCache  bool
	negErr    error
	negUntil  time.Time
	inflight  *call
}

// New builds a Set reading adminGroupID in accountID through g.
func New(g Getter, accountID, adminGroupID string, opts ...Option) *Set {
	s := &Set{
		getter: g, accountID: accountID, groupID: adminGroupID,
		ttl: MaxTTL, fetchTimeout: DefaultFetchTimeout, negTTL: DefaultNegativeTTL,
		base: context.Background(), now: time.Now, logf: func(string) {},
	}
	for _, o := range opts {
		o(s)
	}
	if s.ttl <= 0 || s.ttl > MaxTTL {
		s.ttl = MaxTTL
	}
	if s.fetchTimeout <= 0 {
		s.fetchTimeout = DefaultFetchTimeout
	}
	if s.fetchTimeout > MaxFetchTimeout {
		s.fetchTimeout = MaxFetchTimeout
	}
	if s.negTTL < 0 {
		s.negTTL = DefaultNegativeTTL
	}
	if s.negTTL > s.ttl {
		s.negTTL = s.ttl
	}
	return s
}

// IsAdmin reports whether email is an exact email member of the admins group. Any error means deny.
func (s *Set) IsAdmin(ctx context.Context, email string) (bool, error) {
	norm, err := cfgroup.NormalizeEmail(email)
	if err != nil {
		return false, nil
	}
	admins, err := s.load(ctx)
	if err != nil {
		return false, err
	}
	_, ok := admins[norm]
	return ok, nil
}

// Admins returns the normalized, sorted admin emails. It shares IsAdmin's cache, singleflight and failure classes;
// any error means the caller must deny.
func (s *Set) Admins(ctx context.Context) ([]string, error) {
	admins, err := s.load(ctx)
	if err != nil {
		return nil, err
	}
	return slices.Sorted(maps.Keys(admins)), nil
}

// load returns the cached admin set, or fetches it (one fetch shared by concurrent callers). The map is never mutated.
func (s *Set) load(ctx context.Context) (map[string]struct{}, error) {
	s.mu.Lock()
	now := s.now()
	if s.hasCache && now.Before(s.fetchedAt.Add(s.ttl)) {
		a := s.admins
		s.mu.Unlock()
		return a, nil
	}
	if s.negErr != nil && now.Before(s.negUntil) {
		e := s.negErr
		s.mu.Unlock()
		return nil, e
	}
	if s.base.Err() != nil {
		s.mu.Unlock()
		return nil, &Error{class: ClassCanceled, err: s.base.Err()}
	}
	c := s.inflight
	if c == nil {
		d, full := s.deadline(ctx)
		if d <= 0 {
			s.mu.Unlock()
			return nil, &Error{class: ClassTimeout, err: errors.New("request budget spent before the admin fetch")}
		}
		c = &call{done: make(chan struct{})}
		s.inflight = c
		go s.fetch(c, d, full)
	}
	s.mu.Unlock()

	select {
	case <-c.done:
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-s.base.Done():
		return nil, &Error{class: ClassCanceled, err: s.base.Err()}
	}
	if c.err != nil {
		return nil, c.err
	}
	return c.admins, nil
}

// deadline returns the fetch deadline and whether it is the full fetch timeout. It uses real time for the caller's
// deadline (the injected clock only drives cache expiry).
func (s *Set) deadline(ctx context.Context) (time.Duration, bool) {
	d := s.fetchTimeout
	if dl, ok := ctx.Deadline(); ok {
		if left := time.Until(dl) - requestMargin; left < d {
			return left, false
		}
	}
	return d, true
}

// outcome is the classified result of one admins-group read.
type outcome struct {
	admins map[string]struct{}
	err    *Error
	class  string
}

// read performs one admins-group Get under timeout d, derived from parent and from the server-lifetime context, and
// classifies the result. It logs the two phase lines and touches no Set state.
func (s *Set) read(parent context.Context, d time.Duration) outcome {
	t0 := time.Now()
	s.logf(fmt.Sprintf("admin group read: start timeout=%s", d.Round(time.Millisecond)))
	fctx, cancel := context.WithTimeout(parent, d)
	stop := context.AfterFunc(s.base, cancel)
	g, err := s.getter.Get(fctx, s.accountID, s.groupID)
	fctxErr := fctx.Err()
	stop()
	cancel()

	var o outcome
	fail := func(class string, e error) { o.err, o.class = &Error{class: class, err: e}, class }
	switch {
	case err != nil:
		switch {
		case s.base.Err() != nil || errors.Is(fctxErr, context.Canceled):
			fail(ClassCanceled, err)
		case errors.Is(err, context.DeadlineExceeded) || errors.Is(fctxErr, context.DeadlineExceeded):
			fail(ClassTimeout, err)
		default:
			fail(ClassReadFailed, err)
		}
	case len(g.Exclude) > 0 || len(g.Require) > 0:
		fail(ClassUnsupportedRules, errors.New("admin group has exclude or require rules"))
	default:
		emails := cfgroup.Emails(g)
		if len(emails) == 0 {
			fail(ClassNoAdmins, ErrNoAdmins)
		} else {
			o.admins = make(map[string]struct{}, len(emails))
			for _, e := range emails {
				o.admins[e] = struct{}{}
			}
		}
	}

	// The error text is logged as is: the cfgroup client already scrubs the token from its errors.
	class, detail := "ok", ""
	if o.err != nil {
		class = o.class
		errText := o.err.Error()
		if err != nil {
			errText = err.Error()
		}
		detail = " error=" + errText
	}
	s.logf(fmt.Sprintf("admin group read: end class=%s admins=%d %s%s", class, len(o.admins), time.Since(t0).Round(time.Millisecond), detail))
	return o
}

// IsAdminFresh is IsAdmin without the cache: it always performs its own admins-group read (never joining an earlier
// fetch) under the same timeout and failure classes. Any error means deny. On success it refreshes the cache unless
// a newer read already did; on failure it leaves the cache, negative cache and in-flight call untouched.
func (s *Set) IsAdminFresh(ctx context.Context, email string) (bool, error) {
	norm, err := cfgroup.NormalizeEmail(email)
	if err != nil {
		return false, nil
	}
	if s.base.Err() != nil {
		return false, &Error{class: ClassCanceled, err: s.base.Err()}
	}
	d, _ := s.deadline(ctx)
	if d <= 0 {
		return false, &Error{class: ClassTimeout, err: errors.New("request budget spent before the admin fetch")}
	}
	started := s.now()
	o := s.read(ctx, d)
	if o.err != nil {
		return false, o.err
	}
	s.mu.Lock()
	if !started.Before(s.fetchedAt) {
		s.admins, s.fetchedAt, s.hasCache = o.admins, started, true
		s.negErr = nil
	}
	s.mu.Unlock()
	_, ok := o.admins[norm]
	return ok, nil
}

func (s *Set) fetch(c *call, d time.Duration, full bool) {
	started := s.now()
	o := s.read(s.base, d)

	s.mu.Lock()
	// An older read never overwrites or clears what a newer one stored.
	if !started.Before(s.fetchedAt) {
		if o.err == nil {
			s.admins, s.fetchedAt, s.hasCache = o.admins, started, true
			s.negErr = nil
		} else {
			s.hasCache, s.admins = false, nil
			cls := o.class
			if cls != ClassCanceled && (cls != ClassTimeout || full) {
				s.negErr, s.negUntil = o.err, s.now().Add(s.negTTL)
			}
		}
	}
	if o.err != nil {
		c.admins, c.err = nil, o.err
	} else {
		c.admins, c.err = o.admins, nil
	}
	s.inflight = nil
	s.mu.Unlock()
	close(c.done)
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/internal/adminset/adminset.go

# BEGIN-PAYLOAD platform/access/internal/audit/audit.go
payload_audit_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
// Package audit holds the flock-based writer lock and the append-only JSON-lines audit log.
package audit

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sync"
	"syscall"
	"time"
)

// ErrBusy means the lock could not be taken within the wait bound.
var ErrBusy = errors.New("busy: another access change holds the lock")

const (
	fileMode = os.FileMode(0o660)
	pollStep = 100 * time.Millisecond
)

// Entry is one audit line. Detail must never contain the token.
type Entry struct {
	Time   string `json:"time"`
	Actor  string `json:"actor"`
	Action string `json:"action"`
	Email  string `json:"email"`
	Before int    `json:"before"`
	After  int    `json:"after"`
	Result string `json:"result"`
	Detail string `json:"detail"`
}

// openOrCreate opens path with flag, creating it 0660 (explicit chmod, umask-independent) when absent. It never
// follows a symlink.
func openOrCreate(path string, flag int) (*os.File, error) {
	f, err := os.OpenFile(path, flag|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, fileMode)
	if err == nil {
		if err := f.Chmod(fileMode); err != nil {
			f.Close()
			return nil, fmt.Errorf("chmod %s: %w", path, err)
		}
		return f, nil
	}
	if !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	// O_NONBLOCK keeps a FIFO swapped in by a group member from hanging the open; regular files ignore it.
	f, err = os.OpenFile(path, flag|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	if fi, err := f.Stat(); err != nil || !fi.Mode().IsRegular() {
		f.Close()
		return nil, fmt.Errorf("%s is not a regular file", path)
	}
	return f, nil
}

// sameInode reports whether the open fd is still the file at path (the dir is group-writable, so a member could
// have replaced the lock file after we opened it).
func sameInode(f *os.File, path string) bool {
	a, err := f.Stat()
	if err != nil {
		return false
	}
	b, err := os.Lstat(path)
	return err == nil && os.SameFile(a, b)
}

// Lock takes an exclusive flock on path, polling every 100 ms for at most wait, then returns ErrBusy.
func Lock(path string, wait time.Duration) (unlock func(), err error) {
	deadline := time.Now().Add(wait)
	var f *os.File
	for {
		var err error
		f, err = openOrCreate(path, os.O_RDWR)
		if err != nil {
			return nil, fmt.Errorf("open lock %s: %w", path, err)
		}
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			// Held; only valid if it is still the file at path, else we hold a stale inode and must retry.
			if sameInode(f, path) {
				break
			}
			_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
			f.Close()
			if !time.Now().Before(deadline) {
				return nil, ErrBusy
			}
			time.Sleep(pollStep)
			continue
		}
		f.Close()
		if !errors.Is(err, syscall.EWOULDBLOCK) && !errors.Is(err, syscall.EINTR) {
			return nil, fmt.Errorf("flock %s: %w", path, err)
		}
		if !time.Now().Before(deadline) {
			return nil, ErrBusy
		}
		time.Sleep(pollStep)
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
			_ = f.Close()
		})
	}, nil
}

// Append writes one JSON line with a single write(2) on an O_APPEND fd. An empty Time is filled with now (UTC).
func Append(path string, e Entry) error {
	if e.Time == "" {
		e.Time = time.Now().UTC().Format(time.RFC3339)
	}
	b, err := json.Marshal(e)
	if err != nil {
		return fmt.Errorf("marshal audit entry: %w", err)
	}
	b = append(b, '\n')
	f, err := openOrCreate(path, os.O_WRONLY|os.O_APPEND)
	if err != nil {
		return fmt.Errorf("open audit log %s: %w", path, err)
	}
	n, werr := f.Write(b)
	cerr := f.Close()
	switch {
	case werr != nil:
		return fmt.Errorf("write audit log %s: %w", path, werr)
	case n != len(b):
		return fmt.Errorf("write audit log %s: short write", path)
	case cerr != nil:
		return fmt.Errorf("close audit log %s: %w", path, cerr)
	}
	return nil
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/internal/audit/audit.go

# BEGIN-PAYLOAD platform/access/internal/membership/membership.go
payload_membership_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
// Package membership is the one apply-a-membership-change routine shared by the access-user CLI and the portal:
// lock, re-read, write, verify, audit. It never installs signal handlers (process-global state belongs to callers).
package membership

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/audit"
	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
	"github.com/gpropersi/apps/platform/access/internal/hostfs"
)

// Op is a membership operation.
type Op string

// The two operations.
const (
	OpAdd Op = "add"
	OpRm  Op = "rm"
)

// ResultCode is the outcome of Apply.
type ResultCode string

// Outcomes. All but ErrBusy are reported here with a nil error.
const (
	CodeOK          ResultCode = "ok"
	CodeNoop        ResultCode = "noop"
	CodeRefused     ResultCode = "refused"
	CodeStale       ResultCode = "stale"
	CodeError       ResultCode = "error"
	CodeMismatch    ResultCode = "mismatch"
	CodeAuditFailed ResultCode = "audit_failed"
)

// ErrBusy is the one busy sentinel (the lock was not taken within LockWait).
var ErrBusy = audit.ErrBusy

// ErrWouldEmpty means the change would leave zero email include rules.
var ErrWouldEmpty = errors.New("refusing: this would leave the group with no email members")

// LockWaitDefault is the production lock wait.
const LockWaitDefault = 30 * time.Second

const redacted = "[redacted]"

// Client is the part of cfgroup.Client this package uses.
type Client interface {
	Get(ctx context.Context, accountID, groupID string) (cfgroup.Group, error)
	Put(ctx context.Context, accountID, groupID string, g cfgroup.Group) (cfgroup.Group, error)
}

// Deps carries everything Apply needs; all of it is injectable.
type Deps struct {
	Client    Client
	Config    hostfs.Config
	LockPath  string
	AuditPath string
	LockWait  time.Duration
	Now       func() time.Time
	Log       func(string)
}

func (d Deps) now() time.Time {
	if d.Now != nil {
		return d.Now()
	}
	return time.Now()
}

func (d Deps) logf(format string, a ...any) {
	if d.Log != nil {
		d.Log(d.scrub(fmt.Sprintf(format, a...)))
	}
}

// scrub removes the token from any text that may be logged or audited.
func (d Deps) scrub(s string) string {
	if d.Config.Token == "" {
		return s
	}
	return strings.ReplaceAll(s, d.Config.Token, redacted)
}

// Preview is what Plan shows.
type Preview struct {
	Before, After []string
	Changed       bool
	Warnings      []string
}

// Result is the outcome of Apply.
type Result struct {
	Code          ResultCode
	Before, After int
	Detail        string
	AuditErr      error
}

func applyOp(g cfgroup.Group, op Op, email string) (cfgroup.Group, bool) {
	switch op {
	case OpAdd:
		return cfgroup.WithEmail(g, email)
	case OpRm:
		return cfgroup.WithoutEmail(g, email)
	}
	return g, false // fail closed: an unknown op changes nothing
}

// Plan reads the group (read-only) and computes the change. A removal that would leave no email member returns the
// preview together with ErrWouldEmpty.
func Plan(ctx context.Context, c Client, cfg hostfs.Config, op Op, email string) (Preview, error) {
	n, err := cfgroup.NormalizeEmail(email)
	if err != nil {
		return Preview{}, err
	}
	g, err := c.Get(ctx, cfg.AccountID, cfg.GroupID)
	if err != nil {
		return Preview{}, err
	}
	want, changed := applyOp(g, op, n)
	p := Preview{Before: cfgroup.Emails(g), After: cfgroup.Emails(want), Changed: changed, Warnings: cfgroup.Warnings(g)}
	if changed && len(p.After) == 0 {
		return p, ErrWouldEmpty
	}
	return p, nil
}

func sameGroup(a, b cfgroup.Group) bool {
	return slices.Equal(cfgroup.Emails(a), cfgroup.Emails(b)) && cfgroup.SameExceptEmails(a, b)
}

// Apply makes one change under the lock, in this order: take the lock, read the group, compute the change (no-op,
// stale and would-empty checks), put it, re-read to verify, append the audit line. err is non-nil only for ErrBusy.
func Apply(ctx context.Context, d Deps, op Op, email, actor string, expectedBefore []string) (Result, error) {
	n, nerr := cfgroup.NormalizeEmail(email)
	if nerr != nil {
		return Result{Code: CodeRefused, Detail: "invalid email"}, nil
	}
	unlock, err := audit.Lock(d.LockPath, d.LockWait)
	if err != nil {
		if errors.Is(err, ErrBusy) {
			d.logf("apply %s: lock busy after %s", op, d.LockWait)
			return Result{}, ErrBusy
		}
		d.logf("apply %s: lock failed: %v", op, err)
		return Result{Code: CodeError, Detail: d.scrub("lock failed: " + err.Error())}, nil
	}
	defer unlock()

	finish := func(r Result) (Result, error) {
		r.Detail = d.scrub(r.Detail)
		auditResult := string(r.Code)
		if r.Code == CodeAuditFailed {
			auditResult = string(CodeOK)
		}
		aerr := audit.Append(d.AuditPath, audit.Entry{
			Time: d.now().UTC().Format(time.RFC3339), Actor: actor, Action: string(op), Email: n,
			Before: r.Before, After: r.After, Result: auditResult, Detail: r.Detail,
		})
		if aerr != nil {
			r.AuditErr = errors.New(d.scrub(aerr.Error()))
			d.logf("apply %s: audit append failed: %v", op, r.AuditErr)
			if r.Code == CodeOK {
				r.Code = CodeAuditFailed
			}
		}
		d.logf("apply %s: result=%s before=%d after=%d", op, r.Code, r.Before, r.After)
		return r, nil
	}

	pre, err := d.Client.Get(ctx, d.Config.AccountID, d.Config.GroupID)
	if err != nil {
		return finish(Result{Code: CodeError, Detail: "read failed: " + err.Error()})
	}
	before := cfgroup.Emails(pre)
	want, changed := applyOp(pre, op, n)
	if !changed {
		return finish(Result{Code: CodeNoop, Before: len(before), After: len(before), Detail: "no change needed"})
	}
	wantEmails := cfgroup.Emails(want)
	res := Result{Before: len(before), After: len(wantEmails)}
	if expectedBefore != nil && !slices.Equal(before, expectedBefore) {
		res.After = res.Before
		res.Code, res.Detail = CodeStale, "group changed since the preview"
		return finish(res)
	}
	if len(wantEmails) == 0 {
		res.After = res.Before
		res.Code, res.Detail = CodeRefused, "would leave the group with no email members"
		return finish(res)
	}

	_, perr := d.Client.Put(ctx, d.Config.AccountID, d.Config.GroupID, want)
	var reread cfgroup.Group
	var rerr error
	if perr == nil {
		reread, rerr = d.Client.Get(ctx, d.Config.AccountID, d.Config.GroupID)
	}
	if perr == nil && rerr == nil {
		if slices.Equal(cfgroup.Emails(reread), wantEmails) && cfgroup.SameExceptEmails(pre, reread) {
			res.Code, res.Detail = CodeOK, "verified"
			return finish(res)
		}
		res.Code, res.Detail = CodeMismatch, "the re-read did not match the intended group"
		return finish(res)
	}
	cause := perr
	if cause == nil {
		cause = rerr
	}
	again, gerr := d.Client.Get(ctx, d.Config.AccountID, d.Config.GroupID)
	res.After = res.Before
	if gerr == nil && sameGroup(pre, again) {
		if perr != nil {
			res.Code, res.Detail = CodeError, "write failed, group unchanged: "+cause.Error()
		} else {
			res.Code, res.Detail = CodeMismatch, "write accepted but not visible, group unchanged: "+cause.Error()
		}
		return finish(res)
	}
	res.Code, res.Detail = CodeMismatch, "write state unknown: "+cause.Error()
	return finish(res)
}

// Refuse appends one `refused` audit line under a short lock (the CLI uses it for refusals after Plan). A lock
// timeout counts as a failed append.
func Refuse(d Deps, op Op, email, actor string, before int, detail string) error {
	n, err := cfgroup.NormalizeEmail(email)
	if err != nil {
		n = strings.TrimSpace(email)
	}
	unlock, err := audit.Lock(d.LockPath, d.LockWait)
	if err != nil {
		return errors.New(d.scrub(err.Error()))
	}
	defer unlock()
	if err := audit.Append(d.AuditPath, audit.Entry{
		Time: d.now().UTC().Format(time.RFC3339), Actor: actor, Action: string(op), Email: n,
		Before: before, After: before, Result: string(CodeRefused), Detail: d.scrub(detail),
	}); err != nil {
		return errors.New(d.scrub(err.Error()))
	}
	return nil
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/internal/membership/membership.go

# BEGIN-PAYLOAD platform/access/internal/cfgroup/client.go
payload_client_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package cfgroup

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

const (
	// DefaultBaseURL is fixed in production; tests inject another through WithBaseURL.
	DefaultBaseURL = "https://api.cloudflare.com/client/v4"
	callTimeout    = 20 * time.Second
	maxBody        = 1 << 20
	redacted       = "[redacted]"
)

var (
	accountIDRe = regexp.MustCompile(`^[0-9a-f]{32}$`)
	groupIDRe   = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
)

// ValidAccountID reports whether s is a 32-character lowercase hex Cloudflare account id.
func ValidAccountID(s string) bool { return accountIDRe.MatchString(s) }

// ValidGroupID reports whether s is a lowercase UUID Access group id.
func ValidGroupID(s string) bool { return groupIDRe.MatchString(s) }

// Client talks to the Cloudflare Access Group API. The token is unexported and never printed.
type Client struct {
	BaseURL string
	HTTP    *http.Client
	token   string
	logf    func(string)
}

// Option configures NewClient.
type Option func(*Client)

// WithBaseURL overrides the API base (tests only).
func WithBaseURL(u string) Option { return func(c *Client) { c.BaseURL = strings.TrimRight(u, "/") } }

// WithHTTPClient supplies the transport; redirects are still never followed.
func WithHTTPClient(h *http.Client) Option { return func(c *Client) { c.HTTP = h } }

// WithLog sends one line per call phase to f.
func WithLog(f func(string)) Option {
	return func(c *Client) {
		if f != nil {
			c.logf = f
		}
	}
}

// NewClient builds a client with a 20 s per-call timeout and no redirect following.
func NewClient(token string, opts ...Option) *Client {
	c := &Client{BaseURL: DefaultBaseURL, token: token, logf: func(string) {}}
	for _, o := range opts {
		o(c)
	}
	h := &http.Client{Timeout: callTimeout}
	if c.HTTP != nil {
		cp := *c.HTTP
		h = &cp
		h.Jar = nil
		if h.Timeout == 0 || h.Timeout > callTimeout {
			h.Timeout = callTimeout
		}
	}
	h.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	c.HTTP = h
	return c
}

// String and GoString keep the token out of %v, %+v and %#v.
func (c Client) String() string   { return "cfgroup.Client{BaseURL:" + c.BaseURL + "}" }
func (c Client) GoString() string { return c.String() }

func (c *Client) scrub(s string) string {
	if c.token == "" {
		return s
	}
	return strings.ReplaceAll(s, c.token, redacted)
}

type transportError struct {
	msg string
	err error
}

func (e *transportError) Error() string { return e.msg }
func (e *transportError) Unwrap() error { return e.err }

// Get reads the group.
func (c *Client) Get(ctx context.Context, accountID, groupID string) (Group, error) {
	return c.do(ctx, http.MethodGet, accountID, groupID, nil)
}

// Put replaces the group and returns what Cloudflare reports back.
func (c *Client) Put(ctx context.Context, accountID, groupID string, g Group) (Group, error) {
	body, err := encodePut(g)
	if err != nil {
		return Group{}, fmt.Errorf("cloudflare PUT: encode: %w", err)
	}
	return c.do(ctx, http.MethodPut, accountID, groupID, body)
}

type envelope struct {
	Success *bool           `json:"success"`
	Errors  []envelopeError `json:"errors"`
	Result  json.RawMessage `json:"result"`
}

type envelopeError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (c *Client) do(ctx context.Context, method, accountID, groupID string, body []byte) (Group, error) {
	if strings.TrimSpace(c.token) == "" || strings.IndexFunc(c.token, func(r rune) bool { return r <= ' ' || r == 0x7f }) >= 0 {
		return Group{}, fmt.Errorf("cloudflare %s: API token is empty or malformed", method)
	}
	if !ValidAccountID(accountID) || !ValidGroupID(groupID) {
		return Group{}, fmt.Errorf("cloudflare %s: account id must be 32 lowercase hex and group id a lowercase uuid", method)
	}
	endpoint := c.BaseURL + "/accounts/" + url.PathEscape(accountID) + "/access/groups/" + url.PathEscape(groupID)
	var rdr io.Reader
	if body != nil {
		rdr = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, rdr)
	if err != nil {
		return Group{}, fmt.Errorf("cloudflare %s: build request: %s", method, c.scrub(err.Error()))
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	start := time.Now()
	c.logf("cloudflare " + method + ": start")
	resp, err := c.HTTP.Do(req)
	if err != nil {
		c.logf(c.scrub(fmt.Sprintf("cloudflare %s: end error %s: %v", method, time.Since(start).Round(time.Millisecond), err)))
		return Group{}, &transportError{msg: c.scrub(fmt.Sprintf("cloudflare %s: request failed: %v", method, err)), err: err}
	}
	defer resp.Body.Close()
	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, maxBody+1))
	c.logf(fmt.Sprintf("cloudflare %s: end status=%d %s", method, resp.StatusCode, time.Since(start).Round(time.Millisecond)))
	if readErr != nil {
		return Group{}, &transportError{msg: c.scrub(fmt.Sprintf("cloudflare %s: read body: %v", method, readErr)), err: readErr}
	}
	if len(raw) > maxBody {
		return Group{}, fmt.Errorf("%w: body over %d bytes", ErrUnparseable, maxBody)
	}

	var env envelope
	parseErr := json.Unmarshal(raw, &env)
	ok2xx := resp.StatusCode >= 200 && resp.StatusCode < 300
	if !ok2xx || (parseErr == nil && env.Success != nil && !*env.Success) {
		apiErr := &APIError{Status: resp.StatusCode}
		if parseErr == nil {
			for _, e := range env.Errors {
				apiErr.Codes = append(apiErr.Codes, e.Code)
				apiErr.Messages = append(apiErr.Messages, c.scrub(e.Message))
			}
		}
		return Group{}, apiErr
	}
	if parseErr != nil || env.Success == nil {
		return Group{}, fmt.Errorf("%w: not a Cloudflare envelope", ErrUnparseable)
	}
	if len(env.Result) == 0 || bytes.Equal(bytes.TrimSpace(env.Result), []byte("null")) {
		return Group{}, fmt.Errorf("%w: missing result", ErrUnparseable)
	}
	g, err := decodeGroup(env.Result)
	if err != nil {
		return Group{}, err
	}
	if g.ID != groupID {
		return Group{}, ErrIDMismatch
	}
	return g, nil
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/internal/cfgroup/client.go

# BEGIN-PAYLOAD platform/access/internal/cfgroup/email.go
payload_email_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package cfgroup

import (
	"errors"
	"net/mail"
	"strings"
	"unicode"
)

// ErrInvalidEmail is wrapped by every NormalizeEmail rejection.
var ErrInvalidEmail = errors.New("invalid email address")

// NormalizeEmail trims and lowercases one address and rejects anything that is not exactly one plain address. It is
// shared by the CLI and the portal.
func NormalizeEmail(in string) (string, error) {
	s := strings.ToLower(strings.TrimSpace(in))
	if s == "" {
		return "", errors.Join(ErrInvalidEmail, errors.New("empty"))
	}
	if len(s) > 254 {
		return "", errors.Join(ErrInvalidEmail, errors.New("longer than 254 characters"))
	}
	for _, r := range s {
		if unicode.IsSpace(r) || unicode.IsControl(r) || strings.ContainsRune(`<>",;`, r) {
			return "", errors.Join(ErrInvalidEmail, errors.New("contains a forbidden character"))
		}
	}
	if strings.Count(s, "@") != 1 {
		return "", errors.Join(ErrInvalidEmail, errors.New("must contain exactly one @"))
	}
	local, domain, _ := strings.Cut(s, "@")
	if local == "" || domain == "" {
		return "", errors.Join(ErrInvalidEmail, errors.New("empty local part or domain"))
	}
	if len(local) > 64 {
		return "", errors.Join(ErrInvalidEmail, errors.New("local part longer than 64 characters"))
	}
	if strings.Contains(local, "*") {
		return "", errors.Join(ErrInvalidEmail, errors.New("wildcards are not allowed"))
	}
	if strings.ContainsAny(domain, "[]*") || !strings.Contains(domain, ".") || strings.HasPrefix(domain, ".") ||
		strings.HasSuffix(domain, ".") || strings.Contains(domain, "..") {
		return "", errors.Join(ErrInvalidEmail, errors.New("domain must be a dotted hostname"))
	}
	addr, err := mail.ParseAddress(s)
	if err != nil || addr.Name != "" || addr.Address != s {
		return "", errors.Join(ErrInvalidEmail, errors.New("not a bare address"))
	}
	return s, nil
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/internal/cfgroup/email.go

# BEGIN-PAYLOAD platform/access/internal/cfgroup/group.go
payload_group_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
// Package cfgroup is a fail-closed client for one Cloudflare Access Group plus pure helpers that edit only the plain
// email include rules. Every other rule is opaque raw JSON that round-trips unchanged and in order.
package cfgroup

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
)

// Group is a Cloudflare Access Group. Include, Exclude and Require hold raw rule JSON so rules this package does not
// understand survive a PUT untouched. extra keeps unknown top-level result fields (never sent on PUT).
type Group struct {
	ID        string
	Name      string
	Include   []json.RawMessage
	Exclude   []json.RawMessage
	Require   []json.RawMessage
	IsDefault *bool
	extra     map[string]json.RawMessage
}

// putBody is the exact PUT payload: arrays are never null, is_default only when the GET had it, and id, created_at
// and updated_at are never sent.
type putBody struct {
	Name      string            `json:"name"`
	Include   []json.RawMessage `json:"include"`
	Exclude   []json.RawMessage `json:"exclude"`
	Require   []json.RawMessage `json:"require"`
	IsDefault *bool             `json:"is_default,omitempty"`
}

func nonNil(in []json.RawMessage) []json.RawMessage {
	out := make([]json.RawMessage, len(in))
	copy(out, in)
	return out
}

// encodePut returns the PUT request body for g.
func encodePut(g Group) ([]byte, error) {
	if g.Name == "" {
		return nil, errors.New("group name is empty")
	}
	return json.Marshal(putBody{
		Name:      g.Name,
		Include:   nonNil(g.Include),
		Exclude:   nonNil(g.Exclude),
		Require:   nonNil(g.Require),
		IsDefault: g.IsDefault,
	})
}

func decodeRules(field string, raw json.RawMessage, present bool, required bool) ([]json.RawMessage, error) {
	if !present || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		if required {
			return nil, fmt.Errorf("%w: group result has no %s array", ErrUnparseable, field)
		}
		return []json.RawMessage{}, nil
	}
	var rules []json.RawMessage
	if err := json.Unmarshal(raw, &rules); err != nil {
		return nil, fmt.Errorf("%w: group %s is not an array", ErrUnparseable, field)
	}
	if rules == nil {
		rules = []json.RawMessage{}
	}
	return rules, nil
}

// decodeGroup parses the envelope's result object.
func decodeGroup(result json.RawMessage) (Group, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(result, &fields); err != nil || fields == nil {
		return Group{}, fmt.Errorf("%w: group result is not an object", ErrUnparseable)
	}
	var g Group
	if raw, ok := fields["id"]; ok {
		if err := json.Unmarshal(raw, &g.ID); err != nil {
			return Group{}, fmt.Errorf("%w: group id is not a string", ErrUnparseable)
		}
	}
	if raw, ok := fields["name"]; ok {
		if err := json.Unmarshal(raw, &g.Name); err != nil {
			return Group{}, fmt.Errorf("%w: group name is not a string", ErrUnparseable)
		}
	}
	if g.Name == "" {
		return Group{}, fmt.Errorf("%w: group has no name", ErrUnparseable)
	}
	var err error
	raw, ok := fields["include"]
	if g.Include, err = decodeRules("include", raw, ok, true); err != nil {
		return Group{}, err
	}
	raw, ok = fields["exclude"]
	if g.Exclude, err = decodeRules("exclude", raw, ok, false); err != nil {
		return Group{}, err
	}
	raw, ok = fields["require"]
	if g.Require, err = decodeRules("require", raw, ok, false); err != nil {
		return Group{}, err
	}
	if raw, ok := fields["is_default"]; ok && !bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		var b bool
		if err := json.Unmarshal(raw, &b); err != nil {
			return Group{}, fmt.Errorf("%w: group is_default is not a bool", ErrUnparseable)
		}
		g.IsDefault = &b
	}
	g.extra = map[string]json.RawMessage{}
	for k, v := range fields {
		switch k {
		case "id", "name", "include", "exclude", "require", "is_default":
		default:
			g.extra[k] = v
		}
	}
	return g, nil
}

// Typed errors. None of them ever carries the token, the Authorization header or the request.
var (
	// ErrUnparseable means the response was not the expected Cloudflare envelope (or exceeded the size cap).
	ErrUnparseable = errors.New("cloudflare: unparseable response")
	// ErrIDMismatch means result.id was not the requested group id.
	ErrIDMismatch = errors.New("cloudflare: result id does not match the requested group")
)

// APIError is a non-2xx response or a 2xx with success:false.
type APIError struct {
	Status   int
	Codes    []int
	Messages []string
}

func (e *APIError) Error() string {
	s := fmt.Sprintf("cloudflare: API error status %d", e.Status)
	for i, m := range e.Messages {
		code := 0
		if i < len(e.Codes) {
			code = e.Codes[i]
		}
		s += fmt.Sprintf("; code %d: %s", code, m)
	}
	return s
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/internal/cfgroup/group.go

# BEGIN-PAYLOAD platform/access/internal/cfgroup/rules.go
payload_rules_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package cfgroup

import (
	"bytes"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

// IsEmailRule reports whether raw is exactly {"email":{"email":"<string>"}}. Anything else is opaque. The returned
// address is as stored (not normalized).
func IsEmailRule(raw json.RawMessage) (string, bool) {
	var outer map[string]json.RawMessage
	if err := json.Unmarshal(raw, &outer); err != nil || len(outer) != 1 {
		return "", false
	}
	inner, ok := outer["email"]
	if !ok {
		return "", false
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(inner, &fields); err != nil || len(fields) != 1 {
		return "", false
	}
	v, ok := fields["email"]
	if !ok {
		return "", false
	}
	var email string
	if err := json.Unmarshal(v, &email); err != nil {
		return "", false
	}
	return email, true
}

// matchKey is the form membership compares: normalized when valid, else trimmed and lowercased.
func matchKey(stored string) string {
	if n, err := NormalizeEmail(stored); err == nil {
		return n
	}
	return strings.ToLower(strings.TrimSpace(stored))
}

// Emails returns the normalized, sorted, unique email include rules.
func Emails(g Group) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, raw := range g.Include {
		if e, ok := IsEmailRule(raw); ok {
			k := matchKey(e)
			if !seen[k] {
				seen[k] = true
				out = append(out, k)
			}
		}
	}
	sort.Strings(out)
	return out
}

// WithEmail returns g with an email rule appended for email (normalized). changed is false when the address is invalid
// or already a member. Other rules and their order are untouched; the input is never aliased.
func WithEmail(g Group, email string) (Group, bool) {
	n, err := NormalizeEmail(email)
	if err != nil {
		return g, false
	}
	for _, raw := range g.Include {
		if e, ok := IsEmailRule(raw); ok && matchKey(e) == n {
			return g, false
		}
	}
	rule, err := json.Marshal(map[string]map[string]string{"email": {"email": n}})
	if err != nil {
		return g, false
	}
	out := g
	out.Include = append(nonNil(g.Include), rule)
	return out, true
}

// WithoutEmail returns g without every email include rule matching email. Other rules and their order are untouched.
func WithoutEmail(g Group, email string) (Group, bool) {
	n, err := NormalizeEmail(email)
	if err != nil {
		return g, false
	}
	kept := make([]json.RawMessage, 0, len(g.Include))
	for _, raw := range g.Include {
		if e, ok := IsEmailRule(raw); ok && matchKey(e) == n {
			continue
		}
		kept = append(kept, raw)
	}
	if len(kept) == len(g.Include) {
		return g, false
	}
	out := g
	out.Include = kept
	return out, true
}

func ruleTypes(raw json.RawMessage) string {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil || len(m) == 0 {
		return "unknown"
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return strings.Join(keys, "+")
}

// Warnings lists what a human should know: non-email include rules (types named) and non-empty exclude/require.
func Warnings(g Group) []string {
	var out []string
	for _, raw := range g.Include {
		if _, ok := IsEmailRule(raw); !ok {
			out = append(out, fmt.Sprintf("include has a non-email rule (%s) that is kept as is", ruleTypes(raw)))
		}
	}
	if len(g.Exclude) > 0 {
		out = append(out, fmt.Sprintf("group has %d exclude rule(s) that are kept as is", len(g.Exclude)))
	}
	if len(g.Require) > 0 {
		out = append(out, fmt.Sprintf("group has %d require rule(s) that are kept as is", len(g.Require)))
	}
	return out
}

// canonical re-encodes raw JSON with sorted object keys and exact numbers.
func canonical(raw json.RawMessage) (string, bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return "", false
	}
	out, err := json.Marshal(v)
	if err != nil {
		return "", false
	}
	return string(out), true
}

func sameRules(a, b []json.RawMessage) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		ca, okA := canonical(a[i])
		cb, okB := canonical(b[i])
		if !okA || !okB || ca != cb {
			return false
		}
	}
	return true
}

func nonEmailRules(rules []json.RawMessage) []json.RawMessage {
	out := []json.RawMessage{}
	for _, raw := range rules {
		if _, ok := IsEmailRule(raw); !ok {
			out = append(out, raw)
		}
	}
	return out
}

// SameExceptEmails is canonical-JSON equality of name, exclude, require and the non-email include rules in order.
func SameExceptEmails(a, b Group) bool {
	sameDefault := a.IsDefault == nil && b.IsDefault == nil ||
		a.IsDefault != nil && b.IsDefault != nil && *a.IsDefault == *b.IsDefault
	return a.Name == b.Name && sameDefault &&
		sameRules(a.Exclude, b.Exclude) &&
		sameRules(a.Require, b.Require) &&
		sameRules(nonEmailRules(a.Include), nonEmailRules(b.Include))
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/internal/cfgroup/rules.go

# BEGIN-PAYLOAD platform/access/internal/hostfs/fs.go
payload_fs_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
// Package hostfs reads and validates the host files the access tools depend on (token dir, state dir, group) through
// an injectable FS, so owner/gid/euid checks are testable without root.
package hostfs

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"strconv"
	"strings"
	"syscall"
)

// MaxFileBytes caps every ReadFile: the host files are tiny, anything bigger is wrong.
const MaxFileBytes = 4096

// Info is the part of a Lstat result the checks need.
type Info struct {
	Mode fs.FileMode // type bits (ModeDir, ModeSymlink), setgid and permission bits
	UID  int
	GID  int
}

// Group is one /etc/group entry.
type Group struct {
	Name    string
	GID     int
	Members []string
}

// FS is every host interaction of this package.
type FS interface {
	Lstat(path string) (Info, error)
	// ReadFile reads at most MaxFileBytes and errors on anything larger.
	ReadFile(path string) ([]byte, error)
	MkdirAll(path string, perm fs.FileMode) error
	Chown(path string, uid, gid int) error
	Chmod(path string, mode fs.FileMode) error
	OpenFile(path string, flag int, perm fs.FileMode) (io.Closer, error)
	Geteuid() int
	// LookupGroup parses /etc/group; found is false when the name is absent.
	LookupGroup(name string) (g Group, found bool, err error)
	// PrimaryGIDs returns the primary gid of every /etc/passwd entry.
	PrimaryGIDs() ([]int, error)
}

// OSFS is the real FS. Root is a test-only path prefix (empty in production); the group and passwd files are read from
// GroupFile/PasswdFile (default /etc/group and /etc/passwd) without cgo.
type OSFS struct {
	Root       string
	GroupFile  string
	PasswdFile string
}

func (o OSFS) p(path string) string { return o.Root + path }

// Lstat never follows a symlink.
func (o OSFS) Lstat(path string) (Info, error) {
	fi, err := os.Lstat(o.p(path))
	if err != nil {
		return Info{}, err
	}
	info := Info{Mode: fi.Mode(), UID: -1, GID: -1}
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		info.UID = int(st.Uid)
		info.GID = int(st.Gid)
	}
	return info, nil
}

// ReadFile refuses to follow a symlink and to read more than MaxFileBytes.
func (o OSFS) ReadFile(path string) ([]byte, error) {
	f, err := os.OpenFile(o.p(path), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if fi, err := f.Stat(); err != nil || !fi.Mode().IsRegular() {
		return nil, errors.New("not a regular file")
	}
	b, err := io.ReadAll(io.LimitReader(f, MaxFileBytes+1))
	if err != nil {
		return nil, err
	}
	if len(b) > MaxFileBytes {
		return nil, fmt.Errorf("larger than %d bytes", MaxFileBytes)
	}
	return b, nil
}

func (o OSFS) MkdirAll(path string, perm fs.FileMode) error { return os.MkdirAll(o.p(path), perm) }
func (o OSFS) Geteuid() int                                 { return os.Geteuid() }

// openNoFollow opens path O_NOFOLLOW (ELOOP on a symlink), non-blocking so a FIFO swapped in cannot hang us, and
// requires a regular file or directory. Chown and Chmod act on the fd, so a symlink swapped in after the caller's
// Lstat can never redirect root's chown/chmod.
func (o OSFS) openNoFollow(path string) (*os.File, error) {
	f, err := os.OpenFile(o.p(path), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	fi, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	if !fi.Mode().IsRegular() && !fi.IsDir() {
		f.Close()
		return nil, fmt.Errorf("%s is not a regular file or directory", path)
	}
	return f, nil
}

func (o OSFS) Chown(path string, uid, gid int) error {
	f, err := o.openNoFollow(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Chown(uid, gid)
}

func (o OSFS) Chmod(path string, mode fs.FileMode) error {
	f, err := o.openNoFollow(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Chmod(mode)
}

func (o OSFS) OpenFile(path string, flag int, perm fs.FileMode) (io.Closer, error) {
	return os.OpenFile(o.p(path), flag|syscall.O_NOFOLLOW, perm)
}

func (o OSFS) LookupGroup(name string) (Group, bool, error) {
	f, err := os.Open(o.p(orDefault(o.GroupFile, "/etc/group")))
	if err != nil {
		return Group{}, false, err
	}
	defer f.Close()
	return parseGroup(f, name)
}

func (o OSFS) PrimaryGIDs() ([]int, error) {
	f, err := os.Open(o.p(orDefault(o.PasswdFile, "/etc/passwd")))
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return parsePasswdGIDs(f)
}

func orDefault(v, d string) string {
	if v == "" {
		return d
	}
	return v
}

// parseGroup returns the first /etc/group entry named name. Malformed lines are skipped.
func parseGroup(r io.Reader, name string) (Group, bool, error) {
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		parts := strings.Split(sc.Text(), ":")
		if len(parts) < 4 || parts[0] != name {
			continue
		}
		gid, err := strconv.Atoi(parts[2])
		if err != nil {
			return Group{}, false, fmt.Errorf("group %s has a malformed gid", name)
		}
		g := Group{Name: name, GID: gid}
		for _, m := range strings.Split(parts[3], ",") {
			if m = strings.TrimSpace(m); m != "" {
				g.Members = append(g.Members, m)
			}
		}
		return g, true, nil
	}
	return Group{}, false, sc.Err()
}

// parsePasswdGIDs returns the primary gid (field 4) of every well-formed /etc/passwd line.
func parsePasswdGIDs(r io.Reader) ([]int, error) {
	var out []int
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		parts := strings.Split(sc.Text(), ":")
		if len(parts) < 4 {
			continue
		}
		if gid, err := strconv.Atoi(parts[3]); err == nil {
			out = append(out, gid)
		}
	}
	return out, sc.Err()
}

// ErrRefused wraps every refusal (missing, loose or malformed host state) so the CLI can map it to exit 3.
var ErrRefused = errors.New("refused")

func refuse(format string, a ...any) error {
	return fmt.Errorf("%w: %s", ErrRefused, fmt.Sprintf(format, a...))
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/internal/hostfs/fs.go

# BEGIN-PAYLOAD platform/access/internal/hostfs/hostfs.go
payload_hostfs_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package hostfs

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"regexp"
	"slices"
	"strings"

	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
)

// Contract constants (shared with the README and the future portal).
const (
	AccessGID    = 64325
	GroupName    = "platform-access"
	TokenDir     = "/etc/platform/access-token"
	TokenFile    = TokenDir + "/token"
	GroupEnvFile = TokenDir + "/group.env"
	StateDir     = "/var/lib/platform/access"
	AuditFile    = StateDir + "/audit.log"
	LockFile     = StateDir + "/access.lock"

	tokenDirMode  = fs.ModeDir | 0o750
	tokenFileMode = fs.FileMode(0o640)
	stateDirMode  = fs.ModeDir | fs.ModeSetgid | 0o770
	stateFileMode = fs.FileMode(0o660)
	typeAndPerms  = fs.ModeType | fs.ModePerm | fs.ModeSetuid | fs.ModeSetgid | fs.ModeSticky

	howTo = "see the Access group section of platform/ingress/README.md for how to create it"
)

// forbiddenGIDs are the gids already used by other platform groups; AccessGID must never be one of them.
var forbiddenGIDs = map[int]bool{64321: true, 64322: true, 64323: true, 64324: true}

var (
	tokenRe = regexp.MustCompile(`^[A-Za-z0-9_-]{20,200}$`)
)

// Config is the validated host configuration. Token is a secret: never log or print it.
type Config struct {
	Token     string
	AccountID string
	GroupID   string
	// AdminGroupID is the optional admins group; empty when absent (or when LoadConfig ignored a bad line).
	AdminGroupID string
}

// Problem is one failed check, rendered as `FAIL <subject>: <reason>`.
type Problem struct {
	Subject string
	Reason  string
}

func (p Problem) String() string { return "FAIL " + p.Subject + ": " + p.Reason }

// checkNode returns "" when path exists with the exact type+mode, uid 0 (when rootOwned) and gid AccessGID.
func checkNode(f FS, path string, want fs.FileMode, rootOwned bool, missing string) string {
	info, err := f.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return missing
	}
	if err != nil {
		return "cannot stat: " + err.Error()
	}
	if info.Mode&fs.ModeSymlink != 0 {
		return "is a symlink, refusing to follow it"
	}
	if got := info.Mode & typeAndPerms; got != want {
		return fmt.Sprintf("mode is %s, want %s", got, want)
	}
	if rootOwned && info.UID != 0 {
		return fmt.Sprintf("owner uid is %d, want 0", info.UID)
	}
	if info.GID != AccessGID {
		return fmt.Sprintf("gid is %d, want %d", info.GID, AccessGID)
	}
	return ""
}

// loadConfig validates the token dir and both files. Reasons never contain file content.
// hard holds the token-dir/file and required-key problems; soft holds only admin-line problems (reported
// only once the required keys parse; empty whenever hard is non-empty).
func loadConfig(f FS) (cfg Config, hard []Problem, soft []Problem) {
	var ps []Problem
	missing := "missing; " + howTo
	if r := checkNode(f, TokenDir, tokenDirMode, true, missing); r != "" {
		return Config{}, []Problem{{TokenDir, r + "; " + howTo}}, nil
	}
	tokenOK, envOK := true, true
	for _, n := range []string{TokenFile, GroupEnvFile} {
		if r := checkNode(f, n, tokenFileMode, true, missing); r != "" {
			ps = append(ps, Problem{n, r + "; " + howTo})
			if n == TokenFile {
				tokenOK = false
			} else {
				envOK = false
			}
		}
	}
	if tokenOK {
		b, err := f.ReadFile(TokenFile)
		tok := strings.TrimSuffix(string(b), "\n")
		switch {
		case err != nil:
			ps = append(ps, Problem{TokenFile, "cannot read: " + err.Error()})
		case !tokenRe.MatchString(tok):
			ps = append(ps, Problem{TokenFile, "must be one line of 20-200 characters from A-Z a-z 0-9 _ -; " + howTo})
		default:
			cfg.Token = tok
		}
	}
	if envOK {
		b, err := f.ReadFile(GroupEnvFile)
		if err != nil {
			ps = append(ps, Problem{GroupEnvFile, "cannot read: " + err.Error()})
		} else {
			h, sf := parseGroupEnv(string(b), &cfg)
			if h != "" {
				ps = append(ps, Problem{GroupEnvFile, h + "; " + howTo})
			}
			for _, r := range sf {
				soft = append(soft, Problem{GroupEnvFile, r + "; " + howTo})
			}
		}
	}
	if len(ps) > 0 {
		cfg.AdminGroupID, soft = "", nil
	}
	return cfg, ps, soft
}

// parseGroupEnv fills cfg from the KEY=value lines. Only the two required keys are hard-validated; every
// other line problem is soft (admin-line problems), returned separately. Reasons never echo file content.
func parseGroupEnv(s string, cfg *Config) (hard string, soft []string) {
	lines := strings.Split(strings.TrimSuffix(s, "\n"), "\n")
	var account, group, admin string
	var seenAccount, seenGroup, seenAdmin bool
	for i, l := range lines {
		switch {
		case strings.HasPrefix(l, "ACCESS_ACCOUNT_ID="):
			if seenAccount {
				return "duplicate ACCESS_ACCOUNT_ID", nil
			}
			seenAccount, account = true, strings.TrimPrefix(l, "ACCESS_ACCOUNT_ID=")
		case strings.HasPrefix(l, "ACCESS_GROUP_ID="):
			if seenGroup {
				return "duplicate ACCESS_GROUP_ID", nil
			}
			seenGroup, group = true, strings.TrimPrefix(l, "ACCESS_GROUP_ID=")
		case strings.HasPrefix(l, "ACCESS_ADMIN_GROUP_ID="):
			if seenAdmin {
				soft = append(soft, "duplicate ACCESS_ADMIN_GROUP_ID")
				continue
			}
			seenAdmin, admin = true, strings.TrimPrefix(l, "ACCESS_ADMIN_GROUP_ID=")
		default:
			soft = append(soft, fmt.Sprintf("unexpected line %d in group.env (only ACCESS_ACCOUNT_ID, ACCESS_GROUP_ID and optionally ACCESS_ADMIN_GROUP_ID are allowed)", i+1))
		}
	}
	switch {
	case !seenAccount:
		return "ACCESS_ACCOUNT_ID is missing", nil
	case !seenGroup:
		return "ACCESS_GROUP_ID is missing", nil
	case !cfgroup.ValidAccountID(account):
		return "ACCESS_ACCOUNT_ID must be 32 lowercase hex characters with no quotes or whitespace", nil
	case !cfgroup.ValidGroupID(group):
		return "ACCESS_GROUP_ID must be a lowercase UUID with no quotes or whitespace", nil
	}
	cfg.AccountID, cfg.GroupID = account, group
	if seenAdmin {
		switch {
		case !cfgroup.ValidGroupID(admin):
			soft = append(soft, "ACCESS_ADMIN_GROUP_ID must be a lowercase UUID with no quotes or whitespace")
		case admin == group:
			soft = append(soft, "ACCESS_ADMIN_GROUP_ID must differ from ACCESS_GROUP_ID")
		}
		if len(soft) == 0 {
			cfg.AdminGroupID = admin
		}
	}
	return "", soft
}

// LoadConfig returns the validated token and ids, or a refusal naming the first hard problem and how to fix it.
// Admin-line (soft) problems are ignored: AdminGroupID stays empty so the CLI keeps working.
func LoadConfig(f FS) (Config, error) {
	cfg, hard, _ := loadConfig(f)
	if len(hard) > 0 {
		return Config{}, refuse("%s: %s", hard[0].Subject, hard[0].Reason)
	}
	return cfg, nil
}

// LoadPortalConfig is LoadConfig plus the admin group id: it refuses on the first hard problem, then the
// first admin-line problem, then a missing ACCESS_ADMIN_GROUP_ID.
func LoadPortalConfig(f FS) (Config, error) {
	cfg, hard, soft := loadConfig(f)
	switch {
	case len(hard) > 0:
		return Config{}, refuse("%s: %s", hard[0].Subject, hard[0].Reason)
	case len(soft) > 0:
		return Config{}, refuse("%s: %s", soft[0].Subject, soft[0].Reason)
	case cfg.AdminGroupID == "":
		return Config{}, refuse("%s: ACCESS_ADMIN_GROUP_ID is missing; the admin portal needs it; %s", GroupEnvFile, howTo)
	}
	return cfg, nil
}

// groupProblems returns why the platform-access group is unusable (empty when fine).
func groupProblems(f FS) []string {
	var out []string
	g, found, err := f.LookupGroup(GroupName)
	switch {
	case err != nil:
		return append(out, "cannot read /etc/group: "+err.Error())
	case !found:
		return append(out, "group is missing; "+howTo)
	case g.GID != AccessGID:
		out = append(out, fmt.Sprintf("gid is %d, want %d", g.GID, AccessGID))
		return out
	}
	if len(g.Members) > 0 {
		out = append(out, "group has members, it must be memberless")
	}
	gids, err := f.PrimaryGIDs()
	if err != nil {
		return append(out, "cannot read /etc/passwd: "+err.Error())
	}
	if slices.Contains(gids, AccessGID) {
		out = append(out, fmt.Sprintf("gid %d is some account's primary group", AccessGID))
	}
	return out
}

// Check runs every read-only validation and returns one Problem per failure (nil when all is well).
func Check(f FS) []Problem {
	_, ps, soft := loadConfig(f)
	ps = append(ps, soft...)
	if r := checkNode(f, StateDir, stateDirMode, true, "missing; run init"); r != "" {
		ps = append(ps, Problem{StateDir, r})
	}
	for _, n := range []string{AuditFile, LockFile} {
		if r := checkNode(f, n, stateFileMode, true, "missing; run init"); r != "" {
			ps = append(ps, Problem{n, r})
		}
	}
	for _, r := range groupProblems(f) {
		ps = append(ps, Problem{"group " + GroupName, r})
	}
	return ps
}

// ensureOwned sets exact ownership and mode whatever the umask was at creation.
func ensureOwned(f FS, path string, mode fs.FileMode) error {
	if err := f.Chown(path, 0, AccessGID); err != nil {
		return fmt.Errorf("chown %s: %w", path, err)
	}
	if err := f.Chmod(path, mode&^fs.ModeType); err != nil {
		return fmt.Errorf("chmod %s: %w", path, err)
	}
	return nil
}

// EnsureStateDir creates or repairs the state dir and its files. It needs root and the platform-access group.
func EnsureStateDir(f FS) error {
	if f.Geteuid() != 0 {
		return refuse("init must run as root")
	}
	g, found, err := f.LookupGroup(GroupName)
	if err != nil {
		return fmt.Errorf("reading /etc/group: %w", err)
	}
	if !found || g.GID != AccessGID {
		return refuse("group %s with gid %d must exist; %s", GroupName, AccessGID, howTo)
	}
	info, err := f.Lstat(StateDir)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		if err := f.MkdirAll(StateDir, 0o700); err != nil {
			return fmt.Errorf("mkdir %s: %w", StateDir, err)
		}
	case err != nil:
		return fmt.Errorf("stat %s: %w", StateDir, err)
	case info.Mode&fs.ModeSymlink != 0 || !info.Mode.IsDir():
		return refuse("%s exists and is not a plain directory; remove it by hand", StateDir)
	}
	if err := ensureOwned(f, StateDir, stateDirMode); err != nil {
		return err
	}
	for _, n := range []string{AuditFile, LockFile} {
		info, err := f.Lstat(n)
		switch {
		case errors.Is(err, fs.ErrNotExist):
			c, err := f.OpenFile(n, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
			if err != nil {
				return fmt.Errorf("create %s: %w", n, err)
			}
			if err := c.Close(); err != nil {
				return fmt.Errorf("close %s: %w", n, err)
			}
		case err != nil:
			return fmt.Errorf("stat %s: %w", n, err)
		case !info.Mode.IsRegular():
			return refuse("%s exists and is not a regular file; remove it by hand", n)
		}
		if err := ensureOwned(f, n, stateFileMode); err != nil {
			return err
		}
	}
	return nil
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/internal/hostfs/hostfs.go

# BEGIN-PAYLOAD platform/access/compose.yaml
payload_compose_yaml() {
  cat <<'PLATFORM_PAYLOAD_EOF'
# Platform admin portal: one container (platform-admin:<source hash>, built on the host by install-admin.sh) on the
# `platform` network only. It publishes no port; the only way to the page is the Traefik route (admin-route.yml.tmpl)
# behind the Access gate. It carries no `platform.app` label (platform infrastructure, not an app).
#
# Host-side inputs (never written here, validated by install-admin.sh). Every mount is a DIRECTORY, never a single
# file: the installer replaces files by temp file + rename, and a single-file bind mount would keep the old inode.
# - /etc/platform/admin-portal holds the portal's copy of admin-access.env (root:64325 0640), read-only.
# - /etc/platform/access-token holds the Cloudflare API token and group.env (root:64325 0750, files 0640), read-only,
#   read through group_add 64325 (the only extra group). The portal reads it once at startup, so the installer
#   recreates the container when the token or group.env changes.
# - /var/lib/platform/access is the access state dir (root:64325 2770), read-write: the portal takes the change lock
#   and appends the audit log there when it adds or removes a member.
#
# Rules this file keeps (platform/access/test_admin_stack.sh enforces them):
# - It stays inside the small YAML subset (block style only) so the tests can read it without a YAML library.
# - Nothing in `environment:` is secret; every secret is a mounted file. GOMEMLIMIT is about 75% of mem_limit.
name: platform-admin

services:
  platform-admin:
    image: platform-admin:${ADMIN_TAG:?ADMIN_TAG must be set}
    pull_policy: never
    container_name: platform-admin
    command:
      - serve
    environment:
      GOMEMLIMIT: 36MiB
      PLATFORM_DOMAIN: ${PLATFORM_DOMAIN:?PLATFORM_DOMAIN must be set}
    volumes:
      - /etc/platform/admin-portal:/etc/platform/admin-portal:ro
      - /etc/platform/access-token:/etc/platform/access-token:ro
      - /var/lib/platform/access:/var/lib/platform/access
    tmpfs:
      - /tmp
    user: "65532:65532"
    group_add:
      - "64325"
    networks:
      - platform
    restart: unless-stopped
    stop_grace_period: 20s
    mem_limit: 48m
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    read_only: true
    healthcheck:
      test:
        - CMD
        - /admin-portal
        - healthcheck
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 30s

networks:
  platform:
    external: true
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/compose.yaml

# BEGIN-PAYLOAD platform/access/admin-route.yml.tmpl
payload_admin_route_yml_tmpl() {
  cat <<'PLATFORM_PAYLOAD_EOF'
# Generated by platform install-admin for the admin portal. Do not edit; ${PLATFORM_DOMAIN} is filled in at install.
# Same shape as the per-app routes platform/deploy/deploy.sh renders: one router, one service with a health check, so a
# stopped portal answers 503 (Cloudflare passes the friendly body through) instead of a 502.
http:
  routers:
    admin:
      rule: Host(`admin.${PLATFORM_DOMAIN}`)
      entryPoints: [web]
      service: admin
  services:
    admin:
      loadBalancer:
        healthCheck:
          path: /healthz
          interval: 5s
          timeout: 3s
        servers:
          - url: http://platform-admin:8080
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/access/admin-route.yml.tmpl

# image_inputs: "<path under platform/access> <payload function>" for every image BUILD INPUT: exactly the files the
# Dockerfile's `build` and `portal-build` stages COPY (plus the Dockerfile and its go.mod/go.sum). compose.yaml and the route
# template are applied, not built into the image, so they are not here; no cmd/access-user source is. The image tag is a hash of exactly these files.
image_inputs() {
  cat <<'LIST'
go.mod payload_go_mod
go.sum payload_go_sum
Dockerfile payload_Dockerfile
cmd/admin-portal/config.go payload_config_go
cmd/admin-portal/guard.go payload_guard_go
cmd/admin-portal/main.go payload_main_go
cmd/admin-portal/mutate.go payload_mutate_go
cmd/admin-portal/pages.go payload_pages_go
cmd/admin-portal/result.go payload_result_go
cmd/admin-portal/server.go payload_server_go
cmd/admin-portal/templates/page.html payload_page_html
cmd/admin-portal/static/portal.css payload_portal_css
cmd/admin-portal/static/portal.js payload_portal_js
internal/platform/access.go payload_access_go
internal/platform/support.go payload_support_go
internal/adminset/adminset.go payload_adminset_go
internal/audit/audit.go payload_audit_go
internal/membership/membership.go payload_membership_go
internal/cfgroup/client.go payload_client_go
internal/cfgroup/email.go payload_email_go
internal/cfgroup/group.go payload_group_go
internal/cfgroup/rules.go payload_rules_go
internal/hostfs/fs.go payload_fs_go
internal/hostfs/hostfs.go payload_hostfs_go
LIST
}

# write_inputs <dir>: write each build input payload under <dir>/<path>.
write_inputs() {
  local dir="$1" path fn
  while read -r path fn; do
    mkdir -p -- "$dir/$(dirname "$path")"
    "$fn" > "$dir/$path"
  done < <(image_inputs)
}

# source_hash <dir>: a short hash of every file below <dir> (names and contents, sorted).
source_hash() {
  ( cd -- "$1" && find . -type f -print0 | sort -z | xargs -0 sha256sum ) | sha256sum | cut -c1-16
}

# builder_ref: the pinned builder image reference (golang:<tag>@sha256:...) read from the embedded Dockerfile.
builder_ref() { payload_Dockerfile | sed -n 's/^FROM \(golang:[^ ]*\) AS build$/\1/p' | head -n 1; }

# prepare_sources: extract the build inputs into $TMP/build and compute the image tag.
prepare_sources() {
  TMP="$(mktemp -d)"
  mkdir -p "$TMP/build"
  write_inputs "$TMP/build"
  ADMIN_TAG="$(source_hash "$TMP/build")"
}

# ---- host inputs: each chk_* prints one line per problem (never a file's content or value) and always returns 0 ----

# file_meta <path>: "<uid>:<gid> <octal mode>".
file_meta() { priv stat -c '%u:%g %a' -- "$1"; }

# chk_node <label> <path> <d|f> <want "uid:gid mode"> [hint]: exact equality of type and owner:gid:mode, symlinks refused.
# Prints the problem and returns 1; returns 0 when fine.
chk_node() {
  local label="$1" p="$2" kind="$3" want="$4" hint="${5:-}" meta
  if priv test -L "$p"; then echo "$label is a symlink: $p (refusing to follow it)"; return 1; fi
  if ! priv test -e "$p"; then echo "$label is missing: $p${hint:+ (run \`$hint\`)}"; return 1; fi
  if [ "$kind" = d ] && ! priv test -d "$p"; then echo "$label is not a directory: $p"; return 1; fi
  if [ "$kind" = f ] && ! priv test -f "$p"; then echo "$label is not a regular file: $p"; return 1; fi
  meta="$(file_meta "$p")" || meta="unreadable"
  [ "$meta" = "$want" ] || { echo "$label uid:gid/mode is '$meta', want '$want'${hint:+ (run \`$hint\`)}"; return 1; }
}

# read_exact <path>: sets RAW to the file's exact bytes (trailing newlines kept) and fails when unreadable or holding a NUL.
read_exact() {
  local size
  RAW="$(priv cat -- "$1" 2>/dev/null && printf x)" || return 1
  RAW="${RAW%x}"
  size="$(priv stat -c '%s' -- "$1" 2>/dev/null)" || return 1
  [ "$size" = "${#RAW}" ] || return 2
}

chk_network() {
  local desc
  desc="$(dk network inspect --format '{{.Driver}} {{.EnableIPv6}}' "$NETWORK" 2>/dev/null)" || { echo "network $NETWORK is missing: run \`make host-ingress HOST=<alias> ARGS=install\` first"; return 0; }
  [ "$desc" = "bridge false" ] || echo "network $NETWORK is '$desc', want 'bridge false' (a bridge with IPv6 off)"
}

# chk_path_kind <label> <path>: a symlink or a non-directory at a directory path fails closed.
chk_path_kind() {
  if priv test -L "$2"; then
    echo "$1 is a symlink: $2 (refusing to follow it)"
  elif priv test -e "$2" && ! priv test -d "$2"; then
    echo "$1 is not a directory: $2"
  fi
}

# chk_file_kind <path>: a directory or symlink where a placed file goes fails closed (mv would move into a directory).
chk_file_kind() {
  if priv test -L "$1"; then
    echo "$1 is a symlink (refusing to replace it; remove it first)"
  elif priv test -d "$1"; then
    echo "$1 is a directory, not a file (remove it first)"
  fi
}

chk_paths() {
  chk_path_kind "install directory" "$INSTALL_DIR"
  chk_path_kind "admin-portal input directory" "$COPY_DIR"
  local p
  for p in "$ROUTE_FILE" "$COPY_FILE" "$INSTALL_DIR/compose.yaml" "$RECORD"; do
    chk_file_kind "$p"
    chk_file_kind "$p.new"
  done
}

# chk_dynamic_dir: the ingress directory (made by install-ingress.sh) must already exist.
chk_dynamic_dir() {
  if priv test -L "$DYNAMIC_DIR" || ! priv test -d "$DYNAMIC_DIR"; then echo "the ingress dynamic directory $DYNAMIC_DIR is missing or not a directory (run \`make host-ingress HOST=<alias> ARGS=install\`)"; fi
}

# chk_domain: sets DOMAIN from ingress.env (exactly one valid PLATFORM_DOMAIN line).
chk_domain() {
  local lines=()
  DOMAIN=""
  if ! priv test -f "$INGRESS_ENV" || priv test -L "$INGRESS_ENV"; then echo "ingress.env is missing or not a regular file: $INGRESS_ENV (run \`make host-ingress HOST=<alias> ARGS=install\`)"; return 0; fi
  mapfile -t lines < <(priv grep '^PLATFORM_DOMAIN=' -- "$INGRESS_ENV" || true)
  if [ "${#lines[@]}" -ne 1 ]; then echo "ingress.env must hold exactly one PLATFORM_DOMAIN= line: $INGRESS_ENV"; return 0; fi
  DOMAIN="${lines[0]#PLATFORM_DOMAIN=}"
  if ! { [ "${#DOMAIN}" -le 253 ] && [[ "$DOMAIN" =~ $DOMAIN_RE ]]; }; then
    echo "PLATFORM_DOMAIN in $INGRESS_ENV is not a valid domain name"
    DOMAIN=""
  fi
}

# chk_regular <label> <path>: a regular, non-empty, non-symlink file.
chk_regular() {
  local label="$1" p="$2"
  if ! priv test -e "$p"; then echo "$label missing: $p"; return 1; fi
  if priv test -L "$p"; then echo "$label is a symlink: $p"; return 1; fi
  if ! priv test -f "$p"; then echo "$label is not a regular file: $p"; return 1; fi
  if ! priv test -s "$p"; then echo "$label is empty: $p"; return 1; fi
}

# chk_env_source <label> <path>: the file holds exactly ACCESS_TEAM_DOMAIN and ACCESS_AUD (values never printed).
chk_env_source() {
  local label="$1" path="$2" raw line team=0 aud=0 bad=0
  chk_regular "$label" "$path" || return 0
  chk_node "$label" "$path" f "0:0 644" || return 0
  raw="$(priv cat -- "$path" 2>/dev/null)" || { echo "cannot read $label: $path"; return 0; }
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    [[ "$line" != \#* ]] || continue
    if [[ "$line" =~ ^ACCESS_TEAM_DOMAIN=[a-z0-9][a-z0-9.-]*$ ]]; then team=$((team + 1))
    elif [[ "$line" =~ ^ACCESS_AUD=[0-9a-f]{64}$ ]]; then aud=$((aud + 1))
    else bad=1; fi
  done <<<"$raw"
  [ "$team" -eq 1 ] && [ "$aud" -eq 1 ] && [ "$bad" -eq 0 ] || echo "$label ($path) must hold exactly ACCESS_TEAM_DOMAIN=<team domain> and ACCESS_AUD=<64 hex> (run \`make host-access-env HOST=<alias>\`)"
}

# aud_of <path>: the ACCESS_AUD value (compared by the caller, never printed).
aud_of() { priv grep -m1 '^ACCESS_AUD=' -- "$1" | cut -d= -f2; }

# chk_aud_distinct: the admin app's aud must differ from the wildcard one (only when both files parse).
chk_aud_distinct() {
  [ -z "$(chk_env_source access.env "$ACCESS_SRC")" ] && [ -z "$(chk_env_source admin-access.env "$ADMIN_SRC")" ] || return 0
  if [ "$(aud_of "$ACCESS_SRC")" = "$(aud_of "$ADMIN_SRC")" ]; then
    echo "admin-access.env carries the wildcard ACCESS_AUD; set ACCESS_ADMIN_AUD to the admin Access app's aud and rerun make host-access-env"
  fi
}

# chk_group: platform-access has gid 64325, no members, and is no account's primary group (as hostfs.groupProblems).
chk_group() {
  local line gid members
  if ! line="$(getent group platform-access 2>/dev/null)"; then
    echo "group platform-access is missing (run \`$HINT_INIT\`)"
    return 0
  fi
  IFS=: read -r _ _ gid members <<<"$line"
  if [ "$gid" != "$ACCESS_GID" ]; then
    echo "group platform-access has gid ${gid//[^0-9]/?}, want $ACCESS_GID"
    return 0
  fi
  [ -z "$members" ] || echo "group platform-access has members, it must be memberless"
  if getent passwd 2>/dev/null | awk -F: -v g="$ACCESS_GID" '$4 == g { found = 1 } END { exit !found }'; then
    echo "gid $ACCESS_GID is some account's primary group"
  fi
}

# chk_token: the token directory, `token` and `group.env` exactly root:64325 0750 / 0640, the token one line of 20-200 characters.
chk_token() {
  local tok
  chk_node "token directory" "$TOKEN_DIR" d "0:$ACCESS_GID 750" "$HINT_INIT" || true
  chk_node "token file" "$TOKEN_FILE" f "0:$ACCESS_GID 640" || return 0
  read_exact "$TOKEN_FILE" || { echo "cannot read the token file $TOKEN_FILE (unreadable or holds a NUL byte)"; return 0; }
  tok="${RAW%$'\n'}"
  [[ "$tok" =~ ^[A-Za-z0-9_-]{20,200}$ ]] || echo "the token file $TOKEN_FILE must be one line of 20-200 characters from A-Z a-z 0-9 _ -"
}

# chk_group_env: group.env mirrors hostfs.parseGroupEnv + LoadPortalConfig (one trailing newline trimmed, none required).
chk_group_env() {
  local line n=0 acct=0 grp=0 adm=0 aval="" gval="" mval=""
  chk_node "group.env" "$GROUP_ENV" f "0:$ACCESS_GID 640" || return 0
  read_exact "$GROUP_ENV" || { echo "cannot read group.env $GROUP_ENV (unreadable or holds a NUL byte)"; return 0; }
  while IFS= read -r line; do
    n=$((n + 1))
    case "$line" in
      ACCESS_ACCOUNT_ID=*) acct=$((acct + 1)); aval="${line#*=}" ;;
      ACCESS_GROUP_ID=*) grp=$((grp + 1)); gval="${line#*=}" ;;
      ACCESS_ADMIN_GROUP_ID=*) adm=$((adm + 1)); mval="${line#*=}" ;;
      *) echo "group.env line $n is unexpected (only ACCESS_ACCOUNT_ID, ACCESS_GROUP_ID and ACCESS_ADMIN_GROUP_ID lines are allowed; no blank or comment lines)" ;;
    esac
  done < <(printf '%s\n' "${RAW%$'\n'}")
  case "$acct" in
    0) echo "group.env: ACCESS_ACCOUNT_ID is missing" ;;
    1) [[ "$aval" =~ ^[0-9a-f]{32}$ ]] || echo "group.env: ACCESS_ACCOUNT_ID must be 32 lowercase hex characters with no quotes or whitespace" ;;
    *) echo "group.env: duplicate ACCESS_ACCOUNT_ID" ;;
  esac
  case "$grp" in
    0) echo "group.env: ACCESS_GROUP_ID is missing" ;;
    1) [[ "$gval" =~ $UUID_RE ]] || echo "group.env: ACCESS_GROUP_ID must be a lowercase UUID with no quotes or whitespace" ;;
    *) echo "group.env: duplicate ACCESS_GROUP_ID" ;;
  esac
  case "$adm" in
    0) echo "group.env: ACCESS_ADMIN_GROUP_ID is missing; the admin portal needs it" ;;
    1)
      if ! [[ "$mval" =~ $UUID_RE ]]; then echo "group.env: ACCESS_ADMIN_GROUP_ID must be a lowercase UUID with no quotes or whitespace"
      elif [ "$grp" -eq 1 ] && [ "$mval" = "$gval" ]; then echo "group.env: ACCESS_ADMIN_GROUP_ID must differ from ACCESS_GROUP_ID"; fi ;;
    *) echo "group.env: duplicate ACCESS_ADMIN_GROUP_ID" ;;
  esac
}

# chk_state: the access state directory and its two files, exact owner:gid:mode.
chk_state() {
  chk_node "state directory" "$STATE_DIR" d "0:$ACCESS_GID 2770" "$HINT_INIT" || true
  chk_node "audit.log" "$AUDIT_FILE" f "0:$ACCESS_GID 660" "$HINT_INIT" || true
  chk_node "access.lock" "$LOCK_FILE" f "0:$ACCESS_GID 660" "$HINT_INIT" || true
}

# chk_disk: free space for a build.
chk_disk() {
  local path="${INSTALL_ADMIN_DISK_PATH:-}" avail
  if [ -z "$path" ]; then
    if [ -d "$ROOT/var/lib/docker" ]; then path="$ROOT/var/lib/docker"; else path="$ROOT/var/lib"; fi
  fi
  avail="$(priv df -Pk -- "$path" 2>/dev/null | awk 'NR == 2 { print $4 }')" || avail=""
  if ! [[ "$avail" =~ ^[0-9]+$ ]]; then echo "cannot read the free disk space of $path"; return 0; fi
  [ "$avail" -ge "$MIN_FREE_KB" ] || echo "free disk space at $path is $((avail / 1024)) MiB, need at least $((MIN_FREE_KB / 1024)) MiB for the image build"
}

# chk_build_network <builder ref> <build dir>: the builder image pulls and `go mod download` reaches the module proxy.
chk_build_network() {
  local ref="$1" dir="$2"
  [ -n "$ref" ] || { echo "cannot read the pinned builder image from the embedded Dockerfile"; return 0; }
  if ! phase pull "$TMP/pull.log" priv timeout "$NET_TIMEOUT" docker pull "$ref"; then
    echo "cannot pull the pinned builder image $ref (registry unreachable?): the image build needs the network"
    tail -n 5 "$TMP/pull.log" 2>/dev/null | sed 's/^/    /' || true
    return 0
  fi
  if ! phase mod-download "$TMP/modproxy.log" priv timeout "$NET_TIMEOUT" docker run --rm -e GOTOOLCHAIN=local -v "$dir:/src:ro" -w /src "$ref" go mod download; then
    echo "\`go mod download\` failed (module proxy unreachable?): the image build needs the network"
    tail -n 5 "$TMP/modproxy.log" 2>/dev/null | sed 's/^/    /' || true
  fi
}

# ctr_problems <name>...: one line per container that is absent, not running or not healthy.
ctr_problems() {
  local name st state health
  for name in "$@"; do
    if ! st="$(dk inspect --format '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$name" 2>/dev/null)"; then
      echo "container $name does not exist"
      continue
    fi
    state="${st%%|*}"
    health="${st#*|}"
    if [ "$state" != "running" ]; then
      echo "$name is $state"
    elif [ "$health" != "healthy" ]; then
      echo "$name is ${health:-without a health status}"
    fi
  done
}

print_instructions() {
  err ""
  err "Prerequisites are installed by their own targets, never here:"
  err "  make host-ingress HOST=<alias> ARGS=install        (the route directory, ingress.env, the platform network)"
  err "  make host-access-env HOST=<alias>                   (access.env; admin-access.env from ACCESS_ADMIN_AUD)"
  err "  make host-access-user HOST=<alias> ARGS=\"init\"      (the platform-access group, state directory and files)"
  err "  the token directory $TOKEN_DIR (token and group.env, root:$ACCESS_GID, 0750 / 0640) is created by hand: see the Access group section of platform/ingress/README.md"
}

# ---- file helpers ----

# place_file <src> <dest> <mode> [gid]: copy, own as root:<gid|root>, chmod, then atomic rename. Reports already/changed.
place_file() {
  local src="$1" dest="$2" mode="$3" gid="${4:-0}"
  if priv test -f "$dest" && ! priv test -L "$dest" && priv cmp -s "$src" "$dest" && [ "$(file_meta "$dest")" = "0:$gid $mode" ]; then
    info "already: $dest"
    return 0
  fi
  # install replaces a pre-planted $dest.new instead of following it, and sets owner and mode in one step.
  priv install -m "$mode" -o root -g "$gid" -- "$src" "$dest.new"
  priv mv -f -T -- "$dest.new" "$dest"
  info "changed: $dest"
  CHANGED=1
}

# ensure_dir <dir> <uid> <gid> <mode>: create when absent, then correct owner and mode of the directory itself only.
ensure_dir() {
  local dir="$1" uid="$2" gid="$3" mode="$4" meta created=0 parent
  if ! priv test -d "$dir"; then
    parent="$(dirname "$dir")"
    priv test -d "$parent" || priv install -d -m 0755 -o root -g root "$parent"
    priv install -d -m 0755 -o root -g root "$dir"
    created=1
  fi
  meta="$(file_meta "$dir")" || meta="unreadable"
  if [ "$meta" = "$uid:$gid $mode" ]; then
    if [ "$created" -eq 1 ]; then info "changed: $dir/"; CHANGED=1; else info "already: $dir/"; fi
    return 0
  fi
  priv chown "$uid:$gid" "$dir"
  priv chmod "$mode" "$dir"
  if [ "$created" -eq 1 ]; then info "changed: $dir/ (created as $uid:$gid $mode)"; else info "changed: $dir/ (was '$meta', now '$uid:$gid $mode')"; fi
  CHANGED=1
}

# render_route <dest>: the route template with ${PLATFORM_DOMAIN} filled in (the value is validated by chk_domain).
render_route() {
  local tmpl
  tmpl="$(payload_admin_route_yml_tmpl)"
  # shellcheck disable=SC2016 # the ${PLATFORM_DOMAIN} placeholder is literal on purpose
  printf '%s\n' "${tmpl//'${PLATFORM_DOMAIN}'/$DOMAIN}" > "$1"
}

# ---- compose helpers ----

compose() { priv env "ADMIN_TAG=$ADMIN_TAG" "PLATFORM_DOMAIN=$DOMAIN" docker compose -p "$PROJECT" -f "$INSTALL_DIR/compose.yaml" "$@"; }

wait_healthy() {
  local deadline problems
  deadline=$((SECONDS + HEALTH_TIMEOUT))
  while :; do
    problems="$(ctr_problems "$ADMIN_CTR")"
    [ -n "$problems" ] || return 0
    if [ "$SECONDS" -ge "$deadline" ]; then
      err "$problems"
      die "the admin portal is not healthy after ${HEALTH_TIMEOUT}s (unhealthy: $(tr '\n' ';' <<<"$problems")); admin.yml is not placed on a first install and inputs.sha256 is not written, so the next install recreates what changed"
    fi
    sleep "$POLL"
  done
}

image_present() { dk image inspect "$1" >/dev/null 2>&1; }

# build_image <ref> <context dir>: bounded build of the portal target with the log kept out of the output unless it fails.
build_image() {
  local ref="$1" dir="$2" log="$TMP/build.log"
  info "building: $ref (up to $((BUILD_TIMEOUT / 60)) minutes)"
  if ! phase build "$log" priv env DOCKER_BUILDKIT=1 timeout "$BUILD_TIMEOUT" docker build --target portal -f "$dir/Dockerfile" --build-arg "VERSION=${ref##*:}" -t "$ref" "$dir"; then
    tail -n 25 "$log" >&2 || true
    die "the build of $ref failed or timed out after $((BUILD_TIMEOUT / 60)) minutes (see the last lines above; a pull or module download error is a network problem, not a payload bug)"
  fi
  info "changed: image $ref"
  CHANGED=1
}

# sha_file <path>: hex sha256 of the file (empty when unreadable); the value is never printed.
sha_file() { priv sha256sum -- "$1" 2>/dev/null | cut -d ' ' -f 1 || true; }

# wanted_record: the three hashes the container was (to be) created with.
wanted_record() { printf 'admin-access.env=%s\ntoken=%s\ngroup.env=%s\n' "$COPY_HASH" "$TOKEN_HASH" "$GROUP_HASH"; }

# ---- install ----

do_install() {
  local problems line have_image=0 cur existed=0 force=()
  require_privilege
  prepare_sources
  image_present "$IMAGE_REPO:$ADMIN_TAG" && have_image=1

  problems="$(chk_network; chk_paths; chk_dynamic_dir; chk_domain; chk_env_source access.env "$ACCESS_SRC"; chk_env_source admin-access.env "$ADMIN_SRC"; chk_aud_distinct; chk_group; chk_token; chk_group_env; chk_state)"
  # Disk space and the build network matter only when a build will run.
  if [ "$have_image" -eq 0 ]; then
    problems+=$'\n'"$(chk_disk)"
    problems+=$'\n'"$(chk_build_network "$(builder_ref)" "$TMP/build")"
  fi
  problems="$(grep -v '^$' <<<"$problems" || true)"
  if [ -n "$problems" ]; then
    while IFS= read -r line; do err "install-admin: $line"; done <<<"$problems"
    print_instructions
    die "preconditions failed; nothing was installed (only the read-only checks, the builder image pull and the module check ran)"
  fi
  # chk_domain ran in a subshell above; read the validated value again here.
  chk_domain >/dev/null

  if [ "$have_image" -eq 1 ]; then info "already: image $IMAGE_REPO:$ADMIN_TAG"; else build_image "$IMAGE_REPO:$ADMIN_TAG" "$TMP/build"; fi

  ensure_dir "$INSTALL_DIR" 0 0 755
  ensure_dir "$COPY_DIR" 0 0 755
  payload_compose_yaml > "$TMP/compose.yaml"
  place_file "$TMP/compose.yaml" "$INSTALL_DIR/compose.yaml" 644
  place_file "$ADMIN_SRC" "$COPY_FILE" 640 "$ACCESS_GID"

  COPY_HASH="$(sha_file "$COPY_FILE")"
  TOKEN_HASH="$(sha_file "$TOKEN_FILE")"
  GROUP_HASH="$(sha_file "$GROUP_ENV")"
  [ -n "$COPY_HASH" ] && [ -n "$TOKEN_HASH" ] && [ -n "$GROUP_HASH" ] || die "cannot hash an input (the copy, the token or group.env)"
  cur="$(priv cat -- "$RECORD" 2>/dev/null || true)"
  # The portal reads its copy, the token and group.env once at startup, so the container is recreated whenever any of them
  # differs from the record of what it was created with. The record is written last, after the route, so a run that failed
  # anywhere before that finds it stale (or absent) and converges. A rerun after a failure that happened after the route
  # was placed recreates the container once (a brief 502/503 behind the live route is accepted).
  if dk inspect --format '{{.Config.Image}}' "$ADMIN_CTR" >/dev/null 2>&1; then existed=1; fi
  if [ "$existed" -eq 1 ] && [ "$cur" != "$(wanted_record)" ]; then force=(--force-recreate "$ADMIN_CTR"); fi
  if ! phase compose-up "$TMP/compose.log" compose up -d --remove-orphans "${force[@]}"; then
    tail -n 25 "$TMP/compose.log" >&2 || true
    die "docker compose up failed"
  fi
  if [ "${#force[@]}" -gt 0 ]; then
    info "changed: $ADMIN_CTR recreated (an input copy changed or no record of a healthy install)"
    CHANGED=1
  fi
  wait_healthy
  # The route goes in only now, so a failed first install never routes to a dead backend. (This order differs from
  # install-status.sh on purpose.)
  render_route "$TMP/admin.yml"
  place_file "$TMP/admin.yml" "$ROUTE_FILE" 644
  wanted_record > "$TMP/inputs.sha256"
  place_file "$TMP/inputs.sha256" "$RECORD" 600
  if [ "$CHANGED" -eq 1 ]; then info "install-admin: done (admin portal healthy and routed)"; fi
  info "next: make host-verify-ingress HOST=<alias> ARGS=\"--domain <domain>\""
}

# ---- status / verify (read-only: only stat, cat, cmp, sha256sum, grep, docker inspect/port/network/image inspect) ----

check_meta() {
  local label="$1" path="$2" want="$3" meta
  if ! priv test -e "$path"; then fail "$label missing: $path"; return 1; fi
  if priv test -L "$path"; then fail "$label is a symlink: $path"; return 1; fi
  meta="$(file_meta "$path")" || meta="unreadable"
  if [ "$meta" = "$want" ]; then pass "$label owner/mode ($meta)"; else fail "$label uid:gid/mode is '$meta', want '$want'"; return 1; fi
}

check_payload() {
  local label="$1" path="$2" fn="$3"
  "$fn" > "$TMP/check.payload"
  if priv test -f "$path" && priv cmp -s "$TMP/check.payload" "$path"; then pass "$label bytes equal the embedded payload"; else fail "$label bytes differ from the embedded payload (run install)"; fi
}

# check_copy <label> <source> <copy>: the copy equals its host source.
check_copy() {
  if priv test -f "$2" && priv test -f "$3" && priv cmp -s "$2" "$3"; then pass "$1 copy equals its source"; else fail "$1 copy ($3) differs from its source ($2) or is missing (run install)"; fi
}

# run_check <label> <fn> [args...]: PASS when the chk function prints nothing, one FAIL per printed problem otherwise.
run_check() {
  local label="$1" probs line
  shift
  probs="$("$@")"
  if [ -z "$probs" ]; then
    pass "$label"
  else
    while IFS= read -r line; do fail "$label: $line"; done <<<"$probs"
  fi
}

# shellcheck disable=SC2329 # invoked by name through run_check
chk_record() {
  local cur
  if ! cur="$(priv cat -- "$RECORD" 2>/dev/null)"; then echo "$RECORD is missing (run install)"; return 0; fi
  [ "$cur" = "$(wanted_record)" ] || echo "an input copy, the token or group.env changed since its container was created (run install, which recreates it)"
}

# insp <fmt>: one docker inspect field of the admin container, or the word inspect-failed.
insp() { dk inspect --format "$1" "$ADMIN_CTR" 2>/dev/null || echo "inspect-failed"; }

# container_checks: the hardening contract, read from the running container (values compared, never printed beyond a sanitised word).
# shellcheck disable=SC2016 # the {{ }} docker templates are literal on purpose
container_checks() {
  local out want
  out="$(insp '{{.Config.Image}}')"
  if [ "$out" = "inspect-failed" ]; then fail "cannot inspect the image of $ADMIN_CTR"
  elif [ "$out" = "$IMAGE_REPO:$ADMIN_TAG" ]; then pass "$ADMIN_CTR runs the image for the current source hash ($ADMIN_TAG)"
  else fail "$ADMIN_CTR runs image '${out//[^A-Za-z0-9_.:-]/?}', want $IMAGE_REPO:$ADMIN_TAG (image tag drift; run install)"; fi
  out="$(dk port "$ADMIN_CTR" 2>/dev/null || true)"
  if [ -z "$out" ]; then pass "$ADMIN_CTR publishes no port"; else fail "$ADMIN_CTR publishes a port"; fi
  out="$(insp '{{range $k, $v := .Config.Labels}}{{$k}}{{"\n"}}{{end}}')"
  if [ "$out" = "inspect-failed" ]; then fail "cannot inspect the labels of $ADMIN_CTR"
  elif grep -qxF "platform.app" <<<"$out"; then fail "$ADMIN_CTR carries the platform.app label (it is infrastructure, not an app)"
  else pass "$ADMIN_CTR carries no platform.app label"; fi
  out="$(insp '{{.HostConfig.ReadonlyRootfs}}')"
  if [ "$out" = "true" ]; then pass "$ADMIN_CTR has a read-only root filesystem"; else fail "$ADMIN_CTR HostConfig.ReadonlyRootfs is '${out//[^A-Za-z0-9-]/?}', want 'true' (read-only root is off; run install)"; fi
  out="$(insp '{{.Config.User}}')"
  if [ "$out" = "65532:65532" ]; then pass "$ADMIN_CTR runs as 65532:65532"; else fail "$ADMIN_CTR Config.User is '${out//[^A-Za-z0-9:-]/?}', want '65532:65532' (user changed; run install)"; fi
  out="$(insp '{{.HostConfig.GroupAdd}}')"
  if [ "$out" = "[$ACCESS_GID]" ]; then pass "$ADMIN_CTR adds exactly group $ACCESS_GID"; else fail "$ADMIN_CTR HostConfig.GroupAdd is not exactly [$ACCESS_GID] (extra or missing group; run install)"; fi
  out="$(insp '{{.HostConfig.Memory}}')"
  if [ "$out" = "50331648" ]; then pass "$ADMIN_CTR memory limit is 48m"; else fail "$ADMIN_CTR memory limit is '${out//[^0-9a-z-]/?}', want 50331648 (48m; run install)"; fi
  out="$(insp '{{range .Mounts}}{{.Source}}|{{.Destination}}|{{.RW}}{{"\n"}}{{end}}' | grep -v '^$' | LC_ALL=C sort || true)"
  want="$(printf '%s\n' "$COPY_DIR|/etc/platform/admin-portal|false" "$TOKEN_DIR|/etc/platform/access-token|false" "$STATE_DIR|/var/lib/platform/access|true" | LC_ALL=C sort)"
  if [ "$out" = "inspect-failed" ]; then fail "cannot inspect the mounts of $ADMIN_CTR"
  elif [ "$out" = "$want" ]; then pass "$ADMIN_CTR mounts exactly the copy (ro), token (ro) and state (rw) directories"
  else fail "$ADMIN_CTR mounts differ from the three directories (copy ro, token ro, state rw; no docker.sock, no single-file mount; run install)"; fi
}

do_checks() {
  local problems line
  check_meta "install directory" "$INSTALL_DIR" "0:0 755" || true
  check_meta "compose.yaml" "$INSTALL_DIR/compose.yaml" "0:0 644" || true
  check_payload "compose.yaml" "$INSTALL_DIR/compose.yaml" payload_compose_yaml
  check_meta "admin-portal input directory" "$COPY_DIR" "0:0 755" || true
  check_meta "admin-access.env copy" "$COPY_FILE" "0:$ACCESS_GID 640" || true
  check_copy "admin-access.env" "$ADMIN_SRC" "$COPY_FILE"
  COPY_HASH="$(sha_file "$COPY_FILE")"
  TOKEN_HASH="$(sha_file "$TOKEN_FILE")"
  GROUP_HASH="$(sha_file "$GROUP_ENV")"
  check_meta "inputs.sha256" "$RECORD" "0:0 600" || true
  run_check "inputs.sha256 matches the input copies" chk_record
  run_check "network $NETWORK" chk_network
  run_check "install paths" chk_paths
  run_check "ingress dynamic directory" chk_dynamic_dir
  run_check "ingress.env" chk_domain
  run_check "access.env" chk_env_source access.env "$ACCESS_SRC"
  run_check "admin-access.env" chk_env_source admin-access.env "$ADMIN_SRC"
  run_check "admin aud differs from the wildcard aud" chk_aud_distinct
  run_check "group platform-access" chk_group
  run_check "token directory and token" chk_token
  run_check "group.env" chk_group_env
  run_check "access state directory" chk_state
  if chk_domain >/dev/null && [ -n "$DOMAIN" ]; then
    render_route "$TMP/admin.yml"
    check_meta "route file" "$ROUTE_FILE" "0:0 644" || true
    if priv test -f "$ROUTE_FILE" && priv cmp -s "$TMP/admin.yml" "$ROUTE_FILE"; then pass "route file equals the rendered template"; else fail "route file $ROUTE_FILE differs from the rendered template or is missing (run install)"; fi
  else
    fail "cannot render the route file: PLATFORM_DOMAIN is missing or invalid in $INGRESS_ENV"
  fi
  problems="$(ctr_problems "$ADMIN_CTR")"
  if [ -z "$problems" ]; then
    pass "$ADMIN_CTR is running and healthy"
  else
    while IFS= read -r line; do fail "$line"; done <<<"$problems"
  fi
  if image_present "$IMAGE_REPO:$ADMIN_TAG"; then pass "image $IMAGE_REPO:$ADMIN_TAG exists"; else fail "image $IMAGE_REPO:$ADMIN_TAG is missing (source hash drift; run install)"; fi
  container_checks
}

do_report() {
  require_privilege
  prepare_sources
  do_checks
  if [ "$FAILURES" -gt 0 ]; then
    printf 'install-admin: %d check(s) failed\n' "$FAILURES"
    [ "$1" = "status" ] || exit 1
  else
    printf 'install-admin: all checks passed\n'
  fi
}

# ---- main ----

main() {
  local cmd="install" host=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      install | status | verify) cmd="$1"; shift ;;
      --host) { [ "$#" -ge 2 ] && [ -n "$2" ]; } || die "missing value for --host" 2; host="$2"; shift 2 ;;
      -h | --help) awk 'NR == 1 { next } /^#/ { print; next } { exit }' "${BASH_SOURCE[0]}"; exit 0 ;;
      *) die "unknown argument: $1" 2 ;;
    esac
  done
  case "$host" in -*) die "refusing option-looking --host: $host" 2 ;; esac
  [[ "$HEALTH_TIMEOUT" =~ ^[0-9]+$ ]] || die "INSTALL_ADMIN_HEALTH_TIMEOUT must be a whole number of seconds" 2
  [[ "$BUILD_TIMEOUT" =~ ^[0-9]+$ ]] || die "INSTALL_ADMIN_BUILD_TIMEOUT must be a whole number of seconds" 2
  [[ "$NET_TIMEOUT" =~ ^[0-9]+$ ]] || die "INSTALL_ADMIN_NET_TIMEOUT must be a whole number of seconds" 2
  [[ "$POLL" =~ ^[0-9]+([.][0-9]+)?$ ]] || die "INSTALL_ADMIN_POLL must be a number of seconds" 2

  if [ -n "$host" ]; then
    exec ssh -o BatchMode=yes -- "$host" "bash -s -- $cmd" < "${BASH_SOURCE[0]}"
  fi

  case "$cmd" in
    install) do_install ;;
    status | verify) do_report "$cmd" ;;
  esac
}

# The tests source this file for its functions (INSTALL_ADMIN_SOURCE_ONLY=1).
# shellcheck disable=SC2317 # the exit is the fallback when the file is executed, not sourced
if [ -n "${INSTALL_ADMIN_SOURCE_ONLY:-}" ]; then return 0 2>/dev/null || exit 0; fi
main "$@"
exit 0
