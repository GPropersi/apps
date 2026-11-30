package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fx is a temp status tree plus an alerter driven by an explicit clock and a stubbed page probe.
type fx struct {
	t      *testing.T
	w      *world
	root   string
	cfg    AlertConfig
	now    time.Time
	page   string
	logs   *strings.Builder
	alerts *Alerter
	sink   *Discord
}

func newFx(t *testing.T, w *world) *fx {
	t.Helper()
	root := t.TempDir()
	f := &fx{t: t, w: w, root: root, now: t0, page: PageOK, logs: &strings.Builder{}}
	f.cfg = AlertConfig{
		ServeConfig: ServeConfig{
			StatusDir: filepath.Join(root, "status"), BackupDir: filepath.Join(root, "backup"), JobsDir: filepath.Join(root, "jobs"),
		},
		StateDir: filepath.Join(root, "state"), Interval: time.Second,
	}
	for _, d := range []string{f.cfg.StatusDir, f.cfg.BackupDir, f.cfg.JobsDir, f.cfg.StateDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	f.start()
	return f
}

// start (re)creates the alerter from whatever alerts.tsv holds: a process restart.
func (f *fx) start() {
	f.sink = NewDiscordWithPost(nil, testHook, nil)
	f.alerts = NewAlerter(f.cfg, f.sink, func() time.Time { return f.now }, func(format string, a ...any) {
		f.logs.WriteString(fmt.Sprintf(format, a...) + "\n")
	})
	f.alerts.probe = func(context.Context) string { return f.page }
}

func (f *fx) write(name, content string) {
	f.t.Helper()
	if err := os.WriteFile(name, []byte(content), 0o644); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fx) publish() {
	f.t.Helper()
	s := f.w.sources(f.now)
	f.write(filepath.Join(f.cfg.StatusDir, "host.tsv"), string(s.Host.Data))
	f.write(filepath.Join(f.cfg.StatusDir, "apps.tsv"), string(s.Apps.Data))
	f.write(filepath.Join(f.cfg.StatusDir, "services.tsv"), string(s.Services.Data))
	f.write(filepath.Join(f.cfg.BackupDir, "last-run.tsv"), string(s.LastRun.Data))
	f.write(filepath.Join(f.cfg.JobsDir, "jobs.tsv"), string(s.Jobs.Data))
	f.write(filepath.Join(f.cfg.JobsDir, "runner.tsv"), string(s.Runner.Data))
}

// tick advances the clock, republishes the world (a new collected_at unless the world holds one) and runs one tick.
func (f *fx) tick() []string {
	f.t.Helper()
	f.now = f.now.Add(30 * time.Second)
	f.publish()
	f.alerts.Tick(context.Background())
	return drainSink(f.sink)
}

func downApp() string { return appLine("web", "exited", "none", "na") }

func wantMsgs(t *testing.T, label string, got []string, fragments ...string) {
	t.Helper()
	if len(got) != len(fragments) {
		t.Fatalf("%s: want %d messages %q, got %d: %q", label, len(fragments), fragments, len(got), got)
	}
	for i, fr := range fragments {
		if !strings.HasPrefix(got[i], alertPrefix) || !strings.Contains(got[i], fr) {
			t.Fatalf("%s: message %d = %q, want prefix and fragment %q", label, i, got[i], fr)
		}
	}
}

func TestAlerterRestartInBadStateSendsNothingNew(t *testing.T) {
	f := newFx(t, newWorld(downApp()))
	wantMsgs(t, "first sample", f.tick())
	wantMsgs(t, "second sample", f.tick(), "web is down")
	f.start() // restart in the bad state
	wantMsgs(t, "after restart", f.tick())
	wantMsgs(t, "still down", f.tick())
}

func TestAlerterRestartAfterRecoverySendsNoRecovery(t *testing.T) {
	f := newFx(t, newWorld(downApp()))
	f.tick()
	wantMsgs(t, "down", f.tick(), "web is down")
	f.w.apps = []string{okApp("web")}
	wantMsgs(t, "recovery", f.tick(), "web recovered")
	f.start()
	wantMsgs(t, "after restart", f.tick())
}

func TestAlerterRestartRereadingSameCollectedAtCountsNoExtraSample(t *testing.T) {
	f := newFx(t, newWorld(downApp()))
	f.w.collected = f.now.Add(30 * time.Second) // the collector holds one collected_at
	wantMsgs(t, "sample 1", f.tick())
	f.start()
	wantMsgs(t, "same collected_at after restart", f.tick()) // would be sample 2 without the persisted last_collected_at
	f.w.collected = f.now.Add(30 * time.Second)
	wantMsgs(t, "a new collected_at is sample 2", f.tick(), "web is down")
}

func TestAlerterStaleSnapshotFreezesOnlyCollectorFedRules(t *testing.T) {
	f := newFx(t, newWorld(downApp()))
	f.tick()
	f.tick()           // alerted
	f.w.collected = t0 // the collector went quiet: collected_at stays here while the clock moves on
	f.now = t0.Add(3 * time.Minute)
	f.page = PageFail
	f.publish()
	f.alerts.Tick(context.Background())
	got := drainSink(f.sink)
	wantMsgs(t, "stale", got, "collector stale")
	got = f.tick()
	wantMsgs(t, "stale + failing healthz after 2 ticks", got, "status page /healthz is failing")
	f.page = PageOK
	f.w.collected = time.Time{} // collector back; the app is still down and was already alerted
	got = f.tick()
	wantMsgs(t, "collector back", got, "collector recovered", "status page /healthz recovered")
}

func TestAlerterRemovedAppSendsOneNoticeAndPrunesRow(t *testing.T) {
	f := newFx(t, newWorld(downApp(), okApp("api")))
	f.tick()
	wantMsgs(t, "down", f.tick(), "web is down")
	f.w.apps = []string{okApp("api")}
	wantMsgs(t, "removed while alerted", f.tick(), "web no longer registered (was down)")
	b, err := os.ReadFile(filepath.Join(f.cfg.StateDir, stateFileName))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), "app\tweb\t") {
		t.Fatalf("the pruned app's rows must disappear from alerts.tsv:\n%s", b)
	}
	f.w.apps = []string{okApp("api"), okApp("gone")}
	f.tick()
	f.w.apps = []string{okApp("api")}
	wantMsgs(t, "removed while healthy", f.tick())
}

