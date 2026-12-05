package membership

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/audit"
	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
	"github.com/gpropersi/apps/platform/access/internal/cftest"
	"github.com/gpropersi/apps/platform/access/internal/hostfs"
)

const (
	sentinel = "SENTINEL-TOKEN-NOT-REAL"
	acct     = "0123456789abcdef0123456789abcdef"
	gid      = "00000000-0000-0000-0000-000000000000"
)

const putFail = `{"success":false,"errors":[{"code":9109,"message":"boom"}],"messages":[],"result":null}`

func groupJSON(emails ...string) string {
	rules := []string{`{"email_domain":{"domain":"example.test"}}`}
	for _, e := range emails {
		rules = append(rules, `{"email":{"email":"`+e+`"}}`)
	}
	return `{"name":"platform-access","include":[` + strings.Join(rules, ",") + `],"exclude":[],"require":[]}`
}

type env struct {
	fake  *cftest.Fake
	deps  Deps
	audit string
	logs  *logSink
}

type logSink struct {
	mu sync.Mutex
	b  strings.Builder
}

func (l *logSink) add(s string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.b.WriteString(s + "\n")
}

func (l *logSink) all() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

func setup(t *testing.T, emails ...string) *env {
	t.Helper()
	f := cftest.New(t, sentinel, acct, gid, groupJSON(emails...))
	logs := &logSink{}
	cfg := hostfs.Config{Token: sentinel, AccountID: acct, GroupID: gid}
	dir := t.TempDir()
	return &env{fake: f, audit: filepath.Join(dir, "audit.log"), logs: logs, deps: Deps{
		Client:   cfgroup.NewClient(sentinel, cfgroup.WithBaseURL(f.URL())),
		Config:   cfg,
		LockPath: filepath.Join(dir, "access.lock"), AuditPath: filepath.Join(dir, "audit.log"),
		LockWait: 5 * time.Second, Now: func() time.Time { return time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC) },
		Log: logs.add,
	}}
}

func (e *env) auditLines(t *testing.T) []audit.Entry {
	t.Helper()
	b, err := os.ReadFile(e.audit)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	var out []audit.Entry
	for _, l := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		if l == "" {
			continue
		}
		var a audit.Entry
		if err := json.Unmarshal([]byte(l), &a); err != nil {
			t.Fatalf("bad audit line %q: %v", l, err)
		}
		out = append(out, a)
	}
	return out
}

func (e *env) count(method string) int {
	n := 0
	for _, r := range e.fake.Requests() {
		if r.Method == method {
			n++
		}
	}
	return n
}

func (e *env) stored(t *testing.T) []string {
	t.Helper()
	g, err := e.deps.Client.Get(context.Background(), acct, gid)
	if err != nil {
		t.Fatal(err)
	}
	return cfgroup.Emails(g)
}

func eq(a, b []string) bool { return strings.Join(a, ",") == strings.Join(b, ",") }

func apply(t *testing.T, e *env, op Op, email string, expected []string) (Result, error) {
	t.Helper()
	return Apply(context.Background(), e.deps, op, email, "cli:tester", expected)
}

func TestPlan(t *testing.T) {
	e := setup(t, "a@example.test", "b@example.test")
	ctx := context.Background()
	p, err := Plan(ctx, e.deps.Client, e.deps.Config, OpAdd, " C@Example.test ")
	if err != nil || !p.Changed || len(p.Before) != 2 || len(p.After) != 3 {
		t.Fatalf("add plan = %+v, %v", p, err)
	}
	if len(p.Warnings) == 0 {
		t.Error("expected a warning for the non-email rule")
	}
	if p, err = Plan(ctx, e.deps.Client, e.deps.Config, OpAdd, "a@example.test"); err != nil || p.Changed {
		t.Errorf("existing add plan = %+v, %v", p, err)
	}
	if p, err = Plan(ctx, e.deps.Client, e.deps.Config, OpRm, "zzz@example.test"); err != nil || p.Changed {
		t.Errorf("absent rm plan = %+v, %v", p, err)
	}
	if _, err = Plan(ctx, e.deps.Client, e.deps.Config, OpAdd, "not an email"); err == nil {
		t.Error("invalid email must error")
	}
	one := setup(t, "only@example.test")
	p, err = Plan(ctx, one.deps.Client, one.deps.Config, OpRm, "only@example.test")
	if !errors.Is(err, ErrWouldEmpty) || len(p.Before) != 1 {
		t.Errorf("last-email rm = %+v, %v", p, err)
	}
	if n := e.count("PUT") + one.count("PUT"); n != 0 {
		t.Errorf("Plan made %d PUTs", n)
	}
}

