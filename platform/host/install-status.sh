#!/usr/bin/env bash
# install-status.sh: install and check the status page, its alerter and the host collector (run yourself, not Claude).
#
# Three parts, installed together: a root systemd timer that runs the collector every 30 s (it writes small TSV snapshots
# under /var/lib/platform/status), the page container `platform-status` and the alerter container `platform-alerter` (one
# image, platform-status:<source hash>, built on the host from the embedded sources; Compose project platform-status in
# /opt/platform/status, on the existing `platform` network, no port published, no platform.app label), and the Traefik
# route file /opt/platform/ingress/dynamic/status.yml (rendered from platform/status/route.yml.tmpl with ${PLATFORM_DOMAIN}).
# The Cloudflare Access gate in front of the route is checked separately by `make host-verify-ingress`, not here.
#
# Host-side inputs (you create them; the installer never writes a secret):
#   /etc/platform/ingress.env     PLATFORM_DOMAIN=<domain> (make host-ingress)
#   /etc/platform/access.env      ACCESS_TEAM_DOMAIN= and ACCESS_AUD= (make host-access-env)
#   /var/lib/platform/notifs      the hub key directory, deploy:64324 2750 (make host-data); the four key files are written
#                                 by the notifs exchange. An empty directory is fine: the alerter logs "no key" and sends
#                                 nothing until the key arrives.
#   the `platform` network, the ingress stack (the dynamic/ directory), /var/lib/platform/jobs-status and
#   /var/lib/platform/backup-status (make host-jobs, make host-backup)
# The installer itself creates (as root, explicit owners and modes, never relying on umask):
#   /opt/platform/status                      root:root 0755: collect.sh 0755, compose.yaml 0644, inputs.sha256 0600
#   /var/lib/platform/status                  root:root 0755 (the collector's snapshots)
#   /var/lib/platform/status-state            65532:65532 0755 (the alerter's alerts.tsv)
#   /etc/platform/status-page/                root:root 0755, holding access.env root:65532 0640 (a copy of access.env)
#   the directories (not single files) are what the containers mount, because the installer replaces the copies by
#   temp file + rename and a single-file bind mount would keep the old inode.
#   /etc/systemd/system/platform-status-collect.service and .timer (0644), then daemon-reload and `enable --now` of the timer
#
# The payloads below (BEGIN-PAYLOAD/END-PAYLOAD) are embedded because the host has no checkout: `platform/lint/embed-payloads.sh`
# regenerates them from the tracked sources (`make embed`), and `make lint` fails if they differ. The image tag is a hash of
# the build inputs (Go sources, go.mod, go.sum, Dockerfile, the page template and the two static assets: exactly the files the
# Dockerfile COPYs; never compose.yaml, which `compose up` applies, nor the collector, route or unit files).
# This installer does NOT join the deploy gate (no stamp file is written, check-installer-stamps.sh is unchanged): status is
# a leaf service no deploy depends on, so a stale install is caught by `verify` (and later by host-converge / host-drift).
#
# Usage: install-status.sh [install|status|verify] [--host ALIAS]
#   install   checks every precondition first and reports all problems together; nothing is installed and no mutating
#             docker command runs until they all pass (the builder pull and module check run only when the image is
#             absent). Then it builds the image when absent (20 minute bound), creates the directories, places the files,
#             enables the timer, takes one snapshot when none is fresh, runs `compose up -d`, force-recreates only the
#             container whose input copy changed (tracked in inputs.sha256, which is written only after both containers are
#             healthy, so a half-failed install converges on the next run) and waits up to 90 s for health. Idempotent:
#             a second run with unchanged inputs prints only "already:" lines.
#   status    report every check (PASS/FAIL/WARN), exit 0
#   verify    the same checks, exit 1 on any FAIL. Read-only. Includes the live `-` fields: running app rows with `-` in
#             state or mem_current_b, and `-` in mem_total_kb, pg_conns or app_count of host.tsv.
#   --host    stream this script over one `ssh <alias> bash -s` call (BatchMode, no tty; passwordless sudo needed).
#
# Exit: 0 ok | 1 failed check, wrong state or unusable input | 2 usage error. ssh failures pass through ssh's status.
#
# Test overrides (env, honoured only with INSTALL_STATUS_TESTING=1; otherwise dropped with a warning naming them, never
# their values): INSTALL_STATUS_ROOT (path prefix for every host path), INSTALL_STATUS_SUDO (the privilege prefix),
# INSTALL_STATUS_HEALTH_TIMEOUT / _POLL / _BUILD_TIMEOUT / _NET_TIMEOUT (seconds), INSTALL_STATUS_NOW (epoch seconds),
# INSTALL_STATUS_MIN_FREE_KB, INSTALL_STATUS_DISK_PATH, INSTALL_STATUS_NETWORK. INSTALL_STATUS_SOURCE_ONLY=1 makes the script
# define its functions and return (the tests source it).
set -euo pipefail

export LC_ALL=C
# getent, systemctl and friends live in /usr/sbin, which a non-root ssh user's PATH lacks
export PATH="$PATH:/usr/sbin:/sbin"

if [ "${INSTALL_STATUS_TESTING:-}" != "1" ]; then
  dropped=""
  for v in $(compgen -v INSTALL_STATUS_); do
    unset "$v"
    dropped="$dropped $v"
  done
  if [ -n "$dropped" ]; then echo "WARN: ignoring test overrides without INSTALL_STATUS_TESTING=1:$dropped" >&2; fi
  unset dropped v
fi

