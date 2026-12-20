package adminset

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
	"github.com/gpropersi/apps/platform/access/internal/cftest"
)

const (
	tok  = "tok-admin-test"
	acct = "0123456789abcdef0123456789abcdef"
	gid  = "01234567-89ab-cdef-0123-456789abcdef"
)

func group(include string, exclude string, require string) string {
	return `{"name":"admins","include":[` + include + `],"exclude":[` + exclude + `],"require":[` + require + `]}`
}

func emailRule(e string) string { return `{"email":{"email":"` + e + `"}}` }

var okGroup = group(emailRule("Admin@Example.test")+","+emailRule("b@example.test"), "", "")

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

type rig struct {
	fake *cftest.Fake
	clk  *clock
	set  *Set
}

func newRig(t *testing.T, stored string, opts ...Option) *rig {
	t.Helper()
	f := cftest.New(t, tok, acct, gid, stored)
	clk := &clock{t: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)}
	client := cfgroup.NewClient(tok, cfgroup.WithBaseURL(f.URL()))
	all := append([]Option{WithClock(clk.now)}, opts...)
	return &rig{fake: f, clk: clk, set: New(client, acct, gid, all...)}
}

// hang makes every request block until release is called (also run at cleanup, registered after cftest.New).
func hang(t *testing.T, f *cftest.Fake) (release func()) {
	t.Helper()
	ch := make(chan struct{})
	var once sync.Once
	rel := func() { once.Do(func() { close(ch) }) }
	f.SetIntercept(func(cftest.Request) *cftest.Reply {
		<-ch
		return nil
	})
	t.Cleanup(rel)
	return rel
}

// waitRequest blocks (at most 5 s) until the fake has seen a request.
func waitRequest(t *testing.T, f *cftest.Fake) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for len(f.Requests()) == 0 {
		if time.Now().After(deadline) {
			t.Error("no request reached the fake within 5 s")
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func class(t *testing.T, err error) string {
	t.Helper()
	var e *Error
	if !errors.As(err, &e) {
		t.Fatalf("error %v is not a classed *Error", err)
	}
	return e.Class()
}

func mustAdmin(t *testing.T, s *Set, ctx context.Context, email string, want bool) {
	t.Helper()
	got, err := s.IsAdmin(ctx, email)
	if err != nil || got != want {
		t.Fatalf("IsAdmin(%q) = %v, %v; want %v, nil", email, got, err, want)
	}
}

func mustDeny(t *testing.T, s *Set, ctx context.Context, email, wantClass string) {
	t.Helper()
	got, err := s.IsAdmin(ctx, email)
	if got || err == nil {
		t.Fatalf("IsAdmin(%q) = %v, %v; want deny with error", email, got, err)
	}
	if c := class(t, err); c != wantClass {
		t.Fatalf("class = %s, want %s", c, wantClass)
	}
}

func TestMembership(t *testing.T) {
	r := newRig(t, okGroup)
	ctx := context.Background()
	mustAdmin(t, r.set, ctx, "admin@example.test", true)
	mustAdmin(t, r.set, ctx, "  ADMIN@Example.Test ", true)
	mustAdmin(t, r.set, ctx, "other@example.test", false)
	mustAdmin(t, r.set, ctx, "not an email", false)
	mustAdmin(t, r.set, ctx, "", false)
}

func TestReadErrorsDeny(t *testing.T) {
	cases := map[string]struct {
		reply  *cftest.Reply
		stored string
		class  string
	}{
		"500":          {reply: &cftest.Reply{Status: 500, Body: `{"success":false,"errors":[],"result":null}`}, class: ClassReadFailed},
		"unparseable":  {reply: &cftest.Reply{Body: `not json`}, class: ClassReadFailed},
		"id mismatch":  {reply: &cftest.Reply{Body: `{"success":true,"errors":[],"result":{"id":"11111111-89ab-cdef-0123-456789abcdef","name":"x","include":[],"exclude":[],"require":[]}}`}, class: ClassReadFailed},
		"empty":        {stored: group("", "", ""), class: ClassNoAdmins},
		"domain only":  {stored: group(`{"email_domain":{"domain":"example.test"}}`, "", ""), class: ClassNoAdmins},
		"exclude rule": {stored: group(emailRule("admin@example.test"), `{"geo":{"country_code":"US"}}`, ""), class: ClassUnsupportedRules},
		"require rule": {stored: group(emailRule("admin@example.test"), "", `{"geo":{"country_code":"US"}}`), class: ClassUnsupportedRules},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			stored := c.stored
			if stored == "" {
				stored = okGroup
			}
			r := newRig(t, stored)
			if c.reply != nil {
				rep := c.reply
				r.fake.SetIntercept(func(cftest.Request) *cftest.Reply { return rep })
			}
			mustDeny(t, r.set, context.Background(), "admin@example.test", c.class)
			mustDeny(t, r.set, context.Background(), "unlisted@example.test", c.class)
			if c.class == ClassNoAdmins {
				_, err := r.set.IsAdmin(context.Background(), "admin@example.test")
				if !errors.Is(err, ErrNoAdmins) {
					t.Fatalf("err %v is not ErrNoAdmins", err)
				}
			}
		})
	}
}

