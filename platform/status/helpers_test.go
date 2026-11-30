package main

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

var t0 = time.Date(2026, 11, 28, 14, 0, 0, 0, time.UTC)

func iso(t time.Time) string { return t.UTC().Format(time.RFC3339) }

// appLine is a 9-column apps.tsv line.
func appLine(app, state, health, probe string) string {
	return strings.Join([]string{app, state, health, probe, "v1", "2026-11-01T00:00:00Z", "1000", "10000", app + ".example.test"}, "\t")
}

func okApp(name string) string { return appLine(name, "running", "healthy", "ok") }

// world is one set of status files at one moment.
type world struct {
	collected time.Time // zero: the evaluation time
	memPct    int       // percent used; -1 writes "-"
	apps      []string
	appCount  string // "" derives it from the apps
	services  map[string]string
	hostRaw   string // when set, replaces host.tsv
	lastRun   string // "" derives an ok run ending an hour before now
	runnerAt  time.Time
	jobs      string
	pgConns   string
	pgMax     string
	runs      []string
}

func newWorld(apps ...string) *world {
	if len(apps) == 0 {
		apps = []string{okApp("web")}
	}
	return &world{memPct: 50, apps: apps, pgConns: "5", pgMax: "100", services: map[string]string{
		SvcPostgres: "up\tpg", SvcRedis: "up\tredis", SvcStatus: "up\tok", SvcAlerter: "up\tok",
	}}
}

func (w *world) svcText() string {
	var b strings.Builder
	for _, n := range []string{SvcPostgres, SvcRedis, SvcStatus, SvcAlerter} {
		if v, ok := w.services[n]; ok {
			b.WriteString(n + "\t" + v + "\n")
		}
	}
	return b.String()
}

func (w *world) setSvc(name, state string) { w.services[name] = state + "\t-" }

func (w *world) dockerDown() {
	w.setSvc(SvcStatus, "-")
	w.setSvc(SvcAlerter, "-")
}

func (w *world) sources(now time.Time) Sources {
	col := w.collected
	if col.IsZero() {
		col = now
	}
	host := w.hostRaw
	if host == "" {
		total, avail := "1000000", "-"
		if w.memPct >= 0 {
			avail = fmt.Sprint(1000000 - w.memPct*10000)
		} else {
			total = "-"
		}
		count := w.appCount
		if count == "" {
			count = fmt.Sprint(len(w.apps))
		}
		host = strings.Join([]string{iso(col), total, avail, w.pgConns, w.pgMax, count}, "\t") + "\n"
	}
	lastRun := w.lastRun
	if lastRun == "" {
		lastRun = strings.Join([]string{iso(now.Add(-time.Hour - time.Minute)), iso(now.Add(-time.Hour)), "ok", "-", "-"}, "\t") + "\n"
	}
	rAt := w.runnerAt
	if rAt.IsZero() {
		rAt = now.Add(-5 * time.Second)
	}
	runner := strings.Join([]string{iso(now.Add(-24 * time.Hour)), iso(rAt), "open", "ok", "ok", "v1"}, "\t") + "\n"
	apps := ""
	if len(w.apps) > 0 {
		apps = strings.Join(w.apps, "\n") + "\n"
	}
	s := Sources{
		Host: Src{Data: []byte(host)}, Apps: Src{Data: []byte(apps)}, Services: Src{Data: []byte(w.svcText())},
		LastRun: Src{Data: []byte(lastRun)}, Jobs: Src{Data: []byte(w.jobs)}, Runner: Src{Data: []byte(runner)},
	}
	if len(w.runs) > 0 {
		s.Runs = []Src{{Data: []byte(strings.Join(w.runs, "\n") + "\n")}}
	}
	return s
}

func (w *world) model(now time.Time) Model { return BuildModel(w.sources(now), now) }

// sim drives Evaluate with an explicit clock and keeps the state, like the alerter loop.
type sim struct {
	t   *testing.T
	w   *world
	st  AlertState
	now time.Time
}

func newSim(t *testing.T, w *world) *sim { return &sim{t: t, w: w, now: t0} }

// tick advances 30 s (a new collected_at, unless the world holds one) and evaluates.
func (s *sim) tick() []Alert { return s.tickBy(30 * time.Second) }

func (s *sim) tickBy(d time.Duration) []Alert {
	s.now = s.now.Add(d)
	return s.eval(s.w.model(s.now))
}

func (s *sim) eval(m Model) []Alert {
	var alerts []Alert
	s.st, alerts = Evaluate(s.st, m, s.now)
	return alerts
}

func texts(alerts []Alert) []string {
	var out []string
	for _, a := range alerts {
		out = append(out, a.Message)
	}
	return out
}

// want asserts the alerts' messages each contain the given fragments, in order, and no others.
func want(t *testing.T, label string, alerts []Alert, fragments ...string) {
	t.Helper()
	if len(alerts) != len(fragments) {
		t.Fatalf("%s: want %d alerts %q, got %d: %q", label, len(fragments), fragments, len(alerts), texts(alerts))
	}
	for i, f := range fragments {
		if !strings.Contains(alerts[i].Message, f) || !strings.HasPrefix(alerts[i].Message, alertPrefix) {
			t.Fatalf("%s: alert %d = %q, want prefix %q and fragment %q", label, i, alerts[i].Message, alertPrefix, f)
		}
	}
}

func none(t *testing.T, label string, alerts []Alert) {
	t.Helper()
	want(t, label, alerts)
}
