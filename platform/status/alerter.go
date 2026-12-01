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
