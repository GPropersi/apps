package main

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestRowHealth(t *testing.T) {
	for _, tc := range []struct {
		state, dh, probe string
		want             Health
	}{
		// Healthy with and without a health_path.
		{"running", "healthy", "ok", Healthy},
		{"running", "none", "ok", Healthy},
		{"running", "healthy", "na", Healthy},
		{"running", "none", "na", Healthy},
		{"running", "starting", "na", Degraded},
		{"exited", "none", "na", Down},
		{"running", "healthy", "maybe", Unknown},
		{"running", "healthy", "", Unknown},
		{"running", "healthy", "-", Unknown},
		// docker_health rows.
		{"running", "-", "ok", Unknown},
		{"running", "unhealthy", "ok", Down},
		{"running", "maybe", "ok", Unknown},
		{"running", "", "ok", Unknown},
		// precedence.
		{"running", "starting", "fail", Degraded},
		{"running", "starting", "ok", Degraded},
		{"running", "healthy", "fail", Down},
		{"running", "none", "fail", Down},
		{"absent", "none", "-", Down},
		{"exited", "healthy", "ok", Down},
		{"paused", "none", "ok", Down},
		{"dead", "-", "-", Down},
		{"-", "-", "-", Unknown},
		{"-", "none", "ok", Unknown},
		{"-", "unhealthy", "ok", Unknown}, // a "-" state is never Down
		{"-", "none", "fail", Unknown},
		{"", "healthy", "ok", Unknown},
		{"zombie", "healthy", "ok", Unknown},
		{"zombie", "unhealthy", "fail", Unknown}, // an unrecognised word is rule (2) before any Down rule
	} {
		r := AppRow{App: "web", State: tc.state, DockerHealth: tc.dh, Probe: tc.probe}
		if got := RowHealth(r); got != tc.want {
			t.Errorf("state=%q docker_health=%q probe=%q: %s, want %s", tc.state, tc.dh, tc.probe, got, tc.want)
		}
	}
}

func TestNonHealthDashNeverChangesHealth(t *testing.T) {
	line := strings.Join([]string{"web", "running", "healthy", "ok", "-", "-", "-", "-", "-", "-", "-"}, "\t")
	w := newWorld(line)
	m := w.model(t0)
	if got := m.Apps.Val[0].Health; got != Healthy {
		t.Fatalf("health = %s, want Healthy", got)
	}
	if m.Apps.Val[0].MemCurrent.OK {
		t.Error("a '-' memory must render as unknown")
	}
}

func TestStaleLastKnownHealth(t *testing.T) {
	w := newWorld(okApp("alpha"), appLine("beta", "exited", "none", "-"))
	w.collected = t0.Add(-10 * time.Minute)
	m := w.model(t0)
	if !m.Stale || !m.Apps.Stale || !m.Memory.Stale || !m.Backup.Stale || !m.Jobs.Stale || !m.Platform.Stale {
		t.Fatalf("every section must be Stale: %+v", m)
	}
	got := map[string]AppView{}
	for _, a := range m.Apps.Val {
		got[a.Name] = a
	}
	hhmm := w.collected.Format("15:04")
	if got["beta"].Health != Stale || got["beta"].LastSeen != "last seen Down at "+hhmm {
		t.Errorf("beta = %s %q", got["beta"].Health, got["beta"].LastSeen)
	}
	if got["alpha"].Health != Stale || got["alpha"].LastSeen != "last seen Healthy at "+hhmm {
		t.Errorf("alpha = %s %q", got["alpha"].Health, got["alpha"].LastSeen)
	}
	// A "restart" (a fresh model from the same files, no previous snapshot) gives the same values.
	again := w.model(t0)
	if again.Apps.Val[0].LastSeen != m.Apps.Val[0].LastSeen {
		t.Error("last-seen text changed between two builds of the same stale snapshot")
	}
}

func TestSnapshotAgeBoundary(t *testing.T) {
	for _, tc := range []struct {
		age   time.Duration
		stale bool
	}{{0, false}, {90 * time.Second, false}, {91 * time.Second, true}} {
		w := newWorld()
		w.collected = t0.Add(-tc.age)
		if got := w.model(t0).Stale; got != tc.stale {
			t.Errorf("age %v: stale = %v, want %v", tc.age, got, tc.stale)
		}
	}
	w := newWorld()
	w.hostRaw = "garbage\n"
	m := w.model(t0)
	if !m.Stale || m.Memory.OK() || m.Apps.OK() {
		t.Errorf("an unparsable host.tsv must make the snapshot Stale and memory and apps errors: %+v", m)
	}
	w = newWorld()
	w.memPct = -1
	m = w.model(t0)
	if m.Memory.OK() {
		t.Error("unreadable memory must be a source error, never 0% used")
	}
}