# shellcheck disable=SC2034 # maintained by make embed; this installer writes no stamp file (see the header)
readonly INSTALLER_STAMP=0226336b1dc3d63c
readonly JOBS_GID=64324
readonly PAGE_UID=65532
readonly PROJECT="platform-status"
readonly IMAGE_REPO="platform-status"
readonly PAGE_CTR="platform-status"
readonly ALERT_CTR="platform-alerter"
readonly TIMER_UNIT="platform-status-collect.timer"
readonly SERVICE_UNIT="platform-status-collect.service"
readonly DOMAIN_RE='^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'
readonly SNAPSHOT_MAX_AGE=90
NETWORK="${INSTALL_STATUS_NETWORK:-platform}"
[[ "$NETWORK" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || { printf '%s\n' "INSTALL_STATUS_NETWORK must be a Docker network name (letters, digits, _ . -)" >&2; exit 2; }
readonly NETWORK
ROOT="${INSTALL_STATUS_ROOT:-}"
INSTALL_DIR="$ROOT/opt/platform/status"
VAR_DIR="$ROOT/var/lib/platform"
SNAP_DIR="$VAR_DIR/status"
STATE_DIR="$VAR_DIR/status-state"
BACKUP_STATUS_DIR="$VAR_DIR/backup-status"
JOBS_STATUS_DIR="$VAR_DIR/jobs-status"
ETC_DIR="$ROOT/etc/platform"
PAGE_DIR="$ETC_DIR/status-page"
NOTIFS_DIR="$VAR_DIR/notifs"
readonly NOTIFS_KEY_FILES="notifs-key notifs-access-client-id notifs-access-client-secret notifs-base-url"
ACCESS_SRC="$ETC_DIR/access.env"
INGRESS_ENV="$ETC_DIR/ingress.env"
DYNAMIC_DIR="$ROOT/opt/platform/ingress/dynamic"
ROUTE_FILE="$DYNAMIC_DIR/status.yml"
UNIT_DIR="$ROOT/etc/systemd/system"
RECORD="$INSTALL_DIR/inputs.sha256"
HEALTH_TIMEOUT="${INSTALL_STATUS_HEALTH_TIMEOUT:-90}"
POLL="${INSTALL_STATUS_POLL:-2}"
BUILD_TIMEOUT="${INSTALL_STATUS_BUILD_TIMEOUT:-1200}"
NET_TIMEOUT="${INSTALL_STATUS_NET_TIMEOUT:-300}"
MIN_FREE_KB="${INSTALL_STATUS_MIN_FREE_KB:-1048576}"

if [ -n "${INSTALL_STATUS_SUDO+set}" ]; then
  read -r -a SUDO <<<"$INSTALL_STATUS_SUDO"
elif [ "$EUID" -eq 0 ]; then
  SUDO=()
else
  SUDO=(sudo -n)
fi

FAILURES=0
CHANGED=0
UNITS_CHANGED=0
TMP=""
STATUS_TAG=""
DOMAIN=""
ACCESS_HASH=""

info() { printf '%s\n' "$1"; }
err() { printf '%s\n' "$1" >&2; }
pass() { printf 'PASS: %s\n' "$1"; }
warn() { printf 'WARN: %s\n' "$1"; }
fail() { printf 'FAIL: %s\n' "$1"; FAILURES=$((FAILURES + 1)); }
die() { err "install-status: $1"; exit "${2:-1}"; }

# shellcheck disable=SC2329,SC2317 # invoked through the EXIT trap
cleanup() {
  [ -z "$TMP" ] || rm -rf "$TMP"
  return 0
}
trap cleanup EXIT

# priv <cmd...>: run with privilege; stdin is never forwarded (this script may itself be read from stdin).
priv() { "${SUDO[@]}" "$@" </dev/null; }
dk() { priv docker "$@"; }
sc() { priv systemctl "$@"; }

require_privilege() {
  priv true || die "no usable privilege (sudo -n failed). Over --host the account needs passwordless sudo; otherwise copy this script to the host and run it there directly"
}

# ---- embedded payloads (regenerated by platform/lint/embed-payloads.sh; do not edit between the markers) ----

# BEGIN-PAYLOAD platform/status/go.mod
payload_go_mod() {
  cat <<'PLATFORM_PAYLOAD_EOF'
module github.com/gpropersi/apps/platform/status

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
# END-PAYLOAD platform/status/go.mod

# BEGIN-PAYLOAD platform/status/go.sum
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
# END-PAYLOAD platform/status/go.sum

# BEGIN-PAYLOAD platform/status/Dockerfile
payload_Dockerfile() {
  cat <<'PLATFORM_PAYLOAD_EOF'
# Status page and alerter image, built on the host by install-status.sh (tag: platform-status:<source hash>). One
# binary, two containers: the compose file picks the subcommand (`serve` or `alert`).
# Both base images are pinned by multi-arch index digest, so the same pin resolves on amd64 CI and the arm64 Pi; the
# builder digest must equal platform/jobs/Dockerfile's and its tag platform/jobs/GO_VERSION (test_status_stack.sh
# enforces both).
# The COPY list below is hand-kept and names every build file (the Go sources and the three embedded assets); it never
# copies a directory, so nothing else can enter the build context or change the image hash.
FROM golang:1.26.0@sha256:fb612b7831d53a89cbc0aaa7855b69ad7b0caf603715860cf538df854d047b84 AS build
ARG VERSION=dev
ENV GOTOOLCHAIN=local
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY alert.go alerter.go alertstate.go hub.go health.go limits.go main.go model.go parse.go server.go view.go ./
COPY internal/platform/access.go internal/platform/support.go ./internal/platform/
COPY templates/page.html ./templates/
COPY static/status.css static/status.js ./static/
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /status .

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
COPY --from=build /status /status
USER 65532:65532
ENTRYPOINT ["/status"]
CMD ["serve"]
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/Dockerfile

# BEGIN-PAYLOAD platform/status/alert.go
payload_alert_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package main

import (
	"fmt"
	"sort"
	"time"
)

// Rule keys in AlertState.Rules.
const (
	ruleDockerUnknown   = "docker-unknown"
	rulePostgres        = "postgres"
	ruleRedis           = "redis"
	rulePostgresUnknown = "postgres-unknown"
	ruleRedisUnknown    = "redis-unknown"
	ruleStatusDown      = "platform-status"
	ruleMemory          = "memory"
	ruleCollector       = "collector"
	ruleRunner          = "runner"
	ruleBackup          = "backup"
	rulePage            = "page"
)

// alertPrefix starts every alert message.
const alertPrefix = "platform-status: "

// RuleState is the persisted state of one rule: whether it is in the alerted state and how many consecutive bad
// samples it has seen.
type RuleState struct {
	Alerted bool
	Bad     int
}

// AlertState is everything the alerter persists (alerts.tsv, see alertstate.go).
type AlertState struct {
	Apps            map[string]RuleState // per registered app
	Rules           map[string]RuleState // the rule* keys
	LastCollectedAt time.Time            // the collected_at last counted as a sample
	LastOKEnd       time.Time            // end of the last backup run seen with result ok
	FirstSeen       time.Time            // when the backup source was first observed
	Heartbeat       time.Time            // rewritten every tick; read by `status healthcheck alerter`
}

func (s AlertState) clone() AlertState {
	c := s
	c.Apps = make(map[string]RuleState, len(s.Apps))
	for k, v := range s.Apps {
		c.Apps[k] = v
	}
	c.Rules = make(map[string]RuleState, len(s.Rules))
	for k, v := range s.Rules {
		c.Rules[k] = v
	}
	return c
}

// Alert is one message to send: one per state change, never collapsed.
type Alert struct {
	Rule     string // rule key, or "app"
	Key      string // the app name for per-app rules, else the rule key
	Recovery bool
	Message  string    // already prefixed with "platform-status: "
	At       time.Time // the tick's now (the state-change time), set by the alerter before sending; the idempotency key uses it
}

type verdict int

const (
	vNeutral verdict = iota // not a sample of this rule: the counter restarts, the alerted flag stays
	vBad
	vGood
)

type evaluator struct {
	state  AlertState
	alerts []Alert
}

// step applies one sample to a rule. need bad samples in a row enter the alerted state (one alert); a good sample
// while alerted recovers (one recovery); a good sample never alerted sends nothing; neutral restarts the counter
// only.
func (e *evaluator) step(set map[string]RuleState, rule, key string, v verdict, need int, badMsg, goodMsg string) {
	rs, had := set[key]
	switch v {
	case vBad:
		if rs.Bad < need {
			rs.Bad++
		}
		if rs.Bad >= need && !rs.Alerted {
			rs.Alerted = true
			e.alerts = append(e.alerts, Alert{Rule: rule, Key: key, Message: alertPrefix + badMsg})
		}
	case vGood:
		if rs.Alerted {
			e.alerts = append(e.alerts, Alert{Rule: rule, Key: key, Recovery: true, Message: alertPrefix + goodMsg})
		}
		rs = RuleState{}
	case vNeutral:
		rs.Bad = 0
	}
	if rs == (RuleState{}) {
		if had {
			delete(set, key)
		}
		return
	}
	set[key] = rs
}

func (e *evaluator) rule(key string, v verdict, need int, badMsg, goodMsg string) {
	e.step(e.state.Rules, key, key, v, need, badMsg, goodMsg)
}

// Evaluate applies the alert rules to one model at now and returns the next state and the alerts to send. prev is
// never modified. The clock is injected (now), so tests drive time explicitly.
//
// Counting bases: rules fed by the collector snapshot (apps, Postgres, Redis, unknown sources, memory, platform-status)
// count one sample per new collected_at and freeze entirely while the snapshot is stale. The collector, runner and
// backup rules compare against now, and the page /healthz rule counts evaluation ticks. A fresh sample that skips the
// Postgres, Redis, platform-status and per-app rules (docker unknown or a services source error) counts as neutral
// for them: their Bad counters restart and Alerted is kept, so alerts need consecutive bad samples.
func Evaluate(prev AlertState, m Model, now time.Time) (AlertState, []Alert) {
	e := &evaluator{state: prev.clone()}
	s := &e.state
	s.Heartbeat = now.UTC()

	// Rules that read their own files or the clock run on every tick, whatever the snapshot's age.
	staleMsg := "collector stale (no fresh snapshot)"
	if m.StaleReason != "" {
		staleMsg = "collector stale (" + m.StaleReason + ")"
	}
	e.rule(ruleCollector, boolVerdict(m.Stale), 1, staleMsg, "collector recovered (fresh snapshots again)")

	runnerMsg := "jobs runner stale (runner.tsv unreadable)"
	if m.RunnerErr == "" {
		runnerMsg = fmt.Sprintf("jobs runner stale (no heartbeat for %ds)", int(now.Sub(m.Runner.HeartbeatAt).Seconds()))
	}
	e.rule(ruleRunner, boolVerdict(m.runnerStaleAt(now)), 1, runnerMsg, "jobs runner recovered")

	e.backup(m, now)

	switch m.PageHealthz {
	case PageFail:
		e.rule(rulePage, vBad, HealthzSamples, "status page /healthz is failing", "status page /healthz recovered")
	case PageOK:
		e.rule(rulePage, vGood, HealthzSamples, "", "status page /healthz recovered")
	}

	// Collector-fed rules: a new collected_at on a fresh snapshot is one sample; a stale snapshot freezes them.
	if !m.Stale && !m.CollectedAt.Equal(s.LastCollectedAt) {
		e.collectorFed(m)
		s.LastCollectedAt = m.CollectedAt
	}
	return e.state, e.alerts
}

func boolVerdict(bad bool) verdict {
	if bad {
		return vBad
	}
	return vGood
}

func (e *evaluator) backup(m Model, now time.Time) {
	s := &e.state
	if s.FirstSeen.IsZero() {
		s.FirstSeen = now.UTC()
	}
	// An ok end far in the future (clock skew or a bad file) is ignored: it would silence the alert until then.
	if m.LastRunErr == "" && m.LastRun.Result == "ok" && m.LastRun.End.After(s.LastOKEnd) && !m.LastRun.End.After(now.Add(SnapshotStale)) {
		s.LastOKEnd = m.LastRun.End
	}
	origin := s.LastOKEnd
	what := "last ok"
	if origin.IsZero() {
		origin, what = s.FirstSeen, "first seen"
	}
	// Exactly BackupStale does not alert; just over does. A failed last run is Down on the page only: backup alerts
	// for its own failures already.
	age := now.Sub(origin)
	e.rule(ruleBackup, boolVerdict(age > BackupStale), 1,
		fmt.Sprintf("no successful backup in %dh (%s %s)", int(BackupStale.Hours()), what, origin.UTC().Format(time.RFC3339)),
		"backup succeeded again")
}

func (e *evaluator) collectorFed(m Model) {
	s := &e.state

	// Unknown sources and service down rules.
	if m.ServicesErr == "" {
		e.rule(ruleDockerUnknown, boolVerdict(m.DockerUnknown), UnknownSamples,
			"docker unknown (container state could not be read)", "docker readable again")
		// One outage, one alert: while docker is unknown the Postgres, Redis and platform-status rules are not judged.
		if !m.DockerUnknown {
			e.serviceRules(m, SvcPostgres, "Postgres", rulePostgres, rulePostgresUnknown)
			e.serviceRules(m, SvcRedis, "Redis", ruleRedis, ruleRedisUnknown)
			if r, ok := m.service(SvcStatus); ok {
				e.rule(ruleStatusDown, stateVerdict(r.State), DownSamples,
					"platform-status container is down ("+r.Detail+")", "platform-status container recovered")
			}
		}
	}
	// A skipped sample is not a bad one: feed neutral so Bad restarts (Alerted is kept) and "N in a row" stays true.
	if m.ServicesErr != "" || m.DockerUnknown {
		for _, k := range []string{rulePostgres, rulePostgresUnknown, ruleRedis, ruleRedisUnknown, ruleStatusDown} {
			e.rule(k, vNeutral, 1, "", "")
		}
	}

	e.memory(m)

	// Per-app rules need a parsed list; a source error freezes them and prunes nothing.
	if !m.AppsListOK {
		return
	}
	present := make(map[string]bool, len(m.Apps.Val))
	for _, a := range m.Apps.Val {
		present[a.Name] = true
	}
	var gone []string
	for name := range s.Apps {
		if !present[name] {
			gone = append(gone, name)
		}
	}
	sort.Strings(gone)
	for _, name := range gone {
		if s.Apps[name].Alerted {
			e.alerts = append(e.alerts, Alert{Rule: "app", Key: name,
				Message: alertPrefix + name + " no longer registered (was down)"})
		}
		delete(s.Apps, name)
	}
	skipApps := m.DockerUnknown || m.ServicesErr != ""
	names := make([]AppView, len(m.Apps.Val))
	copy(names, m.Apps.Val)
	sort.Slice(names, func(i, j int) bool { return names[i].Name < names[j].Name })
	for _, a := range names {
		v := vNeutral
		switch {
		case a.Health == Down: // RowHealth never returns Down for a "-" state
			v = vBad
		case a.Health == Healthy:
			v = vGood
		}
		if skipApps {
			v = vNeutral // docker or services state unknown: restart the counter, keep Alerted
		}
		e.step(s.Apps, "app", a.Name, v, DownSamples, a.Name+" is down ("+downReason(a)+")", a.Name+" recovered")
	}
}

func downReason(a AppView) string {
	switch {
	case a.State == "absent":
		return "no container"
	case a.State != "running":
		return "container " + a.State
	case a.DockerHealth == "unhealthy":
		return "container unhealthy"
	}
	return "health check failed"
}

func stateVerdict(state string) verdict {
	switch state {
	case SvcDown:
		return vBad
	case SvcUp:
		return vGood
	}
	return vNeutral // "-" is docker or the source unknown, never down
}

func (e *evaluator) serviceRules(m Model, name, label, downKey, unknownKey string) {
	r, ok := m.service(name)
	if !ok { // a parsed services.tsv that lacks the row: the source is unknown (fail closed), never skipped
		r = ServiceRow{Name: name, State: SvcUnknown, Detail: "no row"}
	}
	e.rule(downKey, stateVerdict(r.State), DownSamples, label+" is down ("+r.Detail+")", label+" recovered")
	e.rule(unknownKey, boolVerdict(r.State == SvcUnknown), UnknownSamples,
		label+" unknown (state could not be read)", label+" readable again")
}

func (e *evaluator) memory(m Model) {
	if !m.Memory.OK() {
		e.rule(ruleMemory, vNeutral, MemAlertSamples, "", "")
		return
	}
	pct := m.Memory.Val.UsedPct
	v := vNeutral // between the two thresholds: no flapping
	switch {
	case m.memAbove(MemAlertPct):
		v = vBad
	case m.memBelow(MemClearPct):
		v = vGood
	}
	e.rule(ruleMemory, v, MemAlertSamples,
		fmt.Sprintf("host memory high (%.0f%% used, alert above %d%%)", pct, MemAlertPct),
		fmt.Sprintf("host memory back to normal (%.0f%% used)", pct))
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/alert.go

# BEGIN-PAYLOAD platform/status/alerter.go
payload_alerter_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"time"
)

// AlertConfig is where the alerter reads its inputs and keeps its state.
type AlertConfig struct {
	ServeConfig        // StatusDir, BackupDir, JobsDir (read-only mounts)
	StateDir    string // alerts.tsv lives here (read-write)
	KeyDir      string // the hub key directory (four files, re-read on every send; may be empty)
	PageURL     string // the page's /healthz
	Interval    time.Duration
}

const stateFileName = "alerts.tsv"

// LoadAlertConfig reads the alerter's settings from the environment, with the in-container defaults.
func LoadAlertConfig(getenv func(string) string) (AlertConfig, error) {
	sc, err := LoadServeConfig(getenv)
	if err != nil {
		return AlertConfig{}, err
	}
	def := func(k, d string) string {
		if v := getenv(k); v != "" {
			return v
		}
		return d
	}
	return AlertConfig{
		ServeConfig: sc,
		StateDir:    def("STATUS_STATE_DIR", "/var/lib/platform/status-state"),
		KeyDir:      def("STATUS_KEY_DIR", "/var/lib/platform/notifs"),
		PageURL:     def("STATUS_PAGE_URL", "http://platform-status:8080/healthz"),
		Interval:    AlerterTick,
	}, nil
}

// LoadAlertState reads alerts.tsv. A missing file is an empty state; a corrupt one is logged (the file is named, its
// contents never printed) and also starts empty, so the clocks and counters restart: a delayed alert, never a false
// recovery.
func LoadAlertState(dir string, logf func(string, ...any)) AlertState {
	empty := AlertState{Apps: map[string]RuleState{}, Rules: map[string]RuleState{}}
	b, err := os.ReadFile(filepath.Join(dir, stateFileName))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			logf("state file=%s missing: starting with empty state", stateFileName)
		} else {
			logf("state file=%s unreadable: %v: starting with empty state", stateFileName, err)
		}
		return empty
	}
	s, err := ParseAlertState(b)
	if err != nil {
		logf("state file=%s corrupt: %v: starting with empty state", stateFileName, err)
		return empty
	}
	return s
}

// SaveAlertState writes alerts.tsv atomically (temp file in the same directory, then rename).
func SaveAlertState(dir string, s AlertState) error {
	tmp, err := os.CreateTemp(dir, stateFileName+".tmp-")
	if err != nil {
		return err
	}
	name := tmp.Name()
	ok := false
	defer func() {
		if !ok {
			_ = os.Remove(name)
		}
	}()
	if _, err := tmp.Write(s.Marshal()); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o644); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(name, filepath.Join(dir, stateFileName)); err != nil {
		return err
	}
	ok = true
	return nil
}

// noRedirectClient is the probe client: a redirect is a failure, never a followed 200.
func noRedirectClient() *http.Client {
	return &http.Client{
		Timeout:       HealthzProbeTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// ProbePage GETs the page /healthz; the result feeds the "page failing" rule. Any error or non-200 is PageFail.
func ProbePage(ctx context.Context, client *http.Client, url string) string {
	ctx, cancel := context.WithTimeout(ctx, HealthzProbeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return PageFail
	}
	resp, err := client.Do(req)
	if err != nil {
		return PageFail
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024))
	if resp.StatusCode != http.StatusOK {
		return PageFail
	}
	return PageOK
}

// Alerter is the 30 s loop: read the files, probe the page, Evaluate, send, persist.
type Alerter struct {
	cfg    AlertConfig
	sink   *Hub
	client *http.Client
	now    func() time.Time
	logf   func(string, ...any)
	state  AlertState
	// probe overrides the page probe (tests); nil uses ProbePage.
	probe func(ctx context.Context) string
}

// NewAlerter loads the persisted state and returns the alerter.
func NewAlerter(cfg AlertConfig, sink *Hub, now func() time.Time, logf func(string, ...any)) *Alerter {
	return &Alerter{
		cfg: cfg, sink: sink, client: noRedirectClient(), now: now, logf: logf,
		state: LoadAlertState(cfg.StateDir, logf),
	}
}

// Tick is one evaluation. It never returns an error: a failed state write is logged and retried next tick (the
// heartbeat is then not refreshed, so `status healthcheck alerter` goes unhealthy once it is over 90 s old).
func (a *Alerter) Tick(ctx context.Context) {
	now := a.now().UTC()
	m := BuildModel(LoadSources(a.cfg.ServeConfig), now)
	if a.probe != nil {
		m.PageHealthz = a.probe(ctx)
	} else {
		m.PageHealthz = ProbePage(ctx, a.client, a.cfg.PageURL)
	}

	next, alerts := Evaluate(a.state, m, now)
	a.logDecision(now, m, a.state, next, alerts)
	a.state = next

	// Queue (non-blocking), then persist. A shutdown flushes the queue (RunAlert); only a hard kill between the
	// persist and the post loses an alert (the state then says alerted, so it is not repeated).
	for _, al := range alerts {
		al.At = now
		a.sink.SendAlert(al)
	}
	if err := SaveAlertState(a.cfg.StateDir, a.state); err != nil {
		a.logf("state file=%s write failed: %v: will retry next tick", stateFileName, err)
	}
}

func (a *Alerter) logDecision(now time.Time, m Model, prev, next AlertState, alerts []Alert) {
	age := "-"
	if !m.CollectedAt.IsZero() {
		age = fmt.Sprintf("%ds", int(now.Sub(m.CollectedAt).Seconds()))
	}
	var collected string
	switch {
	case m.Stale:
		collected = "paused (snapshot stale: collector-fed rules frozen)"
	case m.CollectedAt.Equal(prev.LastCollectedAt):
		collected = "awake (same collected_at: no new sample)"
	default:
		collected = "awake (new sample)"
	}
	appsRules := "awake"
	if m.Stale {
		appsRules = "paused (snapshot stale)"
	} else if !m.AppsListOK {
		appsRules = "paused (apps list is a source error)"
	} else if m.DockerUnknown {
		appsRules = "paused (docker unknown)"
	}
	a.logf("tick now=%s collected_at=%s snapshot_age=%s stale=%t collector_fed=%s app_rules=%s page_healthz=%s alerts=%d",
		now.Format(time.RFC3339), m.CollectedAt.UTC().Format(time.RFC3339), age, m.Stale, collected, appsRules, m.PageHealthz, len(alerts))
	keys := make([]string, 0, len(next.Rules))
	for k := range next.Rules {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		r := next.Rules[k]
		a.logf("rule=%s alerted=%t bad=%d", k, r.Alerted, r.Bad)
	}
	names := make([]string, 0, len(next.Apps))
	for k := range next.Apps {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, k := range names {
		r := next.Apps[k]
		a.logf("app=%s alerted=%t bad=%d", k, r.Alerted, r.Bad)
	}
	for _, al := range alerts {
		a.logf("alert rule=%s key=%s recovery=%t", al.Rule, al.Key, al.Recovery)
	}
}

// Run loops until ctx ends, ticking every cfg.Interval.
func (a *Alerter) Run(ctx context.Context) {
	a.safeTick(ctx)
	t := time.NewTicker(a.cfg.Interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			a.safeTick(ctx)
		}
	}
}

// safeTick logs a panic in one tick and keeps the loop going (a repeating panic leaves the heartbeat stale, which
// the container healthcheck reports).
func (a *Alerter) safeTick(ctx context.Context) {
	defer func() {
		if r := recover(); r != nil {
			a.logf("tick panicked: %v", r)
		}
	}()
	a.Tick(ctx)
}

// RunAlert is the `alert` subcommand. A missing key is not an error: the alerter starts, evaluates and persists state,
// logs `no key` and sends nothing until the key files appear (they are re-read on every send).
func RunAlert(ctx context.Context, getenv func(string) string, version string) error {
	cfg, err := LoadAlertConfig(getenv)
	if err != nil {
		return err
	}
	logf := log.Printf
	if _, err := LoadHubConfig(cfg.KeyDir); err != nil {
		logf("notify no key, nothing sent until the key files appear in the key directory")
	}
	sink := NewHub(logf, cfg.KeyDir, nil)
	done := make(chan struct{})
	go func() { sink.Run(ctx); close(done) }()
	a := NewAlerter(cfg, sink, time.Now, logf)
	logf("alert start version=%s interval=%s", version, cfg.Interval)
	a.Run(ctx)
	logf("alert stopping")
	// Deliver what the last tick queued, bounded so a redeploy is not held up.
	fctx, cancel := context.WithTimeout(context.Background(), FlushTimeout)
	defer cancel()
	select {
	case <-done:
	case <-fctx.Done():
	}
	sink.Flush(fctx)
	return nil
}

// HealthcheckAlerter fails when the alerts.tsv heartbeat is missing, unreadable or older than AlerterHeartbeatStale.
func HealthcheckAlerter(dir string, now time.Time) error {
	b, err := os.ReadFile(filepath.Join(dir, stateFileName))
	if err != nil {
		return fmt.Errorf("%s: %w", stateFileName, err)
	}
	s, err := ParseAlertState(b)
	if err != nil {
		return err
	}
	if s.Heartbeat.IsZero() {
		return fmt.Errorf("%s: no heartbeat", stateFileName)
	}
	// Healthy only strictly under AlerterHeartbeatStale; a heartbeat dated that far in the future (clock skew or a
	// corrupt time) fails too, so it can never pass forever.
	if age := now.Sub(s.Heartbeat); age >= AlerterHeartbeatStale || age <= -AlerterHeartbeatStale {
		return fmt.Errorf("%s: heartbeat is %ds old", stateFileName, int(age.Seconds()))
	}
	return nil
}

// HealthcheckPage fails unless the page answers /healthz with 200 within HealthcheckPageTimeout (shorter than the
// alerter's own probe, so the parent deadline below wins inside ProbePage).
func HealthcheckPage(ctx context.Context, url string) error {
	ctx, cancel := context.WithTimeout(ctx, HealthcheckPageTimeout)
	defer cancel()
	if ProbePage(ctx, noRedirectClient(), url) != PageOK {
		return errors.New("page /healthz is not answering 200")
	}
	return nil
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/alerter.go

# BEGIN-PAYLOAD platform/status/alertstate.go
payload_alertstate_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package main

import (
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"
)

// alerts.tsv is the alerter's only persisted state: keyed rows `<kind>\t<key>\t<field>\t<value>`.
//
//	app       <name>  alerted|bad                          per registered app
//	service   <rule>  alerted|bad                          postgres, redis, platform-status, docker-unknown, postgres-unknown, redis-unknown
//	memory    memory  alerted|bad
//	collector collector alerted | last_collected_at
//	runner    runner  alerted|bad
//	backup    backup  alerted | last_ok_end | first_seen
//	page      page    alerted|bad
//	alerter   heartbeat at                                 rewritten every tick, read by `status healthcheck alerter`
//
// A missing file is an empty state. A corrupt one (a truncated or malformed row, an unknown kind, key or field, a
// non-numeric counter, a duplicate row) is an error from ParseAlertState: the caller logs the reason (naming the
// file, never printing its content), starts with an empty state and keeps running, which restarts the clocks and
// counters (a delayed alert, never a false recovery).

// maxBadCounter bounds a persisted counter (the largest real value is a few samples).
const maxBadCounter = 1000

// maxStateBytes bounds alerts.tsv (a few hundred apps at most); a larger file is corrupt.
const maxStateBytes = 1 << 20

// ruleKind maps a Rules key to its alerts.tsv kind.
func ruleKind(key string) (string, bool) {
	switch key {
	case rulePostgres, ruleRedis, rulePostgresUnknown, ruleRedisUnknown, ruleStatusDown, ruleDockerUnknown:
		return "service", true
	case ruleMemory, ruleCollector, ruleRunner, ruleBackup, rulePage:
		return key, true
	}
	return "", false
}

func b01(b bool) string {
	if b {
		return "1"
	}
	return "0"
}

// Marshal renders the state as alerts.tsv content, rows sorted so the file is deterministic.
func (s AlertState) Marshal() []byte {
	var rows []string
	add := func(kind, key, field, value string) {
		rows = append(rows, strings.Join([]string{kind, key, field, value}, "\t"))
	}
	ts := func(kind, key, field string, t time.Time) {
		if !t.IsZero() {
			add(kind, key, field, t.UTC().Format(time.RFC3339))
		}
	}
	rs := func(kind, key string, r RuleState) {
		add(kind, key, "alerted", b01(r.Alerted))
		add(kind, key, "bad", strconv.Itoa(r.Bad))
	}
	for name, r := range s.Apps {
		rs("app", name, r)
	}
	for key, r := range s.Rules {
		if kind, ok := ruleKind(key); ok {
			rs(kind, key, r)
		}
	}
	ts("collector", ruleCollector, "last_collected_at", s.LastCollectedAt)
	ts("backup", ruleBackup, "last_ok_end", s.LastOKEnd)
	ts("backup", ruleBackup, "first_seen", s.FirstSeen)
	ts("alerter", "heartbeat", "at", s.Heartbeat)
	sort.Strings(rows)
	if len(rows) == 0 {
		return nil
	}
	return []byte(strings.Join(rows, "\n") + "\n")
}

// ParseAlertState parses alerts.tsv content. Empty content (or nil, a missing file) is an empty state.
func ParseAlertState(data []byte) (AlertState, error) {
	s := AlertState{Apps: map[string]RuleState{}, Rules: map[string]RuleState{}}
	if len(data) > maxStateBytes {
		return s, fmt.Errorf("alerts.tsv: file too large")
	}
	seen := map[string]bool{}
	for i, line := range splitLines(data) {
		c := strings.Split(line, "\t")
		if len(c) != 4 {
			return AlertState{Apps: map[string]RuleState{}, Rules: map[string]RuleState{}}, fmt.Errorf("alerts.tsv line %d: want 4 columns, have %d", i+1, len(c))
		}
		if err := s.applyRow(c[0], c[1], c[2], c[3], seen); err != nil {
			return AlertState{Apps: map[string]RuleState{}, Rules: map[string]RuleState{}}, fmt.Errorf("alerts.tsv line %d: %w", i+1, err)
		}
	}
	return s, nil
}

func (s *AlertState) applyRow(kind, key, field, value string, seen map[string]bool) error {
	id := kind + "\t" + key + "\t" + field
	if seen[id] {
		return fmt.Errorf("duplicate row")
	}
	seen[id] = true
	setTime := func(dst *time.Time) error {
		t, err := parseTime(value, false)
		if err != nil {
			return fmt.Errorf("%s is not a UTC time", field) // never echo the value: the file's content stays out of logs
		}
		*dst = t
		return nil
	}
	setRule := func(m map[string]RuleState) error {
		r := m[key]
		switch field {
		case "alerted":
			switch value {
			case "0":
				r.Alerted = false
			case "1":
				r.Alerted = true
			default:
				return fmt.Errorf("alerted is not 0 or 1")
			}
		case "bad":
			n, err := strconv.Atoi(value)
			if err != nil || n < 0 || n > maxBadCounter {
				return fmt.Errorf("bad counter is not a small number")
			}
			r.Bad = n
		default:
			return fmt.Errorf("unknown field")
		}
		m[key] = r
		return nil
	}
	switch kind {
	case "app":
		if !appNameRE.MatchString(key) {
			return fmt.Errorf("invalid app name")
		}
		return setRule(s.Apps)
	case "alerter":
		if key != "heartbeat" || field != "at" {
			return fmt.Errorf("unknown alerter row")
		}
		return setTime(&s.Heartbeat)
	case "collector":
		if key == ruleCollector && field == "last_collected_at" {
			return setTime(&s.LastCollectedAt)
		}
	case "backup":
		if key == ruleBackup && field == "last_ok_end" {
			return setTime(&s.LastOKEnd)
		}
		if key == ruleBackup && field == "first_seen" {
			return setTime(&s.FirstSeen)
		}
	}
	if k, ok := ruleKind(key); !ok || k != kind {
		return fmt.Errorf("unknown kind or key")
	}
	return setRule(s.Rules)
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/alertstate.go

# BEGIN-PAYLOAD platform/status/hub.go
payload_hub_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// The hub sender mirrors platform/jobs/internal/notify (Go's internal rule keeps that package out of reach) minus the
// collapse, which the alerter never had: it delivers the alerter's state-change alerts to the notifs hub as the platform
// sender `apps_platform`, channel `status`. There is no webhook path and no fallback: a missing key sends nothing
// (logged), a hub outage retries a few times and then drops with a log line. The key, the Access client secret and the
// base URL never reach a log or a message, and a failed post never stops the next delivery.

const (
	// PostTimeout bounds one hub request.
	PostTimeout = 10 * time.Second
	// MaxBody is the longest display body sent, in bytes (the hub's display.body limit).
	MaxBody = 4000
	// HubTitle is the display title of every message.
	HubTitle = "platform-status"
	// HubAppID and HubChannel identify the sender to the hub.
	HubAppID   = "apps_platform"
	HubChannel = "status"

	// Key files inside the key directory (the platform-notifs-key helper writes exactly these four).
	keyFile      = "notifs-key"
	clientIDFile = "notifs-access-client-id"
	secretFile   = "notifs-access-client-secret"
	baseURLFile  = "notifs-base-url"

	maxKeyLen    = 200
	maxReplyBody = 1 << 20
	queueLen     = 64
	maxRetries   = 3
)

// backoffs are the waits before retry 1, 2 and 3 (the same idempotency key is reused).
var backoffs = [maxRetries]time.Duration{5 * time.Second, 30 * time.Second, 30 * time.Second}

// ErrUnconfigured means a key file is missing or empty (or the base URL is not an absolute https URL). No request is
// made.
var ErrUnconfigured = errors.New("hub is not configured")

// HubConfig is what the four key files hold right now.
type HubConfig struct {
	Key, ClientID, ClientSecret, BaseURL string
}

func (c HubConfig) host() string {
	u, err := url.Parse(c.BaseURL)
	if err != nil {
		return ""
	}
	return u.Host
}

// secrets are the values masked out of every log line and body.
func (c HubConfig) secrets() []string {
	return []string{c.Key, c.ClientID, c.ClientSecret, c.BaseURL, c.host()}
}

// LoadHubConfig reads the four files from dir. Any missing or empty file is ErrUnconfigured.
func LoadHubConfig(dir string) (HubConfig, error) {
	read := func(name string) string {
		b, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			return ""
		}
		return strings.TrimSpace(string(b))
	}
	c := HubConfig{Key: read(keyFile), ClientID: read(clientIDFile), ClientSecret: read(secretFile), BaseURL: read(baseURLFile)}
	if c.Key == "" || c.ClientID == "" || c.ClientSecret == "" || c.BaseURL == "" {
		return HubConfig{}, ErrUnconfigured
	}
	u, err := url.Parse(c.BaseURL)
	if err != nil || u.Host == "" || u.Scheme != "https" {
		return HubConfig{}, ErrUnconfigured
	}
	c.BaseURL = strings.TrimRight(c.BaseURL, "/")
	return c, nil
}

// HubReply is the part of the hub's answer the sender looks at.
type HubReply struct {
	Status     int
	RetryAfter string
	Body       []byte
}

// PostFunc sends one JSON body to POST {base}/v1/messages with cfg's credentials. A transport failure is an error.
type PostFunc func(ctx context.Context, cfg HubConfig, body []byte) (HubReply, error)

type hubItem struct {
	text string
	idem string
}

// Hub is the alert sink. SendAlert never blocks: a message is queued and Run delivers it.
type Hub struct {
	logf   func(format string, args ...any)
	keyDir string
	post   PostFunc
	out    chan hubItem
	// after is the wait source for backoffs and the post timeout (tests replace it with a fake clock).
	after func(time.Duration) <-chan time.Time
}

// NewHub returns a Hub that reads credentials from keyDir on every send and posts over client (nil gets a plain
// client). Redirects are never followed whatever the client says.
func NewHub(logf func(string, ...any), keyDir string, client *http.Client) *Hub {
	c := http.Client{}
	if client != nil {
		c = *client
	}
	c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return NewHubWithPost(logf, keyDir, func(ctx context.Context, cfg HubConfig, body []byte) (HubReply, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.BaseURL+"/v1/messages", bytes.NewReader(body))
		if err != nil {
			return HubReply{}, errors.New("build request failed")
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
		req.Header.Set("Authorization", "Bearer "+cfg.Key)
		req.Header.Set("CF-Access-Client-Id", cfg.ClientID)
		req.Header.Set("CF-Access-Client-Secret", cfg.ClientSecret)
		resp, err := c.Do(req)
		if err != nil {
			return HubReply{}, err // the caller masks the text: a transport error names the URL
		}
		defer resp.Body.Close()
		data, _ := io.ReadAll(io.LimitReader(resp.Body, maxReplyBody))
		return HubReply{Status: resp.StatusCode, RetryAfter: resp.Header.Get("Retry-After"), Body: data}, nil
	})
}

// NewHubWithPost returns a Hub that delivers through post (tests).
func NewHubWithPost(logf func(string, ...any), keyDir string, post PostFunc) *Hub {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	return &Hub{logf: logf, keyDir: keyDir, post: post, out: make(chan hubItem, queueLen), after: time.After}
}

// sanitize makes s safe for the hub body: invalid UTF-8 becomes "?", control characters other than LF become a space,
// every secret value is replaced by ***, and the text is cut by bytes at a rune boundary to MaxBody.
func sanitize(s string, secrets []string) string {
	s = strings.ToValidUTF8(s, "?")
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) && r != '\n' {
			return ' '
		}
		return r
	}, s)
	s = maskValues(s, secrets)
	s = strings.TrimSpace(s)
	if len(s) > MaxBody {
		cut := MaxBody
		for cut > 0 && !utf8.RuneStart(s[cut]) {
			cut--
		}
		s = s[:cut]
	}
	if s == "" {
		return "(no text)"
	}
	return s
}

// maskValues replaces each non-empty secret (longest first, so a URL is masked before its host) with ***.
func maskValues(s string, secrets []string) string {
	list := make([]string, 0, len(secrets))
	for _, v := range secrets {
		if v != "" {
			list = append(list, v)
		}
	}
	sort.Slice(list, func(i, j int) bool { return len(list[i]) > len(list[j]) })
	for _, v := range list {
		s = strings.ReplaceAll(s, v, "***")
	}
	return s
}

// idemPart makes one idempotency-key component safe: bytes outside [A-Za-z0-9._:-] become "_".
func idemPart(s string) string {
	b := []byte(s)
	for i, c := range b {
		ok := c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '.' || c == '_' || c == ':' || c == '-'
		if !ok {
			b[i] = '_'
		}
	}
	return string(b)
}

// idemKey is status:<rule>:<key>:<recovery|alert>:<unix seconds of the state change>, every component sanitised and
// the whole cut to 200 (the tail, which carries the kind and the time, is kept).
func idemKey(al Alert) string {
	kind := "alert"
	if al.Recovery {
		kind = "recovery"
	}
	k := strings.Join([]string{"status", idemPart(al.Rule), idemPart(al.Key), kind, strconv.FormatInt(al.At.Unix(), 10)}, ":")
	if len(k) > maxKeyLen {
		const tail = 60
		k = k[:maxKeyLen-tail] + k[len(k)-tail:]
	}
	return k
}

// SendAlert queues one state-change alert (never collapsed). The idempotency key is built here, once, from the tick's
// time, so every retry reuses it. A full queue drops the message and logs it.
func (h *Hub) SendAlert(al Alert) {
	if al.At.IsZero() {
		// a caller that forgot the state-change time must not key every alert of a rule to year 1 (the hub would
		// de-duplicate them all)
		al.At = time.Now().UTC()
	}
	msg := al.Message
	if !strings.HasPrefix(msg, alertPrefix) {
		msg = alertPrefix + msg
	}
	select {
	case h.out <- hubItem{text: msg, idem: idemKey(al)}:
	default:
		h.logf("notify dropped queue_full=%d", queueLen)
	}
}

