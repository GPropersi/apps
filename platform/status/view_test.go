package main

import (
	"fmt"
	"io/fs"
	"strings"
	"testing"
	"time"
)

func viewOf(w *world, now time.Time) PageView { return BuildView(w.model(now), "example.test") }

// memApp is an app line with a memory reading and a bare hostname label, as the collector writes it.
func memApp(name string, cur, cap int) string {
	return strings.Join([]string{name, "running", "healthy", "ok", "v1", "2026-11-01T00:00:00Z", fmt.Sprint(cur), fmt.Sprint(cap), name}, "\t")
}

func failedBackup(now time.Time) string {
	return strings.Join([]string{iso(now.Add(-time.Hour - time.Minute)), iso(now.Add(-time.Hour)), "failed", "-", "upload"}, "\t") + "\n"
}

func TestBannerCountsEveryNonHealthyItemWorstFirst(t *testing.T) {
	w := newWorld(okApp("birthdays"), appLine("chores", "exited", "none", "fail"))
	w.lastRun = failedBackup(t0)
	w.memPct = 83
	b := viewOf(w, t0).Banner
	if b.Headline != "3 things need attention." {
		t.Fatalf("headline %q", b.Headline)
	}
	if want := "chores is down; the last backup failed; memory is at 83%."; b.Detail != want {
		t.Fatalf("detail %q, want %q", b.Detail, want)
	}
	if b.Class != "warn" {
		t.Fatalf("class %q", b.Class)
	}
}

func TestBannerClassOrder(t *testing.T) {
	w := newWorld(
		appLine("zeta", "exited", "none", "fail"),    // Down
		appLine("alpha", "exited", "none", "fail"),   // Down, alphabetical first
		appLine("maybe", "running", "maybe", "ok"),   // Unknown
		appLine("slow", "running", "starting", "ok"), // Degraded
		okApp("fine"),
	)
	w.setSvc(SvcRedis, "down")
	w.lastRun = failedBackup(t0)
	w.jobs = "garbage" // a source error: Unknown class
	w.memPct = 83
	b := viewOf(w, t0).Banner
	want := "alpha is down; zeta is down; Redis is down; the last backup failed; maybe status is unknown; job history could not be read; slow is starting; memory is at 83%."
	if b.Headline != "8 things need attention." || b.Detail != want {
		t.Fatalf("banner %q / %q\nwant      %q", b.Headline, b.Detail, want)
	}
}

func TestBannerStaleSnapshotOverridesEverything(t *testing.T) {
	w := newWorld(appLine("chores", "exited", "none", "fail"))
	w.collected = t0.Add(-10 * time.Minute)
	w.lastRun = failedBackup(t0)
	b := viewOf(w, t0).Banner
	if b.Headline != "Data is stale." || !strings.Contains(b.Detail, "[[time:2026-11-28T13:50:00Z|hms]]") {
		t.Fatalf("banner %+v", b)
	}
}

func TestBannerEmptyRegistry(t *testing.T) {
	empty := func() *world { w := newWorld(); w.apps = nil; return w }
	if b := viewOf(empty(), t0).Banner; b.Headline != "Nothing to show yet." || b.Detail != "No apps are registered." || b.Class != "ok" {
		t.Fatalf("healthy empty: %+v", b)
	}
	cases := map[string]func(*world){
		"Redis down":    func(w *world) { w.setSvc(SvcRedis, "down") },
		"failed backup": func(w *world) { w.lastRun = failedBackup(t0) },
		"memory 83%":    func(w *world) { w.memPct = 83 },
	}
	for name, mutate := range cases {
		w := empty()
		mutate(w)
		b := viewOf(w, t0).Banner
		if b.Headline != "1 thing needs attention." || !strings.HasSuffix(b.Detail, " No apps are registered.") {
			t.Errorf("%s: banner %+v", name, b)
		}
	}
}