func TestApplyOKKeepsOtherRules(t *testing.T) {
	e := setup(t, "a@example.test")
	r, err := apply(t, e, OpAdd, "B@Example.test", []string{"a@example.test"})
	if err != nil || r.Code != CodeOK || r.Before != 1 || r.After != 2 {
		t.Fatalf("result = %+v, %v", r, err)
	}
	if !eq(e.stored(t), []string{"a@example.test", "b@example.test"}) {
		t.Errorf("stored = %v", e.stored(t))
	}
	if !strings.Contains(string(e.fake.Stored()["include"]), "email_domain") {
		t.Error("the non-email include rule was lost")
	}
	lines := e.auditLines(t)
	if len(lines) != 1 || lines[0].Result != "ok" || lines[0].Action != "add" || lines[0].Email != "b@example.test" ||
		lines[0].Actor != "cli:tester" || lines[0].Before != 1 || lines[0].After != 2 || lines[0].Time != "2026-01-02T03:04:05Z" {
		t.Errorf("audit = %+v", lines)
	}
}

// The error contract: every non-busy outcome is err == nil with the matching code, one audit line each.
func TestApplyErrorContract(t *testing.T) {
	put500 := func(apply bool) func(*env) {
		return func(e *env) {
			e.fake.SetIntercept(func(r cftest.Request) *cftest.Reply {
				if r.Method == "PUT" {
					return &cftest.Reply{Status: 500, Body: putFail, Apply: apply}
				}
				return nil
			})
		}
	}
	cases := []struct {
		name     string
		emails   []string
		op       Op
		email    string
		expected []string
		prep     func(*env)
		code     ResultCode
		puts     int
		audit    string
		group    []string
	}{
		{"ok", []string{"a@example.test"}, OpAdd, "b@example.test", nil, nil, CodeOK, 1, "ok", []string{"a@example.test", "b@example.test"}},
		{"noop", []string{"a@example.test"}, OpAdd, "a@example.test", nil, nil, CodeNoop, 0, "noop", []string{"a@example.test"}},
		{"refused", []string{"a@example.test"}, OpRm, "a@example.test", nil, nil, CodeRefused, 0, "refused", []string{"a@example.test"}},
		{"stale", []string{"a@example.test"}, OpAdd, "b@example.test", []string{"x@example.test"}, nil, CodeStale, 0, "stale", []string{"a@example.test"}},
		{"error put 500 unchanged", []string{"a@example.test"}, OpAdd, "b@example.test", nil, put500(false), CodeError, 1, "error", []string{"a@example.test"}},
		{"mismatch put applied then 500", []string{"a@example.test"}, OpAdd, "b@example.test", nil, put500(true), CodeMismatch, 1, "mismatch", []string{"a@example.test", "b@example.test"}},
		{"mismatch ignored write", []string{"a@example.test"}, OpAdd, "b@example.test", nil, func(e *env) {
			e.fake.SetIntercept(func(r cftest.Request) *cftest.Reply {
				if r.Method == "PUT" {
					return &cftest.Reply{Body: `{"success":true,"errors":[],"messages":[],"result":` + string(mustResult(e)) + `}`}
				}
				return nil
			})
		}, CodeMismatch, 1, "mismatch", []string{"a@example.test"}},
		{"mismatch dropped rule", []string{"a@example.test"}, OpAdd, "b@example.test", nil, func(e *env) {
			e.fake.SetIntercept(func(r cftest.Request) *cftest.Reply {
				if r.Method == "PUT" {
					e.fake.SetStored(`{"name":"platform-access","include":[{"email":{"email":"a@example.test"}},{"email":{"email":"b@example.test"}}],"exclude":[],"require":[]}`)
					return &cftest.Reply{Body: `{"success":true,"errors":[],"messages":[],"result":` + string(mustResult(e)) + `}`}
				}
				return nil
			})
		}, CodeMismatch, 1, "mismatch", []string{"a@example.test", "b@example.test"}},
		{"mismatch put error then failing re-GET", []string{"a@example.test"}, OpAdd, "b@example.test", nil, func(e *env) {
			e.fake.SetIntercept(func(r cftest.Request) *cftest.Reply {
				if r.Method == "PUT" {
					return &cftest.Reply{Status: 500, Body: putFail, Apply: true}
				}
				if r.MethodSeq >= 2 && r.Method == "GET" {
					return &cftest.Reply{Status: 500, Body: putFail}
				}
				return nil
			})
		}, CodeMismatch, 1, "mismatch", []string{"a@example.test", "b@example.test"}},
		{"mismatch failed re-read after good PUT", []string{"a@example.test"}, OpAdd, "b@example.test", nil, func(e *env) {
			e.fake.SetIntercept(func(r cftest.Request) *cftest.Reply {
				if r.Method == "GET" && r.MethodSeq >= 2 {
					return &cftest.Reply{Status: 500, Body: putFail}
				}
				return nil
			})
		}, CodeMismatch, 1, "mismatch", nil},
		{"mismatch accepted put invisible, failed re-read, group unchanged", []string{"a@example.test"}, OpAdd, "b@example.test", nil, func(e *env) {
			e.fake.SetIntercept(func(r cftest.Request) *cftest.Reply {
				if r.Method == "PUT" {
					return &cftest.Reply{Body: `{"success":true,"errors":[],"messages":[],"result":` + string(mustResult(e)) + `}`}
				}
				if r.Method == "GET" && r.MethodSeq == 2 {
					return &cftest.Reply{Status: 500, Body: putFail}
				}
				return nil
			})
		}, CodeMismatch, 1, "mismatch", []string{"a@example.test"}},
		{"error GET fails first", []string{"a@example.test"}, OpAdd, "b@example.test", nil, func(e *env) {
			e.fake.SetIntercept(func(r cftest.Request) *cftest.Reply { return &cftest.Reply{Status: 500, Body: putFail} })
		}, CodeError, 0, "error", nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := setup(t, c.emails...)
			if c.prep != nil {
				c.prep(e)
			}
			r, err := apply(t, e, c.op, c.email, c.expected)
			if err != nil || r.Code != c.code {
				t.Fatalf("result = %+v, err %v; want %s", r, err, c.code)
			}
			if r.AuditErr != nil {
				t.Errorf("AuditErr = %v", r.AuditErr)
			}
			if n := e.count("PUT"); n != c.puts {
				t.Errorf("PUTs = %d, want %d", n, c.puts)
			}
			lines := e.auditLines(t)
			if len(lines) != 1 || lines[0].Result != c.audit {
				t.Errorf("audit = %+v, want one %s line", lines, c.audit)
			}
			e.fake.SetIntercept(nil)
			if c.group != nil && !eq(e.stored(t), c.group) {
				t.Errorf("group = %v, want %v", e.stored(t), c.group)
			}
		})
	}
}