func TestCacheAndExpiry(t *testing.T) {
	r := newRig(t, okGroup)
	ctx := context.Background()
	mustAdmin(t, r.set, ctx, "admin@example.test", true)
	r.clk.advance(59 * time.Second)
	mustAdmin(t, r.set, ctx, "b@example.test", true)
	if n := len(r.fake.Requests()); n != 1 {
		t.Fatalf("requests inside the TTL = %d, want 1", n)
	}
	r.fake.SetStored(group(emailRule("b@example.test"), "", ""))
	mustAdmin(t, r.set, ctx, "admin@example.test", true) // still cached at 59 s
	r.clk.advance(time.Second)                           // exactly the TTL: expired
	mustAdmin(t, r.set, ctx, "admin@example.test", false)
	mustAdmin(t, r.set, ctx, "b@example.test", true)
	if n := len(r.fake.Requests()); n != 2 {
		t.Fatalf("requests after expiry = %d, want 2", n)
	}
	for _, q := range r.fake.Requests() {
		if q.Method != http.MethodGet {
			t.Fatalf("non-GET request %s", q.Method)
		}
	}
}

func TestTTLMeasuredFromFetchStart(t *testing.T) {
	r := newRig(t, okGroup)
	r.fake.SetIntercept(func(cftest.Request) *cftest.Reply {
		r.clk.advance(30 * time.Second) // the read takes 30 s of injected time
		return nil
	})
	ctx := context.Background()
	mustAdmin(t, r.set, ctx, "admin@example.test", true)
	r.clk.advance(29 * time.Second) // 59 s after the read started
	mustAdmin(t, r.set, ctx, "admin@example.test", true)
	if n := len(r.fake.Requests()); n != 1 {
		t.Fatalf("requests = %d, want 1", n)
	}
	r.clk.advance(time.Second) // 60 s after the read started
	mustAdmin(t, r.set, ctx, "admin@example.test", true)
	if n := len(r.fake.Requests()); n != 2 {
		t.Fatalf("requests = %d, want 2 (bound measured from fetch start)", n)
	}
}

func TestNegativeCache(t *testing.T) {
	r := newRig(t, okGroup)
	ctx := context.Background()
	fail := true
	var mu sync.Mutex
	r.fake.SetIntercept(func(cftest.Request) *cftest.Reply {
		mu.Lock()
		defer mu.Unlock()
		if fail {
			return &cftest.Reply{Status: 500, Body: `{"success":false,"errors":[],"result":null}`}
		}
		return nil
	})
	mustDeny(t, r.set, ctx, "admin@example.test", ClassReadFailed)
	r.clk.advance(4 * time.Second)
	mustDeny(t, r.set, ctx, "admin@example.test", ClassReadFailed)
	if n := len(r.fake.Requests()); n != 1 {
		t.Fatalf("requests inside the negative TTL = %d, want 1", n)
	}
	mu.Lock()
	fail = false
	mu.Unlock()
	r.clk.advance(2 * time.Second)
	mustAdmin(t, r.set, ctx, "admin@example.test", true)
}

func TestExpiredSuccessThenFailureDenies(t *testing.T) {
	r := newRig(t, okGroup)
	ctx := context.Background()
	mustAdmin(t, r.set, ctx, "admin@example.test", true)
	r.fake.SetIntercept(func(cftest.Request) *cftest.Reply {
		return &cftest.Reply{Status: 500, Body: `{"success":false,"errors":[],"result":null}`}
	})
	r.clk.advance(61 * time.Second)
	mustDeny(t, r.set, ctx, "admin@example.test", ClassReadFailed)
}

