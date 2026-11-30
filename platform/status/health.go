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