func TestAppsListSourceRule(t *testing.T) {
	w := newWorld(okApp("web"))
	w.appCount = "-"
	if m := w.model(t0); m.Apps.OK() || m.AppsListOK {
		t.Error("app_count '-' is a source error")
	}
	w.appCount = "2"
	if m := w.model(t0); m.Apps.OK() {
		t.Error("an app_count that differs from the line count is a source error")
	}
	w = newWorld()
	w.apps = nil
	w.appCount = "0"
	m := w.model(t0)
	if !m.Apps.OK() || len(m.Apps.Val) != 0 || !m.AppsListOK {
		t.Errorf("app_count 0 with 0 lines is the empty state, not an error: %+v", m.Apps)
	}
	w.appCount = "-"
	if m := w.model(t0); m.Apps.OK() {
		t.Error("app_count '-' with an empty apps.tsv is a source error")
	}
}

func TestAppsSortedProblemsFirst(t *testing.T) {
	w := newWorld(
		okApp("zeta"), okApp("alpha"),
		appLine("mid", "running", "starting", "ok"),
		appLine("down-b", "exited", "none", "-"), appLine("down-a", "absent", "none", "-"),
		appLine("unk", "-", "-", "-"),
	)
	var names []string
	for _, a := range w.model(t0).Apps.Val {
		names = append(names, a.Name)
	}
	if got, exp := strings.Join(names, ","), "down-a,down-b,unk,mid,alpha,zeta"; got != exp {
		t.Errorf("order = %s, want %s", got, exp)
	}
}

func TestRunsPerAppAndErrorCut(t *testing.T) {
	w := newWorld(okApp("web"), okApp("other"))
	for i := 0; i < 25; i++ {
		end := t0.Add(time.Duration(i) * time.Minute)
		errText := "-"
		if i == 24 {
			errText = strings.Repeat("é", 500)
		}
		w.runs = append(w.runs, strings.Join([]string{fmt.Sprintf("r%02d", i), "web", "job", "cron", iso(end), iso(end), iso(end), "5", "ok", "200", "1", errText}, "\t"))
	}
	w.runs = append(w.runs, strings.Join([]string{"o1", "other", "job", "cron", iso(t0), iso(t0), iso(t0), "5", "ok", "200", "1", "-"}, "\t"))
	m := w.model(t0.Add(time.Hour))
	var web, other AppView
	for _, a := range m.Apps.Val {
		if a.Name == "web" {
			web = a
		} else {
			other = a
		}
	}
	if len(web.Runs) != RunsPerApp || web.Runs[0].RunID != "r24" {
		t.Errorf("web runs = %d first %v, want %d newest first", len(web.Runs), web.Runs[0].RunID, RunsPerApp)
	}
	if n := len([]rune(web.Runs[0].Error)); n != RunErrorChars {
		t.Errorf("error text = %d runes, want cut to %d", n, RunErrorChars)
	}
	if len(other.Runs) != 1 {
		t.Errorf("other runs = %d, want only its own", len(other.Runs))
	}
	// A bad history file degrades only the history.
	w.runs = append(w.runs, "junk")
	m = w.model(t0.Add(time.Hour))
	if m.RunsErr == "" || !m.Apps.OK() || len(m.Apps.Val[0].Runs) != 0 {
		t.Errorf("a bad runs file must set RunsErr and keep the apps card: %q", m.RunsErr)
	}
}

func TestBackupAndNearCapAndPgBouncer(t *testing.T) {
	w := newWorld()
	if got := w.model(t0).Backup.Val.Health; got != Healthy {
		t.Errorf("fresh ok backup = %s", got)
	}
	w.lastRun = strings.Join([]string{iso(t0), iso(t0), "failed", "-", "dump"}, "\t") + "\n"
	if got := w.model(t0).Backup.Val.Health; got != Down {
		t.Errorf("a failed last run = %s, want Down", got)
	}
	w.lastRun = strings.Join([]string{iso(t0.Add(-30 * time.Hour)), iso(t0.Add(-27 * time.Hour)), "ok", "-", "-"}, "\t") + "\n"
	if got := w.model(t0).Backup.Val.Health; got != Down {
		t.Errorf("an ok run older than 26h = %s, want Down", got)
	}
	w.lastRun = "junk\n"
	if m := w.model(t0); m.Backup.OK() || !m.Apps.OK() {
		t.Error("a bad last-run.tsv degrades only the backup card")
	}

	near := strings.Join([]string{"web", "running", "healthy", "ok", "v1", "t", "900", "1000", "h"}, "\t")
	below := strings.Join([]string{"lo", "running", "healthy", "ok", "v1", "t", "899", "1000", "h"}, "\t")
	m := newWorld(near, below).model(t0)
	for _, a := range m.Apps.Val {
		if a.NearCap != (a.Name == "web") {
			t.Errorf("%s NearCap = %v", a.Name, a.NearCap)
		}
	}

	pg := func(apps int, conns, max string) PgBouncer {
		var lines []string
		for i := 0; i < apps; i++ {
			lines = append(lines, okApp(fmt.Sprintf("app%02d", i)))
		}
		w := newWorld(lines...)
		w.pgConns, w.pgMax = conns, max
		return w.model(t0).PgBouncer
	}
	if pg(14, "5", "100").Show || !pg(15, "5", "100").Show {
		t.Error("PgBouncer notice must appear at 15 apps and not at 14")
	}
	if pg(1, "69", "100").Show || !pg(1, "70", "100").Show || pg(1, "-", "-").Show {
		t.Error("PgBouncer notice must appear at 70% of max connections and not below or unknown")
	}
}