func TestAlerterSourceErrorListKeepsAlertedFlags(t *testing.T) {
	f := newFx(t, newWorld(downApp()))
	f.tick()
	wantMsgs(t, "down", f.tick(), "web is down")
	f.w.apps = nil
	f.w.appCount = "-"
	wantMsgs(t, "apps list source error", f.tick())
	b, _ := os.ReadFile(filepath.Join(f.cfg.StateDir, stateFileName))
	if !strings.Contains(string(b), "app\tweb\talerted\t1") {
		t.Fatalf("the alerted flag must stay while the apps list is a source error:\n%s", b)
	}
}

func TestAlerterDockerUnknownIsOneAlert(t *testing.T) {
	w := newWorld(downApp())
	w.dockerDown()
	f := newFx(t, w)
	f.tick()
	wantMsgs(t, "docker unknown after 2 samples", f.tick(), "docker unknown")
	wantMsgs(t, "nothing accompanies it", f.tick())

	w2 := newWorld(appLine("web", "-", "-", "-"))
	f2 := newFx(t, w2)
	f2.tick()
	wantMsgs(t, "app rows alone are no docker unknown", f2.tick())
}

func TestAlerterEvaluationSurvivesPanickingPost(t *testing.T) {
	f := newFx(t, newWorld(downApp()))
	f.sink = NewDiscordWithPost(nil, testHook, func(context.Context, []byte) error { panic("post exploded") })
	f.alerts.sink = f.sink
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() { f.sink.Run(ctx); close(done) }()
	for i := 0; i < 3; i++ {
		f.now = f.now.Add(30 * time.Second)
		f.publish()
		f.alerts.Tick(ctx)
	}
	cancel()
	<-done
	b, err := os.ReadFile(filepath.Join(f.cfg.StateDir, stateFileName))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), "app\tweb\talerted\t1") || !strings.Contains(string(b), "alerter\theartbeat\tat\t"+iso(f.now)) {
		t.Fatalf("the state file must still be written with a fresh heartbeat:\n%s", b)
	}
}

