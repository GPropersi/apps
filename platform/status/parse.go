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
