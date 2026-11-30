package main

import (
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestAppDownUpDownIsThreeAlerts(t *testing.T) {
	w := newWorld()
	s := newSim(t, w)
	none(t, "healthy", s.tick())

	w.apps = []string{appLine("web", "exited", "none", "-")}
	none(t, "one bad sample", s.tick())
	want(t, "second bad sample", s.tick(), "web is down")
	none(t, "still down", s.tick())

	w.apps = []string{okApp("web")}
	want(t, "recovery", s.tick(), "web recovered")
	none(t, "healthy again", s.tick())

	w.apps = []string{appLine("web", "exited", "none", "-")}
	none(t, "bad again, first sample", s.tick())
	want(t, "down again", s.tick(), "web is down")
}

func TestOneBadSampleThenGoodResetsTheCounter(t *testing.T) {
	w := newWorld()
	s := newSim(t, w)
	bad := []string{appLine("web", "exited", "none", "-")}
	for i := 0; i < 3; i++ {
		w.apps = bad
		none(t, "bad", s.tick())
		w.apps = []string{okApp("web")}
		none(t, "good", s.tick())
	}
}

func TestSameCollectedAtCountsOnce(t *testing.T) {
	w := newWorld(appLine("web", "exited", "none", "-"))
	s := newSim(t, w)
	w.collected = t0 // held: every tick reads the same host.tsv (kept within 90 s, so it stays fresh)
	s.now = t0
	for i := 0; i < 4; i++ {
		s.now = s.now.Add(10 * time.Second)
		none(t, "same collected_at", s.eval(w.model(s.now)))
	}
	w.collected = time.Time{}
	want(t, "a new collected_at is the second sample", s.tick(), "web is down")
}

func TestAbsentAndDownVariantsAlertAfterTwo(t *testing.T) {
	for _, line := range []string{appLine("web", "absent", "none", "-"), appLine("web", "running", "unhealthy", "ok"), appLine("web", "running", "healthy", "fail")} {
		s := newSim(t, newWorld(line))
		none(t, line, s.tick())
		want(t, line, s.tick(), "web is down")
	}
}

func TestStartingNeverAlerts(t *testing.T) {
	s := newSim(t, newWorld(appLine("web", "running", "starting", "fail")))
	for i := 0; i < 5; i++ {
		none(t, "starting", s.tick())
	}
}

func TestUnknownAppRowNeverAlertsAndKeepsFlag(t *testing.T) {
	w := newWorld(appLine("web", "-", "-", "fail")) // state "-" is never Down for alerting
	s := newSim(t, w)
	for i := 0; i < 4; i++ {
		none(t, "dash state", s.tick())
	}
	w.apps = []string{appLine("web", "exited", "none", "-")}
	s.tick()
	want(t, "down", s.tick(), "web is down")
	w.apps = []string{appLine("web", "-", "-", "-")}
	none(t, "unknown sample keeps the flag, no recovery", s.tick())
	w.apps = []string{appLine("web", "exited", "none", "-")}
	none(t, "still alerted, no repeat", s.tick())
	none(t, "still alerted, no repeat", s.tick())
}

func TestPersistedStateNoRepeatNoFalseRecovery(t *testing.T) {
	w := newWorld(appLine("web", "exited", "none", "-"))
	s := newSim(t, w)
	s.tick()
	want(t, "down", s.tick(), "web is down")

	// A restart: state comes back from alerts.tsv.
	st, err := ParseAlertState(s.st.Marshal())
	if err != nil {
		t.Fatal(err)
	}
	s2 := &sim{t: t, w: w, st: st, now: s.now}
	none(t, "no repeat after restart", s2.tick())
	none(t, "no repeat after restart", s2.tick())
	w.apps = []string{okApp("web")}
	want(t, "recovery after restart", s2.tick(), "web recovered")

	// A state never alerted produces no recovery.
	s3 := newSim(t, newWorld())
	none(t, "fresh start healthy", s3.tick())
}

func TestCollectorStaleOnceThenRecovery(t *testing.T) {
	w := newWorld(appLine("web", "exited", "none", "-"))
	s := newSim(t, w)
	s.tick()
	want(t, "app down", s.tick(), "web is down")

	w.collected = s.now // frozen: the collector stopped
	none(t, "within 90s", s.tickBy(60*time.Second))
	want(t, "collector stale", s.tickBy(31*time.Second), "collector stale")
	none(t, "stale does not repeat", s.tickBy(30*time.Second))
	none(t, "stale does not repeat", s.tickBy(30*time.Second))

	w.collected = time.Time{}
	w.apps = []string{okApp("web")}
	got := s.tick()
	want(t, "recovery of the collector, then the first fresh sample evaluates normally", got, "collector recovered", "web recovered")
}

func TestStaleFreezesOnlyCollectorFedRules(t *testing.T) {
	w := newWorld(appLine("web", "exited", "none", "-"))
	w.lastRun = strings.Join([]string{iso(t0.Add(-26 * time.Hour)), iso(t0.Add(-25 * time.Hour)), "ok", "-", "-"}, "\t") + "\n"
	s := newSim(t, w)
	s.tick()
	want(t, "down", s.tick(), "web is down")

	frozen := s.now
	w.collected = frozen
	w.apps = []string{okApp("web")} // the stale file would say healthy, but it must not recover from old data
	w.runnerAt = frozen
	first := s.tickBy(2 * time.Hour) // the last ok backup (25h before t0) is now over 26h old
	for _, a := range append(first, s.tickBy(30*time.Second)...) {
		if strings.Contains(a.Message, "web") {
			t.Errorf("a stale snapshot must freeze app rules, got %q", a.Message)
		}
	}
	// The independent rules kept evaluating: collector, runner and backup all alerted while stale.
	st := s.st
	for _, k := range []string{ruleCollector, ruleRunner, ruleBackup} {
		if !st.Rules[k].Alerted {
			t.Errorf("rule %s must still evaluate while the snapshot is stale", k)
		}
	}
	if !st.Apps["web"].Alerted {
		t.Error("the frozen app must keep its alerted flag")
	}
}

func TestMemoryHysteresis(t *testing.T) {
	w := newWorld()
	s := newSim(t, w)
	w.memPct = 80
	none(t, "exactly 80", s.tick())
	none(t, "exactly 80", s.tick())
	w.memPct = 81
	none(t, "one sample above", s.tick())
	want(t, "two samples above", s.tick(), "host memory high")
	w.memPct = 78
	none(t, "78 stays alerted", s.tick())
	none(t, "78 stays alerted", s.tick())
	w.memPct = 75
	none(t, "75 is not below 75", s.tick())
	w.memPct = 74
	want(t, "clears below 75", s.tick(), "host memory back to normal")
	w.memPct = 78
	none(t, "78 after clearing does not alert", s.tick())
	none(t, "78 after clearing does not alert", s.tick())
	w.memPct = 90
	none(t, "bad", s.tick())
	w.memPct = 78 // between thresholds, not alerted: the counter restarts
	none(t, "reset", s.tick())
	w.memPct = 90
	none(t, "bad again, first", s.tick())
}

func TestUnreadableMemoryNeverAlertsOrRecovers(t *testing.T) {
	w := newWorld()
	s := newSim(t, w)
	w.memPct = 90
	s.tick()
	want(t, "high", s.tick(), "host memory high")
	w.memPct = -1
	none(t, "unknown memory", s.tick())
	none(t, "unknown memory", s.tick())
	w.memPct = 90
	none(t, "still alerted, no repeat", s.tick())
}

func TestRunnerBoundaries(t *testing.T) {
	w := newWorld()
	s := newSim(t, w)
	s.now = t0
	w.runnerAt = t0.Add(-60 * time.Second)
	m := w.model(s.now)
	none(t, "exactly 60s", s.eval(m))
	w.runnerAt = t0.Add(-61 * time.Second)
	want(t, "61s", s.eval(w.model(s.now)), "jobs runner stale")
	w.runnerAt = t0.Add(-1 * time.Second)
	want(t, "recovers", s.eval(w.model(s.now)), "jobs runner recovered")
}

func TestBackupBoundariesAndFirstSeen(t *testing.T) {
	// ok seen: stale means now - last_ok_end over 26h.
	w := newWorld()
	s := newSim(t, w)
	s.now = t0
	end := t0.Add(-26 * time.Hour)
	w.lastRun = strings.Join([]string{iso(end.Add(-time.Hour)), iso(end), "ok", "-", "-"}, "\t") + "\n"
	none(t, "exactly 26h", s.eval(w.model(s.now)))
	s.now = t0.Add(time.Second)
	want(t, "just over 26h", s.eval(w.model(s.now)), "no successful backup")
	// A failed run after the ok one does not alert again, and does not move last_ok_end.
	w.lastRun = strings.Join([]string{iso(s.now), iso(s.now), "failed", "-", "dump"}, "\t") + "\n"
	s.now = s.now.Add(time.Minute)
	none(t, "failed run, still stale", s.eval(w.model(s.now)))
	if !s.st.LastOKEnd.Equal(end) {
		t.Errorf("last_ok_end = %v, want the unchanged %v", s.st.LastOKEnd, end)
	}
	// A new ok recovers.
	w.lastRun = strings.Join([]string{iso(s.now), iso(s.now), "ok", "-", "-"}, "\t") + "\n"
	want(t, "recovered", s.eval(w.model(s.now)), "backup succeeded again")

	// Before any ok was seen the origin is first_seen: no alert until the source was observed for 26h.
	w2 := newWorld()
	w2.lastRun = "junk\n"
	s2 := newSim(t, w2)
	s2.now = t0
	none(t, "first observation", s2.eval(w2.model(s2.now)))
	s2.now = t0.Add(26 * time.Hour)
	none(t, "exactly 26h after first_seen", s2.eval(w2.model(s2.now)))
	s2.now = t0.Add(26*time.Hour + time.Second)
	want(t, "never silent forever", s2.eval(w2.model(s2.now)), "no successful backup")
}

func TestPageHealthzCountsTicks(t *testing.T) {
	w := newWorld()
	s := newSim(t, w)
	w.collected = t0
	s.now = t0
	m := w.model(s.now)
	m.PageHealthz = PageFail
	none(t, "first failed tick", s.eval(m))
	s.now = s.now.Add(10 * time.Second) // collected_at does not change
	m = w.model(s.now)
	m.PageHealthz = PageFail
	want(t, "second failed tick", s.eval(m), "/healthz is failing")
	m.PageHealthz = PageFail
	none(t, "no repeat", s.eval(m))
	m.PageHealthz = PageOK
	want(t, "recovered", s.eval(m), "/healthz recovered")
	// Not probed (""): the rule is untouched.
	m.PageHealthz = ""
	none(t, "unprobed", s.eval(m))
}

func TestPostgresRedisStatusDown(t *testing.T) {
	for _, tc := range []struct{ svc, bad, ok string }{
		{SvcPostgres, "Postgres is down", "Postgres recovered"},
		{SvcRedis, "Redis is down", "Redis recovered"},
		{SvcStatus, "platform-status container is down", "platform-status container recovered"},
	} {
		w := newWorld()
		s := newSim(t, w)
		none(t, tc.svc, s.tick())
		w.setSvc(tc.svc, "down")
		none(t, tc.svc+" one sample", s.tick())
		want(t, tc.svc+" two samples", s.tick(), tc.bad)
		none(t, tc.svc+" no repeat", s.tick())
		w.setSvc(tc.svc, "up")
		want(t, tc.svc+" recovery", s.tick(), tc.ok)
	}
	// starting is up and never alerts; the alerter row alerts nothing at all.
	w := newWorld()
	w.services[SvcStatus] = "up\tstarting"
	w.setSvc(SvcAlerter, "down")
	s := newSim(t, w)
	for i := 0; i < 4; i++ {
		none(t, "starting / alerter down", s.tick())
	}
}

func TestUnknownSourcesNeedTwoSamples(t *testing.T) {
	for _, tc := range []struct{ svc, bad, ok string }{
		{SvcPostgres, "Postgres unknown", "Postgres readable again"},
		{SvcRedis, "Redis unknown", "Redis readable again"},
	} {
		w := newWorld()
		s := newSim(t, w)
		w.setSvc(tc.svc, "-")
		none(t, tc.svc+" single dash", s.tick())
		w.setSvc(tc.svc, "up")
		none(t, tc.svc+" back up", s.tick())
		w.setSvc(tc.svc, "-")
		none(t, tc.svc+" first dash", s.tick())
		want(t, tc.svc+" second dash", s.tick(), tc.bad)
		none(t, tc.svc+" no repeat, never a down alert", s.tick())
		w.setSvc(tc.svc, "up")
		want(t, tc.svc+" recovery", s.tick(), tc.ok)
	}
}

func TestDockerUnknownOneOutageOneAlert(t *testing.T) {
	w := newWorld(appLine("web", "-", "-", "-"))
	s := newSim(t, w)
	w.dockerDown()
	w.setSvc(SvcPostgres, "-")
	w.setSvc(SvcRedis, "-")
	none(t, "first sample", s.tick())
	want(t, "exactly one docker unknown", s.tick(), "docker unknown")
	for i := 0; i < 3; i++ {
		none(t, "no postgres/redis/status/app alerts during the outage", s.tick())
	}
	// Docker readable again, Postgres still "-": the Postgres unknown alert starts counting only now.
	w.setSvc(SvcStatus, "up")
	w.setSvc(SvcAlerter, "up")
	w.setSvc(SvcRedis, "up")
	want(t, "docker recovered", s.tick(), "docker readable again")
	want(t, "Postgres unknown after docker recovered", s.tick(), "Postgres unknown")
}

func TestDockerUnknownGapRestartsTheBadCounter(t *testing.T) {
	w := newWorld()
	s := newSim(t, w)
	none(t, "baseline", s.tick())
	w.setSvc(SvcPostgres, "down")
	none(t, "first down sample", s.tick())
	w.dockerDown()
	w.setSvc(SvcPostgres, "-")
	w.setSvc(SvcRedis, "-")
	none(t, "docker unknown sample", s.tick())
	w.setSvc(SvcStatus, "up")
	w.setSvc(SvcAlerter, "up")
	w.setSvc(SvcRedis, "up")
	w.setSvc(SvcPostgres, "down")
	none(t, "down again after the gap is only the first in a row", s.tick())
}

func TestDockerUnknownPredicate(t *testing.T) {
	// Both service rows "-" with an apps list that is a source error is still docker unknown.
	w := newWorld(okApp("web"))
	w.appCount = "9"
	w.dockerDown()
	if m := w.model(t0); !m.DockerUnknown || m.Apps.OK() {
		t.Errorf("docker unknown with a list source error: unknown=%v appsOK=%v", m.DockerUnknown, m.Apps.OK())
	}
	// Every app "-" with both service rows up is not docker unknown.
	w = newWorld(appLine("a", "-", "-", "-"), appLine("b", "-", "-", "-"))
	s := newSim(t, w)
	for i := 0; i < 4; i++ {
		none(t, "apps unknown only", s.tick())
	}
	if w.model(t0).DockerUnknown {
		t.Error("app rows must never make docker unknown")
	}
	// Only one of the two rows "-" is not docker unknown.
	w = newWorld()
	w.setSvc(SvcStatus, "-")
	if w.model(t0).DockerUnknown {
		t.Error("one '-' row is not docker unknown")
	}
	// A missing row is not docker unknown.
	w = newWorld()
	delete(w.services, SvcAlerter)
	w.setSvc(SvcStatus, "-")
	if w.model(t0).DockerUnknown {
		t.Error("a missing row is not docker unknown")
	}
}

func TestVanishedAppPrune(t *testing.T) {
	w := newWorld(appLine("gone", "exited", "none", "-"), okApp("fine"), appLine("pending", "exited", "none", "-"))
	s := newSim(t, w)
	s.tick()
	want(t, "two down", s.tick(), "gone is down", "pending is down")
	// "pending" and "fine" stay; "gone" vanishes while alerted, and a healthy vanished app would say nothing.
	w.apps = []string{okApp("pending")}
	got := s.tick()
	want(t, "prune", got, "gone no longer registered (was down)", "pending recovered")
	if _, ok := s.st.Apps["gone"]; ok {
		t.Error("the vanished app's state must be pruned")
	}
	w.apps = nil
	none(t, "a healthy vanished app never alerts", s.tick())
}

func TestAppsSourceErrorFreezesAndPrunesNothing(t *testing.T) {
	w := newWorld(appLine("web", "exited", "none", "-"))
	s := newSim(t, w)
	s.tick()
	want(t, "down", s.tick(), "web is down")
	for _, bad := range []struct {
		apps  []string
		count string
	}{{nil, "-"}, {[]string{appLine("web", "exited", "none", "-")}, "3"}} {
		w.apps, w.appCount = bad.apps, bad.count
		none(t, "source error", s.tick())
		none(t, "source error", s.tick())
		if !s.st.Apps["web"].Alerted {
			t.Fatal("the per-app flag must be kept while the list is a source error")
		}
	}
	w.apps, w.appCount = []string{appLine("web", "exited", "none", "-")}, ""
	none(t, "the still-down app does not re-alert on a clean list", s.tick())
}

func TestNearCapAndPgBouncerNeverAlert(t *testing.T) {
	var lines []string
	for i := 0; i < 15; i++ {
		lines = append(lines, strings.Join([]string{"app" + string(rune('a'+i)), "running", "healthy", "ok", "v1", "t", "950", "1000", "h"}, "\t"))
	}
	w := newWorld(lines...)
	w.pgConns, w.pgMax = "80", "100"
	s := newSim(t, w)
	for i := 0; i < 4; i++ {
		none(t, "near cap and notice", s.tick())
	}
	m := w.model(s.now)
	if !m.PgBouncer.Show {
		t.Error("notice missing")
	}
	for _, a := range m.Apps.Val {
		if !a.NearCap {
			t.Errorf("%s must carry the near-cap flag", a.Name)
		}
	}
}

func TestEvaluateDoesNotMutatePrev(t *testing.T) {
	w := newWorld(appLine("web", "exited", "none", "-"))
	s := newSim(t, w)
	s.tick()
	before := string(s.st.Marshal())
	prev := s.st
	_, _ = Evaluate(prev, w.model(s.now.Add(30*time.Second)), s.now.Add(30*time.Second))
	if string(prev.Marshal()) != before {
		t.Error("Evaluate modified its prev state")
	}
}

func TestAlertStateRoundTripAndCorruption(t *testing.T) {
	w := newWorld(appLine("web", "exited", "none", "-"))
	w.memPct = 90
	s := newSim(t, w)
	s.tick()
	s.tick()
	data := s.st.Marshal()
	got, err := ParseAlertState(data)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got.Apps, s.st.Apps) || !reflect.DeepEqual(got.Rules, s.st.Rules) ||
		!got.LastCollectedAt.Equal(s.st.LastCollectedAt) || !got.FirstSeen.Equal(s.st.FirstSeen) || !got.Heartbeat.Equal(s.st.Heartbeat) {
		t.Errorf("round trip changed the state:\n%s\n%+v\n%+v", data, got, s.st)
	}
	if !strings.Contains(string(data), "alerter\theartbeat\tat\t") {
		t.Errorf("heartbeat row missing:\n%s", data)
	}
	if st, err := ParseAlertState(nil); err != nil || len(st.Apps) != 0 {
		t.Errorf("a missing file is an empty state: %v", err)
	}
	for name, in := range map[string]string{
		"truncated row":     "app\tweb\talerted\n",
		"unknown kind":      "ghost\tweb\talerted\t1\n",
		"unknown key":       "service\tnope\talerted\t1\n",
		"unknown field":     "app\tweb\tcolour\t1\n",
		"non-numeric count": "app\tweb\tbad\tmany\n",
		"negative count":    "app\tweb\tbad\t-1\n",
		"bad flag":          "app\tweb\talerted\tyes\n",
		"bad time":          "collector\tcollector\tlast_collected_at\tsoon\n",
		"duplicate":         "app\tweb\talerted\t1\napp\tweb\talerted\t1\n",
		"wrong kind":        "memory\tpage\talerted\t1\n",
		"bad app name":      "app\tWe b\talerted\t1\n",
	} {
		st, err := ParseAlertState([]byte(in))
		if err == nil {
			t.Errorf("%s: want an error", name)
		}
		if len(st.Apps) != 0 || len(st.Rules) != 0 {
			t.Errorf("%s: a corrupt file must yield an empty state", name)
		}
		if err != nil && strings.Contains(err.Error(), "ghost") {
			t.Errorf("%s: the error must not echo file content", name)
		}
	}
}