func mustResult(e *env) []byte {
	b, _ := json.Marshal(e.fake.Stored())
	return b
}

func TestApplyAuditFailed(t *testing.T) {
	for _, variant := range []string{"parent is a regular file", "path is a directory"} {
		t.Run(variant, func(t *testing.T) {
			e := setup(t, "a@example.test")
			dir := t.TempDir()
			bad := filepath.Join(dir, "audit.log")
			if variant == "parent is a regular file" {
				file := filepath.Join(dir, "file")
				if err := os.WriteFile(file, nil, 0o600); err != nil {
					t.Fatal(err)
				}
				bad = filepath.Join(file, "audit.log")
			} else if err := os.Mkdir(bad, 0o700); err != nil {
				t.Fatal(err)
			}
			e.deps.AuditPath = bad
			r, err := apply(t, e, OpAdd, "b@example.test", nil)
			if err != nil || r.Code != CodeAuditFailed || r.AuditErr == nil {
				t.Fatalf("result = %+v, %v", r, err)
			}
			if !eq(e.stored(t), []string{"a@example.test", "b@example.test"}) {
				t.Error("group should have the change")
			}
			if !strings.Contains(e.logs.all(), "audit append failed") {
				t.Error("log sink lacks the append error")
			}
			// After a non-ok outcome the original code is kept, the error is carried.
			r, err = apply(t, e, OpAdd, "c@example.test", []string{"zzz@example.test"})
			if err != nil || r.Code != CodeStale || r.AuditErr == nil {
				t.Errorf("stale with bad audit = %+v, %v", r, err)
			}
		})
	}
}