// Run delivers queued messages until ctx ends. A shutdown does not abort a delivery already started (the delivery runs
// on a context detached from ctx), so one in a retry loop can outlast the shutdown by up to the whole retry budget
// (about 105 s). The real bound is RunAlert's: it waits FlushTimeout (8 s) for Run, then calls Flush and exits, so a
// delivery still retrying at that point is abandoned with the process.
func (h *Hub) Run(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case it := <-h.out:
			h.deliver(context.WithoutCancel(ctx), it)
		}
	}
}

// Flush delivers what is still queued, bounded by ctx; messages left when ctx ends are logged as dropped (with the
// count). RunAlert calls it after Run returns on shutdown, so an alert queued in the last tick is not lost to a redeploy.
func (h *Hub) Flush(ctx context.Context) {
	dropped := 0
	for {
		select {
		case it := <-h.out:
			if ctx.Err() != nil {
				dropped++
				continue
			}
			h.deliver(ctx, it)
		default:
			if dropped > 0 {
				h.logf("notify dropped at shutdown count=%d", dropped)
			}
			return
		}
	}
}

// deliver sends one message with bounded retries. It never panics out and never logs a key, URL or body.
func (h *Hub) deliver(ctx context.Context, it hubItem) {
	var cfg HubConfig
	defer func() {
		if r := recover(); r != nil {
			h.logf("notify dropped reason=post_panicked err=%q", sanitize(fmt.Sprint(r), cfg.secrets()))
		}
	}()
	cfg, err := LoadHubConfig(h.keyDir)
	if err != nil {
		h.logf("notify no key, nothing sent")
		return
	}
	retries := 0
	reread := false
	// retry waits for the next backoff (or the Retry-After if smaller); false means give up.
	retry := func(reason string, ra time.Duration) bool {
		if retries >= maxRetries {
			h.logf("notify dropped reason=%s retries_exhausted=%d", reason, maxRetries)
			return false
		}
		wait := backoffs[retries]
		if ra >= 0 && ra < wait {
			wait = ra
		}
		retries++
		h.logf("notify retry reason=%s attempt=%d wait=%s", reason, retries, wait)
		select {
		case <-h.after(wait):
			return true
		case <-ctx.Done():
			h.logf("notify dropped reason=shutdown")
			return false
		}
	}
	for {
		body, err := json.Marshal(map[string]any{
			"app_id":          HubAppID,
			"channel":         HubChannel,
			"idempotency_key": it.idem,
			"payload":         map[string]any{},
			"display":         map[string]string{"title": HubTitle, "body": sanitize(it.text, cfg.secrets())},
		})
		if err != nil {
			h.logf("notify dropped reason=marshal_failed")
			return
		}
		start := time.Now()
		rep, err := h.attempt(ctx, cfg, body)
		dur := time.Since(start).Milliseconds()
		if err != nil {
			if ctx.Err() != nil {
				h.logf("notify dropped reason=shutdown")
				return
			}
			if !retry("post_failed err="+strconv.Quote(sanitize(err.Error(), cfg.secrets())), -1) {
				return
			}
			continue
		}
		st := rep.Status
		switch {
		case st >= 200 && st < 300:
			if unrouted(rep.Body) {
				h.logf("notify unrouted status=%d", st)
			} else {
				h.logf("notify post rc=ok status=%d dur=%dms", st, dur)
			}
			return
		case st >= 300 && st < 400:
			h.logf("notify dropped reason=access rejected status=%d", st)
			return
		case st == http.StatusUnauthorized:
			if reread {
				h.logf("notify dropped reason=key rejected status=%d", st)
				return
			}
			reread = true
			fresh, err := LoadHubConfig(h.keyDir)
			if err != nil {
				h.logf("notify no key, nothing sent")
				return
			}
			cfg = fresh
		case st == http.StatusRequestTimeout || st >= 500:
			if !retry(fmt.Sprintf("status=%d", st), -1) {
				return
			}
		case st == http.StatusTooManyRequests:
			ra, has := retryAfter(rep.RetryAfter)
			if !has {
				h.logf("notify dropped reason=rate limited status=%d", st)
				return
			}
			if !retry(fmt.Sprintf("status=%d", st), ra) {
				return
			}
		default:
			h.logf("notify dropped reason=rejected status=%d", st)
			return
		}
	}
}

// attempt makes one request bounded by PostTimeout.
func (h *Hub) attempt(ctx context.Context, cfg HubConfig, body []byte) (HubReply, error) {
	pctx, cancel := context.WithCancel(ctx)
	defer cancel()
	deadline := h.after(PostTimeout)
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-deadline:
			cancel()
		case <-done:
		}
	}()
	return h.post(pctx, cfg, body)
}

// retryAfter parses a Retry-After in seconds. has is false when the header is absent; an unreadable value counts as
// present and waits the full backoff (-1).
func retryAfter(v string) (time.Duration, bool) {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0, false
	}
	secs, err := strconv.Atoi(v)
	if err != nil || secs < 0 {
		return -1, true
	}
	if secs > 3600 {
		secs = 3600 // clamped again to the backoff by the caller; keeps Duration math safe
	}
	return time.Duration(secs) * time.Second, true
}

// unrouted reports whether a 2xx answer says the message matched no route (accepted, but not delivered).
func unrouted(body []byte) bool {
	var r struct {
		Status  string `json:"status"`
		Message struct {
			Status string `json:"status"`
		} `json:"message"`
	}
	if json.Unmarshal(body, &r) != nil {
		return false
	}
	return r.Status == "unrouted" || r.Message.Status == "unrouted"
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/hub.go

# BEGIN-PAYLOAD platform/status/health.go
payload_health_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package main

import (
	"fmt"
	"time"
)

// Health is the closed set of five states an app or platform row can be in.
type Health string

const (
	Healthy  Health = "Healthy"
	Degraded Health = "Degraded"
	Down     Health = "Down"
	Stale    Health = "Stale"
	Unknown  Health = "Unknown"
)

// problemRank orders rows problems first: Down, Unknown, Stale, Degraded, Healthy. An unrecognised value ranks
// first (never hidden at the bottom).
func problemRank(h Health) int {
	switch h {
	case Down:
		return 1
	case Unknown:
		return 2
	case Stale:
		return 3
	case Degraded:
		return 4
	case Healthy:
		return 5
	}
	return 0
}

// recognisedStates are the docker container states (plus absent) the collector can write for an app; "-" is the
// separate unknown marker.
var recognisedStates = map[string]bool{
	"created": true, "running": true, "restarting": true, "removing": true, "paused": true, "exited": true,
	"dead": true, "absent": true,
}

func recognisedHealth(s string) bool {
	switch s {
	case "healthy", "unhealthy", "starting", "none", "-":
		return true
	}
	return false
}

func recognisedProbe(s string) bool {
	switch s {
	case "ok", "fail", "na", "-":
		return true
	}
	return false
}

// RowHealth evaluates one app row by rules (2) to (7) of the health model, first match wins; rule (1), Stale, is
// applied by the caller. It never defaults to Healthy.
func RowHealth(r AppRow) Health {
	// (2) Unknown when any of the three health fields is unparsable or unrecognised ("-" is a recognised unknown
	// marker, handled only by rule 7).
	if (r.State != "-" && !recognisedStates[r.State]) || !recognisedHealth(r.DockerHealth) || !recognisedProbe(r.Probe) {
		return Unknown
	}
	// A "-" state means docker could not be read for this row: Unknown, never Down (rule 7), whatever else it says.
	if r.State == "-" {
		return Unknown
	}
	// (3) Down: a recognised docker state other than running, absent, or an unhealthy container.
	if r.State != "running" || r.DockerHealth == "unhealthy" {
		return Down
	}
	// (4) Degraded: running and still starting, whatever the probe says (a starting container never alerts).
	if r.DockerHealth == "starting" {
		return Degraded
	}
	// (5) Down when the collector's own probe failed.
	if r.Probe == "fail" {
		return Down
	}
	// (6) Healthy only when running, not unhealthy (none = no healthcheck defined) and the probe condition holds.
	if (r.DockerHealth == "healthy" || r.DockerHealth == "none") && (r.Probe == "ok" || r.Probe == "na") {
		return Healthy // state is running here: every other state returned above
	}
	// (7) Unknown for everything else, including state "-" or probe "-".
	return Unknown
}

// Section is one card of the page: a value or a source error, with the time its data is as of. Stale marks a
// section whose snapshot is older than SnapshotStale.
type Section[T any] struct {
	Val   T
	Err   string
	AsOf  time.Time
	Stale bool
}

// OK reports whether the section has a value.
func (s Section[T]) OK() bool { return s.Err == "" }

// AppView is one app row of the page.
type AppView struct {
	Name          string
	Health        Health
	LastSeen      string // "last seen Down at 14:03" on a Stale row, else empty
	State         string
	DockerHealth  string
	Probe         string
	NoHealthCheck bool // probe=na: the app declares no health_path, the page notes it
	Tag           string
	DeployedAt    string
	MemCurrent    Opt
	MemCap        Opt
	NearCap       bool
	Hostname      string
	DisplayName   string
	NotifsAppID   string
	Runs          []Run // newest first, at most RunsPerApp
}

// PlatformRow is one platform row: Postgres, Redis, jobs runner, page, alerter or collector.
type PlatformRow struct {
	Name   string
	Health Health
	Detail string
}

// MemoryView is the host memory block.
type MemoryView struct {
	TotalKB, AvailKB int64
	UsedPct          float64
	High             bool // above MemAlertPct
}

// BackupView is the backup block.
type BackupView struct {
	Last   LastRun
	Age    time.Duration // since the last run ended
	Health Health        // Healthy (ok within BackupStale), Down (failed, or ok but older than BackupStale)
}

// JobsView is the jobs block.
type JobsView struct {
	Jobs []JobRow
}

// PgBouncer is the connection-pooler notice.
type PgBouncer struct {
	Show   bool
	Reason string
}

// Model is everything the page shows and the alerter evaluates, built from the snapshot files and the existing
// backup and jobs files at one moment.
type Model struct {
	Now         time.Time
	CollectedAt time.Time // zero when host.tsv is unreadable
	Stale       bool      // the snapshot is older than SnapshotStale, or unreadable
	StaleReason string
	Host        Host // valid only when HostOK
	HostOK      bool

	Apps     Section[[]AppView]
	Platform Section[[]PlatformRow]
	Memory   Section[MemoryView]
	Backup   Section[BackupView]
	Jobs     Section[JobsView]
	RunsErr  string // the run history failed to parse (per-app Runs are empty)
	// BackupNever and JobsNever: the source file does not exist yet, which the page shows as neutral, not an error.
	BackupNever, JobsNever bool
	PgBouncer              PgBouncer

	// Raw parsed sources the alert state machine reads (each with its own error, empty when it parsed).
	Services    []ServiceRow
	ServicesErr string
	Runner      Runner
	RunnerErr   string
	LastRun     LastRun
	LastRunErr  string
	// AppsListOK is true only for a parsed apps list whose line count equals host.tsv app_count (the List-source
	// rule); the per-app alert rules and the vanished-app prune run only then.
	AppsListOK bool
	// DockerUnknown is the one docker-unknown predicate: both docker-derived service rows are "-".
	DockerUnknown bool
	// PageHealthz is the alerter's own probe of the page /healthz for this tick: "", PageOK or PageFail ("" means
	// not probed and the rule is skipped).
	PageHealthz string
}

// PageHealthz values.
const (
	PageOK   = "ok"
	PageFail = "fail"
)

// Src is one raw input file: its content, or the error that stopped it being read, and its modification time.
type Src struct {
	Data    []byte
	Err     error
	ModTime time.Time
}

// Sources are the raw input files of one model build. Runs holds each runs-*.tsv file's content.
type Sources struct {
	Host, Apps, Services, LastRun, Jobs, Runner Src
	Runs                                        []Src
}

func srcErr(name string, s Src) string {
	if s.Err != nil {
		return sanitizeText(fmt.Sprintf("%s: %v", name, s.Err), 120)
	}
	if len(s.Data) > maxSourceBytes {
		return name + ": file too large"
	}
	return ""
}

// BuildModel parses the sources and applies the health rules at now. Each source that fails to parse degrades only
// its own section.
func BuildModel(src Sources, now time.Time) Model {
	m := Model{Now: now}

	// host.tsv drives staleness.
	if e := srcErr("host.tsv", src.Host); e != "" {
		m.StaleReason = e
	} else if h, err := ParseHost(src.Host.Data); err != nil {
		m.StaleReason = sanitizeText(err.Error(), 120)
	} else {
		m.Host, m.HostOK, m.CollectedAt = h, true, h.CollectedAt
		age := now.Sub(h.CollectedAt)
		if age > SnapshotStale || age < -SnapshotStale {
			m.Stale = true
			m.StaleReason = fmt.Sprintf("snapshot is %ds old", int(age.Seconds()))
		}
	}
	if !m.HostOK {
		m.Stale = true
	}

	m.buildServices(src)
	m.buildApps(src)
	m.buildMemory()
	m.buildBackup(src)
	m.buildJobs(src)
	m.buildRunner(src)
	m.buildPlatform()
	m.buildPgBouncer()

	for _, f := range []*bool{&m.Apps.Stale, &m.Platform.Stale, &m.Memory.Stale, &m.Backup.Stale, &m.Jobs.Stale} {
		*f = m.Stale
	}
	return m
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/health.go

# BEGIN-PAYLOAD platform/status/limits.go
payload_limits_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package main

import "time"

// Every threshold of the status page and the alerter lives here; docs must quote the same numbers (test_limits_docs.sh
// checks AppNearCapPct, PgBouncerApps and PgBouncerConnPct against the READMEs), so change a value here and in the docs together.
const (
	// SnapshotStale: a host.tsv older than this makes every section Stale and alerts "collector stale".
	SnapshotStale = 90 * time.Second
	// MemAlertPct: host memory used above this percent (strictly) for MemAlertSamples samples alerts.
	MemAlertPct = 80
	// MemClearPct: an alerted memory state clears only below this percent (hysteresis, no flapping at 78%).
	MemClearPct = 75
	// MemAlertSamples: consecutive collector samples above MemAlertPct needed to alert (60 s at 30 s per sample).
	MemAlertSamples = 2
	// AppNearCapPct: an app at or above this percent of its memory cap is flagged near-cap (page only, never alerts).
	AppNearCapPct = 90
	// BackupStale: no backup ok within this long since last_ok_end (or first_seen before any ok) alerts.
	BackupStale = 26 * time.Hour
	// RunnerStale: the jobs runner is stale when its runner.tsv heartbeat is older than this (strictly).
	RunnerStale = 60 * time.Second
	// UnknownSamples: consecutive samples of a "-" source before "<source> unknown" alerts.
	UnknownSamples = 2
	// DownSamples: consecutive samples of a down app, Postgres, Redis or platform-status before it alerts.
	DownSamples = 2
	// HealthzSamples: consecutive failed alerter ticks of the page /healthz probe before it alerts.
	HealthzSamples = 2
	// AlerterTick: the alerter loop period.
	AlerterTick = 30 * time.Second
	// HealthzProbeTimeout: the alerter's probe of the page /healthz.
	HealthzProbeTimeout = 3 * time.Second
	// HealthcheckPageTimeout: `status healthcheck page` gives the page's own /healthz this long.
	HealthcheckPageTimeout = 2 * time.Second
	// AlerterHeartbeatStale: `status healthcheck alerter` fails when the alerts.tsv heartbeat is this old or older (passes only strictly under it).
	AlerterHeartbeatStale = 90 * time.Second
	// FlushTimeout: on shutdown the alerter delivers queued alerts for at most this long.
	FlushTimeout = 8 * time.Second
	// PgBouncerApps: the PgBouncer notice shows at this many registered apps.
	PgBouncerApps = 15
	// PgBouncerConnPct: the PgBouncer notice shows when pg_conns reaches this percent of pg_max_conns.
	PgBouncerConnPct = 70
	// RunsPerApp: how many recent job runs the page shows per app.
	RunsPerApp = 20
	// RunErrorChars: job-run error text is cut to this many characters (it is app-controlled).
	RunErrorChars = 200
)
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/limits.go

# BEGIN-PAYLOAD platform/status/main.go
payload_main_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
// Command status is the platform status page and alerter: one binary with the subcommands `serve`, `alert` and
// `healthcheck`. `serve` is the page and its JSON feed, `alert` the hub alerter, `healthcheck alerter|page` the container health checks.
package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"
)

// version is set at build time with -X main.version.
var version = "dev"

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: status serve|alert|healthcheck alerter|page")
		os.Exit(2)
	}
	switch os.Args[1] {
	case "serve":
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer stop()
		if err := RunServe(ctx, os.Getenv, version); err != nil {
			log.Printf("status: serve failed: %v", err)
			os.Exit(1)
		}
	case "alert":
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer stop()
		if err := RunAlert(ctx, os.Getenv, version); err != nil {
			log.Printf("status: alert failed: %v", err)
			os.Exit(1)
		}
	case "healthcheck":
		if err := runHealthcheck(os.Args[2:], os.Getenv); err != nil {
			fmt.Fprintf(os.Stderr, "status: healthcheck failed: %v\n", err)
			os.Exit(1)
		}
	default:
		fmt.Fprintf(os.Stderr, "status: unknown subcommand %q\n", os.Args[1])
		os.Exit(2)
	}
}