func TestSingleFlight(t *testing.T) {
	for name, failing := range map[string]bool{"success": false, "failure": true} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t, okGroup)
			const n = 20
			var started sync.WaitGroup
			started.Add(n)
			release := make(chan struct{})
			var once sync.Once
			t.Cleanup(func() { once.Do(func() { close(release) }) })
			r.fake.SetIntercept(func(cftest.Request) *cftest.Reply {
				<-release
				if failing {
					return &cftest.Reply{Status: 500, Body: `{"success":false,"errors":[],"result":null}`}
				}
				return nil
			})
			type result struct {
				ok  bool
				err error
			}
			results := make(chan result, n)
			for i := 0; i < n; i++ {
				go func() {
					started.Done()
					ok, err := r.set.IsAdmin(context.Background(), "admin@example.test")
					results <- result{ok, err}
				}()
			}
			started.Wait()
			waitRequest(t, r.fake) // the first fetch is in flight and held
			time.Sleep(100 * time.Millisecond)
			once.Do(func() { close(release) })
			for i := 0; i < n; i++ {
				res := <-results
				ok, err := res.ok, res.err
				if failing && (ok || err == nil || class(t, err) != ClassReadFailed) {
					t.Fatalf("caller got %v, %v; want deny read_failed", ok, err)
				}
				if !failing && (!ok || err != nil) {
					t.Fatalf("caller got %v, %v; want true", ok, err)
				}
			}
			if got := len(r.fake.Requests()); got != 1 {
				t.Fatalf("requests = %d, want 1", got)
			}
		})
	}
}

func TestHangTimesOut(t *testing.T) {
	r := newRig(t, okGroup, WithFetchTimeout(200*time.Millisecond))
	hang(t, r.fake)
	start := time.Now()
	mustDeny(t, r.set, context.Background(), "admin@example.test", ClassTimeout)
	if el := time.Since(start); el > 200*time.Millisecond+time.Second {
		t.Fatalf("took %s", el)
	}
}

func TestFullTimeoutIsNegativelyCached(t *testing.T) {
	r := newRig(t, okGroup, WithFetchTimeout(100*time.Millisecond))
	hang(t, r.fake)
	mustDeny(t, r.set, context.Background(), "admin@example.test", ClassTimeout)
	mustDeny(t, r.set, context.Background(), "admin@example.test", ClassTimeout)
	if n := len(r.fake.Requests()); n != 1 {
		t.Fatalf("requests = %d, want 1 (second call negatively cached)", n)
	}
}

func TestBudgetShortensFetch(t *testing.T) {
	r := newRig(t, okGroup, WithFetchTimeout(MaxFetchTimeout))
	release := hang(t, r.fake)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	start := time.Now()
	mustDeny(t, r.set, ctx, "admin@example.test", ClassTimeout)
	el := time.Since(start)
	if el < 500*time.Millisecond || el > 3*time.Second {
		t.Fatalf("returned after %s, want about the deadline minus the margin (1s)", el)
	}
	// Not negatively cached: with the fake recovered, a fresh call reaches it and wins.
	release()
	mustAdmin(t, r.set, context.Background(), "admin@example.test", true)
	if n := len(r.fake.Requests()); n != 2 {
		t.Fatalf("requests = %d, want 2", n)
	}
}

func TestBudgetSpentMakesNoRequest(t *testing.T) {
	r := newRig(t, okGroup)
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	mustDeny(t, r.set, ctx, "admin@example.test", ClassTimeout)
	if n := len(r.fake.Requests()); n != 0 {
		t.Fatalf("requests = %d, want 0", n)
	}
	mustAdmin(t, r.set, context.Background(), "admin@example.test", true)
	if n := len(r.fake.Requests()); n != 1 {
		t.Fatalf("requests = %d, want 1", n)
	}
}

func TestShutdownCancels(t *testing.T) {
	base, stop := context.WithCancel(context.Background())
	defer stop()
	r := newRig(t, okGroup, WithBaseContext(base))
	release := hang(t, r.fake)
	go func() {
		waitRequest(t, r.fake) // the Get is in flight before the shutdown
		stop()
	}()
	start := time.Now()
	mustDeny(t, r.set, context.Background(), "admin@example.test", ClassCanceled)
	if el := time.Since(start); el > 2*time.Second {
		t.Fatalf("took %s", el)
	}
	release()
	before := len(r.fake.Requests())
	mustDeny(t, r.set, context.Background(), "admin@example.test", ClassCanceled)
	if n := len(r.fake.Requests()); n != before {
		t.Fatalf("a call after shutdown reached the fake")
	}
	r.set.mu.Lock()
	neg := r.set.negErr
	r.set.mu.Unlock()
	if neg != nil {
		t.Fatalf("canceled result was negatively cached")
	}
}