func TestAlerterLogsPausedDecisions(t *testing.T) {
	f := newFx(t, newWorld(downApp()))
	f.tick()
	f.w.collected = t0
	f.now = t0.Add(3 * time.Minute)
	f.publish()
	f.alerts.Tick(context.Background())
	if l := f.logs.String(); !strings.Contains(l, "collector_fed=paused") || !strings.Contains(l, "app_rules=paused (snapshot stale)") {
		t.Fatalf("a stale snapshot must be logged as paused:\n%s", l)
	}
	w := newWorld(downApp())
	w.dockerDown()
	f2 := newFx(t, w)
	f2.tick()
	if l := f2.logs.String(); !strings.Contains(l, "app_rules=paused (docker unknown)") {
		t.Fatalf("docker unknown must be logged as paused:\n%s", l)
	}
	w3 := newWorld(downApp())
	w3.appCount = "-"
	f3 := newFx(t, w3)
	f3.tick()
	if l := f3.logs.String(); !strings.Contains(l, "app_rules=paused (apps list is a source error)") {
		t.Fatalf("a source-error apps list must be logged as paused:\n%s", l)
	}
}

func TestAlerterDockerUnknownSuppressesEverythingElse(t *testing.T) {
	w := newWorld(downApp())
	w.dockerDown()
	w.services[SvcPostgres] = "-\t-"
	w.services[SvcRedis] = "-\t-"
	w.appCount = "-"
	f := newFx(t, w)
	f.tick()
	wantMsgs(t, "one alert only", f.tick(), "docker unknown")
	wantMsgs(t, "nothing more", f.tick())
	w.services = newWorld().services
	w.appCount = ""
	wantMsgs(t, "recovery", f.tick(), "docker readable again")
}

func TestAlerterStateFailureModes(t *testing.T) {
	corrupt := map[string]string{
		"truncated row":    "app\tweb\talerted\n",
		"unknown kind":     "bogus\tweb\talerted\t1\n",
		"non-numeric bad":  "app\tweb\tbad\tmany\n",
		"missing columns":  "app\tweb\n",
		"unknown key":      "service\tnope\talerted\t1\n",
		"duplicate row":    "app\tweb\tbad\t1\napp\tweb\tbad\t1\n",
		"alerted not 0/1":  "app\tweb\talerted\tyes\n",
		"bad time in file": "alerter\theartbeat\tat\tyesterday\n",
	}
	for name, content := range corrupt {
		t.Run(name, func(t *testing.T) {
			f := newFx(t, newWorld(downApp()))
			f.write(filepath.Join(f.cfg.StateDir, stateFileName), content)
			f.start()
			if l := f.logs.String(); !strings.Contains(l, stateFileName) || !strings.Contains(l, "corrupt") {
				t.Fatalf("the log must name the file and say corrupt, got %q", l)
			}
			if strings.Contains(f.logs.String(), "yesterday") || strings.Contains(f.logs.String(), "many") {
				t.Fatalf("file contents must never be logged: %q", f.logs.String())
			}
			wantMsgs(t, "sample 1", f.tick())
			wantMsgs(t, "a still-down app alerts once more after 2 samples", f.tick(), "web is down")
			wantMsgs(t, "and only once", f.tick())
		})
	}
	t.Run("missing file", func(t *testing.T) {
		f := newFx(t, newWorld(okApp("web")))
		wantMsgs(t, "no recovery for a state never alerted", f.tick())
		if !strings.Contains(f.logs.String(), stateFileName) {
			t.Fatalf("the missing file must be logged by name, got %q", f.logs.String())
		}
	})
	t.Run("corrupt file, app now healthy, no recovery", func(t *testing.T) {
		f := newFx(t, newWorld(okApp("web")))
		f.write(filepath.Join(f.cfg.StateDir, stateFileName), "app\tweb\talerted\t1\napp\tweb\tbad\tmany\n")
		f.start()
		wantMsgs(t, "healthy", f.tick())
	})
}