// runHealthcheck is `status healthcheck alerter|page`, the container health checks.
func runHealthcheck(args []string, getenv func(string) string) error {
	if len(args) != 1 {
		return fmt.Errorf("usage: status healthcheck alerter|page")
	}
	def := func(k, d string) string {
		if v := getenv(k); v != "" {
			return v
		}
		return d
	}
	switch args[0] {
	case "alerter":
		return HealthcheckAlerter(def("STATUS_STATE_DIR", "/var/lib/platform/status-state"), time.Now().UTC())
	case "page":
		return HealthcheckPage(context.Background(), def("STATUS_HEALTHZ_URL", "http://127.0.0.1:8080/healthz"))
	}
	return fmt.Errorf("unknown healthcheck target %q", args[0])
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/main.go

# BEGIN-PAYLOAD platform/status/model.go
payload_model_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package main

import (
	"errors"
	"fmt"
	"io/fs"
	"sort"
	"time"
)

func (m *Model) buildServices(src Sources) {
	if e := srcErr("services.tsv", src.Services); e != "" {
		m.ServicesErr = e
		return
	}
	rows, err := ParseServices(src.Services.Data)
	if err != nil {
		m.ServicesErr = err.Error()
		return
	}
	m.Services = rows
	// The one docker-unknown predicate: both docker-derived rows exist and read "-". App rows are never consulted.
	st, stOK := m.service(SvcStatus)
	al, alOK := m.service(SvcAlerter)
	m.DockerUnknown = stOK && alOK && st.State == SvcUnknown && al.State == SvcUnknown
}

// service returns the named services.tsv row.
func (m *Model) service(name string) (ServiceRow, bool) {
	for _, r := range m.Services {
		if r.Name == name {
			return r, true
		}
	}
	return ServiceRow{}, false
}

// buildRuns parses every runs file; one bad file marks the whole history as an error (RunsErr) and no app shows runs.
func (m *Model) buildRuns(src Sources) map[string][]Run {
	byApp := map[string][]Run{}
	for i, s := range src.Runs {
		if e := srcErr(fmt.Sprintf("runs file %d", i+1), s); e != "" {
			m.RunsErr = e
			return nil
		}
		runs, err := ParseRuns(s.Data)
		if err != nil {
			m.RunsErr = err.Error()
			return nil
		}
		for _, r := range runs {
			r.Error = cutRunes(r.Error, RunErrorChars)
			byApp[r.App] = append(byApp[r.App], r)
		}
	}
	for app, runs := range byApp {
		sort.SliceStable(runs, func(i, j int) bool {
			if !runs[i].EndedAt.Equal(runs[j].EndedAt) {
				return runs[i].EndedAt.After(runs[j].EndedAt)
			}
			return runs[i].RunID > runs[j].RunID
		})
		if len(runs) > RunsPerApp {
			runs = runs[:RunsPerApp]
		}
		byApp[app] = runs
	}
	return byApp
}

func cutRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

func (m *Model) buildApps(src Sources) {
	runs := m.buildRuns(src)
	m.Apps.AsOf = m.CollectedAt
	if e := srcErr("apps.tsv", src.Apps); e != "" {
		m.Apps.Err = e
		return
	}
	rows, err := ParseApps(src.Apps.Data)
	if err != nil {
		m.Apps.Err = err.Error()
		return
	}
	// List-source rule: the list is trusted only when host.tsv app_count is numeric and equals the line count.
	switch {
	case !m.HostOK:
		m.Apps.Err = "apps list cannot be verified: " + m.StaleReason
		return
	case !m.Host.AppCount.OK:
		m.Apps.Err = "apps list source error: the collector could not read the registry (app_count is -)"
		return
	case m.Host.AppCount.Val != int64(len(rows)):
		m.Apps.Err = fmt.Sprintf("apps list source error: app_count %d but %d lines", m.Host.AppCount.Val, len(rows))
		return
	}
	m.AppsListOK = true
	views := make([]AppView, 0, len(rows))
	for _, r := range rows {
		h := RowHealth(r)
		v := AppView{
			Name: r.App, Health: h, State: r.State, DockerHealth: r.DockerHealth, Probe: r.Probe,
			NoHealthCheck: r.Probe == "na", Tag: r.Tag, DeployedAt: r.DeployedAt, MemCurrent: r.MemCurrent,
			MemCap: r.MemCap, Hostname: r.Hostname, DisplayName: r.DisplayName, NotifsAppID: r.NotifsAppID,
			Runs: runs[r.App],
		}
		if r.MemCurrent.OK && r.MemCap.OK && r.MemCap.Val > 0 && r.MemCurrent.Val*100 >= r.MemCap.Val*AppNearCapPct {
			v.NearCap = true
		}
		if m.Stale {
			// Stale carries the row's last-known health, derived from the stale snapshot itself (rule 1 skipped),
			// so a page restart changes nothing.
			v.Health = Stale
			v.LastSeen = fmt.Sprintf("last seen %s at %s", h, m.CollectedAt.Format("15:04"))
		}
		views = append(views, v)
	}
	sort.SliceStable(views, func(i, j int) bool {
		if ri, rj := problemRank(views[i].Health), problemRank(views[j].Health); ri != rj {
			return ri < rj
		}
		return views[i].Name < views[j].Name
	})
	m.Apps.Val = views
}

func (m *Model) buildMemory() {
	m.Memory.AsOf = m.CollectedAt
	if !m.HostOK {
		m.Memory.Err = "memory unavailable: " + m.StaleReason
		return
	}
	pct, ok := m.Host.MemUsedPct()
	if !ok {
		m.Memory.Err = "memory unavailable: host.tsv has no usable memory values"
		return
	}
	// Thresholds compare in integers so exactly 80% never flips on float rounding; UsedPct is for display.
	m.Memory.Val = MemoryView{TotalKB: m.Host.MemTotalKB.Val, AvailKB: m.Host.MemAvailKB.Val, UsedPct: pct, High: m.memAbove(MemAlertPct)}
}

func (m *Model) buildBackup(src Sources) {
	if e := srcErr("last-run.tsv", src.LastRun); e != "" {
		// A file that does not exist yet means no backup has ever run: the page shows it as neutral ("never happened"),
		// while the error fields stay set so the alert rules read it exactly as before.
		m.BackupNever = errors.Is(src.LastRun.Err, fs.ErrNotExist)
		m.LastRunErr = e
		m.Backup.Err = e
		return
	}
	l, err := ParseLastRun(src.LastRun.Data)
	if err != nil {
		m.LastRunErr = err.Error()
		m.Backup.Err = err.Error()
		return
	}
	m.LastRun = l
	age := m.Now.Sub(l.End)
	h := Healthy
	if l.Result != "ok" || age > BackupStale {
		h = Down
	}
	m.Backup.Val = BackupView{Last: l, Age: age, Health: h}
	m.Backup.AsOf = l.End
}

func (m *Model) buildJobs(src Sources) {
	m.Jobs.AsOf = src.Jobs.ModTime
	if e := srcErr("jobs.tsv", src.Jobs); e != "" {
		m.JobsNever = errors.Is(src.Jobs.Err, fs.ErrNotExist) // no jobs file yet: neutral on the page
		m.Jobs.Err = e
		return
	}
	rows, err := ParseJobs(src.Jobs.Data)
	if err != nil {
		m.Jobs.Err = err.Error()
		return
	}
	m.Jobs.Val = JobsView{Jobs: rows}
}

func (m *Model) buildRunner(src Sources) {
	if e := srcErr("runner.tsv", src.Runner); e != "" {
		m.RunnerErr = e
		return
	}
	r, err := ParseRunner(src.Runner.Data)
	if err != nil {
		m.RunnerErr = err.Error()
		return
	}
	m.Runner = r
}

// runnerStaleAt reports whether the runner heartbeat is over RunnerStale old at now; an unreadable runner.tsv counts
// as stale (nothing proves the runner is alive).
func (m *Model) runnerStaleAt(now time.Time) bool {
	d := now.Sub(m.Runner.HeartbeatAt)
	return m.RunnerErr != "" || d > RunnerStale || d < -RunnerStale // a far-future heartbeat is not alive either
}

// memAbove reports used memory strictly above pct percent of the total, in integers; false when memory is unreadable.
func (m *Model) memAbove(pct int64) bool {
	if _, ok := m.Host.MemUsedPct(); !ok {
		return false
	}
	return (m.Host.MemTotalKB.Val-m.Host.MemAvailKB.Val)*100 > m.Host.MemTotalKB.Val*pct
}

// memBelow reports used memory strictly below pct percent of the total, in integers.
func (m *Model) memBelow(pct int64) bool {
	if _, ok := m.Host.MemUsedPct(); !ok {
		return false
	}
	return (m.Host.MemTotalKB.Val-m.Host.MemAvailKB.Val)*100 < m.Host.MemTotalKB.Val*pct
}

func (m *Model) buildPlatform() {
	m.Platform.AsOf = m.CollectedAt
	var rows []PlatformRow
	svcRow := func(label, name string) PlatformRow {
		if m.ServicesErr != "" {
			return PlatformRow{Name: label, Health: Unknown, Detail: m.ServicesErr}
		}
		r, ok := m.service(name)
		if !ok {
			return PlatformRow{Name: label, Health: Unknown, Detail: "no row in services.tsv"}
		}
		h := Unknown
		switch r.State {
		case SvcUp:
			h = Healthy
		case SvcDown:
			h = Down
		}
		if m.Stale {
			h = Stale
		}
		return PlatformRow{Name: label, Health: h, Detail: r.Detail}
	}
	rows = append(rows, svcRow("Postgres", SvcPostgres), svcRow("Redis", SvcRedis))

	runner := PlatformRow{Name: "Jobs runner", Health: Healthy, Detail: "heartbeat " + m.Runner.HeartbeatAt.Format("15:04:05")}
	if m.RunnerErr != "" {
		runner = PlatformRow{Name: "Jobs runner", Health: Unknown, Detail: m.RunnerErr}
	} else if m.runnerStaleAt(m.Now) {
		runner = PlatformRow{Name: "Jobs runner", Health: Down, Detail: fmt.Sprintf("heartbeat %ds old", int(m.Now.Sub(m.Runner.HeartbeatAt).Seconds()))}
	}
	rows = append(rows, runner, svcRow("Status page", SvcStatus), svcRow("Alerter", SvcAlerter))

	collector := PlatformRow{Name: "Collector", Health: Healthy, Detail: "snapshot " + m.CollectedAt.Format("15:04:05")}
	if m.Stale {
		collector = PlatformRow{Name: "Collector", Health: Stale, Detail: m.StaleReason}
	}
	rows = append(rows, collector)
	m.Platform.Val = rows
}

func (m *Model) buildPgBouncer() {
	apps, appsOK := int64(0), false
	switch {
	case m.HostOK && m.Host.AppCount.OK:
		apps, appsOK = m.Host.AppCount.Val, true
	case m.AppsListOK:
		apps, appsOK = int64(len(m.Apps.Val)), true
	}
	if appsOK && apps >= PgBouncerApps {
		m.PgBouncer = PgBouncer{Show: true, Reason: fmt.Sprintf("%d registered apps (notice at %d)", apps, PgBouncerApps)}
		return
	}
	if m.HostOK && m.Host.PgConns.OK && m.Host.PgMaxConns.OK && m.Host.PgMaxConns.Val > 0 &&
		m.Host.PgConns.Val*100 >= m.Host.PgMaxConns.Val*PgBouncerConnPct {
		m.PgBouncer = PgBouncer{Show: true, Reason: fmt.Sprintf("Postgres connections %d of %d (notice at %d%%)", m.Host.PgConns.Val, m.Host.PgMaxConns.Val, PgBouncerConnPct)}
	}
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/model.go

# BEGIN-PAYLOAD platform/status/parse.go
payload_parse_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package main

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Parsers for the host snapshot files and the existing backup and jobs status files. Every parser is fail closed: a
// short, long or malformed line makes the whole source an error value (never a panic, never a zero), and the caller
// shows that one source as a source error while the other sources still render.

// appNameRE is the registry name shape; a name outside it (also a tab or newline) is a corrupt file, and it keeps
// every name that reaches HTML, an alert or alerts.tsv safe.
var appNameRE = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)

// maxOptVal is the largest accepted numeric column (1 PiB in bytes, far above any real value).
const maxOptVal = 1 << 50

// maxSourceBytes bounds one input file; a larger one is a source error (a runaway file is never read whole into a
// model). The Step 3 reader also limits what it reads.
const maxSourceBytes = 8 << 20

// sanitizeText makes file-derived free text safe for an alert or a log line: control characters (tabs and newlines
// included) become spaces, runs of spaces collapse and the text is cut to max runes. HTML escaping stays the
// renderer's job.
func sanitizeText(s string, max int) string {
	s = strings.Join(strings.Fields(strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, s)), " ")
	return cutRunes(s, max)
}

// Opt is an optional integer: OK is false for the "-" marker (a source that was not read). A missing value is never 0.
type Opt struct {
	Val int64
	OK  bool
}

func parseOpt(s string) (Opt, error) {
	if s == "-" {
		return Opt{}, nil
	}
	if s == "" || s[0] == '+' {
		return Opt{}, fmt.Errorf("not a number: %q", clip(s))
	}
	v, err := strconv.ParseInt(s, 10, 64)
	// maxOptVal keeps every x100 comparison in int64 range.
	if err != nil || v < 0 || v > maxOptVal {
		return Opt{}, fmt.Errorf("not a non-negative number: %q", clip(s))
	}
	return Opt{Val: v, OK: true}, nil
}

// parseTime parses a UTC ISO 8601 time ending in Z; "-" is the zero time (not set).
func parseTime(s string, allowDash bool) (time.Time, error) {
	if s == "-" && allowDash {
		return time.Time{}, nil
	}
	t, err := time.Parse(time.RFC3339, s)
	if err != nil || !strings.HasSuffix(s, "Z") {
		return time.Time{}, fmt.Errorf("not a UTC time: %q", clip(s))
	}
	return t.UTC(), nil
}

// clip keeps error text short; file contents are never echoed whole.
func clip(s string) string {
	if len(s) > 40 {
		return s[:40] + "..."
	}
	return s
}

// splitLines splits file content into lines. An empty file has no lines; a missing final newline is tolerated; an
// empty line anywhere is returned as an empty string (and fails the column check of the caller).
func splitLines(data []byte) []string {
	s := string(data)
	if s == "" {
		return nil
	}
	s = strings.TrimSuffix(s, "\n")
	return strings.Split(s, "\n")
}

// Host is the one line of host.tsv.
type Host struct {
	CollectedAt time.Time
	MemTotalKB  Opt
	MemAvailKB  Opt
	PgConns     Opt
	PgMaxConns  Opt
	AppCount    Opt
}

// MemUsedPct is (total - available) / total in percent; ok is false when either value is missing or inconsistent,
// so an unparsable snapshot never reads as "0% used".
func (h Host) MemUsedPct() (float64, bool) {
	if !h.MemTotalKB.OK || !h.MemAvailKB.OK || h.MemTotalKB.Val <= 0 || h.MemAvailKB.Val > h.MemTotalKB.Val {
		return 0, false
	}
	return float64(h.MemTotalKB.Val-h.MemAvailKB.Val) * 100 / float64(h.MemTotalKB.Val), true
}

// ParseHost parses host.tsv: exactly one line of six columns.
func ParseHost(data []byte) (Host, error) {
	lines := splitLines(data)
	if len(lines) != 1 {
		return Host{}, fmt.Errorf("host.tsv: want 1 line, have %d", len(lines))
	}
	c := strings.Split(lines[0], "\t")
	if len(c) != 6 {
		return Host{}, fmt.Errorf("host.tsv: want 6 columns, have %d", len(c))
	}
	var h Host
	var err error
	if h.CollectedAt, err = parseTime(c[0], false); err != nil {
		return Host{}, fmt.Errorf("host.tsv collected_at: %w", err)
	}
	for i, dst := range []*Opt{&h.MemTotalKB, &h.MemAvailKB, &h.PgConns, &h.PgMaxConns, &h.AppCount} {
		if *dst, err = parseOpt(c[i+1]); err != nil {
			return Host{}, fmt.Errorf("host.tsv column %d: %w", i+2, err)
		}
	}
	return h, nil
}

// AppRow is one line of apps.tsv. State, DockerHealth and Probe stay raw strings: health.go decides what a value
// means, so an unrecognised word is Unknown there and never a parse-time guess. A "-" in the other text fields
// means unknown.
type AppRow struct {
	App          string
	State        string
	DockerHealth string
	Probe        string
	Tag          string
	DeployedAt   string
	MemCurrent   Opt
	MemCap       Opt
	Hostname     string
	DisplayName  string
	NotifsAppID  string
}

// ParseApps parses apps.tsv. A line has 9 columns (before Step 10) or 11 (display_name and notifs_app_id added);
// 8 or 10 (or anything else) is a source error.
func ParseApps(data []byte) ([]AppRow, error) {
	var rows []AppRow
	seen := map[string]bool{}
	for i, line := range splitLines(data) {
		c := strings.Split(line, "\t")
		if len(c) != 9 && len(c) != 11 {
			return nil, fmt.Errorf("apps.tsv line %d: want 9 or 11 columns, have %d", i+1, len(c))
		}
		if !appNameRE.MatchString(c[0]) {
			return nil, fmt.Errorf("apps.tsv line %d: invalid app name", i+1)
		}
		if seen[c[0]] {
			return nil, fmt.Errorf("apps.tsv line %d: duplicate app", i+1)
		}
		seen[c[0]] = true
		r := AppRow{App: c[0], State: c[1], DockerHealth: c[2], Probe: c[3], Tag: c[4], DeployedAt: c[5], Hostname: c[8], DisplayName: "-", NotifsAppID: "-"}
		var err error
		if r.MemCurrent, err = parseOpt(c[6]); err != nil {
			r.MemCurrent = Opt{} // a bad non-health field renders unknown and never changes health
		}
		if r.MemCap, err = parseOpt(c[7]); err != nil {
			r.MemCap = Opt{}
		}
		if len(c) == 11 {
			r.DisplayName, r.NotifsAppID = c[9], c[10]
		}
		rows = append(rows, r)
	}
	return rows, nil
}

// Service names the collector writes to services.tsv.
const (
	SvcPostgres = "postgres"
	SvcRedis    = "redis"
	SvcStatus   = "platform-status"
	SvcAlerter  = "platform-alerter"
)

// Service states in services.tsv. Anything else reads as SvcUnknown ("-"): an unknown state never reads as up.
const (
	SvcUp      = "up"
	SvcDown    = "down"
	SvcUnknown = "-"
)

// ServiceRow is one line of services.tsv.
type ServiceRow struct {
	Name   string
	State  string // SvcUp, SvcDown or SvcUnknown
	Detail string
}

// ParseServices parses services.tsv (three columns per line).
func ParseServices(data []byte) ([]ServiceRow, error) {
	var rows []ServiceRow
	seen := map[string]bool{}
	for i, line := range splitLines(data) {
		c := strings.Split(line, "\t")
		if len(c) != 3 {
			return nil, fmt.Errorf("services.tsv line %d: want 3 columns, have %d", i+1, len(c))
		}
		switch c[0] {
		case SvcPostgres, SvcRedis, SvcStatus, SvcAlerter:
		default:
			return nil, fmt.Errorf("services.tsv line %d: unknown service", i+1)
		}
		if seen[c[0]] {
			return nil, fmt.Errorf("services.tsv line %d: duplicate service", i+1)
		}
		seen[c[0]] = true
		state := c[1]
		if state != SvcUp && state != SvcDown {
			state = SvcUnknown
		}
		rows = append(rows, ServiceRow{Name: c[0], State: state, Detail: sanitizeText(c[2], 80)})
	}
	return rows, nil
}

// LastRun is the one line of the backup last-run.tsv.
type LastRun struct {
	Start       time.Time
	End         time.Time
	Result      string // "ok" or "failed"
	Snapshot    string
	FailedPhase string
}

// ParseLastRun parses last-run.tsv: one line, five columns, result ok or failed.
func ParseLastRun(data []byte) (LastRun, error) {
	lines := splitLines(data)
	if len(lines) != 1 {
		return LastRun{}, fmt.Errorf("last-run.tsv: want 1 line, have %d", len(lines))
	}
	c := strings.Split(lines[0], "\t")
	if len(c) != 5 {
		return LastRun{}, fmt.Errorf("last-run.tsv: want 5 columns, have %d", len(c))
	}
	var l LastRun
	var err error
	if l.Start, err = parseTime(c[0], false); err != nil {
		return LastRun{}, fmt.Errorf("last-run.tsv start: %w", err)
	}
	if l.End, err = parseTime(c[1], false); err != nil {
		return LastRun{}, fmt.Errorf("last-run.tsv end: %w", err)
	}
	if c[2] != "ok" && c[2] != "failed" {
		return LastRun{}, fmt.Errorf("last-run.tsv: unknown result %q", clip(c[2]))
	}
	l.Result, l.Snapshot, l.FailedPhase = c[2], c[3], c[4]
	return l, nil
}

// Run is one line of runs-YYYY-MM-DD.tsv.
type Run struct {
	RunID        string
	App          string
	Job          string
	Trigger      string
	ScheduledFor time.Time
	StartedAt    time.Time
	EndedAt      time.Time
	DurationMS   Opt
	Result       string
	HTTPStatus   Opt
	Attempt      Opt
	Error        string
}

// ParseRuns parses one runs-YYYY-MM-DD.tsv (twelve columns per line).
func ParseRuns(data []byte) ([]Run, error) {
	var runs []Run
	for i, line := range splitLines(data) {
		c := strings.Split(line, "\t")
		if len(c) != 12 {
			return nil, fmt.Errorf("runs file line %d: want 12 columns, have %d", i+1, len(c))
		}
		if !appNameRE.MatchString(c[1]) {
			return nil, fmt.Errorf("runs file line %d: invalid app name", i+1)
		}
		r := Run{RunID: c[0], App: c[1], Job: c[2], Trigger: c[3], Result: c[8], Error: c[11]}
		var err error
		for j, dst := range []*time.Time{&r.ScheduledFor, &r.StartedAt, &r.EndedAt} {
			if *dst, err = parseTime(c[4+j], true); err != nil {
				return nil, fmt.Errorf("runs file line %d: %w", i+1, err)
			}
		}
		for _, f := range []struct {
			dst *Opt
			col int
		}{{&r.DurationMS, 7}, {&r.HTTPStatus, 9}, {&r.Attempt, 10}} {
			if *f.dst, err = parseOpt(c[f.col]); err != nil {
				return nil, fmt.Errorf("runs file line %d: %w", i+1, err)
			}
		}
		runs = append(runs, r)
	}
	return runs, nil
}

// JobRow is one line of jobs.tsv.
type JobRow struct {
	App         string
	Job         string
	Schedule    string
	CatchUp     bool
	LastResult  string
	LastStarted time.Time
	LastEnded   time.Time
	NextDue     time.Time
	State       string
}

// ParseJobs parses jobs.tsv (nine columns per line).
func ParseJobs(data []byte) ([]JobRow, error) {
	var rows []JobRow
	for i, line := range splitLines(data) {
		c := strings.Split(line, "\t")
		if len(c) != 9 {
			return nil, fmt.Errorf("jobs.tsv line %d: want 9 columns, have %d", i+1, len(c))
		}
		if !appNameRE.MatchString(c[0]) {
			return nil, fmt.Errorf("jobs.tsv line %d: invalid app name", i+1)
		}
		if c[3] != "true" && c[3] != "false" {
			return nil, fmt.Errorf("jobs.tsv line %d: catch_up is not true or false", i+1)
		}
		r := JobRow{App: c[0], Job: c[1], Schedule: c[2], CatchUp: c[3] == "true", LastResult: c[4], State: c[8]}
		var err error
		for j, dst := range []*time.Time{&r.LastStarted, &r.LastEnded, &r.NextDue} {
			if *dst, err = parseTime(c[5+j], true); err != nil {
				return nil, fmt.Errorf("jobs.tsv line %d: %w", i+1, err)
			}
		}
		rows = append(rows, r)
	}
	return rows, nil
}

// Runner is the one line of runner.tsv.
type Runner struct {
	StartedAt   time.Time
	HeartbeatAt time.Time
	Window      string
	Config      string
	Redis       string
	Version     string
}

// ParseRunner parses runner.tsv: one line, six columns; the heartbeat must be a real time.
func ParseRunner(data []byte) (Runner, error) {
	lines := splitLines(data)
	if len(lines) != 1 {
		return Runner{}, fmt.Errorf("runner.tsv: want 1 line, have %d", len(lines))
	}
	c := strings.Split(lines[0], "\t")
	if len(c) != 6 {
		return Runner{}, fmt.Errorf("runner.tsv: want 6 columns, have %d", len(c))
	}
	var r Runner
	var err error
	if r.StartedAt, err = parseTime(c[0], true); err != nil {
		return Runner{}, fmt.Errorf("runner.tsv started_at: %w", err)
	}
	if r.HeartbeatAt, err = parseTime(c[1], false); err != nil {
		return Runner{}, fmt.Errorf("runner.tsv heartbeat_at: %w", err)
	}
	r.Window, r.Config, r.Redis, r.Version = c[2], c[3], c[4], c[5]
	return r, nil
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/parse.go

# BEGIN-PAYLOAD platform/status/server.go
payload_server_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package main

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/gpropersi/apps/platform/status/internal/platform"
)

//go:embed templates/page.html
var pageTemplateSrc string

//go:embed static/status.css
var statusCSS []byte

//go:embed static/status.js
var statusJS []byte

// contentSecurityPolicy is the template apps' policy: files only, no inline script or style, no framing.
const contentSecurityPolicy = "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'"

// ServeConfig is where the page reads its inputs. Every directory is a read-only mount in the container.
type ServeConfig struct {
	StatusDir string // host.tsv, apps.tsv, services.tsv
	BackupDir string // last-run.tsv
	JobsDir   string // jobs.tsv, runner.tsv, runs-*.tsv
	AccessDir string // access.env (a read-only directory mount)
	Domain    string // platform domain, for app links
	Addr      string
}

var domainRE = regexp.MustCompile(`^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$`)

// LoadServeConfig reads the page's settings from the environment, with the in-container defaults.
func LoadServeConfig(getenv func(string) string) (ServeConfig, error) {
	def := func(k, d string) string {
		if v := getenv(k); v != "" {
			return v
		}
		return d
	}
	c := ServeConfig{
		StatusDir: def("STATUS_DIR", "/var/lib/platform/status"),
		BackupDir: def("STATUS_BACKUP_DIR", "/var/lib/platform/backup-status"),
		JobsDir:   def("STATUS_JOBS_DIR", "/var/lib/platform/jobs-status"),
		AccessDir: def("STATUS_ACCESS_DIR", "/etc/platform/status-page"),
		Domain:    strings.ToLower(getenv("PLATFORM_DOMAIN")),
		Addr:      def("STATUS_ADDR", ":8080"),
	}
	if c.Domain != "" && !domainRE.MatchString(c.Domain) {
		return ServeConfig{}, errors.New("config: PLATFORM_DOMAIN is not a valid domain")
	}
	return c, nil
}

// LoadAccessEnv reads ACCESS_TEAM_DOMAIN and ACCESS_AUD from <dir>/access.env (strict KEY=VALUE lines). The error
// names a key or a line number, never a value.
func LoadAccessEnv(dir string) (team, aud string, err error) {
	b, err := os.ReadFile(filepath.Join(dir, "access.env"))
	if err != nil {
		return "", "", fmt.Errorf("access.env: %w", err)
	}
	vals := map[string]string{}
	for i, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok || (k != "ACCESS_TEAM_DOMAIN" && k != "ACCESS_AUD") {
			return "", "", fmt.Errorf("access.env: line %d is not ACCESS_TEAM_DOMAIN=... or ACCESS_AUD=...", i+1)
		}
		vals[k] = strings.Trim(strings.TrimSpace(v), `"'`)
	}
	for _, k := range []string{"ACCESS_TEAM_DOMAIN", "ACCESS_AUD"} {
		if vals[k] == "" {
			return "", "", fmt.Errorf("access.env: %s is missing", k)
		}
	}
	return vals["ACCESS_TEAM_DOMAIN"], vals["ACCESS_AUD"], nil
}