func TestMissingServiceRowIsUnknown(t *testing.T) {
	w := newWorld()
	delete(w.services, SvcRedis)
	s := newSim(t, w)
	none(t, "first sample", s.tick())
	want(t, "second sample", s.tick(), "Redis unknown")
}

func TestMemoryExactlyEightyPercentOnOddTotals(t *testing.T) {
	w := newWorld()
	s := newSim(t, w)
	total := int64(16777213) // 80% is not a whole number of kB here, so a float compare could drift
	for i := 0; i < 3; i++ {
		s.now = s.now.Add(30 * time.Second)
		used := total * 80 / 100
		for used*100 > total*80 {
			used--
		}
		host := strings.Join([]string{iso(s.now), "16777213", itoa(total - used), "5", "100", "1"}, "\t") + "\n"
		w.hostRaw = host
		none(t, "at or below 80%", s.eval(w.model(s.now)))
	}
	s.now = s.now.Add(30 * time.Second)
	w.hostRaw = strings.Join([]string{iso(s.now), "1000", "199", "5", "100", "1"}, "\t") + "\n" // 80.1%
	none(t, "first above", s.eval(w.model(s.now)))
	s.now = s.now.Add(30 * time.Second)
	w.hostRaw = strings.Join([]string{iso(s.now), "1000", "199", "5", "100", "1"}, "\t") + "\n"
	want(t, "second above", s.eval(w.model(s.now)), "host memory high")
}