func TestBannerSourceErrorsOnly(t *testing.T) {
	w := newWorld()
	w.jobs = "garbage"
	b := viewOf(w, t0).Banner
	if b.Headline != "1 data source could not be read." || b.Detail != "Other sections are still current." {
		t.Fatalf("banner %+v", b)
	}
}

func TestBannerIgnoresPageNotes(t *testing.T) {
	// 91% of its cap and the PgBouncer trigger are page notes: neither is counted nor changes the headline.
	w := newWorld(memApp("birthdays", 910, 1000))
	w.pgConns, w.pgMax = "80", "100"
	v := viewOf(w, t0)
	if v.Banner.Headline != "All systems healthy." || v.Banner.Detail != "1 app, backups current, memory ok." {
		t.Fatalf("banner %+v", v.Banner)
	}
	if !strings.Contains(v.Memory.PgBouncer, "consider adding it now") {
		t.Fatalf("pgbouncer note %q", v.Memory.PgBouncer)
	}
}

func TestNearCapNoteAtBoundary(t *testing.T) {
	cases := []struct {
		line      string
		note, bar bool
		pct       int
	}{
		{memApp("a", 890, 1000), false, true, 89},
		{memApp("a", 900, 1000), true, true, 90},
		{strings.Join([]string{"a", "running", "healthy", "ok", "v1", "2026-11-01T00:00:00Z", "900", "-", "a"}, "\t"), false, false, 0},
	}
	for _, c := range cases {
		it := viewOf(newWorld(c.line), t0).Apps.Items[0]
		hasNote := false
		for _, n := range it.Notes {
			hasNote = hasNote || strings.Contains(n, "Consider raising memory_cap")
		}
		if hasNote != c.note || it.HasMeter != c.bar || it.MemPct != c.pct {
			t.Errorf("%q: note=%v meter=%v pct=%d, want %v %v %d", c.line, hasNote, it.HasMeter, it.MemPct, c.note, c.bar, c.pct)
		}
	}
}

func TestDisplayMemPctNeverShowsTheThresholdWhileHigh(t *testing.T) {
	cases := []struct {
		pct  float64
		high bool
		want int
	}{{80.3, true, 81}, {80.6, true, 81}, {81.2, true, 81}, {80.3, false, 80}, {60.4, false, 60}}
	for _, c := range cases {
		if got := displayMemPct(MemoryView{UsedPct: c.pct, High: c.high}); got != c.want {
			t.Errorf("pct %.1f high %v: got %d want %d", c.pct, c.high, got, c.want)
		}
	}
}

func TestStaleSnapshotPillsOnlyOnSnapshotData(t *testing.T) {
	w := newWorld(okApp("birthdays"), appLine("chores", "exited", "none", "fail"))
	w.collected = t0.Add(-9 * time.Minute)
	v := viewOf(w, t0)
	for _, it := range v.Apps.Items {
		if it.Pill.Class != "stale" || it.Pill.Text != "Stale · 9 min" {
			t.Errorf("%s pill %+v", it.Name, it.Pill)
		}
		if it.Href != "" {
			t.Errorf("%s: a stale row must not link", it.Name)
		}
		if !strings.HasPrefix(it.LastSeen, "last seen ") || !strings.Contains(it.LastSeen, "[[time:2026-11-28T13:51:00Z|hm]]") {
			t.Errorf("%s last seen %q", it.Name, it.LastSeen)
		}
	}
	// Stale rows sort alphabetically: birthdays (Healthy), then chores (Down).
	if !strings.HasPrefix(v.Apps.Items[0].LastSeen, "last seen Healthy") || !strings.HasPrefix(v.Apps.Items[1].LastSeen, "last seen Down") {
		t.Errorf("last-known health wrong: %q / %q", v.Apps.Items[0].LastSeen, v.Apps.Items[1].LastSeen)
	}
	// The backup and jobs cards read their own files: no Stale pill over fresh data.
	if v.Backup.Pill == nil || v.Backup.Pill.Class != "healthy" {
		t.Errorf("backup pill %+v", v.Backup.Pill)
	}
	if v.Jobs.Err != nil || strings.Contains(strings.ToLower(v.Jobs.Text), "stale") {
		t.Errorf("jobs card %+v", v.Jobs)
	}
	if v.Memory.Unknown == "" || v.Memory.HasMeter {
		t.Errorf("stale memory must not show a value: %+v", v.Memory)
	}
}

