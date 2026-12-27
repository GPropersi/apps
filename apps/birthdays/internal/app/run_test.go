package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	app_birthdays "github.com/gpropersi/apps/apps/birthdays"
	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

var appYAMLForTest = app_birthdays.AppYAML

// fakeBackend is a Backend over fakeStore that records the startup calls.
type fakeBackend struct {
	*fakeStore
	migrateErr error
	mu         sync.Mutex
	calls      []string
}

func (b *fakeBackend) Migrate(context.Context) (int, error) {
	b.record("migrate")
	return 1, b.migrateErr
}
func (b *fakeBackend) Close() { b.record("close") }
func (b *fakeBackend) record(s string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.calls = append(b.calls, s)
}

// fakeDeps builds Deps whose listener fails the test if it is ever opened unless allowListen is set.
func fakeDeps(t *testing.T, backend *fakeBackend, allowListen bool) (Deps, *[]string) {
	t.Helper()
	var order []string
	d := Deps{
		Version: "test",
		Logger:  slog.New(slog.NewTextHandler(io.Discard, nil)),
		AppYAML: appYAMLForTest,
		Static:  testStatic,
		Addr:    "127.0.0.1:0",
		LoadConfig: func() (platform.Config, error) {
			order = append(order, "config")
			return platform.Config{JobsSecret: "s3cret"}, nil
		},
		Connect: func(context.Context, platform.Config) (Backend, error) {
			order = append(order, "connect")
			return backend, nil
		},
		NewAuth: func(context.Context, platform.Config) (Auth, error) {
			order = append(order, "auth")
			return fakeAuth, nil
		},
		NewQueue: func(platform.Config, []string) (Enqueuer, io.Closer, error) {
			order = append(order, "queue")
			return &fakeQueue{}, nil, nil
		},
		LoadZone: platform.ScheduleZone,
		Listen: func(addr string) (net.Listener, error) {
			if !allowListen {
				t.Error("the listener was opened although startup failed")
				return nil, errors.New("must not listen")
			}
			order = append(order, "listen")
			return net.Listen("tcp", addr)
		},
	}
	return d, &order
}

func TestRunRefusesAJobsMismatchBeforeTheDatabaseAndListener(t *testing.T) {
	backend := &fakeBackend{fakeStore: newFakeStore()}
	d, order := fakeDeps(t, backend, false)
	d.AppYAML = []byte("jobs:\n  - name: reminder-scan\n    timeout: 30s\n  - name: send-reminder\n    timeout: 30s\n  - name: extra-job\n    timeout: 30s\n")
	err := Run(context.Background(), d)
	if err == nil || !strings.Contains(err.Error(), "jobs mismatch") || !strings.Contains(err.Error(), "extra-job") {
		t.Fatalf("Run = %v, want a jobs mismatch naming extra-job", err)
	}
	if got := strings.Join(*order, ","); got != "config" {
		t.Fatalf("startup steps before the mismatch = %q, want only config", got)
	}
	if len(backend.calls) != 0 {
		t.Fatalf("the database was touched before VerifyJobs passed: %v", backend.calls)
	}

	d.AppYAML = []byte("jobs:\n  - name: other\n    timeout: 30s\n")
	if err := Run(context.Background(), d); err == nil || !strings.Contains(err.Error(), "jobs mismatch") {
		t.Fatalf("a declared job with no JobFunc: Run = %v", err)
	}
}

func TestRunMigrationFailureNeverOpensTheListener(t *testing.T) {
	backend := &fakeBackend{fakeStore: newFakeStore(), migrateErr: errors.New("migration 2 failed")}
	d, order := fakeDeps(t, backend, false)
	err := Run(context.Background(), d)
	if err == nil || !strings.Contains(err.Error(), "migration 2 failed") {
		t.Fatalf("Run = %v, want the migration error", err)
	}
	if got := strings.Join(*order, ","); got != "config,connect" {
		t.Fatalf("startup steps = %q, want config,connect (no auth, queue or listen after a failed migration)", got)
	}
	if got := strings.Join(backend.calls, ","); got != "migrate,close" {
		t.Fatalf("backend calls = %s, want migrate,close", got)
	}
}

