package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestHealthcheckPageAgainstStubServer(t *testing.T) {
	release := make(chan struct{})
	mux := http.NewServeMux()
	mux.HandleFunc("/ok/healthz", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) })
	mux.HandleFunc("/five/healthz", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusInternalServerError) })
	mux.HandleFunc("/redirect/healthz", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/ok/healthz", http.StatusFound)
	})
	mux.HandleFunc("/hang/healthz", func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		case <-time.After(10 * time.Second):
		}
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	defer close(release)

	if err := HealthcheckPage(context.Background(), srv.URL+"/ok/healthz"); err != nil {
		t.Fatalf("a 200 must be healthy: %v", err)
	}
	if err := HealthcheckPage(context.Background(), srv.URL+"/five/healthz"); err == nil {
		t.Fatal("a 5xx must be unhealthy")
	}
	if err := HealthcheckPage(context.Background(), srv.URL+"/redirect/healthz"); err == nil {
		t.Fatal("a redirect must be unhealthy (never followed)")
	}
	start := time.Now()
	if err := HealthcheckPage(context.Background(), srv.URL+"/hang/healthz"); err == nil {
		t.Fatal("a hang must be unhealthy")
	}
	if took := time.Since(start); took < HealthcheckPageTimeout-200*time.Millisecond || took > HealthcheckPageTimeout+700*time.Millisecond {
		t.Fatalf("a hang must fail at the 2 s timeout, took %s", took)
	}
}

func TestHealthcheckPageRefusedConnection(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	url := srv.URL + "/healthz"
	srv.Close() // the port is now closed: connection refused
	if err := HealthcheckPage(context.Background(), url); err == nil {
		t.Fatal("a refused connection must be unhealthy")
	}
}

func TestHealthcheckAlerterHeartbeatAges(t *testing.T) {
	dir := t.TempDir()
	s := AlertState{Apps: map[string]RuleState{}, Rules: map[string]RuleState{}, Heartbeat: t0}
	if err := SaveAlertState(dir, s); err != nil {
		t.Fatal(err)
	}
	if err := HealthcheckAlerter(dir, t0.Add(30*time.Second)); err != nil {
		t.Fatalf("a 30 s old heartbeat must pass: %v", err)
	}
	if err := HealthcheckAlerter(dir, t0.Add(89*time.Second)); err != nil {
		t.Fatalf("an 89 s old heartbeat must pass: %v", err)
	}
	if err := HealthcheckAlerter(dir, t0.Add(90*time.Second)); err == nil {
		t.Fatal("a heartbeat exactly 90 s old is not under 90 s and must fail")
	}
	if err := HealthcheckAlerter(dir, t0.Add(91*time.Second)); err == nil {
		t.Fatal("a 91 s old heartbeat must fail")
	}
	if err := HealthcheckAlerter(dir, t0.Add(-2*time.Minute)); err == nil {
		t.Fatal("a heartbeat far in the future must fail")
	}
	if err := os.WriteFile(filepath.Join(dir, stateFileName), []byte("alerter\theartbeat\tat\tnot-a-time\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := HealthcheckAlerter(dir, t0); err == nil {
		t.Fatal("a corrupt row must fail")
	}
	if err := HealthcheckAlerter(t.TempDir(), t0); err == nil {
		t.Fatal("a missing file must fail")
	}
}

func TestRunHealthcheckDispatch(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) }))
	defer srv.Close()
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

	if err := runHealthcheck([]string{"page"}, env(map[string]string{"STATUS_HEALTHZ_URL": srv.URL + "/healthz"})); err != nil {
		t.Fatalf("page against a 200 stub: %v", err)
	}
	dir := t.TempDir()
	if err := runHealthcheck([]string{"alerter"}, env(map[string]string{"STATUS_STATE_DIR": dir})); err == nil {
		t.Fatal("alerter with no alerts.tsv must fail")
	}
	s := AlertState{Apps: map[string]RuleState{}, Rules: map[string]RuleState{}, Heartbeat: time.Now().UTC()}
	if err := SaveAlertState(dir, s); err != nil {
		t.Fatal(err)
	}
	if err := runHealthcheck([]string{"alerter"}, env(map[string]string{"STATUS_STATE_DIR": dir})); err != nil {
		t.Fatalf("alerter with a fresh heartbeat: %v", err)
	}
	for _, args := range [][]string{nil, {"page", "extra"}, {"other"}} {
		if err := runHealthcheck(args, env(nil)); err == nil {
			t.Fatalf("args %v must be refused", args)
		}
	}
}