func TestAppLinksOnlyForHealthyAndDegraded(t *testing.T) {
	line := func(name, state, health, probe string) string {
		return strings.Join([]string{name, state, health, probe, "v1", "2026-11-01T00:00:00Z", "1", "10", name}, "\t")
	}
	w := newWorld(line("good", "running", "healthy", "ok"), line("slow", "running", "starting", "ok"),
		line("dead", "exited", "none", "ok"), line("odd", "running", "maybe", "ok"))
	got := map[string]string{}
	for _, it := range viewOf(w, t0).Apps.Items {
		got[it.Name] = it.Href
	}
	if got["good"] != "https://good.example.test" || got["slow"] != "https://slow.example.test" || got["dead"] != "" || got["odd"] != "" {
		t.Fatalf("links %v", got)
	}
}

func TestAppsListSourceErrorIsNotTheEmptyState(t *testing.T) {
	w := newWorld()
	w.appCount = "-"
	v := viewOf(w, t0)
	if v.Apps.Err == nil || v.Apps.Empty {
		t.Fatalf("apps %+v", v.Apps)
	}
	w = newWorld()
	w.apps = nil
	if v := viewOf(w, t0); v.Apps.Err != nil || !v.Apps.Empty {
		t.Fatalf("empty registry apps %+v", v.Apps)
	}
}

func TestMissingBackupIsNeutral(t *testing.T) {
	w := newWorld()
	s := w.sources(t0)
	s.LastRun = Src{Err: fmt.Errorf("open last-run.tsv: %w", fs.ErrNotExist)}
	v := BuildView(BuildModel(s, t0), "example.test")
	if v.Backup.Err != nil || v.Backup.Neutral == "" {
		t.Fatalf("backup %+v", v.Backup)
	}
	if v.Banner.Headline != "All systems healthy." {
		t.Fatalf("a never-run backup must not count: %+v", v.Banner)
	}
}

func TestCleanTextNeverLeavesAnOpener(t *testing.T) {
	for _, in := range []string{"[[time:x]]", "[[[time:2026-01-01T00:00:00Z|hm]]", "[[[[time:", "a[[[[[b"} {
		if out := cleanText(in); strings.Contains(out, "[[") {
			t.Errorf("cleanText(%q) = %q still holds an opener", in, out)
		}
	}
}

func TestSourceErrorsOnlyBannerKeepsTheEmptyRegistrySentence(t *testing.T) {
	w := newWorld()
	w.apps = nil
	w.lastRun = "not\ta\tvalid\trow\n"
	b := viewOf(w, t0).Banner
	if !strings.Contains(b.Headline, "could not be read") || !strings.Contains(b.Detail, "No apps are registered.") {
		t.Fatalf("banner: %+v", b)
	}
}

func TestRunErrorIsCutAndTokenSafe(t *testing.T) {
	long := "[[time:2026-11-28T14:00:00Z|hm]]" + strings.Repeat("x", 300)
	run := strings.Join([]string{"r1", "web", "job", "cron", iso(t0), iso(t0), iso(t0), "1200", "failed", "502", "1", long}, "\t")
	w := newWorld()
	w.runs = []string{run}
	it := viewOf(w, t0).Apps.Items[0]
	if len(it.Runs) != 1 || len(it.Runs[0].Result) > len("failed: ")+RunErrorChars+8 { // +8: a neutralised "[[" grows by one byte
		t.Fatalf("run result length %d", len(it.Runs[0].Result))
	}
	if strings.Contains(it.Runs[0].Result, "[[time:") {
		t.Fatalf("a forged time token survived: %q", it.Runs[0].Result)
	}
}