func TestRunStopsOnEachStartupError(t *testing.T) {
	boom := errors.New("boom")
	for name, mutate := range map[string]func(*Deps){
		"config": func(d *Deps) { d.LoadConfig = func() (platform.Config, error) { return platform.Config{}, boom } },
		"empty jobs secret": func(d *Deps) {
			d.LoadConfig = func() (platform.Config, error) { return platform.Config{}, nil }
		},
		"bad app.yaml": func(d *Deps) { d.AppYAML = []byte(": : :") },
		"connect": func(d *Deps) {
			d.Connect = func(context.Context, platform.Config) (Backend, error) { return nil, boom }
		},
		"auth": func(d *Deps) {
			d.NewAuth = func(context.Context, platform.Config) (Auth, error) { return Auth{}, boom }
		},
		"queue": func(d *Deps) {
			d.NewQueue = func(platform.Config, []string) (Enqueuer, io.Closer, error) { return nil, nil, boom }
		},
		"queue not wired": func(d *Deps) {
			d.NewQueue = func(platform.Config, []string) (Enqueuer, io.Closer, error) { return nil, nil, nil }
		},
		"schedule zone": func(d *Deps) {
			d.LoadZone = func() (*time.Location, error) { return nil, boom }
		},
		"no schedule zone loader": func(d *Deps) { d.LoadZone = nil },
	} {
		d, _ := fakeDeps(t, &fakeBackend{fakeStore: newFakeStore()}, false)
		mutate(&d)
		if err := Run(context.Background(), d); err == nil {
			t.Errorf("%s: Run returned nil", name)
		}
	}
}

type closeCounter struct{ n atomic.Int32 }

func (c *closeCounter) Close() error { c.n.Add(1); return nil }

func TestRunClosesTheQueueClientOnShutdown(t *testing.T) {
	backend := &fakeBackend{fakeStore: newFakeStore()}
	d, _ := fakeDeps(t, backend, true)
	cc := &closeCounter{}
	d.NewQueue = func(platform.Config, []string) (Enqueuer, io.Closer, error) { return &fakeQueue{}, cc, nil }
	lnCh := make(chan net.Listener, 1)
	inner := d.Listen
	d.Listen = func(addr string) (net.Listener, error) {
		ln, err := inner(addr)
		lnCh <- ln
		return ln, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- Run(ctx, d) }()
	<-lnCh
	if cc.n.Load() != 0 {
		t.Fatal("the queue client was closed while the server was running")
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("graceful shutdown returned %v", err)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("Run did not return after cancel")
	}
	if got := cc.n.Load(); got != 1 {
		t.Fatalf("queue client closed %d times, want 1", got)
	}
}

// startRun runs Run with d until the listener is open, calls check, then shuts it down and requires a clean exit.
func startRun(t *testing.T, d Deps, check func(baseURL string)) {
	t.Helper()
	lnCh := make(chan net.Listener, 1)
	inner := d.Listen
	d.Listen = func(addr string) (net.Listener, error) {
		ln, err := inner(addr)
		lnCh <- ln
		return ln, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- Run(ctx, d) }()
	select {
	case ln := <-lnCh:
		if ln == nil {
			cancel()
			t.Fatal("the listener was not opened")
		}
		check("http://" + ln.Addr().String())
	case err := <-done:
		cancel()
		t.Fatalf("Run returned before listening: %v", err)
	case <-time.After(15 * time.Second):
		cancel()
		t.Fatal("Run never opened the listener")
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("graceful shutdown returned %v", err)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("Run did not return after cancel")
	}
}

func TestRunWiresTheQueueIntoJobsBeforeTheListenerOpens(t *testing.T) {
	d, _ := fakeDeps(t, &fakeBackend{fakeStore: newFakeStore()}, true)
	jobs := &Jobs{}
	d.Jobs = jobs
	queue := &fakeQueue{}
	d.NewQueue = func(platform.Config, []string) (Enqueuer, io.Closer, error) { return queue, nil, nil }
	var atListen Enqueuer
	inner := d.Listen
	d.Listen = func(addr string) (net.Listener, error) {
		atListen = jobs.Queue
		return inner(addr)
	}
	startRun(t, d, func(string) {})
	if atListen == nil || atListen != Enqueuer(queue) {
		t.Fatalf("Jobs.Queue when the listener opened = %v, want the queue client", atListen)
	}
	if jobs.Tx == nil || jobs.Logger == nil {
		t.Fatalf("Jobs.Tx = %v, Jobs.Logger = %v, want both set", jobs.Tx, jobs.Logger)
	}
}