func itoa(n int64) string { return strconv.FormatInt(n, 10) }

func TestFutureBackupEndDoesNotSilenceTheAlert(t *testing.T) {
	w := newWorld()
	s := newSim(t, w)
	s.now = t0
	w.lastRun = strings.Join([]string{iso(t0), iso(t0.Add(500 * time.Hour)), "ok", "-", "-"}, "\t") + "\n"
	none(t, "first observation", s.eval(w.model(s.now)))
	if !s.st.LastOKEnd.IsZero() {
		t.Error("a future ok end must be ignored")
	}
	s.now = t0.Add(27 * time.Hour)
	want(t, "alerts from first_seen", s.eval(w.model(s.now)), "no successful backup")
}

func TestServiceDetailIsSanitized(t *testing.T) {
	rows, err := ParseServices([]byte("postgres\tdown\tboom\t@everyone\n"))
	if err == nil {
		t.Fatalf("a tab inside detail changes the column count: %v", rows)
	}
	rows, err = ParseServices([]byte("postgres\tdown\t" + "a\x01b  c" + strings.Repeat("x", 500) + "\n"))
	if err != nil || len([]rune(rows[0].Detail)) > 80 || strings.ContainsAny(rows[0].Detail, "\x01\t") || !strings.HasPrefix(rows[0].Detail, "a b c") {
		t.Errorf("detail not sanitized: %q %v", rows[0].Detail, err)
	}
}

func TestOversizedSourceIsAnError(t *testing.T) {
	w := newWorld()
	src := w.sources(t0)
	src.Jobs.Data = make([]byte, maxSourceBytes+1)
	if m := BuildModel(src, t0); m.Jobs.OK() {
		t.Error("an oversized jobs.tsv must be a source error")
	}
	if _, err := ParseAlertState(make([]byte, maxStateBytes+1)); err == nil {
		t.Error("an oversized alerts.tsv must be an error")
	}
	if _, err := ParseApps([]byte(cols(9)[:3] + "\r\n")); err == nil {
		t.Error("CRLF or odd input must fail closed")
	}
}

func TestEvaluateFromZeroState(t *testing.T) {
	// A zero AlertState (nil maps) is a valid previous state.
	w := newWorld()
	st, alerts := Evaluate(AlertState{}, w.model(t0), t0)
	none(t, "zero state", alerts)
	if st.Heartbeat.IsZero() || st.FirstSeen.IsZero() {
		t.Error("heartbeat and first_seen must be set")
	}
}