func TestWaiterHonoursOwnContext(t *testing.T) {
	r := newRig(t, okGroup)
	hang(t, r.fake)
	go func() { _, _ = r.set.IsAdmin(context.Background(), "admin@example.test") }()
	waitRequest(t, r.fake)
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(50*time.Millisecond, cancel)
	start := time.Now()
	ok, err := r.set.IsAdmin(ctx, "admin@example.test")
	if ok || !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v, %v; want false, context.Canceled", ok, err)
	}
	if el := time.Since(start); el > time.Second {
		t.Fatalf("waiter took %s", el)
	}
}

func TestClamps(t *testing.T) {
	r := newRig(t, okGroup, WithTTL(5*time.Minute), WithFetchTimeout(time.Minute))
	if r.set.ttl != 60*time.Second {
		t.Fatalf("ttl = %s", r.set.ttl)
	}
	if r.set.fetchTimeout != MaxFetchTimeout || MaxFetchTimeout != 10*time.Second {
		t.Fatalf("fetch timeout = %s", r.set.fetchTimeout)
	}
	d := New(nil, acct, gid)
	if d.fetchTimeout != DefaultFetchTimeout || DefaultFetchTimeout != 8*time.Second {
		t.Fatalf("default fetch timeout = %s", d.fetchTimeout)
	}
	if n := New(nil, acct, gid, WithTTL(2*time.Second), WithNegativeTTL(time.Minute)); n.negTTL != 2*time.Second {
		t.Fatalf("negative TTL %s above TTL %s", n.negTTL, n.ttl)
	}
}

func TestLogsNeverContainEmails(t *testing.T) {
	var mu sync.Mutex
	var lines []string
	r := newRig(t, okGroup, WithLog(func(s string) {
		mu.Lock()
		lines = append(lines, s)
		mu.Unlock()
	}))
	mustAdmin(t, r.set, context.Background(), "admin@example.test", true)
	mu.Lock()
	defer mu.Unlock()
	if len(lines) != 2 || !strings.Contains(lines[1], "class=ok") || !strings.Contains(lines[1], "admins=2") {
		t.Fatalf("log lines = %q, want start and an end line with class and count", lines)
	}
	for _, l := range lines {
		if strings.Contains(l, "@") {
			t.Fatalf("log line holds an email: %q", l)
		}
	}
}

func TestAdminsSortedNormalizedAndCached(t *testing.T) {
	r := newRig(t, group(emailRule("Zed@Example.test")+","+emailRule("a@example.test")+","+emailRule("zed@example.test"), "", ""))
	ctx := context.Background()
	got, err := r.set.Admins(ctx)
	if err != nil || strings.Join(got, ",") != "a@example.test,zed@example.test" {
		t.Fatalf("Admins = %v, %v", got, err)
	}
	// IsAdmin shares the same cache: still one request, and still true.
	r.clk.advance(59 * time.Second)
	mustAdmin(t, r.set, ctx, "zed@example.test", true)
	if _, err := r.set.Admins(ctx); err != nil {
		t.Fatal(err)
	}
	if n := len(r.fake.Requests()); n != 1 {
		t.Fatalf("requests inside the TTL = %d, want 1", n)
	}
	r.fake.SetStored(group(emailRule("b@example.test"), "", ""))
	r.clk.advance(time.Second)
	got, err = r.set.Admins(ctx)
	if err != nil || strings.Join(got, ",") != "b@example.test" {
		t.Fatalf("Admins after expiry = %v, %v", got, err)
	}
	if n := len(r.fake.Requests()); n != 2 {
		t.Fatalf("requests after expiry = %d, want 2", n)
	}
}

func TestAdminsErrorDenies(t *testing.T) {
	r := newRig(t, okGroup)
	r.fake.SetIntercept(func(cftest.Request) *cftest.Reply {
		return &cftest.Reply{Status: 500, Body: `{"success":false,"errors":[],"result":null}`}
	})
	got, err := r.set.Admins(context.Background())
	if err == nil || got != nil || class(t, err) != ClassReadFailed {
		t.Fatalf("Admins = %v, %v; want nil and a read_failed error", got, err)
	}
}

func TestEveryRequestIsAGet(t *testing.T) {
	r := newRig(t, okGroup)
	mustAdmin(t, r.set, context.Background(), "admin@example.test", true)
	for _, q := range r.fake.Requests() {
		if q.Method != http.MethodGet || !strings.HasSuffix(q.Path, "/access/groups/"+gid) {
			t.Fatalf("unexpected request %s %s", q.Method, q.Path)
		}
	}
}