func TestProductionDepsReadsTheReturnURL(t *testing.T) {
	t.Setenv("NOTIFS_RETURN_URL", "https://birthdays.example.test/")
	d, err := ProductionDeps("test", slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	if d.NotifsReturnURL != "https://birthdays.example.test/" || d.NotifsReturnURLReason != "" {
		t.Fatalf("return url = (%q, %q), want the env value and no reason", d.NotifsReturnURL, d.NotifsReturnURLReason)
	}
	t.Setenv("NOTIFS_RETURN_URL", "http://birthdays.example.test/")
	d, err = ProductionDeps("test", slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	if d.NotifsReturnURL != "" || d.NotifsReturnURLReason != "not_https" {
		t.Fatalf("return url = (%q, %q), want empty and not_https", d.NotifsReturnURL, d.NotifsReturnURLReason)
	}
}

// The regression vector: the real embedded app.yaml puts the app on the hub id apps_dates, the id the operator hub
// rename (4IRL/4irl-notifs#367) moved apps_birthdays to.
func TestProductionDepsResolvesTheHubIDFromTheEmbeddedAppYAML(t *testing.T) {
	d, err := ProductionDeps("test", slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	if d.NotifsAppID != "apps_dates" {
		t.Fatalf("NotifsAppID = %q, want apps_dates", d.NotifsAppID)
	}
	declared, err := platform.DeclaredApp(appYAMLForTest)
	if err != nil {
		t.Fatal(err)
	}
	if declared.NotifsID != "dates" {
		t.Fatalf("embedded notifs_id = %q, want dates", declared.NotifsID)
	}
}

func TestRunLogsTheReturnURL(t *testing.T) {
	for _, c := range []struct {
		name, value, reason string
		wantLog             []string
		notLog              []string
	}{
		{"set", "https://birthdays.example.test/", "", []string{"return_url=https://birthdays.example.test/", `return_url_reason=""`}, nil},
		{"empty", "", "", []string{"return_url=unset", `return_url_reason=""`}, nil},
		{"rejected", "", "port", []string{"return_url=unset", "return_url_reason=port"}, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			d, _ := fakeDeps(t, &fakeBackend{fakeStore: newFakeStore()}, true)
			logs := &syncBuffer{}
			d.Logger = slog.New(slog.NewTextHandler(logs, nil))
			d.NotifsReturnURL = c.value
			d.NotifsReturnURLReason = c.reason
			startRun(t, d, func(string) {})
			out := logs.String()
			for _, w := range c.wantLog {
				if !strings.Contains(out, w) {
					t.Fatalf("log lacks %q:\n%s", w, out)
				}
			}
			for _, n := range c.notLog {
				if strings.Contains(out, n) {
					t.Fatalf("log has %q:\n%s", n, out)
				}
			}
		})
	}
}

func TestRunFillsTheJobsReturnURL(t *testing.T) {
	d, _ := fakeDeps(t, &fakeBackend{fakeStore: newFakeStore()}, true)
	d.Notifs = &fakeNotifs{}
	d.NotifsReturnURL = "https://birthdays.example.test/"
	d.Jobs = &Jobs{}
	startRun(t, d, func(string) {})
	if d.Jobs.ReturnURL != "https://birthdays.example.test/" {
		t.Fatalf("Jobs.ReturnURL = %q, want the base", d.Jobs.ReturnURL)
	}
}

func TestRunCarriesTheReturnURLIntoTheSetupLink(t *testing.T) {
	for _, value := range []string{"https://birthdays.example.test/", ""} {
		t.Run("return="+value, func(t *testing.T) {
			d, _ := fakeDeps(t, &fakeBackend{fakeStore: newFakeStore()}, true)
			d.Notifs = &fakeNotifs{}
			d.NotifsAppID = "apps_dates"
			d.NotifsReturnURL = value
			startRun(t, d, func(base string) {
				req, err := http.NewRequest("POST", base+"/api/notify/ntfy", strings.NewReader(`{}`))
				if err != nil {
					t.Fatal(err)
				}
				req.Header.Set("X-Test-Email", alice)
				req.Header.Set("Content-Type", "application/json")
				resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
				if err != nil {
					t.Fatal(err)
				}
				defer func() { _ = resp.Body.Close() }()
				if resp.StatusCode != 200 {
					t.Fatalf("provision = %d", resp.StatusCode)
				}
				var out ntfyResp
				if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
					t.Fatal(err)
				}
				u, err := url.Parse(out.SetupURL)
				if err != nil {
					t.Fatal(err)
				}
				got, has := u.Query()["return"]
				if value == "" && has {
					t.Fatalf("setup_url %q has a return key, want none", out.SetupURL)
				}
				if value != "" && (len(got) != 1 || got[0] != value) {
					t.Fatalf("setup_url %q return = %v, want %q", out.SetupURL, got, value)
				}
			})
		})
	}
}

func TestRunStartsAndServesWithNoNotifsFiles(t *testing.T) {
	// Run reads no notifs-* file today (the app wires the client in a later step), so this guards the contract: with
	// no notifs-* files (a first deploy before the key is delivered) constructing the client and starting the app
	// must both work; only Configured() reports the missing key, and only the reminder scan calls it.
	client := platform.NewNotifsClient(t.TempDir(), "apps_example")
	if err := client.Configured(); !errors.Is(err, platform.ErrNotifsUnconfigured) {
		t.Fatalf("Configured on an empty directory = %v, want ErrNotifsUnconfigured", err)
	}
	d, _ := fakeDeps(t, &fakeBackend{fakeStore: newFakeStore()}, true)
	startRun(t, d, func(base string) {
		resp, err := http.Get(base + "/healthz")
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != 200 {
			t.Fatalf("healthz = %d", resp.StatusCode)
		}
	})
}

func TestRunStartupLogCarriesTheAppNameAndNotifsAppID(t *testing.T) {
	declared, err := platform.DeclaredApp(appYAMLForTest)
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	d, _ := fakeDeps(t, &fakeBackend{fakeStore: newFakeStore()}, true)
	d.Logger = slog.New(slog.NewTextHandler(&buf, nil))
	d.NotifsAppID = "apps_a0b0c0d0e0"
	startRun(t, d, func(string) {})
	var line string
	for _, l := range strings.Split(buf.String(), "\n") {
		if strings.Contains(l, `msg="server starting"`) {
			line = l
		}
	}
	if !strings.Contains(line, "app="+declared.Name+" ") || !strings.Contains(line, "notifs_app_id=apps_a0b0c0d0e0 ") {
		t.Fatalf("startup log %q lacks app= and notifs_app_id=", line)
	}
}

func TestRunServesThenShutsDownOnCancel(t *testing.T) {
	backend := &fakeBackend{fakeStore: newFakeStore()}
	d, order := fakeDeps(t, backend, true)
	lnCh := make(chan net.Listener, 1)
	inner := d.Listen
	d.Listen = func(addr string) (net.Listener, error) {
		ln, err := inner(addr)
		lnCh <- ln
		return ln, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- Run(ctx, d) }()

	ln := <-lnCh
	if ln == nil {
		cancel()
		t.Fatal("the listener was not opened")
	}
	// The socket is already bound, so the connection queues until Serve accepts it.
	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Get("http://" + ln.Addr().String() + "/healthz")
	if err != nil {
		cancel()
		t.Fatalf("server never answered: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("healthz = %d", resp.StatusCode)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("graceful shutdown returned %v", err)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("Run did not return after cancel")
	}
	if got := strings.Join(*order, ","); got != "config,connect,auth,queue,listen" {
		t.Fatalf("startup order = %s", got)
	}
	if got := strings.Join(backend.calls, ","); got != "migrate,close" {
		t.Fatalf("backend calls = %s", got)
	}
}