func TestApplyNoopWinsOverStale(t *testing.T) {
	e := setup(t, "a@example.test")
	pre := []string{"a@example.test"}
	// The group gains the email after the preview: the op is already applied, so noop even with expectedBefore.
	e.fake.SetStored(groupJSON("a@example.test", "b@example.test"))
	r, err := apply(t, e, OpAdd, "b@example.test", pre)
	if err != nil || r.Code != CodeNoop || e.count("PUT") != 0 {
		t.Fatalf("add noop = %+v, %v, puts %d", r, err, e.count("PUT"))
	}
	if lines := e.auditLines(t); len(lines) != 1 || lines[0].Result != "noop" {
		t.Errorf("audit = %+v", lines)
	}
	e2 := setup(t, "a@example.test", "b@example.test")
	e2.fake.SetStored(groupJSON("a@example.test"))
	r, err = apply(t, e2, OpRm, "b@example.test", []string{"a@example.test", "b@example.test"})
	if err != nil || r.Code != CodeNoop || e2.count("PUT") != 0 {
		t.Fatalf("rm noop = %+v, %v", r, err)
	}
	if lines := e2.auditLines(t); len(lines) != 1 || lines[0].Result != "noop" {
		t.Errorf("rm audit = %+v", lines)
	}
	// A changed group where the op still has an effect is stale with expectedBefore and proceeds with nil.
	e3 := setup(t, "a@example.test", "x@example.test")
	r, _ = apply(t, e3, OpAdd, "b@example.test", pre)
	if r.Code != CodeStale || e3.count("PUT") != 0 {
		t.Errorf("stale = %+v puts %d", r, e3.count("PUT"))
	}
	r, err = apply(t, e3, OpAdd, "b@example.test", nil)
	if err != nil || r.Code != CodeOK {
		t.Errorf("nil expectedBefore = %+v, %v", r, err)
	}
	if lines := e3.auditLines(t); len(lines) != 2 || lines[0].Result != "stale" || lines[1].Result != "ok" {
		t.Errorf("audit = %+v", lines)
	}
}

func TestApplyWouldEmptyUnderLock(t *testing.T) {
	e := setup(t, "a@example.test", "b@example.test")
	e.fake.SetStored(groupJSON("a@example.test"))
	r, err := apply(t, e, OpRm, "a@example.test", nil)
	if err != nil || r.Code != CodeRefused || e.count("PUT") != 0 {
		t.Fatalf("result = %+v, %v", r, err)
	}
}