func readSrc(path string) Src {
	f, err := os.Open(path)
	if err != nil {
		// Log the full error (with the path) server-side; the page and API get the cause only, never the path.
		log.Printf("status: read %s: %v", filepath.Base(path), err)
		var pe *fs.PathError
		if errors.As(err, &pe) {
			err = pe.Err
		}
		return Src{Err: err}
	}
	defer f.Close()
	s := Src{}
	if st, err := f.Stat(); err == nil {
		s.ModTime = st.ModTime().UTC()
	}
	// One byte past the limit is enough for srcErr to report "file too large" without reading a runaway file whole.
	s.Data, s.Err = io.ReadAll(io.LimitReader(f, maxSourceBytes+1))
	return s
}

// runsFilesRead is how many of the newest runs-YYYY-MM-DD.tsv files feed the per-app history.
const runsFilesRead = 3

// LoadSources reads every input file once.
func LoadSources(c ServeConfig) Sources {
	src := Sources{
		Host:     readSrc(filepath.Join(c.StatusDir, "host.tsv")),
		Apps:     readSrc(filepath.Join(c.StatusDir, "apps.tsv")),
		Services: readSrc(filepath.Join(c.StatusDir, "services.tsv")),
		LastRun:  readSrc(filepath.Join(c.BackupDir, "last-run.tsv")),
		Jobs:     readSrc(filepath.Join(c.JobsDir, "jobs.tsv")),
		Runner:   readSrc(filepath.Join(c.JobsDir, "runner.tsv")),
	}
	names, _ := filepath.Glob(filepath.Join(c.JobsDir, "runs-*.tsv"))
	sort.Sort(sort.Reverse(sort.StringSlice(names)))
	if len(names) > runsFilesRead {
		names = names[:runsFilesRead]
	}
	for _, n := range names {
		src.Runs = append(src.Runs, readSrc(n))
	}
	return src
}

var timeTokenRE = regexp.MustCompile(`\[\[time:(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)\|(hm|hms|dt)\]\]`)

// richHTML renders a view string: plain text escaped, time tokens as <time datetime=UTC> elements whose text is the
// UTC fallback (status.js converts them to the viewer's zone).
func richHTML(s string) template.HTML {
	var b strings.Builder
	last := 0
	for _, m := range timeTokenRE.FindAllStringSubmatchIndex(s, -1) {
		b.WriteString(template.HTMLEscapeString(s[last:m[0]]))
		iso, f := s[m[2]:m[3]], s[m[4]:m[5]]
		t, err := time.Parse(time.RFC3339, iso)
		if err != nil {
			b.WriteString(template.HTMLEscapeString(iso))
		} else {
			t = t.UTC()
			text := t.Format("15:04")
			switch f {
			case fmtHMS:
				text = t.Format("15:04:05")
			case fmtDT:
				text = t.Format("Jan 2, 15:04")
			}
			fmt.Fprintf(&b, `<time datetime="%s" title="%s" data-fmt="%s">%s UTC</time>`, iso, t.Format("2006-01-02 15:04:05")+" UTC", f, text)
		}
		last = m[1]
	}
	b.WriteString(template.HTMLEscapeString(s[last:]))
	return template.HTML(b.String()) //nolint:gosec // every dynamic part above is escaped or a validated timestamp
}

// Server is the status page.
type Server struct {
	cfg      ServeConfig
	verifier *platform.AccessVerifier
	now      func() time.Time
	tmpl     *template.Template
}

// bannerKey is the banner as compact JSON, the same string JSON.stringify gives status.js for it. The page carries it
// in data-banner so the first poll recognises an unchanged banner and never rewrites (re-announces) the live region.
func bannerKey(b Banner) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(b); err != nil {
		return ""
	}
	return strings.TrimSuffix(buf.String(), "\n")
}

// NewServer parses the page template.
func NewServer(cfg ServeConfig, v *platform.AccessVerifier, now func() time.Time) (*Server, error) {
	if v == nil {
		return nil, errors.New("status: no access verifier")
	}
	t, err := template.New("page").Funcs(template.FuncMap{"rich": richHTML, "bannerKey": bannerKey}).Parse(pageTemplateSrc)
	if err != nil {
		return nil, err
	}
	return &Server{cfg: cfg, verifier: v, now: now, tmpl: t}, nil
}

func (s *Server) view() PageView {
	return BuildView(BuildModel(LoadSources(s.cfg), s.now().UTC()), s.cfg.Domain)
}

// Handler is the whole page service: /healthz is open and carries no data; every other path needs a valid Access JWT.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", s.handleIndex)
	mux.HandleFunc("GET /api/status", s.handleAPI)
	mux.HandleFunc("GET /assets/status.css", s.asset("text/css; charset=utf-8", statusCSS))
	mux.HandleFunc("GET /assets/status.js", s.asset("text/javascript; charset=utf-8", statusJS))
	protected := platform.RequireAccess(s.verifier, mux)

	outer := http.NewServeMux()
	outer.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = io.WriteString(w, "ok")
	})
	outer.Handle("/", protected)

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", contentSecurityPolicy)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		outer.ServeHTTP(w, r)
	})
}

func (s *Server) asset(contentType string, body []byte) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", contentType)
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = w.Write(body)
	}
}