func TestAlerterUnwritableStateDirStillAlertsAndRetries(t *testing.T) {
	f := newFx(t, newWorld(downApp()))
	wantMsgs(t, "sample 1", f.tick())
	goodDir := f.cfg.StateDir
	f.alerts.cfg.StateDir = filepath.Join(f.root, "no-such-dir")
	wantMsgs(t, "alert still sent with a failing write", f.tick(), "web is down")
	if !strings.Contains(f.logs.String(), "write failed") {
		t.Fatalf("the write failure must be logged, got %q", f.logs.String())
	}
	wantMsgs(t, "next tick", f.tick())
	if n := strings.Count(f.logs.String(), "write failed"); n != 2 {
		t.Fatalf("the write must be retried every tick, got %d failures logged", n)
	}
	// The heartbeat was not refreshed: the healthcheck is unhealthy once it is over 90 s old.
	if err := HealthcheckAlerter(goodDir, f.now); err != nil {
		t.Fatalf("the heartbeat is still within 90 s: %v", err)
	}
	if err := HealthcheckAlerter(goodDir, f.now.Add(time.Minute)); err == nil {
		t.Fatal("a heartbeat not refreshed for over 90 s must fail the alerter healthcheck")
	}
	f.alerts.cfg.StateDir = goodDir // the directory is writable again: the retry succeeds
	f.tick()
	if err := HealthcheckAlerter(goodDir, f.now); err != nil {
		t.Fatalf("the heartbeat must be fresh after a successful write: %v", err)
	}
}

func TestHealthcheckAlerterHeartbeat(t *testing.T) {
	dir := t.TempDir()
	if err := HealthcheckAlerter(dir, t0); err == nil {
		t.Fatal("a missing alerts.tsv must be unhealthy")
	}
	s := AlertState{Apps: map[string]RuleState{}, Rules: map[string]RuleState{}, Heartbeat: t0}
	if err := SaveAlertState(dir, s); err != nil {
		t.Fatal(err)
	}
	if err := HealthcheckAlerter(dir, t0.Add(60*time.Second)); err != nil {
		t.Fatalf("a 60 s old heartbeat is healthy: %v", err)
	}
	if err := HealthcheckAlerter(dir, t0.Add(91*time.Second)); err == nil {
		t.Fatal("a heartbeat over 90 s old must be unhealthy")
	}
}

func TestAlerterPersistsBackupClocksAcrossRestart(t *testing.T) {
	w := newWorld()
	w.lastRun = "-" // an unreadable last-run: no ok run is ever seen
	f := newFx(t, w)
	f.tick()
	first := f.alerts.state.FirstSeen
	if first.IsZero() {
		t.Fatal("first_seen must be set on the first tick")
	}
	f.start()
	f.tick()
	if !f.alerts.state.FirstSeen.Equal(first) {
		t.Fatalf("first_seen must survive a restart: %s then %s", first, f.alerts.state.FirstSeen)
	}
	// An ok run is remembered across a restart too.
	w2 := newWorld()
	f2 := newFx(t, w2)
	f2.tick()
	ok := f2.alerts.state.LastOKEnd
	if ok.IsZero() {
		t.Fatal("last_ok_end must be set from an ok run")
	}
	f2.start()
	if !f2.alerts.state.LastOKEnd.Equal(ok) {
		t.Fatalf("last_ok_end must survive a restart: %s then %s", ok, f2.alerts.state.LastOKEnd)
	}
}

func TestAlerterTickLogsDecisions(t *testing.T) {
	f := newFx(t, newWorld(downApp()))
	f.tick()
	f.tick()
	l := f.logs.String()
	for _, frag := range []string{"tick now=", "snapshot_age=", "collector_fed=awake", "app_rules=awake", "rule=", "app=web alerted=true", "alert rule=app key=web"} {
		if !strings.Contains(l, frag) {
			t.Errorf("the log lacks %q:\n%s", frag, l)
		}
	}
	if strings.Contains(l, testHook) {
		t.Error("the webhook must never be logged")
	}
}

func TestProbePage(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			_, _ = w.Write([]byte("ok"))
			return
		}
		http.Error(w, "no", http.StatusInternalServerError)
	}))
	defer srv.Close()
	c := srv.Client()
	if got := ProbePage(context.Background(), c, srv.URL+"/healthz"); got != PageOK {
		t.Fatalf("200 must be PageOK, got %q", got)
	}
	if got := ProbePage(context.Background(), c, srv.URL+"/other"); got != PageFail {
		t.Fatalf("500 must be PageFail, got %q", got)
	}
	srv.Close()
	if got := ProbePage(context.Background(), c, srv.URL+"/healthz"); got != PageFail {
		t.Fatalf("a closed server must be PageFail, got %q", got)
	}
}