func TestApplyBusy(t *testing.T) {
	e := setup(t, "a@example.test")
	unlock, err := audit.Lock(e.deps.LockPath, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	e.deps.LockWait = 300 * time.Millisecond
	r, err := apply(t, e, OpAdd, "b@example.test", nil)
	if !errors.Is(err, ErrBusy) || r.Code != "" {
		t.Fatalf("result = %+v, %v", r, err)
	}
	if len(e.fake.Requests()) != 0 || len(e.auditLines(t)) != 0 {
		t.Error("busy must leave the group and audit untouched")
	}
}

func TestConcurrentWritersNoLostUpdate(t *testing.T) {
	e := setup(t, "a@example.test")
	var wg sync.WaitGroup
	results := make([]Result, 2)
	for i, em := range []string{"b@example.test", "c@example.test"} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i], _ = apply(t, e, OpAdd, em, nil)
		}()
	}
	wg.Wait()
	for i, r := range results {
		if r.Code != CodeOK {
			t.Errorf("writer %d = %+v", i, r)
		}
	}
	if !eq(e.stored(t), []string{"a@example.test", "b@example.test", "c@example.test"}) {
		t.Errorf("stored = %v", e.stored(t))
	}
	// The second writer's GET must have followed the first writer's PUT (serialized by the lock).
	// Serialized by the lock, the request order is exactly GET,PUT,GET (writer one) then GET,PUT,GET (writer two).
	var seq []string
	for _, r := range e.fake.Requests() {
		seq = append(seq, r.Method)
	}
	// (the final GET is the stored() read above)
	if got := strings.Join(seq, ","); got != "GET,PUT,GET,GET,PUT,GET,GET" {
		t.Errorf("request order = %s", got)
	}
	if len(e.auditLines(t)) != 2 {
		t.Errorf("audit lines = %d", len(e.auditLines(t)))
	}
}

// Apply is signal-free: it neither ignores nor resets anything. Not parallel.
func TestApplyDoesNotTouchSignals(t *testing.T) {
	sigs := []os.Signal{syscall.SIGHUP, syscall.SIGINT, syscall.SIGTERM, syscall.SIGPIPE}
	base := map[os.Signal]bool{}
	for _, s := range sigs {
		base[s] = signal.Ignored(s)
	}
	check := func(where string) {
		for _, s := range sigs {
			if signal.Ignored(s) != base[s] {
				t.Errorf("%s: signal %v ignored = %v, baseline %v", where, s, signal.Ignored(s), base[s])
			}
		}
	}
	e := setup(t, "a@example.test")
	e.fake.SetIntercept(func(r cftest.Request) *cftest.Reply {
		if r.Method == "PUT" {
			check("inside PUT")
		}
		return nil
	})
	if r, _ := apply(t, e, OpAdd, "b@example.test", nil); r.Code != CodeOK {
		t.Fatalf("result = %+v", r)
	}
	check("after Apply")
}

// The token must never reach Append or the log sink, even when the API echoes it back.
func TestTokenNeverReachesAuditOrLogs(t *testing.T) {
	leak := `{"success":false,"errors":[{"code":1,"message":"bad ` + sentinel + ` token"}],"messages":[],"result":null}`
	for _, name := range []string{"get", "put"} {
		t.Run(name, func(t *testing.T) {
			e := setup(t, "a@example.test")
			e.fake.SetIntercept(func(r cftest.Request) *cftest.Reply {
				if (name == "get") == (r.Method == "GET") {
					return &cftest.Reply{Status: 500, Body: leak}
				}
				return nil
			})
			r, err := apply(t, e, OpAdd, "b@example.test", nil)
			if err != nil || (r.Code != CodeError && r.Code != CodeMismatch) {
				t.Fatalf("result = %+v, %v", r, err)
			}
			b, _ := os.ReadFile(e.audit)
			if strings.Contains(string(b), sentinel) || strings.Contains(e.logs.all(), sentinel) || strings.Contains(r.Detail, sentinel) {
				t.Errorf("token leaked: audit=%q logs=%q detail=%q", b, e.logs.all(), r.Detail)
			}
		})
	}
}

func TestRefuseAppendsAuditLine(t *testing.T) {
	e := setup(t, "a@example.test")
	if err := Refuse(e.deps, OpRm, "A@Example.test", "cli:tester", 1, "declined"); err != nil {
		t.Fatal(err)
	}
	lines := e.auditLines(t)
	if len(lines) != 1 || lines[0].Result != "refused" || lines[0].Detail != "declined" || lines[0].Email != "a@example.test" {
		t.Errorf("audit = %+v", lines)
	}
}