func (s *Server) handleAPI(w http.ResponseWriter, _ *http.Request) {
	body, err := json.Marshal(s.view())
	if err != nil {
		log.Printf("status: api marshal failed: %v", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(body)
}

// pageData is what the template reads.
type pageData struct {
	Email string
	View  PageView
	Age   string
}

func (s *Server) handleIndex(w http.ResponseWriter, r *http.Request) {
	id, ok := platform.IdentityFrom(r.Context())
	if !ok {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, platform.SignInRequired)
		return
	}
	v := s.view()
	d := pageData{Email: id.Email, View: v}
	if t, err := time.Parse(time.RFC3339, v.CollectedAt); err == nil {
		d.Age = ageText(s.now().UTC().Sub(t))
	}
	var buf bytes.Buffer
	if err := s.tmpl.ExecuteTemplate(&buf, "page", d); err != nil {
		log.Printf("status: render failed: %v", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(buf.Bytes())
}

// RunServe is the `serve` subcommand: it exits non-zero at startup when its copy of access.env is absent or
// incomplete, then serves until ctx is cancelled.
func RunServe(ctx context.Context, getenv func(string) string, version string) error {
	cfg, err := LoadServeConfig(getenv)
	if err != nil {
		return err
	}
	team, aud, err := LoadAccessEnv(cfg.AccessDir)
	if err != nil {
		return err
	}
	v, err := platform.NewAccessVerifier(ctx, team, aud)
	if err != nil {
		return err
	}
	s, err := NewServer(cfg, v, time.Now)
	if err != nil {
		return err
	}
	srv := &http.Server{Addr: cfg.Addr, Handler: s.Handler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 15 * time.Second, IdleTimeout: 60 * time.Second}
	errc := make(chan error, 1)
	go func() { errc <- srv.ListenAndServe() }()
	log.Printf("status: serve start version=%s addr=%s", version, cfg.Addr)
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		log.Printf("status: serve stopping")
		return srv.Shutdown(shutdown)
	}
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/server.go

# BEGIN-PAYLOAD platform/status/view.go
payload_view_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
package main

import (
	"fmt"
	"strings"
	"time"
)

// The page view: the Model turned into display strings, shared by the server-rendered HTML and the /api/status JSON
// (one view model, so the script patches exactly what the server rendered).
//
// Rich text: any string field may carry time tokens, `[[time:<UTC ISO 8601>|<fmt>]]` with fmt hm, hms or dt. The
// template and status.js both turn a token into a <time datetime=UTC> element; status.js converts it to the viewer's
// zone with an explicit zone label, the server fallback is the UTC text with a "UTC" label. Everything else in a
// string is plain text (escaped by html/template, set with textContent by the script), so app-controlled text never
// becomes markup.

// Pill is a state marker: its text and icon carry the state, never colour alone.
type Pill struct {
	Class string `json:"class"` // healthy|degraded|down|unknown|stale
	Icon  string `json:"icon"`
	Text  string `json:"text"`
}

func pillFor(h Health, text string) Pill {
	switch h {
	case Healthy:
		return Pill{"healthy", "●", text}
	case Degraded:
		return Pill{"degraded", "▲", text}
	case Down:
		return Pill{"down", "✖", text}
	case Stale:
		return Pill{"stale", "◷", text}
	}
	return Pill{"unknown", "?", text}
}

// ErrView is a section whose source could not be read; only that section shows it.
type ErrView struct {
	Title  string `json:"title"`
	Detail string `json:"detail"`
}

// Banner is the summary headline. Its JSON form is the "server-supplied banner string" status.js compares.
type Banner struct {
	Class    string `json:"class"` // ok|warn
	Headline string `json:"headline"`
	Detail   string `json:"detail"`
}

// RunItem is one job run in an app's history.
type RunItem struct {
	Started string `json:"started"`
	Job     string `json:"job"`
	Result  string `json:"result"`
	Took    string `json:"took"`
}

// AppItem is one app row.
type AppItem struct {
	Key       string    `json:"key"`
	Name      string    `json:"name"`
	Href      string    `json:"href"` // only for Healthy and Degraded rows
	Pill      Pill      `json:"pill"`
	IDs       string    `json:"ids"`
	LastSeen  string    `json:"last_seen"`
	Info      string    `json:"info"`
	HasMeter  bool      `json:"has_meter"`
	MemPct    int       `json:"mem_pct"`
	MemLabel  string    `json:"mem_label"`
	Notes     []string  `json:"notes"`
	RunsLabel string    `json:"runs_label"`
	RunsErr   string    `json:"runs_err"`
	Runs      []RunItem `json:"runs"`
}

// AppsSection is the Apps card.
type AppsSection struct {
	Err   *ErrView  `json:"err"`
	Empty bool      `json:"empty"` // a parsed app_count of 0 with zero lines, never a source error
	AsOf  string    `json:"as_of"`
	Items []AppItem `json:"items"`
}

// PlatformItem is one platform row.
type PlatformItem struct {
	Name   string `json:"name"`
	Pill   Pill   `json:"pill"`
	Detail string `json:"detail"`
}

// PlatformSection is the Platform card.
type PlatformSection struct {
	AsOf  string         `json:"as_of"`
	Items []PlatformItem `json:"items"`
}

// MemorySection is the Memory card (host memory, Postgres connections and the PgBouncer notice).
type MemorySection struct {
	Err       *ErrView `json:"err"`
	AsOf      string   `json:"as_of"`
	Unknown   string   `json:"unknown"` // set while the snapshot is stale: memory is not shown as a value
	HasMeter  bool     `json:"has_meter"`
	MemPct    int      `json:"mem_pct"`
	Pill      *Pill    `json:"pill"`
	Text      string   `json:"text"`
	Conns     string   `json:"conns"`
	PgBouncer string   `json:"pgbouncer"`
}

// BackupSection is the Last backup card. Neutral is the "never happened" text (not an error).
type BackupSection struct {
	Err     *ErrView `json:"err"`
	AsOf    string   `json:"as_of"`
	Neutral string   `json:"neutral"`
	Pill    *Pill    `json:"pill"`
	Text    string   `json:"text"`
}

// JobsSection is the Jobs card.
type JobsSection struct {
	Err     *ErrView `json:"err"`
	AsOf    string   `json:"as_of"`
	Neutral string   `json:"neutral"`
	Text    string   `json:"text"`
}

// PageView is the whole page, and the /api/status body.
type PageView struct {
	CollectedAt string          `json:"collected_at"` // empty when host.tsv is unreadable
	GeneratedAt string          `json:"generated_at"`
	Stale       bool            `json:"stale"`
	Banner      Banner          `json:"banner"`
	Apps        AppsSection     `json:"apps"`
	Platform    PlatformSection `json:"platform"`
	Memory      MemorySection   `json:"memory"`
	Backup      BackupSection   `json:"backup"`
	Jobs        JobsSection     `json:"jobs"`
}

// Time token formats.
const (
	fmtHM  = "hm"
	fmtHMS = "hms"
	fmtDT  = "dt"
)

func isoTime(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format("2006-01-02T15:04:05Z")
}

// timeTok is a time token; a zero time reads "an unknown time".
func timeTok(t time.Time, format string) string {
	if t.IsZero() {
		return "an unknown time"
	}
	return "[[time:" + isoTime(t) + "|" + format + "]]"
}

// cleanText keeps a token opener out of file-derived text, so no input can forge a time element.
func cleanText(s string) string {
	// Loop: a single pass leaves "[[" behind for "[[[" and so could still forge a token.
	for strings.Contains(s, "[[") {
		s = strings.ReplaceAll(s, "[[", "[ [")
	}
	return s
}

func plural(n int, one, many string) string {
	if n == 1 {
		return fmt.Sprintf("1 %s", one)
	}
	return fmt.Sprintf("%d %s", n, many)
}

// ageText is a coarse age for a Stale pill: "45 s", "9 min", "3 h".
func ageText(d time.Duration) string {
	switch {
	case d < 0:
		return "0 s"
	case d < 100*time.Second:
		return fmt.Sprintf("%d s", int(d.Seconds()))
	case d < 100*time.Minute:
		return fmt.Sprintf("%d min", int(d.Minutes()))
	}
	return fmt.Sprintf("%d h", int(d.Hours()))
}

func gib(kb int64) string { return fmt.Sprintf("%.1f GiB", float64(kb)/(1024*1024)) }

// displayMemPct rounds the used percent for display, but never shows MemAlertPct or less while the High pill is up
// (80.3% would round to 80 beside an "above 80%" alert).
func displayMemPct(mv MemoryView) int {
	pct := int(mv.UsedPct + 0.5)
	if mv.High && pct <= MemAlertPct {
		pct = MemAlertPct + 1
	}
	return pct
}

func errView(title, detail string) *ErrView {
	return &ErrView{Title: title, Detail: cleanText(sanitizeText(detail, 160))}
}

// BuildView turns a model into the page view. domain is the platform domain for app links ("" means no links).
func BuildView(m Model, domain string) PageView {
	v := PageView{CollectedAt: isoTime(m.CollectedAt), GeneratedAt: isoTime(m.Now), Stale: m.Stale}
	staleAge := ageText(m.Now.Sub(m.CollectedAt))
	stalePill := func() Pill {
		if m.CollectedAt.IsZero() {
			return pillFor(Stale, "Stale")
		}
		return pillFor(Stale, "Stale · "+staleAge)
	}

	// Apps. A Stale pill belongs only to snapshot-fed data; the backup and jobs cards below read their own files and
	// never get one, even while the snapshot is stale.
	v.Apps.AsOf = isoTime(m.Apps.AsOf)
	if m.Apps.Err != "" {
		v.Apps.Err = errView("Couldn't read the apps list.", m.Apps.Err)
	} else {
		v.Apps.Empty = m.AppsListOK && len(m.Apps.Val) == 0
		for _, a := range m.Apps.Val {
			v.Apps.Items = append(v.Apps.Items, appItem(m, a, domain, stalePill))
		}
	}

	// Platform rows.
	v.Platform.AsOf = isoTime(m.Platform.AsOf)
	for _, r := range m.Platform.Val {
		it := PlatformItem{Name: r.Name, Detail: cleanText(sanitizeText(r.Detail, 160))}
		switch r.Health {
		case Healthy:
			it.Pill = pillFor(Healthy, "Up")
		case Down:
			it.Pill = pillFor(Down, "Down")
		case Stale:
			it.Pill = stalePill()
			it.Detail = ""
			if r.Name == "Collector" {
				it.Detail = "Last ran " + timeTok(m.CollectedAt, fmtHMS) + "."
			}
		default:
			it.Pill = pillFor(Unknown, "Unknown")
		}
		v.Platform.Items = append(v.Platform.Items, it)
	}

	buildMemorySection(&v, m)
	buildBackupSection(&v, m)
	buildJobsSection(&v, m)
	v.Banner = buildBanner(m)
	return v
}

func appItem(m Model, a AppView, domain string, stalePill func() Pill) AppItem {
	it := AppItem{Key: a.Name, Name: a.Name, Notes: []string{}}
	if a.Health == Stale {
		it.Pill = stalePill()
		// "last seen <state> at HH:MM": the model computed the state, the time is shown in the viewer's zone.
		if rest, ok := strings.CutPrefix(a.LastSeen, "last seen "); ok {
			if state, _, found := strings.Cut(rest, " at "); found {
				it.LastSeen = "last seen " + cleanText(state) + " at " + timeTok(m.CollectedAt, fmtHM)
			}
		}
	} else {
		it.Pill = pillFor(a.Health, string(a.Health))
	}
	if (a.Health == Healthy || a.Health == Degraded) && domain != "" && appNameRE.MatchString(a.Hostname) {
		it.Href = "https://" + a.Hostname + "." + domain
	}
	var ids []string
	if a.DisplayName != "" && a.DisplayName != "-" {
		ids = append(ids, cleanText(sanitizeText(a.DisplayName, 80)))
	}
	if a.NotifsAppID != "" && a.NotifsAppID != "-" {
		ids = append(ids, "(app_id "+cleanText(sanitizeText(a.NotifsAppID, 80))+")")
	}
	it.IDs = strings.Join(ids, " ")

	info := "Deployed time unknown"
	if t, err := parseTime(a.DeployedAt, true); err == nil && !t.IsZero() {
		info = "Deployed " + timeTok(t, fmtDT)
	}
	if a.Tag != "" && a.Tag != "-" {
		info += " · " + cleanText(sanitizeText(a.Tag, 64))
	}
	it.Info = info

	it.MemLabel = "Memory unknown"
	if !m.Stale && a.MemCurrent.OK && a.MemCap.OK && a.MemCap.Val > 0 {
		pct := a.MemCurrent.Val * 100 / a.MemCap.Val
		it.HasMeter = true
		it.MemPct = int(min(pct, 100))
		it.MemLabel = fmt.Sprintf("%d%% of memory cap", pct)
	}

	if a.Health != Stale {
		switch {
		case a.State == "absent":
			it.Notes = append(it.Notes, "No container exists for this app.")
		case (a.Health == Down || a.Health == Unknown) && a.State != "":
			it.Notes = append(it.Notes, "Docker state: "+cleanText(sanitizeText(a.State, 32))+".")
		}
		if a.NoHealthCheck {
			it.Notes = append(it.Notes, "No health check: the app only has to stay running.")
		}
		if a.NearCap {
			it.Notes = append(it.Notes, "Near its memory cap. Consider raising memory_cap.")
		}
	}

	it.RunsLabel = fmt.Sprintf("Recent runs (%d)", len(a.Runs))
	if m.RunsErr != "" {
		it.RunsErr = "Run history could not be read."
	}
	for _, r := range a.Runs {
		res := cleanText(sanitizeText(r.Result, 40))
		if r.Error != "" { // already cut to RunErrorChars by the model; escaped at render time
			res += ": " + cleanText(sanitizeText(r.Error, RunErrorChars))
		}
		took := "-"
		if r.DurationMS.OK {
			took = fmt.Sprintf("%.1f s", float64(r.DurationMS.Val)/1000)
		}
		it.Runs = append(it.Runs, RunItem{Started: timeTok(r.StartedAt, fmtDT), Job: cleanText(sanitizeText(r.Job, 64)), Result: res, Took: took})
	}
	return it
}

func buildMemorySection(v *PageView, m Model) {
	s := &v.Memory
	s.AsOf = isoTime(m.Memory.AsOf)
	switch {
	case m.Memory.Err != "" && m.HostOK:
		s.Err = errView("Couldn't read host memory.", m.Memory.Err)
		return
	case m.Stale:
		s.Unknown = "Unknown. Memory was last read " + timeTok(m.CollectedAt, fmtHMS) + "."
		if m.CollectedAt.IsZero() {
			s.Unknown = "Unknown. Memory has never been read."
		}
		return
	}
	mv := m.Memory.Val
	s.HasMeter = true
	s.MemPct = displayMemPct(mv)
	s.Text = fmt.Sprintf("%s used of %s (%d%%). %s available. Alerts above %d%%; clears below %d%%.",
		gib(mv.TotalKB-mv.AvailKB), gib(mv.TotalKB), s.MemPct, gib(mv.AvailKB), MemAlertPct, MemClearPct)
	if mv.High {
		p := pillFor(Degraded, "High")
		s.Pill = &p
	}
	if m.Host.PgConns.OK && m.Host.PgMaxConns.OK {
		s.Conns = fmt.Sprintf("Postgres connections: %d of %d.", m.Host.PgConns.Val, m.Host.PgMaxConns.Val)
	} else {
		s.Conns = "Postgres connections: unknown."
	}
	if m.PgBouncer.Show {
		s.PgBouncer = "PgBouncer: consider adding it now. " + cleanText(m.PgBouncer.Reason) + "."
	} else {
		s.PgBouncer = fmt.Sprintf("PgBouncer: not needed yet (trigger at %d apps or %d%% of connections).", PgBouncerApps, PgBouncerConnPct)
	}
}

func buildBackupSection(v *PageView, m Model) {
	s := &v.Backup
	switch {
	case m.BackupNever:
		s.Neutral = "No backup has run yet."
		return
	case m.Backup.Err != "":
		s.Err = errView("Couldn't read the backup status.", m.Backup.Err)
		return
	}
	b := m.Backup.Val
	s.AsOf = isoTime(m.Backup.AsOf)
	took := b.Last.End.Sub(b.Last.Start)
	switch {
	case b.Last.Result != "ok":
		p := pillFor(Down, "Failed")
		s.Pill = &p
		s.Text = timeTok(b.Last.End, fmtDT) + "."
		if ph := cleanText(sanitizeText(b.Last.FailedPhase, 40)); ph != "" && ph != "-" {
			s.Text += " Failed phase: " + ph + "."
		}
	case b.Health == Down:
		p := pillFor(Down, "Overdue")
		s.Pill = &p
		s.Text = fmt.Sprintf("No successful backup in over %d hours. Last one finished %s.", int(BackupStale.Hours()), timeTok(b.Last.End, fmtDT))
	default:
		p := pillFor(Healthy, "OK")
		s.Pill = &p
		s.Text = "Finished " + timeTok(b.Last.End, fmtDT)
		if took > 0 {
			s.Text += ", " + ageText(took)
		}
		s.Text += "."
	}
}

// failingResult reports a jobs.tsv last_result that means the last run did not succeed.
func failingResult(r string) bool {
	switch r {
	case "failed", "timeout", "dead_lettered", "interrupted", "refused_config":
		return true
	}
	return false
}

func buildJobsSection(v *PageView, m Model) {
	s := &v.Jobs
	switch {
	case m.JobsNever:
		s.Neutral = "No job runs recorded."
		return
	case m.Jobs.Err != "":
		s.Err = errView("Couldn't read job history.", m.Jobs.Err)
		return
	}
	s.AsOf = isoTime(m.Jobs.AsOf)
	hb := "Runner heartbeat unreadable."
	if m.RunnerErr == "" {
		hb = "Runner heartbeat " + ageText(m.Now.Sub(m.Runner.HeartbeatAt)) + " ago."
	}
	failing := 0
	for _, j := range m.Jobs.Val.Jobs {
		if failingResult(j.LastResult) {
			failing++
		}
	}
	jobs := plural(len(m.Jobs.Val.Jobs), "job", "jobs") + " scheduled"
	if failing == 0 {
		s.Text = hb + " " + jobs + "; none failing."
	} else {
		s.Text = hb + " " + jobs + "; " + fmt.Sprintf("%d failing.", failing)
	}
}

// bannerItem is one non-healthy item; class orders them worst first (1 Down, 2 Unknown or source error, 3 Stale,
// 4 High or Degraded), and the slice is appended in the fixed sub-order apps, platform, backup, memory.
type bannerItem struct {
	class  int
	source bool // a section source error
	text   string
}

func buildBanner(m Model) Banner {
	var items []bannerItem
	add := func(class int, source bool, text string) { items = append(items, bannerItem{class, source, text}) }

	for _, a := range m.Apps.Val {
		switch a.Health {
		case Down:
			add(1, false, a.Name+" is down")
		case Unknown:
			add(2, false, a.Name+" status is unknown")
		case Stale:
			add(3, false, a.Name+" is stale")
		case Degraded:
			add(4, false, a.Name+" is starting")
		}
	}
	if m.Apps.Err != "" {
		add(2, true, "the apps list")
	}
	for _, p := range m.Platform.Val {
		switch p.Health {
		case Down:
			add(1, false, p.Name+" is down")
		case Unknown:
			add(2, false, p.Name+" status is unknown")
		case Stale:
			add(3, false, p.Name+" is stale")
		}
	}
	switch {
	case m.BackupNever:
	case m.Backup.Err != "":
		add(2, true, "backup status")
	case m.Backup.Val.Last.Result != "ok":
		add(1, false, "the last backup failed")
	case m.Backup.Val.Health == Down:
		add(1, false, fmt.Sprintf("no backup in over %d hours", int(BackupStale.Hours())))
	}
	if m.Memory.Err != "" && m.HostOK {
		add(2, true, "host memory")
	} else if m.Memory.Err == "" && m.Memory.Val.High {
		add(4, false, fmt.Sprintf("memory is at %d%%", displayMemPct(m.Memory.Val)))
	}
	if m.Jobs.Err != "" && !m.JobsNever {
		add(2, true, "job history")
	}
	if m.RunsErr != "" {
		add(2, true, "job run history")
	}
	// Stable sort by class keeps the fixed sub-order inside a class.
	for i := 1; i < len(items); i++ {
		for j := i; j > 0 && items[j].class < items[j-1].class; j-- {
			items[j], items[j-1] = items[j-1], items[j]
		}
	}

	emptyRegistry := m.AppsListOK && len(m.Apps.Val) == 0
	switch {
	case m.Stale:
		d := "The collector last ran " + timeTok(m.CollectedAt, fmtHMS) + ". Health shown below may be out of date."
		if m.CollectedAt.IsZero() {
			d = "The collector's snapshot could not be read. Health shown below may be out of date."
		}
		return Banner{Class: "warn", Headline: "Data is stale.", Detail: d}
	case len(items) > 0:
		onlySource := true
		names := make([]string, 0, len(items))
		for _, it := range items {
			onlySource = onlySource && it.source
			names = append(names, it.text)
		}
		if onlySource {
			head := fmt.Sprintf("%d data sources could not be read.", len(items))
			if len(items) == 1 {
				head = "1 data source could not be read."
			}
			d := "Other sections are still current."
			if emptyRegistry {
				d += " No apps are registered."
			}
			return Banner{Class: "warn", Headline: head, Detail: d}
		}
		head := fmt.Sprintf("%d things need attention.", len(items))
		if len(items) == 1 {
			head = "1 thing needs attention."
		}
		for i, it := range items {
			if it.source {
				names[i] = it.text + " could not be read"
			}
		}
		d := cleanText(strings.Join(names, "; ")) + "."
		if emptyRegistry {
			d += " No apps are registered."
		}
		return Banner{Class: "warn", Headline: head, Detail: d}
	case emptyRegistry:
		return Banner{Class: "ok", Headline: "Nothing to show yet.", Detail: "No apps are registered."}
	}
	backup := "backups current"
	if m.BackupNever {
		backup = "no backup yet"
	}
	return Banner{Class: "ok", Headline: "All systems healthy.",
		Detail: fmt.Sprintf("%s, %s, memory ok.", plural(len(m.Apps.Val), "app", "apps"), backup)}
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/view.go

# BEGIN-PAYLOAD platform/status/internal/platform/access.go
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
# END-PAYLOAD platform/status/internal/platform/access.go

# BEGIN-PAYLOAD platform/status/internal/platform/support.go
payload_support_go() {
  cat <<'PLATFORM_PAYLOAD_EOF'
// Package platform holds the status page's Cloudflare Access check. access.go is a byte-identical copy of
// templates/go-react/internal/platform/access.go (platform/lint/check-template-copies.sh enforces it); this file holds
// the two small declarations that copy needs from the template's config.go, plus the status-specific middleware.
// There is no dev identity bypass in this build: access_dev.go and middleware.go are not copied.
package platform

import (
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

// RequireAccess answers 401 "Sign-in required" with no data on any Verify error (a service token with no email is
// ReasonNoEmail and is a 401 too), and otherwise puts the validated Identity in the request context. Only the reason
// class is logged, never the token or the email.
func RequireAccess(v *AccessVerifier, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, err := v.Verify(r.Context(), r.Header.Get(accessHeader))
		if err != nil {
			reason := ReasonInvalid
			if ae, ok := err.(*AccessError); ok {
				reason = ae.Reason
			}
			log.Printf("status: access denied path=%q reason=%q", r.URL.Path, reason)
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(SignInRequired))
			return
		}
		next.ServeHTTP(w, r.WithContext(withIdentity(r.Context(), id)))
	})
}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/internal/platform/support.go

# BEGIN-PAYLOAD platform/status/templates/page.html
payload_page_html() {
  cat <<'PLATFORM_PAYLOAD_EOF'
{{define "pill"}}<span class="pill {{.Class}}"><span aria-hidden="true">{{.Icon}}</span> {{.Text}}</span>{{end}}
{{define "err"}}<div class="alert"><strong>{{.Title}}</strong> {{.Detail}}</div>{{end}}
{{define "asof"}}{{if .}}As of {{rich (printf "[[time:%s|hms]]" .)}}{{end}}{{end}}
{{define "app"}}<li data-app="{{.Key}}">
<div class="row"><strong class="name">{{if .Href}}<a class="applink" href="{{.Href}}">{{.Name}}</a>{{else}}{{.Name}}{{end}}</strong><span class="pillslot">{{template "pill" .Pill}}</span></div>
<div class="extras">{{if .IDs}}<p class="meta ids">{{.IDs}}</p>{{end}}{{if .LastSeen}}<p class="meta lastseen">{{rich .LastSeen}}</p>{{end}}</div>
<div class="meta info">{{rich .Info}} · {{if .HasMeter}}<meter min="0" max="100" value="{{.MemPct}}" aria-label="{{.Name}} memory use"></meter><span class="sr-only">{{.MemPct}}% used</span> {{end}}{{.MemLabel}}</div>
<div class="notes">{{range .Notes}}<p class="meta note">{{.}}</p>{{end}}</div>
<details class="runs"><summary>{{.RunsLabel}}</summary><div class="runsbody">{{if .RunsErr}}<p class="meta">{{.RunsErr}}</p>{{else if .Runs}}<table><thead><tr><th>Started</th><th>Job</th><th>Result</th><th>Took</th></tr></thead><tbody>{{range .Runs}}<tr><td>{{rich .Started}}</td><td>{{.Job}}</td><td class="err">{{.Result}}</td><td>{{.Took}}</td></tr>{{end}}</tbody></table>{{else}}<p class="meta">No runs recorded.</p>{{end}}</div></details>
</li>{{end}}
{{define "page"}}<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Platform status</title>
<link rel="stylesheet" href="/assets/status.css">
</head>
<body>
<header><div class="bar"><h1>Platform status</h1><span class="who">{{.Email}} · <a class="signout" href="/cdn-cgi/access/logout">Sign out</a></span></div></header>
<main>
  <div id="banner" class="banner {{.View.Banner.Class}}" role="status" data-banner="{{bannerKey .View.Banner}}"><strong>{{.View.Banner.Headline}}</strong> {{rich .View.Banner.Detail}}</div>
  <div id="alerts"></div>
  <noscript><p class="meta">Reload the page to refresh.</p></noscript>

  <section aria-labelledby="h-apps">
    <h2 id="h-apps">Apps</h2>
    <div id="apps-body">{{with .View.Apps}}{{if .Err}}{{template "err" .Err}}{{else if .Empty}}<p class="empty">No apps are registered yet. Apps appear here after their first deploy.</p>{{else}}<ul class="items" id="apps-list">{{range .Items}}{{template "app" .}}{{end}}</ul>{{end}}{{end}}</div>
    <p class="meta asof" id="apps-asof">{{template "asof" .View.Apps.AsOf}}</p>
  </section>

  <section aria-labelledby="h-plat">
    <h2 id="h-plat">Platform</h2>
    <ul class="items" id="platform-list">{{range .View.Platform.Items}}<li data-key="{{.Name}}"><div class="row"><span class="name">{{.Name}}</span><span class="pillslot">{{template "pill" .Pill}}</span></div><div class="meta detail">{{rich .Detail}}</div></li>{{end}}</ul>
    <p class="meta asof" id="platform-asof">{{template "asof" .View.Platform.AsOf}}</p>
  </section>

  <section aria-labelledby="h-mem">
    <h2 id="h-mem">Memory</h2>
    <div id="mem-body">{{with .View.Memory}}{{if .Err}}{{template "err" .Err}}{{else if .Unknown}}<p class="empty">{{rich .Unknown}}</p>{{else}}<meter min="0" max="100" value="{{.MemPct}}" aria-label="Host memory used"></meter><span class="sr-only">{{.MemPct}}% used</span><p>{{if .Pill}}{{template "pill" .Pill}} {{end}}{{.Text}}</p><p class="meta tight">{{.Conns}} {{.PgBouncer}}</p>{{end}}{{end}}</div>
    <p class="meta asof" id="mem-asof">{{template "asof" .View.Memory.AsOf}}</p>
  </section>

  <section aria-labelledby="h-bk">
    <h2 id="h-bk">Last backup</h2>
    <div id="bk-body">{{with .View.Backup}}{{if .Err}}{{template "err" .Err}}{{else if .Neutral}}<p class="empty">{{.Neutral}}</p>{{else}}<p>{{if .Pill}}{{template "pill" .Pill}} {{end}}{{rich .Text}}</p>{{end}}{{end}}</div>
    <p class="meta asof" id="bk-asof">{{template "asof" .View.Backup.AsOf}}</p>
  </section>

  <section aria-labelledby="h-jobs">
    <h2 id="h-jobs">Jobs</h2>
    <div id="jobs-body">{{with .View.Jobs}}{{if .Err}}{{template "err" .Err}}{{else if .Neutral}}<p class="empty">{{.Neutral}}</p>{{else}}<p class="meta">{{.Text}}</p>{{end}}{{end}}</div>
    <p class="meta asof" id="jobs-asof">{{template "asof" .View.Jobs.AsOf}}</p>
  </section>

  <div class="row"><span class="status" id="asof" data-collected="{{.View.CollectedAt}}">{{if .View.CollectedAt}}Data from {{rich (printf "[[time:%s|hms]]" .View.CollectedAt)}}, {{.Age}} old.{{else}}No data yet.{{end}}</span><span id="refresh-slot"></span></div>
</main>
<script src="/assets/status.js" defer></script>
</body>
</html>
{{end}}
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/templates/page.html

# BEGIN-PAYLOAD platform/status/static/status.css
payload_status_css() {
  cat <<'PLATFORM_PAYLOAD_EOF'
/* Platform status page. Tokens follow templates/go-react/web/src/styles.css (zinc pair, as in the down page); --warn is
   the one new token (amber, 4.5:1 on --surface in both schemes). No inline styles anywhere: the CSP only allows files. */
:root {
  color-scheme: light dark;
  --bg: #f4f4f5;
  --text: #18181b;
  --surface: #ffffff;
  --border: #d4d4d8;
  --muted: #52525b;
  --btn-bg: #18181b;
  --btn-text: #f4f4f5;
  --btn2-bg: #e4e4e7;
  --error: #b91c1c;
  --ok: #15803d;
  --warn: #a16207;
  --focus: #18181b;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #18181b;
    --text: #f4f4f5;
    --surface: #27272a;
    --border: #3f3f46;
    --muted: #a1a1aa;
    --btn-bg: #f4f4f5;
    --btn-text: #18181b;
    --btn2-bg: #3f3f46;
    --error: #fca5a5;
    --ok: #86efac;
    --warn: #fcd34d;
    --focus: #f4f4f5;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font-family: system-ui, sans-serif; line-height: 1.5; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
.bar { max-width: 44rem; margin: 0 auto; padding: 0.75rem 1rem; display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; align-items: center; justify-content: space-between; }
h1 { font-size: 1.25rem; margin: 0; }
.who { color: var(--muted); font-size: 0.875rem; overflow-wrap: anywhere; min-width: 0; }
a.signout { display: inline-flex; align-items: center; min-height: 2.75rem; color: var(--text); }
main { max-width: 44rem; margin: 0 auto; padding: 1.5rem 1rem; display: grid; gap: 1.5rem; }
section { background: var(--surface); border: 1px solid var(--border); border-radius: 0.5rem; padding: 1rem; min-width: 0; }
h2 { font-size: 1.0625rem; margin: 0 0 0.5rem; }
p { margin: 0.25rem 0; }
.meta { font-size: 0.8125rem; color: var(--muted); }
.meta.tight { margin: 0.25rem 0 0; }
ul.items a { color: inherit; display: inline-flex; align-items: center; min-height: 2.75rem; }
.banner { border: 1px solid var(--border); border-radius: 0.5rem; padding: 0.75rem 1rem; background: var(--surface); overflow-wrap: anywhere; }
.banner.ok { border-color: var(--ok); }
.banner.warn { border-color: var(--warn); }
.alert { border: 1px solid var(--error); border-radius: 0.5rem; padding: 0.75rem 1rem; background: var(--surface); overflow-wrap: anywhere; }
#alerts { display: grid; gap: 0.75rem; }
#alerts:empty { display: none; }
ul.items { list-style: none; margin: 0; padding: 0; }
ul.items > li { padding: 0.75rem 0; border-bottom: 1px solid var(--border); }
ul.items > li:last-child { border-bottom: 0; }
.row { display: flex; flex-wrap: wrap; gap: 0.25rem 0.75rem; align-items: center; justify-content: space-between; overflow-wrap: anywhere; }
.pill { display: inline-flex; gap: 0.25rem; align-items: center; font-size: 0.8125rem; font-weight: 700; border-radius: 999px; padding: 0.25rem 0.625rem; border: 1px solid currentColor; white-space: nowrap; }
.pill.healthy { color: var(--ok); }
.pill.degraded { color: var(--warn); }
.pill.down { color: var(--error); }
.pill.unknown, .pill.stale { color: var(--muted); }
details { margin-top: 0.5rem; overflow-x: auto; }
summary { min-height: 2.75rem; display: flex; align-items: center; cursor: pointer; color: var(--muted); }
summary::before { content: "\25B8"; margin-right: 0.5rem; }
details[open] > summary::before { content: "\25BE"; }
table { width: 100%; border-collapse: collapse; font-size: 0.8125rem; }
th, td { text-align: left; padding: 0.25rem 0.5rem 0.25rem 0; border-bottom: 1px solid var(--border); vertical-align: top; }
td.err { overflow-wrap: anywhere; }
meter { width: 100%; height: 0.75rem; }
.empty { color: var(--muted); }
button { min-height: 2.75rem; min-width: 2.75rem; border: 0; border-radius: 0.375rem; padding: 0 1rem; font: inherit; background: var(--btn2-bg); color: var(--text); cursor: pointer; }
button.primary { background: var(--btn-bg); color: var(--btn-text); }
.status { font-size: 0.875rem; color: var(--muted); }
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/static/status.css

# BEGIN-PAYLOAD platform/status/static/status.js
payload_status_js() {
  cat <<'PLATFORM_PAYLOAD_EOF'
// status.js: polls /api/status every 30 s and patches the server-rendered page in place. The page works without it;
// "Refresh now" exists only once this script has run. It never uses innerHTML: every string is set as text, and a
// time token (`[[time:<UTC ISO>|<hm|hms|dt>]]`, see view.go) becomes a <time datetime=UTC> element converted to the
// viewer's zone with an explicit zone label (the UTC value stays in the title).
(function (root) {
  'use strict';

  var POLL_MS = 30000;
  var AGE_TICK_MS = 5000;
  var STALE_MS = 90000;
  var TOKEN = /\[\[time:(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)\|(hm|hms|dt)\]\]/g;
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  function create(env) {
    var doc = env.document;
    var state = {
      expired: false, inflight: null, checking: false, collectedAt: null, view: null,
      serverBannerKey: null, domBannerKey: null, statusSig: null, ageNode: null,
      pollTimer: null, ageTimer: null
    };
    var els = {};

    // ---- time and text helpers -------------------------------------------------------------------------------

    function zoneLabel(d) {
      try {
        var parts = new env.Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(d);
        for (var i = 0; i < parts.length; i++) {
          if (parts[i].type === 'timeZoneName') { return parts[i].value; }
        }
      } catch (e) { /* fall through to UTC */ }
      return 'UTC';
    }

    function utcTitle(d) {
      return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + ' ' +
        pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds()) + ' UTC';
    }

    function fmtTime(iso, fmt) {
      var d = new Date(iso);
      if (isNaN(d.getTime())) { return iso; }
      var hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
      var out = fmt === 'hms' ? hm + ':' + pad(d.getSeconds()) : hm;
      if (fmt === 'dt') { out = MONTHS[d.getMonth()] + ' ' + d.getDate() + ', ' + hm; }
      return out + ' ' + zoneLabel(d);
    }

    function timeEl(iso, fmt) {
      var t = doc.createElement('time');
      t.setAttribute('datetime', iso);
      var d = new Date(iso);
      if (!isNaN(d.getTime())) { t.setAttribute('title', utcTitle(d)); }
      t.textContent = fmtTime(iso, fmt);
      return t;
    }

    // rich turns a token string into text nodes and <time> elements.
    function rich(str) {
      var out = [];
      var last = 0;
      var m;
      str = String(str == null ? '' : str);
      TOKEN.lastIndex = 0;
      while ((m = TOKEN.exec(str)) !== null) {
        if (m.index > last) { out.push(doc.createTextNode(str.slice(last, m.index))); }
        out.push(timeEl(m[1], m[2]));
        last = m.index + m[0].length;
      }
      if (last < str.length) { out.push(doc.createTextNode(str.slice(last))); }
      return out;
    }

    function h(tag, cls, kids) {
      var e = doc.createElement(tag);
      if (cls) { e.className = cls; }
      (kids || []).forEach(function (k) { if (k != null) { e.appendChild(typeof k === 'string' ? doc.createTextNode(k) : k); } });
      return e;
    }

    function slot(el, sig, build) {
      if (!el || el.__sig === sig) { return; }
      el.__sig = sig;
      el.replaceChildren.apply(el, build());
    }

    function setClass(el, cls) { if (el.className !== cls) { el.className = cls; } }

    function pill(p) {
      var s = h('span', 'pill ' + p.class, [h('span', '', [p.icon]), ' ' + p.text]);
      s.firstChild.setAttribute('aria-hidden', 'true');
      return s;
    }

    function ago(ms) {
      var s = Math.max(0, Math.round(ms / 1000));
      if (s < 100) { return s + ' s'; }
      var m = Math.round(s / 60);
      if (m < 100) { return m + ' min'; }
      return Math.round(m / 60) + ' h';
    }

    // ---- banner ----------------------------------------------------------------------------------------------

    function writeBanner(key, cls, build) {
      if (state.domBannerKey === key) { return; }
      state.domBannerKey = key;
      setClass(els.banner, 'banner ' + cls);
      els.banner.replaceChildren.apply(els.banner, build());
    }

    // patchBanner compares the raw server string (never the converted DOM text), so an unchanged banner is never
    // rewritten or re-announced.
    function patchBanner(b) {
      var key = JSON.stringify(b);
      state.serverBannerKey = key;
      writeBanner(key, b.class, function () { return [h('strong', '', [b.headline]), ' '].concat(b.detail ? rich(b.detail) : []); });
    }

    // failureBanner: "Showing data from <time>. It may be out of date." The next successful poll restores the last
    // server string, because the DOM key then differs from it.
    function failureBanner() {
      if (!state.collectedAt) { return; }
      writeBanner('override:' + state.collectedAt, 'warn',
        function () { return [h('strong', '', rich('Showing data from [[time:' + state.collectedAt + '|hm]]. It may be out of date.'))]; });
    }

    // ---- sections --------------------------------------------------------------------------------------------

    function errCard(e) {
      return h('div', 'alert', [h('strong', '', [e.title]), ' ' + e.detail]);
    }

    function asOf(el, iso) {
      slot(el, 'asof:' + iso, function () { return iso ? rich('As of [[time:' + iso + '|hms]]') : []; });
    }

    function meter(pct, label) {
      var m = h('meter', '', []);
      m.setAttribute('min', '0');
      m.setAttribute('max', '100');
      m.setAttribute('value', String(pct));
      m.setAttribute('aria-label', label);
      return m;
    }

    function nameNode(it) {
      if (it.href && /^https:\/\//.test(it.href)) {
        var a = h('a', 'applink', [it.name]);
        a.setAttribute('href', it.href);
        return a;
      }
      return doc.createTextNode(it.name);
    }

    function runsBody(it) {
      if (it.runs_err) { return [h('p', 'meta', [it.runs_err])]; }
      if (!it.runs || !it.runs.length) { return [h('p', 'meta', ['No runs recorded.'])]; }
      var head = h('tr', '', ['Started', 'Job', 'Result', 'Took'].map(function (c) { return h('th', '', [c]); }));
      var rows = it.runs.map(function (r) {
        return h('tr', '', [h('td', '', rich(r.started)), h('td', '', [r.job]), h('td', 'err', [r.result]), h('td', '', [r.took])]);
      });
      return [h('table', '', [h('thead', '', [head]), h('tbody', '', rows)])];
    }

    function newApp(it) {
      var li = h('li', '', [
        h('div', 'row', [h('strong', 'name', []), h('span', 'pillslot', [])]),
        h('div', 'extras', []),
        h('div', 'meta info', []),
        h('div', 'notes', []),
        h('details', 'runs', [h('summary', '', []), h('div', 'runsbody', [])])
      ]);
      li.setAttribute('data-app', it.key);
      return li;
    }

    function patchApp(li, it) {
      slot(li.querySelector('.name'), 'n:' + it.name + '|' + it.href, function () { return [nameNode(it)]; });
      slot(li.querySelector('.pillslot'), 'p:' + JSON.stringify(it.pill), function () { return [pill(it.pill)]; });
      slot(li.querySelector('.extras'), 'e:' + it.ids + '|' + it.last_seen, function () {
        var out = [];
        if (it.ids) { out.push(h('p', 'meta ids', [it.ids])); }
        if (it.last_seen) { out.push(h('p', 'meta lastseen', rich(it.last_seen))); }
        return out;
      });
      slot(li.querySelector('.info'), 'i:' + it.info + '|' + it.has_meter + '|' + it.mem_pct + '|' + it.mem_label, function () {
        var out = rich(it.info).concat([' · ']);
        if (it.has_meter) {
          out.push(meter(it.mem_pct, it.name + ' memory use'));
          out.push(h('span', 'sr-only', [it.mem_pct + '% used']));
          out.push(' ');
        }
        out.push(it.mem_label);
        return out;
      });
      slot(li.querySelector('.notes'), 'x:' + JSON.stringify(it.notes), function () {
        return (it.notes || []).map(function (n) { return h('p', 'meta note', [n]); });
      });
      slot(li.querySelector('summary'), 'r:' + it.runs_label, function () { return [it.runs_label]; });
      slot(li.querySelector('.runsbody'), 'b:' + JSON.stringify([it.runs_err, it.runs]), function () { return runsBody(it); });
    }

    function contains(a, b) { return !!(a && b && (a === b || a.contains(b))); }

    function interacting(list) {
      if (contains(list, doc.activeElement)) { return true; }
      var ds = list.querySelectorAll('details');
      for (var i = 0; i < ds.length; i++) { if (ds[i].open) { return true; } }
      return false;
    }

    function patchAppsList(list, items) {
      var byKey = {};
      Array.prototype.slice.call(list.children).forEach(function (li) { byKey[li.getAttribute('data-app')] = li; });
      var hold = interacting(list); // no re-sort while focus or an open details is in the list
      var seen = {};
      items.forEach(function (it) {
        var li = byKey[it.key];
        if (!li) { li = newApp(it); list.appendChild(li); byKey[it.key] = li; }
        seen[it.key] = true;
        patchApp(li, it);
      });
      Object.keys(byKey).forEach(function (k) { if (!seen[k]) { list.removeChild(byKey[k]); } });
      if (hold) { return; }
      items.forEach(function (it, i) {
        if (list.children[i] !== byKey[it.key]) { list.insertBefore(byKey[it.key], list.children[i] || null); }
      });
    }

    function patchApps(a) {
      var body = els.appsBody;
      var list = body.querySelector('.items');
      if (a.err) {
        slot(body, 'err:' + JSON.stringify(a.err), function () { return [errCard(a.err)]; });
      } else if (a.empty) {
        slot(body, 'empty', function () { return [h('p', 'empty', ['No apps are registered yet. Apps appear here after their first deploy.'])]; });
      } else {
        if (!list || body.__sig) {
          body.__sig = null;
          list = h('ul', 'items', []);
          list.setAttribute('id', 'apps-list');
          body.replaceChildren(list);
        }
        patchAppsList(list, a.items || []);
      }
      asOf(els.appsAsOf, a.as_of);
    }

    function patchPlatform(p) {
      var list = els.platformList;
      var byKey = {};
      Array.prototype.slice.call(list.children).forEach(function (li) { byKey[li.getAttribute('data-key')] = li; });
      var seen = {};
      p.items.forEach(function (it, i) {
        var li = byKey[it.name];
        if (!li) {
          li = h('li', '', [h('div', 'row', [h('span', 'name', [it.name]), h('span', 'pillslot', [])]), h('div', 'meta detail', [])]);
          li.setAttribute('data-key', it.name);
          list.insertBefore(li, list.children[i] || null);
          byKey[it.name] = li;
        }
        seen[it.name] = true;
        slot(li.querySelector('.pillslot'), 'p:' + JSON.stringify(it.pill), function () { return [pill(it.pill)]; });
        slot(li.querySelector('.detail'), 'd:' + it.detail, function () { return rich(it.detail); });
      });
      Object.keys(byKey).forEach(function (k) { if (!seen[k]) { list.removeChild(byKey[k]); } });
      asOf(els.platformAsOf, p.as_of);
    }

    function patchMemory(m) {
      slot(els.memBody, 'm:' + JSON.stringify(m), function () {
        if (m.err) { return [errCard(m.err)]; }
        if (m.unknown) { return [h('p', 'empty', rich(m.unknown))]; }
        var kids = [meter(m.mem_pct, 'Host memory used'), h('span', 'sr-only', [m.mem_pct + '% used'])];
        var line = [];
        if (m.pill) { line.push(pill(m.pill)); line.push(' '); }
        kids.push(h('p', '', line.concat([m.text])));
        kids.push(h('p', 'meta tight', [m.conns + ' ' + m.pgbouncer]));
        return kids;
      });
      asOf(els.memAsOf, m.as_of);
    }

    function patchBackup(b) {
      slot(els.bkBody, 'b:' + JSON.stringify(b), function () {
        if (b.err) { return [errCard(b.err)]; }
        if (b.neutral) { return [h('p', 'empty', [b.neutral])]; }
        return [h('p', '', (b.pill ? [pill(b.pill), ' '] : []).concat(rich(b.text)))];
      });
      asOf(els.bkAsOf, b.as_of);
    }

    function patchJobs(j) {
      slot(els.jobsBody, 'j:' + JSON.stringify(j), function () {
        if (j.err) { return [errCard(j.err)]; }
        if (j.neutral) { return [h('p', 'empty', [j.neutral])]; }
        return [h('p', 'meta', [j.text])];
      });
      asOf(els.jobsAsOf, j.as_of);
    }

    // ---- status line, alerts and the Refresh button ----------------------------------------------------------

    function renderStatus() {
      var line = els.asof;
      if (state.checking) {
        state.statusSig = 'checking';
        state.ageNode = null;
        if (line.textContent !== 'Checking...') { line.textContent = 'Checking...'; }
        return;
      }
      if (!state.collectedAt) {
        if (state.statusSig !== 'none') { state.statusSig = 'none'; state.ageNode = null; line.textContent = 'No data yet.'; }
        return;
      }
      var age = ', ' + ago(env.now() - new Date(state.collectedAt).getTime()) + ' old.';
      if (state.statusSig !== 'data:' + state.collectedAt || !state.ageNode) {
        state.statusSig = 'data:' + state.collectedAt;
        state.ageNode = doc.createTextNode(age);
        line.replaceChildren.apply(line, [doc.createTextNode('Data from '), timeEl(state.collectedAt, 'hms'), state.ageNode]);
        return;
      }
      if (state.ageNode.data !== age) { state.ageNode.data = age; }
    }

    function reload() { env.location.assign('/'); }

    function button(label, primary, onClick) {
      var b = h('button', primary ? 'primary' : '', [label]);
      b.setAttribute('type', 'button');
      b.addEventListener('click', onClick);
      return b;
    }

    function clearAlerts() {
      if (els.alerts.children.length) { els.alerts.replaceChildren(); }
    }

    function showRetry() {
      var key = 'retry:' + state.collectedAt;
      if (els.alerts.__sig === key) { return; }
      els.alerts.__sig = key;
      var a = h('div', 'alert', [h('strong', '', ["Can't refresh."]), ' '].concat(
        state.collectedAt ? rich('Showing data from [[time:' + state.collectedAt + '|hms]].') : ['No data has loaded yet.'],
        [' ', button('Retry', false, function () { refresh(); })]));
      a.setAttribute('role', 'alert');
      els.alerts.replaceChildren(a);
    }

    function showReload() {
      els.alerts.__sig = 'reload';
      var a = h('div', 'alert', [h('strong', '', ['Your session expired.']), ' Reload to sign in again. ', button('Reload', true, reload)]);
      a.setAttribute('role', 'alert');
      els.alerts.replaceChildren(a);
    }

    // rescueFocus: when a patch removed the focused element, focus moves to Refresh now on any path.
    function rescueFocus(prev) {
      if (prev && prev !== doc.body && !prev.isConnected && els.refresh) { els.refresh.focus(); }
    }

    // ---- fetching --------------------------------------------------------------------------------------------

    function stopPolling() {
      if (state.pollTimer != null) { env.clearInterval(state.pollTimer); state.pollTimer = null; }
    }

    function expire() {
      var prev = doc.activeElement;
      state.expired = true;
      state.checking = false;
      stopPolling();
      showReload();
      failureBanner();
      if (els.refresh.textContent !== 'Reload') { els.refresh.textContent = 'Reload'; }
      renderStatus();
      rescueFocus(prev);
    }

    function fail() {
      state.checking = false;
      showRetry();
      if (state.collectedAt && env.now() - new Date(state.collectedAt).getTime() > STALE_MS) { failureBanner(); }
      renderStatus();
    }

    function valid(d) {
      return d && typeof d === 'object' && d.banner && d.apps && d.platform && d.memory && d.backup && d.jobs;
    }

    function apply(d) {
      var prev = doc.activeElement;
      state.view = d;
      state.collectedAt = d.collected_at || null;
      state.checking = false;
      patchBanner(d.banner);
      patchApps(d.apps);
      patchPlatform(d.platform);
      patchMemory(d.memory);
      patchBackup(d.backup);
      patchJobs(d.jobs);
      clearAlerts();
      els.alerts.__sig = null;
      renderStatus();
      rescueFocus(prev);
    }

    function doFetch() {
      state.checking = true;
      renderStatus();
      var p;
      try {
        p = env.fetch('/api/status', { redirect: 'manual', credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
      } catch (e) {
        fail();
        return Promise.resolve();
      }
      return Promise.resolve(p).then(function (res) {
        if (res.type === 'opaqueredirect' || res.status === 401 || res.status === 403) { expire(); return null; }
        if (!res.ok) { fail(); return null; }
        return res.json().then(function (d) {
          if (!valid(d)) { fail(); return; }
          apply(d);
        }, function () { fail(); });
      }, function () { fail(); });
    }

    // refresh: at most one request in flight; Refresh now and the timer share it.
    function refresh() {
      if (state.expired) { return Promise.resolve(); }
      if (state.inflight) { return state.inflight; }
      var p = doFetch().then(function () { state.inflight = null; }, function () { state.inflight = null; });
      state.inflight = p;
      return p;
    }

    function onVisibility() {
      if (!doc.hidden && !state.expired) { refresh(); }
    }

    function start() {
      els.banner = doc.getElementById('banner');
      var seeded = els.banner.getAttribute('data-banner');
      if (seeded) { state.serverBannerKey = seeded; state.domBannerKey = seeded; }
      els.alerts = doc.getElementById('alerts');
      els.asof = doc.getElementById('asof');
      els.appsBody = doc.getElementById('apps-body');
      els.appsAsOf = doc.getElementById('apps-asof');
      els.platformList = doc.getElementById('platform-list');
      els.platformAsOf = doc.getElementById('platform-asof');
      els.memBody = doc.getElementById('mem-body');
      els.memAsOf = doc.getElementById('mem-asof');
      els.bkBody = doc.getElementById('bk-body');
      els.bkAsOf = doc.getElementById('bk-asof');
      els.jobsBody = doc.getElementById('jobs-body');
      els.jobsAsOf = doc.getElementById('jobs-asof');
      var slotEl = doc.getElementById('refresh-slot');
      els.refresh = button('Refresh now', false, function () { if (state.expired) { reload(); } else { refresh(); } });
      els.refresh.setAttribute('id', 'refresh');
      slotEl.replaceChildren(els.refresh);

      state.collectedAt = els.asof.getAttribute('data-collected') || null;
      // Convert the server-rendered UTC times once at load.
      doc.querySelectorAll('time').forEach(function (t) {
        var iso = t.getAttribute('datetime');
        var f = t.getAttribute('data-fmt');
        if (iso && f) { t.textContent = fmtTime(iso, f); }
      });
      renderStatus();
      state.pollTimer = env.setInterval(function () { if (!doc.hidden) { refresh(); } }, POLL_MS);
      state.ageTimer = env.setInterval(function () { if (!state.checking) { renderStatus(); } }, AGE_TICK_MS);
      doc.addEventListener('visibilitychange', onVisibility);
      return refresh();
    }

    return { start: start, refresh: refresh, state: state, rich: rich, fmtTime: fmtTime, onVisibility: onVisibility, tickAge: renderStatus };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { create: create };
  } else {
    var c = create({
      document: root.document, fetch: root.fetch.bind(root), Intl: root.Intl, location: root.location,
      now: function () { return Date.now(); },
      setInterval: root.setInterval.bind(root), clearInterval: root.clearInterval.bind(root)
    });
    c.start();
  }
})(typeof window !== 'undefined' ? window : globalThis);
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/static/status.js

# BEGIN-PAYLOAD platform/status/compose.yaml
payload_compose_yaml() {
  cat <<'PLATFORM_PAYLOAD_EOF'
# Platform status page and alerter: one image (platform-status:<source hash>, built on the host by install-status.sh),
# two containers on the `platform` network only. Neither publishes a port; the only way to the page is the Traefik route
# (route.yml.tmpl) behind the Access gate. They carry no `platform.app` label (platform infrastructure, not apps).
#
# Host-side inputs (never written here, validated by install-status.sh):
# - /var/lib/platform/status (the collector's snapshot), /var/lib/platform/backup-status and /var/lib/platform/jobs-status:
#   read-only in both containers.
# - /etc/platform/status-page/ holds the page's copy of access.env (root:65532 0640, the page's primary gid) and is
#   mounted into the page only. It is mounted as a directory, never as the single file: the installer replaces its copy
#   by temp file + rename, and a single-file bind mount would keep the old inode.
# - /var/lib/platform/notifs is the hub key directory (deploy:64324 2750, four files written by the notifs exchange),
#   mounted read-only into the alerter only, as a DIRECTORY for the same reason; the alerter re-reads the files on every
#   send (read through group_add 64324) and an empty directory just means "no key yet".
# - /var/lib/platform/status-state is the one writable mount (the alerter's alerts.tsv, 65532:65532 0755).
# The alerter's defaults (STATUS_KEY_DIR=/var/lib/platform/notifs, STATUS_STATE_DIR=/var/lib/platform/status-state,
# STATUS_PAGE_URL=http://platform-status:8080/healthz, healthcheck URL http://127.0.0.1:8080/healthz) match this file, so
# nothing but GOMEMLIMIT and PLATFORM_DOMAIN is set here.
#
# The alerter deliberately has no depends_on (it does not wait for the page): a page that cannot start must still be alerted on, and the
# alerter's own probe of the page /healthz is what reports it.
#
# Rules this file keeps (platform/status/test_status_stack.sh enforces them):
# - It stays inside the small YAML subset (block style only) so the tests can read it without a YAML library.
# - Nothing in `environment:` is secret; every secret is a mounted file. GOMEMLIMIT is about 75% of mem_limit.
name: platform-status

services:
  platform-status:
    image: platform-status:${STATUS_TAG:?STATUS_TAG must be set}
    pull_policy: never
    container_name: platform-status
    command:
      - serve
    environment:
      GOMEMLIMIT: 36MiB
      PLATFORM_DOMAIN: ${PLATFORM_DOMAIN:?PLATFORM_DOMAIN must be set}
    volumes:
      - /var/lib/platform/status:/var/lib/platform/status:ro
      - /var/lib/platform/backup-status:/var/lib/platform/backup-status:ro
      - /var/lib/platform/jobs-status:/var/lib/platform/jobs-status:ro
      - /etc/platform/status-page:/etc/platform/status-page:ro
    tmpfs:
      - /tmp
    user: "65532:65532"
    networks:
      - platform
    restart: unless-stopped
    mem_limit: 48m
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    read_only: true
    healthcheck:
      test:
        - CMD
        - /status
        - healthcheck
        - page
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 30s

  platform-alerter:
    image: platform-status:${STATUS_TAG:?STATUS_TAG must be set}
    pull_policy: never
    container_name: platform-alerter
    command:
      - alert
    environment:
      GOMEMLIMIT: 24MiB
      PLATFORM_DOMAIN: ${PLATFORM_DOMAIN:?PLATFORM_DOMAIN must be set}
    volumes:
      - /var/lib/platform/status:/var/lib/platform/status:ro
      - /var/lib/platform/backup-status:/var/lib/platform/backup-status:ro
      - /var/lib/platform/jobs-status:/var/lib/platform/jobs-status:ro
      - /var/lib/platform/status-state:/var/lib/platform/status-state
      - /var/lib/platform/notifs:/var/lib/platform/notifs:ro
    tmpfs:
      - /tmp
    user: "65532:65532"
    group_add:
      - "64324"
    networks:
      - platform
    restart: unless-stopped
    mem_limit: 32m
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    read_only: true
    healthcheck:
      test:
        - CMD
        - /status
        - healthcheck
        - alerter
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 30s

networks:
  platform:
    external: true
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/compose.yaml

# BEGIN-PAYLOAD platform/status/route.yml.tmpl
payload_route_yml_tmpl() {
  cat <<'PLATFORM_PAYLOAD_EOF'
# Generated by platform install-status for the status page. Do not edit; ${PLATFORM_DOMAIN} is filled in at install.
# Same shape as the per-app routes platform/deploy/deploy.sh renders: one router, one service with a health check, so a
# stopped page answers 503 (Cloudflare passes the friendly body through) instead of a 502.
http:
  routers:
    status:
      rule: Host(`status.${PLATFORM_DOMAIN}`)
      entryPoints: [web]
      service: status
  services:
    status:
      loadBalancer:
        healthCheck:
          path: /healthz
          interval: 5s
          timeout: 3s
        servers:
          - url: http://platform-status:8080
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/route.yml.tmpl

# BEGIN-PAYLOAD platform/status/collect.sh
payload_collect_sh() {
  cat <<'PLATFORM_PAYLOAD_EOF'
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
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/collect.sh

# BEGIN-PAYLOAD platform/status/platform-status-collect.service
payload_platform_status_collect_service() {
  cat <<'PLATFORM_PAYLOAD_EOF'
[Unit]
Description=Platform status collector (writes the snapshot files the status page and alerter read)
After=docker.service
Wants=docker.service

[Service]
Type=oneshot
User=root
ExecStart=/opt/platform/status/collect.sh
TimeoutStartSec=25
Nice=10
MemoryHigh=96M
MemoryMax=128M
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/platform-status-collect.service

# BEGIN-PAYLOAD platform/status/platform-status-collect.timer
payload_platform_status_collect_timer() {
  cat <<'PLATFORM_PAYLOAD_EOF'
[Unit]
Description=Platform status collector timer (every 30 seconds)

[Timer]
OnBootSec=30s
OnUnitActiveSec=30s
AccuracySec=1s
Unit=platform-status-collect.service

[Install]
WantedBy=timers.target
PLATFORM_PAYLOAD_EOF
}
# END-PAYLOAD platform/status/platform-status-collect.timer

# image_inputs: "<path under platform/status> <payload function>" for every image BUILD INPUT: exactly the files the
# Dockerfile COPYs (compose.yaml, the collector, the route and the units are applied, not built into the image, so they are
# not here). The image tag is a hash of exactly these files.
image_inputs() {
  cat <<'LIST'
go.mod payload_go_mod
go.sum payload_go_sum
Dockerfile payload_Dockerfile
alert.go payload_alert_go
alerter.go payload_alerter_go
alertstate.go payload_alertstate_go
health.go payload_health_go
hub.go payload_hub_go
limits.go payload_limits_go
main.go payload_main_go
model.go payload_model_go
parse.go payload_parse_go
server.go payload_server_go
view.go payload_view_go
internal/platform/access.go payload_access_go
internal/platform/support.go payload_support_go
templates/page.html payload_page_html
static/status.css payload_status_css
static/status.js payload_status_js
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
  STATUS_TAG="$(source_hash "$TMP/build")"
}

# ---- host inputs: each chk_* prints one line per problem (never a file's content) and always returns 0 ----

# file_meta <path>: "<uid>:<gid> <octal mode>".
file_meta() { priv stat -c '%u:%g %a' -- "$1"; }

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

chk_paths() {
  chk_path_kind "install directory" "$INSTALL_DIR"
  chk_path_kind "snapshot directory" "$SNAP_DIR"
  chk_path_kind "state directory" "$STATE_DIR"
  chk_path_kind "status-page input directory" "$PAGE_DIR"
  local p
  for p in "$ROUTE_FILE" "$UNIT_DIR/$SERVICE_UNIT" "$UNIT_DIR/$TIMER_UNIT" "$PAGE_DIR/access.env"; do
    chk_file_kind "$p"
    chk_file_kind "$p.new"
  done
}

# chk_file_kind <path>: a directory or symlink where a placed file goes fails closed (mv would move into a directory).
chk_file_kind() {
  if priv test -L "$1"; then
    echo "$1 is a symlink (refusing to replace it; remove it first)"
  elif priv test -d "$1"; then
    echo "$1 is a directory, not a file (remove it first)"
  fi
}

# chk_existing_dirs: the directories other installers own must already exist (a bind mount would otherwise create them as root).
chk_existing_dirs() {
  local label path hint
  while IFS='|' read -r label path hint; do
    if priv test -L "$path" || ! priv test -d "$path"; then echo "$label $path is missing or not a directory (run \`$hint\`)"; fi
  done <<LIST
the ingress dynamic directory|$DYNAMIC_DIR|make host-ingress HOST=<alias> ARGS=install
the jobs-status directory|$JOBS_STATUS_DIR|make host-jobs HOST=<alias> ARGS=install
the backup-status directory|$BACKUP_STATUS_DIR|make host-backup HOST=<alias> ARGS=install
LIST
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

deploy_uid() { getent passwd deploy | cut -d: -f3; }

# chk_notifs_dir: the hub key directory (made by install-data.sh as deploy:JOBS_GID 2750). The directory is always
# checked; the four files only when present, so a freshly created empty directory passes (no key delivered yet: the
# alerter logs "no key" and sends nothing until the notifs exchange fills it).
chk_notifs_dir() {
  local uid meta nf
  if [ -L "$NOTIFS_DIR" ]; then
    echo "the hub key directory $NOTIFS_DIR is a symlink"
    return 0
  fi
  if [ ! -d "$NOTIFS_DIR" ]; then
    echo "the hub key directory $NOTIFS_DIR is missing or not a directory (run \`make host-data HOST=<alias> ARGS=install\`)"
    return 0
  fi
  uid="$(deploy_uid 2>/dev/null || true)"
  if ! [[ "$uid" =~ ^[0-9]+$ ]]; then
    echo "the deploy user was not found, so the owner of the hub key directory $NOTIFS_DIR cannot be verified"
    return 0
  fi
  meta="$(file_meta "$NOTIFS_DIR")" || meta="unreadable"
  [ "$meta" = "$uid:$JOBS_GID 2750" ] || echo "$NOTIFS_DIR uid:gid/mode is '$meta', want '$uid:$JOBS_GID 2750' (owner deploy, group $JOBS_GID, setgid, mode 2750)"
  for nf in $NOTIFS_KEY_FILES; do
    if priv test -L "$NOTIFS_DIR/$nf"; then
      echo "$NOTIFS_DIR/$nf is a symlink"
    elif priv test -e "$NOTIFS_DIR/$nf"; then
      meta="$(file_meta "$NOTIFS_DIR/$nf")" || meta="unreadable"
      [ "$meta" = "$uid:$JOBS_GID 640" ] || echo "$NOTIFS_DIR/$nf uid:gid/mode is '$meta', want '$uid:$JOBS_GID 640' (owner deploy, group $JOBS_GID, mode 0640)"
    fi
  done
}

# chk_access_source: /etc/platform/access.env holds exactly ACCESS_TEAM_DOMAIN and ACCESS_AUD (values never printed).
chk_access_source() {
  local raw line team=0 aud=0 bad=0
  chk_regular "access.env" "$ACCESS_SRC" || return 0
  raw="$(priv cat -- "$ACCESS_SRC" 2>/dev/null)" || { echo "cannot read access.env: $ACCESS_SRC"; return 0; }
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    [[ "$line" != \#* ]] || continue
    if [[ "$line" =~ ^ACCESS_TEAM_DOMAIN=[a-z0-9][a-z0-9.-]*$ ]]; then team=$((team + 1))
    elif [[ "$line" =~ ^ACCESS_AUD=[0-9a-f]{64}$ ]]; then aud=$((aud + 1))
    else bad=1; fi
  done <<<"$raw"
  [ "$team" -eq 1 ] && [ "$aud" -eq 1 ] && [ "$bad" -eq 0 ] || echo "access.env ($ACCESS_SRC) must hold exactly ACCESS_TEAM_DOMAIN=<team domain> and ACCESS_AUD=<64 hex> (run \`make host-access-env HOST=<alias>\`)"
}

# chk_disk: free space for a build.
chk_disk() {
  local path="${INSTALL_STATUS_DISK_PATH:-}" avail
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
  if ! priv timeout "$NET_TIMEOUT" docker pull "$ref" >"$TMP/pull.log" 2>&1; then
    echo "cannot pull the pinned builder image $ref (registry unreachable?): the image build needs the network"
    tail -n 5 "$TMP/pull.log" 2>/dev/null | sed 's/^/    /' || true
    return 0
  fi
  if ! priv timeout "$NET_TIMEOUT" docker run --rm -e GOTOOLCHAIN=local -v "$dir:/src:ro" -w /src "$ref" go mod download >"$TMP/modproxy.log" 2>&1; then
    echo "\`go mod download\` failed (module proxy unreachable?): the image build needs the network"
    tail -n 5 "$TMP/modproxy.log" 2>/dev/null | sed 's/^/    /' || true
  fi
}

# ctr_problems [run] <name>...: one line per container that is absent, not running or (without "run") not healthy.
ctr_problems() {
  local only_run="" name st state health
  if [ "${1:-}" = "run" ]; then only_run=1; shift; fi
  for name in "$@"; do
    if ! st="$(dk inspect --format '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$name" 2>/dev/null)"; then
      echo "container $name does not exist"
      continue
    fi
    state="${st%%|*}"
    health="${st#*|}"
    if [ "$state" != "running" ]; then
      echo "$name is $state"
    elif [ -z "$only_run" ] && [ "$health" != "healthy" ]; then
      echo "$name is ${health:-without a health status}"
    fi
  done
}

print_instructions() {
  err ""
  err "Prerequisites are installed by their own targets, never here:"
  err "  make host-ingress HOST=<alias> ARGS=install       (the route directory, ingress.env)"
  err "  make host-access-env HOST=<alias>                  (access.env)"
  err "  make host-jobs HOST=<alias> ARGS=install           (jobs-status)"
  err "  make host-backup HOST=<alias> ARGS=install         (backup-status)"
  err "  make host-data HOST=<alias> ARGS=install           (the hub key directory $NOTIFS_DIR; filled by the notifs exchange)"
}

# ---- file helpers ----

# place_file <src> <dest> <mode> [gid]: copy, own as root:<gid|root>, chmod, then atomic rename. Reports already/changed and
# sets PLACED=1 when the destination changed (PLACED=0 otherwise).
place_file() {
  local src="$1" dest="$2" mode="$3" gid="${4:-0}"
  PLACED=0
  if priv test -f "$dest" && ! priv test -L "$dest" && priv cmp -s "$src" "$dest" && [ "$(file_meta "$dest")" = "0:$gid $mode" ]; then
    info "already: $dest"
    return 0
  fi
  # install replaces a pre-planted $dest.new instead of following it, and sets owner and mode in one step.
  priv install -m "$mode" -o root -g "$gid" -- "$src" "$dest.new"
  priv mv -f -T -- "$dest.new" "$dest"
  info "changed: $dest"
  CHANGED=1
  PLACED=1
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
  tmpl="$(payload_route_yml_tmpl)"
  # shellcheck disable=SC2016 # the ${PLATFORM_DOMAIN} placeholder is literal on purpose
  printf '%s\n' "${tmpl//'${PLATFORM_DOMAIN}'/$DOMAIN}" > "$1"
}

# ---- compose helpers ----

compose() { priv env "STATUS_TAG=$STATUS_TAG" "PLATFORM_DOMAIN=$DOMAIN" docker compose -p "$PROJECT" -f "$INSTALL_DIR/compose.yaml" "$@"; }

wait_healthy() {
  local deadline problems
  deadline=$((SECONDS + HEALTH_TIMEOUT))
  while :; do
    problems="$(ctr_problems "$PAGE_CTR" "$ALERT_CTR")"
    [ -n "$problems" ] || return 0
    if [ "$SECONDS" -ge "$deadline" ]; then
      err "$problems"
      die "the status containers are not healthy after ${HEALTH_TIMEOUT}s (unhealthy: $(tr '\n' ';' <<<"$problems")); inputs.sha256 is not written, so the next install recreates what changed"
    fi
    sleep "$POLL"
  done
}

image_present() { dk image inspect "$1" >/dev/null 2>&1; }

# build_image <ref> <context dir>: bounded build with the log kept out of the output unless it fails.
build_image() {
  local ref="$1" dir="$2" log="$TMP/build.log"
  info "building: $ref (up to $((BUILD_TIMEOUT / 60)) minutes)"
  if ! priv timeout "$BUILD_TIMEOUT" docker build -f "$dir/Dockerfile" --build-arg "VERSION=${ref##*:}" -t "$ref" "$dir" >"$log" 2>&1; then
    tail -n 25 "$log" >&2 || true
    die "the build of $ref failed or timed out after $((BUILD_TIMEOUT / 60)) minutes (see the last lines above; a pull or module download error is a network problem, not a payload bug)"
  fi
  info "changed: image $ref"
  CHANGED=1
}

# ---- install ----

# snapshot_age: seconds since host.tsv's collected_at; fails when it is missing or unparsable.
snapshot_age() {
  local line at epoch now
  line="$(priv cat -- "$SNAP_DIR/host.tsv" 2>/dev/null | head -n 1)" || return 1
  at="${line%%$'\t'*}"
  [[ "$at" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || return 1
  epoch="$(date -u -d "$at" +%s 2>/dev/null)" || return 1
  now="${INSTALL_STATUS_NOW:-$(date +%s)}"
  printf '%s\n' "$((now - epoch))"
}

# sha_file <path>: hex sha256 of the file (empty when unreadable).
sha_file() { priv sha256sum -- "$1" 2>/dev/null | cut -d ' ' -f 1 || true; }

wanted_record() { printf 'access.env=%s\n' "$ACCESS_HASH"; }

do_install() {
  local problems line have_image=0 age cur svc force_list=()
  require_privilege
  prepare_sources
  image_present "$IMAGE_REPO:$STATUS_TAG" && have_image=1

  problems="$(chk_network; chk_paths; chk_existing_dirs; chk_domain; chk_access_source; chk_notifs_dir)"
  # Disk space and the build network matter only when a build will run.
  if [ "$have_image" -eq 0 ]; then
    problems+=$'\n'"$(chk_disk)"
    problems+=$'\n'"$(chk_build_network "$(builder_ref)" "$TMP/build")"
  fi
  problems="$(grep -v '^$' <<<"$problems" || true)"
  if [ -n "$problems" ]; then
    while IFS= read -r line; do err "install-status: $line"; done <<<"$problems"
    print_instructions
    die "preconditions failed; nothing was installed (only the read-only checks, the builder image pull and the module check ran)"
  fi
  # chk_domain ran in a subshell above; read the validated value again here.
  chk_domain >/dev/null

  if [ "$have_image" -eq 1 ]; then info "already: image $IMAGE_REPO:$STATUS_TAG"; else build_image "$IMAGE_REPO:$STATUS_TAG" "$TMP/build"; fi

  ensure_dir "$INSTALL_DIR" 0 0 755
  ensure_dir "$VAR_DIR" 0 0 755
  ensure_dir "$SNAP_DIR" 0 0 755
  ensure_dir "$STATE_DIR" "$PAGE_UID" "$PAGE_UID" 755
  ensure_dir "$ETC_DIR" 0 0 755
  ensure_dir "$PAGE_DIR" 0 0 755

  payload_collect_sh > "$TMP/collect.sh"
  place_file "$TMP/collect.sh" "$INSTALL_DIR/collect.sh" 755
  payload_compose_yaml > "$TMP/compose.yaml"
  place_file "$TMP/compose.yaml" "$INSTALL_DIR/compose.yaml" 644
  payload_platform_status_collect_service > "$TMP/unit.service"
  place_file "$TMP/unit.service" "$UNIT_DIR/$SERVICE_UNIT" 644
  [ "$PLACED" -eq 0 ] || UNITS_CHANGED=1
  payload_platform_status_collect_timer > "$TMP/unit.timer"
  place_file "$TMP/unit.timer" "$UNIT_DIR/$TIMER_UNIT" 644
  [ "$PLACED" -eq 0 ] || UNITS_CHANGED=1
  if [ "$UNITS_CHANGED" -eq 1 ]; then sc daemon-reload || die "systemctl daemon-reload failed"; fi
  if [ "$UNITS_CHANGED" -eq 1 ] || ! sc is-enabled --quiet "$TIMER_UNIT" || ! sc is-active --quiet "$TIMER_UNIT"; then
    sc enable --now "$TIMER_UNIT" || die "systemctl enable --now $TIMER_UNIT failed"
    info "changed: $TIMER_UNIT enabled and started"
    CHANGED=1
  else
    info "already: $TIMER_UNIT active"
  fi

  # The page's input copy, then the route file (the alerter's hub key directory is owned by install-data.sh, not copied).
  place_file "$ACCESS_SRC" "$PAGE_DIR/access.env" 640 "$PAGE_UID"
  render_route "$TMP/status.yml"
  place_file "$TMP/status.yml" "$ROUTE_FILE" 644

  # One snapshot before the alerter starts, so its first ticks do not read a missing or stale collector as an outage.
  if ! age="$(snapshot_age)" || [ "$age" -gt "$SNAPSHOT_MAX_AGE" ]; then
    if priv timeout 40 systemctl start "$SERVICE_UNIT"; then info "changed: first snapshot collected"; CHANGED=1; else warn "the first collector run failed (journalctl -u $SERVICE_UNIT); the alerter will report a stale collector"; fi
  fi

  ACCESS_HASH="$(sha_file "$PAGE_DIR/access.env")"
  [ -n "$ACCESS_HASH" ] || die "cannot hash the input copy"
  cur="$(priv cat -- "$RECORD" 2>/dev/null || true)"
  # The page container is recreated when its access.env copy differs from the one recorded as applied, after the plain `up`
  # (which creates absent containers and applies image and compose changes, so the alerter picks up a key-directory mount
  # change that way: its key files are re-read on every send and need no recreate). The record is written only after both
  # are healthy, so a run that failed between the copy and the start finds the record stale and converges.
  if dk inspect --format '{{.Config.Image}}' "$PAGE_CTR" >/dev/null 2>&1 && ! grep -qxF -- "access.env=$ACCESS_HASH" <<<"$cur"; then
    force_list+=("$PAGE_CTR")
  fi
  # No record means a first install that never turned healthy: recreate an alerter that exists too, since a plain `up`
  # leaves an unhealthy container as it is.
  if [ -z "$cur" ] && dk inspect --format '{{.Config.Image}}' "$ALERT_CTR" >/dev/null 2>&1; then force_list+=("$ALERT_CTR"); fi
  compose up -d --remove-orphans || die "docker compose up failed"
  for svc in "${force_list[@]}"; do
    compose up -d --force-recreate --no-deps "$svc" || die "docker compose up --force-recreate $svc failed"
    info "changed: $svc recreated (its input copy changed or no record of a healthy install)"
    CHANGED=1
  done
  wait_healthy
  wanted_record > "$TMP/inputs.sha256"
  place_file "$TMP/inputs.sha256" "$RECORD" 600
  if [ "$CHANGED" -eq 1 ]; then info "install-status: done (page and alerter healthy)"; fi
}

# ---- status / verify ----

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
  [ "$cur" = "$(wanted_record)" ] || echo "an input copy changed since its container was created (run install, which recreates it)"
}

# shellcheck disable=SC2329 # invoked by name through run_check
chk_snapshot_age() {
  local age
  if ! age="$(snapshot_age)"; then echo "host.tsv is missing or its collected_at is not an ISO 8601 UTC time ($SNAP_DIR/host.tsv)"; return 0; fi
  if [ "$age" -gt "$SNAPSHOT_MAX_AGE" ]; then echo "the snapshot is ${age}s old (limit ${SNAPSHOT_MAX_AGE}s): the collector is not running"
  elif [ "$age" -lt -60 ]; then echo "the snapshot is ${age#-}s in the future"; fi
}

# shellcheck disable=SC2329 # invoked by name through run_check
chk_timer() {
  local active enabled
  active="$(sc is-active "$TIMER_UNIT" 2>/dev/null || true)"
  enabled="$(sc is-enabled "$TIMER_UNIT" 2>/dev/null || true)"
  [ "$active" = "active" ] || echo "$TIMER_UNIT is '${active//[^a-z-]/?}', want active"
  [ "$enabled" = "enabled" ] || echo "$TIMER_UNIT is '${enabled//[^a-z-]/?}', want enabled"
}

# shellcheck disable=SC2329 # invoked by name through run_check
chk_dash_fields() {
  local f line n
  f="$SNAP_DIR/host.tsv"
  if priv test -f "$f"; then
    line="$(priv cat -- "$f" 2>/dev/null | head -n 1)"
    awk -F '\t' '{ if ($2 == "-") print "host.tsv mem_total_kb is - (the memory source could not be read)"; if ($4 == "-") print "host.tsv pg_conns is - (the Postgres connection count could not be read)"; if ($6 == "-") print "host.tsv app_count is - (the app list could not be read)" }' <<<"$line"
  fi
  f="$SNAP_DIR/apps.tsv"
  if priv test -f "$f"; then
    n="$(priv cat -- "$f" 2>/dev/null || true)"
    awk -F '\t' '$2 == "-" { print "apps.tsv row " $1 " has - in state (docker could not be read)" } $2 == "running" && $7 == "-" { print "apps.tsv row " $1 " is running but has - in mem_current_b (the cgroup path or shape is wrong)" }' <<<"$n"
  fi
}

# container_checks <name>
# shellcheck disable=SC2016 # the {{ }} docker templates are literal on purpose
container_checks() {
  local name="$1" out
  out="$(dk inspect --format '{{.Config.Image}}' "$name" 2>/dev/null || echo "inspect-failed")"
  if [ "$out" = "inspect-failed" ]; then fail "cannot inspect the image of $name"
  elif [ "$out" = "$IMAGE_REPO:$STATUS_TAG" ]; then pass "$name runs the image for the current source hash ($STATUS_TAG)"
  else fail "$name runs image '${out//[^A-Za-z0-9_.:-]/?}', want $IMAGE_REPO:$STATUS_TAG (image hash drift; run install)"; fi
  out="$(dk port "$name" 2>/dev/null || true)"
  if [ -z "$out" ]; then pass "$name publishes no port"; else fail "$name publishes a port"; fi
  out="$(dk inspect --format '{{range $k, $v := .Config.Labels}}{{$k}}{{"\n"}}{{end}}' "$name" 2>/dev/null || echo "inspect-failed")"
  if [ "$out" = "inspect-failed" ]; then fail "cannot inspect the labels of $name"
  elif grep -qxF "platform.app" <<<"$out"; then fail "$name carries the platform.app label (it is infrastructure, not an app)"
  else pass "$name carries no platform.app label"; fi
}

do_checks() {
  local problems line
  check_meta "install directory" "$INSTALL_DIR" "0:0 755" || true
  check_meta "collect.sh" "$INSTALL_DIR/collect.sh" "0:0 755" || true
  check_payload "collect.sh" "$INSTALL_DIR/collect.sh" payload_collect_sh
  check_meta "compose.yaml" "$INSTALL_DIR/compose.yaml" "0:0 644" || true
  check_payload "compose.yaml" "$INSTALL_DIR/compose.yaml" payload_compose_yaml
  check_meta "$SERVICE_UNIT" "$UNIT_DIR/$SERVICE_UNIT" "0:0 644" || true
  check_payload "$SERVICE_UNIT" "$UNIT_DIR/$SERVICE_UNIT" payload_platform_status_collect_service
  check_meta "$TIMER_UNIT" "$UNIT_DIR/$TIMER_UNIT" "0:0 644" || true
  check_payload "$TIMER_UNIT" "$UNIT_DIR/$TIMER_UNIT" payload_platform_status_collect_timer
  run_check "timer $TIMER_UNIT" chk_timer
  check_meta "snapshot directory" "$SNAP_DIR" "0:0 755" || true
  check_meta "state directory" "$STATE_DIR" "$PAGE_UID:$PAGE_UID 755" || true
  check_meta "status-page input directory" "$PAGE_DIR" "0:0 755" || true
  check_meta "status-page access.env" "$PAGE_DIR/access.env" "0:$PAGE_UID 640" || true
  run_check "hub key directory" chk_notifs_dir
  check_copy "access.env" "$ACCESS_SRC" "$PAGE_DIR/access.env"
  ACCESS_HASH="$(sha_file "$PAGE_DIR/access.env")"
  check_meta "inputs.sha256" "$RECORD" "0:0 600" || true
  run_check "inputs.sha256 matches the input copies" chk_record
  run_check "network $NETWORK" chk_network
  if chk_domain >/dev/null && [ -n "$DOMAIN" ]; then
    render_route "$TMP/status.yml"
    check_meta "route file" "$ROUTE_FILE" "0:0 644" || true
    if priv test -f "$ROUTE_FILE" && priv cmp -s "$TMP/status.yml" "$ROUTE_FILE"; then pass "route file equals the rendered template"; else fail "route file $ROUTE_FILE differs from the rendered template or is missing (run install)"; fi
  else
    fail "cannot render the route file: PLATFORM_DOMAIN is missing or invalid in $INGRESS_ENV"
  fi
  run_check "snapshot age under ${SNAPSHOT_MAX_AGE}s" chk_snapshot_age
  run_check "snapshot fields left as - on the live host" chk_dash_fields
  problems="$(ctr_problems "$PAGE_CTR" "$ALERT_CTR")"
  if [ -z "$problems" ]; then
    pass "$PAGE_CTR and $ALERT_CTR are running and healthy"
  else
    while IFS= read -r line; do fail "$line"; done <<<"$problems"
  fi
  if image_present "$IMAGE_REPO:$STATUS_TAG"; then pass "image $IMAGE_REPO:$STATUS_TAG exists"; else fail "image $IMAGE_REPO:$STATUS_TAG is missing (source hash drift; run install)"; fi
  container_checks "$PAGE_CTR"
  container_checks "$ALERT_CTR"
  alerter_mount_check
}

# alerter_mount_check: the alerter mounts the hub key directory read-only as a directory (a single-file mount goes stale).
# shellcheck disable=SC2016 # the {{ }} docker templates are literal on purpose
alerter_mount_check() {
  local out gadd
  gadd="$(dk inspect --format '{{.HostConfig.GroupAdd}}' "$ALERT_CTR" 2>/dev/null || echo "inspect-failed")"
  if [ "$gadd" = "[$JOBS_GID]" ]; then pass "$ALERT_CTR runs with group $JOBS_GID (reads the hub key directory)"
  else fail "$ALERT_CTR HostConfig.GroupAdd is '$gadd', want '[$JOBS_GID]' (run install)"; fi
  out="$(dk inspect --format '{{range .Mounts}}{{.Source}}|{{.Destination}}|{{.RW}}{{"\n"}}{{end}}' "$ALERT_CTR" 2>/dev/null || echo "inspect-failed")"
  if [ "$out" = "inspect-failed" ]; then fail "cannot inspect the mounts of $ALERT_CTR"
  elif grep -qxF "$NOTIFS_DIR|/var/lib/platform/notifs|false" <<<"$out"; then pass "$ALERT_CTR mounts the hub key directory read-only"
  else fail "the hub key directory $NOTIFS_DIR is not mounted read-only at /var/lib/platform/notifs in $ALERT_CTR (run install)"; fi
}

do_report() {
  require_privilege
  prepare_sources
  do_checks
  if [ "$FAILURES" -gt 0 ]; then
    printf 'install-status: %d check(s) failed\n' "$FAILURES"
    [ "$1" = "status" ] || exit 1
  else
    printf 'install-status: all checks passed\n'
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
  [[ "$HEALTH_TIMEOUT" =~ ^[0-9]+$ ]] || die "INSTALL_STATUS_HEALTH_TIMEOUT must be a whole number of seconds" 2
  [[ "$BUILD_TIMEOUT" =~ ^[0-9]+$ ]] || die "INSTALL_STATUS_BUILD_TIMEOUT must be a whole number of seconds" 2
  [[ "$NET_TIMEOUT" =~ ^[0-9]+$ ]] || die "INSTALL_STATUS_NET_TIMEOUT must be a whole number of seconds" 2
  [[ "$POLL" =~ ^[0-9]+([.][0-9]+)?$ ]] || die "INSTALL_STATUS_POLL must be a number of seconds" 2

  if [ -n "$host" ]; then
    exec ssh -o BatchMode=yes -- "$host" "bash -s -- $cmd" < "${BASH_SOURCE[0]}"
  fi

  case "$cmd" in
    install) do_install ;;
    status | verify) do_report "$cmd" ;;
  esac
}

# The tests source this file for its functions (INSTALL_STATUS_SOURCE_ONLY=1).
# shellcheck disable=SC2317 # the exit is the fallback when the file is executed, not sourced
if [ -n "${INSTALL_STATUS_SOURCE_ONLY:-}" ]; then return 0 2>/dev/null || exit 0; fi
main "$@"
exit 0
