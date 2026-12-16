package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"io/fs"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/audit"
	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
	"github.com/gpropersi/apps/platform/access/internal/cftest"
	"github.com/gpropersi/apps/platform/access/internal/hostfs"
	"github.com/gpropersi/apps/platform/access/internal/membership"
)

const (
	sentinel = "SENTINEL-TOKEN-NOT-REAL"
	acct     = "0123456789abcdef0123456789abcdef"
	gid      = "00000000-0000-0000-0000-000000000000"
	putFail  = `{"success":false,"errors":[{"code":9109,"message":"boom"}],"messages":[],"result":null}`
)

type nopCloser struct{}

func (nopCloser) Close() error { return nil }

// fakeFS stands in for the host: config and state-dir checks only (lock and audit are real temp files).
type fakeFS struct {
	nodes   map[string]hostfs.Info
	content map[string]string
	euid    int
	groups  map[string]hostfs.Group
	primary []int
}

func (f *fakeFS) Lstat(p string) (hostfs.Info, error) {
	i, ok := f.nodes[p]
	if !ok {
		return hostfs.Info{}, fs.ErrNotExist
	}
	return i, nil
}
func (f *fakeFS) ReadFile(p string) ([]byte, error) {
	c, ok := f.content[p]
	if !ok {
		return nil, fs.ErrNotExist
	}
	return []byte(c), nil
}
func (f *fakeFS) MkdirAll(p string, perm fs.FileMode) error {
	f.nodes[p] = hostfs.Info{Mode: fs.ModeDir | perm}
	return nil
}
func (f *fakeFS) Chown(p string, uid, g int) error {
	i := f.nodes[p]
	i.UID, i.GID = uid, g
	f.nodes[p] = i
	return nil
}
func (f *fakeFS) Chmod(p string, m fs.FileMode) error {
	i := f.nodes[p]
	if i.Mode&fs.ModeDir != 0 {
		i.Mode = fs.ModeDir | m&^fs.ModeType
	} else {
		i.Mode = m &^ fs.ModeType
	}
	f.nodes[p] = i
	return nil
}
func (f *fakeFS) OpenFile(p string, flag int, perm fs.FileMode) (io.Closer, error) {
	f.nodes[p] = hostfs.Info{Mode: perm}
	return nopCloser{}, nil
}
func (f *fakeFS) Geteuid() int { return f.euid }
func (f *fakeFS) LookupGroup(name string) (hostfs.Group, bool, error) {
	g, ok := f.groups[name]
	return g, ok, nil
}
func (f *fakeFS) PrimaryGIDs() ([]int, error) { return f.primary, nil }

func goodFS() *fakeFS {
	a := hostfs.AccessGID
	return &fakeFS{
		nodes: map[string]hostfs.Info{
			hostfs.TokenDir:     {Mode: fs.ModeDir | 0o750, GID: a},
			hostfs.TokenFile:    {Mode: 0o640, GID: a},
			hostfs.GroupEnvFile: {Mode: 0o640, GID: a},
			hostfs.StateDir:     {Mode: fs.ModeDir | fs.ModeSetgid | 0o770, GID: a},
			hostfs.AuditFile:    {Mode: 0o660, GID: a},
			hostfs.LockFile:     {Mode: 0o660, GID: a},
		},
		content: map[string]string{
			hostfs.TokenFile:    sentinel + "\n",
			hostfs.GroupEnvFile: "ACCESS_ACCOUNT_ID=" + acct + "\nACCESS_GROUP_ID=" + gid + "\n",
		},
		groups:  map[string]hostfs.Group{hostfs.GroupName: {Name: hostfs.GroupName, GID: a}},
		primary: []int{0, 1000},
	}
}

func groupJSON(emails ...string) string {
	rules := []string{`{"email_domain":{"domain":"example.test"}}`}
	for _, e := range emails {
		rules = append(rules, `{"email":{"email":"`+e+`"}}`)
	}
	return `{"name":"platform-access","include":[` + strings.Join(rules, ",") + `],"exclude":[],"require":[]}`
}

type harness struct {
	t      *testing.T
	fake   *cftest.Fake
	fs     *fakeFS
	d      deps
	out    bytes.Buffer
	errb   bytes.Buffer
	logs   bytes.Buffer
	logMu  sync.Mutex
	audit  string
	tty    bool
	stdin  string
	ttyHit func()
}

func newHarness(t *testing.T, emails ...string) *harness {
	t.Helper()
	h := &harness{t: t, fs: goodFS()}
	h.fake = cftest.New(t, sentinel, acct, gid, groupJSON(emails...))
	dir := t.TempDir()
	h.audit = filepath.Join(dir, "audit.log")
	h.d = deps{
		fs: h.fs,
		newClient: func(cfg hostfs.Config, log func(string)) membership.Client {
			return cfgroup.NewClient(cfg.Token, cfgroup.WithBaseURL(h.fake.URL()), cfgroup.WithLog(log))
		},
		isTTY: func() bool {
			if h.ttyHit != nil {
				h.ttyHit()
			}
			return h.tty
		},
		now:       func() time.Time { return time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC) },
		getenv:    func(k string) string { return map[string]string{"SUDO_USER": "tester"}[k] },
		log:       func(s string) { h.logMu.Lock(); h.logs.WriteString(s + "\n"); h.logMu.Unlock() },
		lockPath:  filepath.Join(dir, "access.lock"),
		auditPath: h.audit,
		lockWait:  5 * time.Second,
	}
	return h
}

// run executes the CLI and asserts the token never reached stdout, stderr, logs or the audit file.
func (h *harness) run(args ...string) int {
	h.t.Helper()
	h.out.Reset()
	h.errb.Reset()
	h.d.stdin = strings.NewReader(h.stdin)
	h.d.stdout, h.d.stderr = &h.out, &h.errb
	rc := runWith(args, h.d)
	b, _ := os.ReadFile(h.audit)
	for name, s := range map[string]string{"stdout": h.out.String(), "stderr": h.errb.String(), "logs": h.logs.String(), "audit": string(b)} {
		if strings.Contains(s, sentinel) {
			h.t.Errorf("token leaked into %s: %q", name, s)
		}
	}
	return rc
}

func (h *harness) nonGET() int {
	n := 0
	for _, r := range h.fake.Requests() {
		if r.Method != "GET" {
			n++
		}
	}
	return n
}

func (h *harness) lines() []audit.Entry {
	b, err := os.ReadFile(h.audit)
	if err != nil {
		return nil
	}
	var out []audit.Entry
	for _, l := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		if l == "" {
			continue
		}
		var a audit.Entry
		if err := json.Unmarshal([]byte(l), &a); err != nil {
			h.t.Fatalf("bad audit line %q", l)
		}
		out = append(out, a)
	}
	return out
}

func (h *harness) members() string {
	g, err := cfgroup.NewClient(sentinel, cfgroup.WithBaseURL(h.fake.URL())).Get(t0, acct, gid)
	if err != nil {
		h.t.Fatal(err)
	}
	return strings.Join(cfgroup.Emails(g), ",")
}

var t0 = context.Background()

func (h *harness) wantRC(rc, want int) {
	h.t.Helper()
	if rc != want {
		h.t.Fatalf("rc = %d, want %d\nstdout: %s\nstderr: %s", rc, want, h.out.String(), h.errb.String())
	}
}

func (h *harness) wantAudit(result, detailPart string) {
	h.t.Helper()
	ls := h.lines()
	if len(ls) != 1 || ls[0].Result != result || !strings.Contains(ls[0].Detail, detailPart) || ls[0].Detail == "" {
		h.t.Fatalf("audit = %+v, want one %q line with detail containing %q", ls, result, detailPart)
	}
}

func TestRunUsageEmailBound(t *testing.T) {
	over := strings.Repeat("a", 1020) + "@e.test" // 1027 bytes
	h := newHarness(t, "a@example.test")
	h.wantRC(h.run("add", over), 2)
	if len(h.fake.Requests()) != 0 {
		t.Error("requests on an oversize argument")
	}
	// Exactly maxEmail bytes passes parseArgs (the normalizer then refuses it for its own reasons, rc 3, not usage).
	edge := strings.Repeat("a", maxEmail-7) + "@e.test"
	if len(edge) != maxEmail {
		t.Fatalf("edge length %d", len(edge))
	}
	if _, ok := parseArgs([]string{"add", edge}); !ok {
		t.Error("an argument of exactly maxEmail bytes must pass parseArgs")
	}
	if _, ok := parseArgs([]string{"add", edge + "x"}); ok {
		t.Error("an argument of maxEmail+1 bytes must fail parseArgs")
	}
}

func TestRunUsage(t *testing.T) {
	for _, args := range [][]string{nil, {"bogus"}, {"add"}, {"add", "a@example.test", "b@example.test"}, {"rm"}, {"ls", "x"},
		{"ls", "--yes"}, {"init", "--yes"}, {"--check", "x"}, {"add", "-x"}, {"--yes"}} {
		h := newHarness(t, "a@example.test")
		h.wantRC(h.run(args...), 2)
		if !strings.Contains(h.errb.String(), "usage: access-user ls | add <email> | rm <email> | init | --check  [--yes]") {
			t.Errorf("args %v: usage text missing: %q", args, h.errb.String())
		}
		if h.out.Len() != 0 || len(h.fake.Requests()) != 0 {
			t.Errorf("args %v: output or requests on a usage error", args)
		}
	}
}

func TestRunProductionWiring(t *testing.T) {
	var out, errb bytes.Buffer
	if rc := run([]string{"bogus"}, strings.NewReader(""), &out, &errb); rc != 2 {
		t.Errorf("rc = %d", rc)
	}
}

func TestLs(t *testing.T) {
	h := newHarness(t, "b@example.test", "a@example.test")
	h.wantRC(h.run("ls"), 0)
	if h.out.String() != "a@example.test\nb@example.test\n" {
		t.Errorf("stdout = %q", h.out.String())
	}
	if !strings.Contains(h.errb.String(), "warning: include has a non-email rule") {
		t.Errorf("stderr = %q", h.errb.String())
	}
	if h.nonGET() != 0 || len(h.lines()) != 0 {
		t.Error("ls must not write or audit")
	}
	h.fake.SetIntercept(func(cftest.Request) *cftest.Reply { return &cftest.Reply{Status: 500, Body: putFail} })
	h.wantRC(h.run("ls"), 4)
	delete(h.fs.nodes, hostfs.TokenFile)
	before := len(h.fake.Requests())
	h.wantRC(h.run("ls"), 3)
	if !strings.Contains(h.errb.String(), "platform/ingress/README.md") || len(h.fake.Requests()) != before {
		t.Errorf("config failure: stderr %q", h.errb.String())
	}
}

func TestConfirmationMatrix(t *testing.T) {
	cases := []struct {
		name   string
		tty    bool
		stdin  string
		args   []string
		rc     int
		puts   int
		detail string
	}{
		{"no tty no yes", false, "yes\n", []string{"add", "b@example.test"}, 3, 0, "no terminal"},
		{"tty n", true, "n\n", []string{"add", "b@example.test"}, 3, 0, "declined"},
		{"tty eof", true, "", []string{"add", "b@example.test"}, 3, 0, "declined"},
		{"tty garbage", true, "maybe\n", []string{"add", "b@example.test"}, 3, 0, "declined"},
		{"tty yes", true, "yes\n", []string{"add", "b@example.test"}, 0, 1, ""},
		{"tty Y", true, "Y\n", []string{"add", "b@example.test"}, 0, 1, ""},
		{"tty YES", true, "YES\n", []string{"add", "b@example.test"}, 0, 1, ""},
		{"yes no tty", false, "", []string{"add", "b@example.test", "--yes"}, 0, 1, ""},
		{"yes before email", false, "", []string{"add", "--yes", "b@example.test"}, 0, 1, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			h := newHarness(t, "a@example.test")
			h.tty, h.stdin = c.tty, c.stdin
			h.wantRC(h.run(c.args...), c.rc)
			if h.nonGET() != c.puts {
				t.Errorf("non-GET requests = %d, want %d", h.nonGET(), c.puts)
			}
			if c.rc == 3 {
				h.wantAudit("refused", c.detail)
				if h.members() != "a@example.test" {
					t.Error("group changed")
				}
			} else {
				h.wantAudit("ok", "verified")
				if h.members() != "a@example.test,b@example.test" {
					t.Errorf("members = %s", h.members())
				}
			}
		})
	}
	h := newHarness(t, "a@example.test")
	h.run("add", "b@example.test")
	if !strings.Contains(h.errb.String(), "refusing: no terminal for confirmation; pass --yes") {
		t.Errorf("stderr = %q", h.errb.String())
	}
}

func TestNoopsDoNotWriteOrAudit(t *testing.T) {
	h := newHarness(t, "a@example.test")
	h.wantRC(h.run("add", "A@Example.test", "--yes"), 0)
	if !strings.Contains(h.out.String(), "already a member: a@example.test") {
		t.Errorf("stdout = %q", h.out.String())
	}
	h.wantRC(h.run("rm", "zzz@example.test", "--yes"), 0)
	if !strings.Contains(h.out.String(), "not a member: zzz@example.test") || strings.Contains(h.out.String(), "Removed.") {
		t.Errorf("stdout = %q", h.out.String())
	}
	if h.nonGET() != 0 || len(h.lines()) != 0 {
		t.Error("noops must not PUT or audit")
	}
	for _, args := range [][]string{{"ls"}, {"--check"}} {
		h.run(args...)
	}
	if len(h.lines()) != 0 {
		t.Error("ls and --check must not audit")
	}
}

func TestRmLastEmailRefused(t *testing.T) {
	h := newHarness(t, "only@example.test")
	h.wantRC(h.run("rm", "only@example.test", "--yes"), 3)
	if h.nonGET() != 0 {
		t.Error("PUT made")
	}
	h.wantAudit("refused", "no email members")
	if strings.Contains(h.out.String(), "Their current Access session") {
		t.Error("refused rm printed the session note")
	}
}

func TestInvalidEmailAndNotRoot(t *testing.T) {
	h := newHarness(t, "a@example.test")
	h.wantRC(h.run("add", "not an email", "--yes"), 3)
	h.fs.euid = 1000
	for _, args := range [][]string{{"init"}, {"add", "b@example.test", "--yes"}, {"rm", "a@example.test", "--yes"}} {
		h.wantRC(h.run(args...), 3)
	}
	if len(h.fake.Requests()) != 0 || len(h.lines()) != 0 {
		t.Error("requests or audit lines on refusal before Plan")
	}
}

func TestWriteFailures(t *testing.T) {
	put := func(h *harness, apply bool) {
		h.fake.SetIntercept(func(r cftest.Request) *cftest.Reply {
			if r.Method == "PUT" {
				return &cftest.Reply{Status: 500, Body: putFail, Apply: apply}
			}
			return nil
		})
	}
	t.Run("500 unchanged", func(t *testing.T) {
		h := newHarness(t, "a@example.test")
		put(h, false)
		h.wantRC(h.run("add", "b@example.test", "--yes"), 4)
		h.wantAudit("error", "unchanged")
	})
	t.Run("500 after applied", func(t *testing.T) {
		h := newHarness(t, "a@example.test")
		put(h, true)
		h.wantRC(h.run("add", "b@example.test", "--yes"), 5)
		h.wantAudit("mismatch", "unknown")
		if !strings.Contains(h.errb.String(), "check the group with ls before retrying") {
			t.Errorf("stderr = %q", h.errb.String())
		}
	})
	t.Run("500 then failing re-GET", func(t *testing.T) {
		h := newHarness(t, "a@example.test")
		h.fake.SetIntercept(func(r cftest.Request) *cftest.Reply {
			if r.Method == "PUT" {
				return &cftest.Reply{Status: 500, Body: putFail, Apply: true}
			}
			if r.Method == "GET" && r.MethodSeq > 2 {
				return &cftest.Reply{Status: 500, Body: putFail}
			}
			return nil
		})
		h.wantRC(h.run("add", "b@example.test", "--yes"), 5)
		h.wantAudit("mismatch", "unknown")
	})
	t.Run("ignored write", func(t *testing.T) {
		h := newHarness(t, "a@example.test")
		h.fake.SetIntercept(func(r cftest.Request) *cftest.Reply {
			if r.Method == "PUT" {
				res, _ := json.Marshal(h.fake.Stored())
				return &cftest.Reply{Body: `{"success":true,"errors":[],"messages":[],"result":` + string(res) + `}`}
			}
			return nil
		})
		h.wantRC(h.run("add", "b@example.test", "--yes"), 5)
		h.wantAudit("mismatch", "did not match")
	})
	t.Run("dropped rule", func(t *testing.T) {
		h := newHarness(t, "a@example.test")
		h.fake.SetIntercept(func(r cftest.Request) *cftest.Reply {
			if r.Method == "PUT" {
				h.fake.SetStored(`{"name":"platform-access","include":[{"email":{"email":"a@example.test"}},{"email":{"email":"b@example.test"}}],"exclude":[],"require":[]}`)
				res, _ := json.Marshal(h.fake.Stored())
				return &cftest.Reply{Body: `{"success":true,"errors":[],"messages":[],"result":` + string(res) + `}`}
			}
			return nil
		})
		h.wantRC(h.run("add", "b@example.test", "--yes"), 5)
	})
	t.Run("GET error before write", func(t *testing.T) {
		h := newHarness(t, "a@example.test")
		h.fake.SetIntercept(func(cftest.Request) *cftest.Reply { return &cftest.Reply{Status: 500, Body: putFail} })
		h.wantRC(h.run("add", "b@example.test", "--yes"), 4)
		if h.nonGET() != 0 {
			t.Error("PUT after a failed GET")
		}
	})
}

func TestStalePreview(t *testing.T) {
	h := newHarness(t, "a@example.test")
	h.tty, h.stdin = true, "yes\n"
	// isTTY runs after Plan and before Apply: the group changes exactly between them.
	h.ttyHit = func() { h.fake.SetStored(groupJSON("a@example.test", "x@example.test")) }
	h.wantRC(h.run("add", "b@example.test"), 3)
	if h.nonGET() != 0 {
		t.Error("PUT on a stale preview")
	}
	h.wantAudit("stale", "changed since")
	if !strings.Contains(h.errb.String(), "group changed since the preview; nothing written, retry") {
		t.Errorf("stderr = %q", h.errb.String())
	}
}

func badAuditPaths(t *testing.T) map[string]string {
	dir := t.TempDir()
	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	asDir := filepath.Join(dir, "adir")
	if err := os.Mkdir(asDir, 0o700); err != nil {
		t.Fatal(err)
	}
	return map[string]string{"parent is a file": filepath.Join(file, "audit.log"), "path is a directory": asDir}
}

func TestAuditFailures(t *testing.T) {
	for name, bad := range badAuditPaths(t) {
		t.Run(name+" after ok", func(t *testing.T) {
			h := newHarness(t, "a@example.test")
			h.d.auditPath = bad
			h.wantRC(h.run("add", "b@example.test", "--yes"), 5)
			if h.members() != "a@example.test,b@example.test" {
				t.Errorf("members = %s", h.members())
			}
			if !strings.Contains(h.errb.String(), "warning: group updated and verified, but the audit line could not be written") {
				t.Errorf("stderr = %q", h.errb.String())
			}
		})
		t.Run(name+" after refusal", func(t *testing.T) {
			h := newHarness(t, "a@example.test")
			h.d.auditPath = bad
			h.wantRC(h.run("add", "b@example.test"), 3) // no tty, no yes: refused at the CLI
			if !strings.Contains(h.errb.String(), "warning: audit line could not be written") || !strings.Contains(h.logs.String(), "audit append failed") {
				t.Errorf("stderr = %q logs = %q", h.errb.String(), h.logs.String())
			}
		})
		t.Run(name+" after stale", func(t *testing.T) {
			h := newHarness(t, "a@example.test")
			h.d.auditPath = bad
			h.tty, h.stdin = true, "y\n"
			h.ttyHit = func() { h.fake.SetStored(groupJSON("a@example.test", "x@example.test")) }
			h.wantRC(h.run("add", "b@example.test"), 3)
			if !strings.Contains(h.errb.String(), "warning: audit line could not be written") {
				t.Errorf("stderr = %q", h.errb.String())
			}
		})
	}
}

// Not parallel, and nothing sends a signal: only the ignore state is observed.
func TestSignalsIgnoredAroundApply(t *testing.T) {
	sigs := []os.Signal{syscall.SIGHUP, syscall.SIGINT, syscall.SIGTERM, syscall.SIGPIPE}
	base := map[os.Signal]bool{}
	for _, s := range sigs {
		base[s] = signal.Ignored(s)
	}
	h := newHarness(t, "a@example.test")
	var inside atomic.Bool
	h.fake.SetIntercept(func(r cftest.Request) *cftest.Reply {
		if r.Method == "PUT" {
			inside.Store(true)
			for _, s := range sigs {
				if !signal.Ignored(s) {
					t.Errorf("signal %v not ignored during PUT", s)
				}
			}
		}
		return nil
	})
	h.wantRC(h.run("add", "b@example.test", "--yes"), 0)
	if !inside.Load() {
		t.Fatal("PUT hook never ran")
	}
	for _, s := range sigs {
		if signal.Ignored(s) != base[s] {
			t.Errorf("signal %v not restored: ignored=%v baseline=%v", s, signal.Ignored(s), base[s])
		}
	}
	h.wantAudit("ok", "verified")
}

func TestInit(t *testing.T) {
	h := newHarness(t, "a@example.test")
	delete(h.fs.nodes, hostfs.StateDir)
	delete(h.fs.nodes, hostfs.AuditFile)
	delete(h.fs.nodes, hostfs.LockFile)
	h.wantRC(h.run("init"), 0)
	if p := hostfs.Check(h.fs); len(p) != 0 {
		t.Errorf("after init: %v", p)
	}
	h.fs.nodes[hostfs.StateDir] = hostfs.Info{Mode: fs.ModeDir | 0o700, GID: 0}
	h.wantRC(h.run("init"), 0)
	if p := hostfs.Check(h.fs); len(p) != 0 {
		t.Errorf("after repair: %v", p)
	}
	if len(h.lines()) != 0 || len(h.fake.Requests()) != 0 {
		t.Error("init must not audit or call the API")
	}
	h.fs.groups = map[string]hostfs.Group{}
	h.wantRC(h.run("init"), 3)
}

func TestLockBusy(t *testing.T) {
	h := newHarness(t, "a@example.test")
	unlock, err := audit.Lock(h.d.lockPath, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	h.d.lockWait = 300 * time.Millisecond
	h.wantRC(h.run("add", "b@example.test", "--yes"), 4)
	if !strings.Contains(h.errb.String(), "busy: another change holds the lock; group unchanged, retry") {
		t.Errorf("stderr = %q", h.errb.String())
	}
	if h.nonGET() != 0 || len(h.lines()) != 0 || h.members() != "a@example.test" {
		t.Error("busy must leave the group and audit untouched")
	}
}

// With every guarded signal already ignored, the restore must not reset anything (a bare signal.Reset() resets all).
func TestSignalsAlreadyIgnoredStayIgnored(t *testing.T) {
	signal.Ignore(guardedSignals...)
	defer signal.Reset(guardedSignals...)
	restore := ignoreSignals()
	restore()
	for _, s := range guardedSignals {
		if !signal.Ignored(s) {
			t.Errorf("signal %v lost its ignored state", s)
		}
	}
}

func TestDiffOutput(t *testing.T) {
	h := newHarness(t, "a@example.test")
	h.wantRC(h.run("add", "B@example.test", "--yes"), 0)
	if !strings.Contains(h.out.String(), "+ b@example.test\nmembers: 1 -> 2\n") || !strings.Contains(h.errb.String(), "warning: include has a non-email rule") {
		t.Errorf("add: stdout %q stderr %q", h.out.String(), h.errb.String())
	}
	h.wantRC(h.run("rm", "b@example.test", "--yes"), 0)
	if !strings.Contains(h.out.String(), "- b@example.test\nmembers: 2 -> 1\n") {
		t.Errorf("rm: stdout %q", h.out.String())
	}
}

func TestRefusalAuditLockTimeoutWarns(t *testing.T) {
	h := newHarness(t, "a@example.test")
	unlock, err := audit.Lock(h.d.lockPath, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	h.d.lockWait = 300 * time.Millisecond
	h.wantRC(h.run("add", "b@example.test"), 3) // no tty, no yes
	if !strings.Contains(h.errb.String(), "warning: audit line could not be written") || len(h.lines()) != 0 {
		t.Errorf("stderr = %q", h.errb.String())
	}
}

func TestRmSessionNote(t *testing.T) {
	const p1 = "Their current Access session stays valid until it expires"
	const p2 = "revoke the user's session in the Cloudflare Zero Trust dashboard"
	for _, mode := range []string{"yes flag", "tty yes"} {
		h := newHarness(t, "a@example.test", "b@example.test")
		args := []string{"rm", "b@example.test"}
		if mode == "yes flag" {
			args = append(args, "--yes")
		} else {
			h.tty, h.stdin = true, "yes\n"
		}
		h.wantRC(h.run(args...), 0)
		if !strings.Contains(h.out.String(), p1) || !strings.Contains(h.out.String(), p2) {
			t.Errorf("%s: stdout = %q", mode, h.out.String())
		}
	}
	h := newHarness(t, "a@example.test")
	h.wantRC(h.run("add", "b@example.test", "--yes"), 0)
	if strings.Contains(h.out.String(), p1) {
		t.Error("add printed the rm note")
	}
	h.fake.SetIntercept(func(r cftest.Request) *cftest.Reply {
		if r.Method == "PUT" {
			return &cftest.Reply{Status: 500, Body: putFail}
		}
		return nil
	})
	h.wantRC(h.run("rm", "b@example.test", "--yes"), 4)
	if strings.Contains(h.out.String()+h.errb.String(), p1) {
		t.Error("failed rm printed the rm note")
	}
}

func TestCheck(t *testing.T) {
	h := newHarness(t, "a@example.test")
	h.wantRC(h.run("--check"), 0)
	if strings.TrimSpace(h.out.String()) != "OK" || h.nonGET() != 0 {
		t.Errorf("stdout = %q", h.out.String())
	}
	h.fake.SetStored(groupJSON())
	h.wantRC(h.run("--check"), 1)
	if !strings.Contains(h.out.String(), "FAIL group: the Access group has no email include rule") {
		t.Errorf("stdout = %q", h.out.String())
	}
	h2 := newHarness(t, "a@example.test")
	delete(h2.fs.nodes, hostfs.TokenFile)
	h2.wantRC(h2.run("--check"), 1)
	if !strings.Contains(h2.out.String(), "FAIL "+hostfs.TokenFile) || len(h2.fake.Requests()) != 0 {
		t.Errorf("stdout = %q, requests %d", h2.out.String(), len(h2.fake.Requests()))
	}
	h3 := newHarness(t, "a@example.test")
	h3.fake.SetIntercept(func(cftest.Request) *cftest.Reply { return &cftest.Reply{Status: 500, Body: putFail} })
	h3.wantRC(h3.run("--check"), 1)
}

const adminLine = "ACCESS_ADMIN_GROUP_ID=11111111-1111-1111-1111-111111111111\n"

func TestAdminGroupLine(t *testing.T) {
	base := "ACCESS_ACCOUNT_ID=" + acct + "\nACCESS_GROUP_ID=" + gid + "\n"
	h := newHarness(t, "a@example.test")
	h.fs.content[hostfs.GroupEnvFile] = base + adminLine
	h.wantRC(h.run("--check"), 0)
	h.wantRC(h.run("ls"), 0)
	h.wantRC(h.run("add", "b@example.test", "--yes"), 0)

	for name, line := range map[string]string{
		"invalid": "ACCESS_ADMIN_GROUP_ID=not-a-uuid\n",
		"equal":   "ACCESS_ADMIN_GROUP_ID=" + gid + "\n",
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t, "a@example.test", "b@example.test")
			h.fs.content[hostfs.GroupEnvFile] = base + line
			h.wantRC(h.run("--check"), 1)
			if !strings.Contains(h.out.String(), "FAIL "+hostfs.GroupEnvFile+": ACCESS_ADMIN_GROUP_ID") {
				t.Errorf("stdout = %q", h.out.String())
			}
			h.wantRC(h.run("ls"), 0)
			h.wantRC(h.run("add", "c@example.test", "--yes"), 0)
			h.wantRC(h.run("rm", "b@example.test", "--yes"), 0)
		})
	}
}

func TestActor(t *testing.T) {
	h := newHarness(t, "a@example.test")
	h.wantRC(h.run("add", "b@example.test", "--yes"), 0)
	if ls := h.lines(); len(ls) != 1 || ls[0].Actor != "cli:tester" {
		t.Errorf("audit = %+v", ls)
	}
	h2 := newHarness(t, "a@example.test")
	h2.d.getenv = func(string) string { return "" }
	h2.wantRC(h2.run("add", "b@example.test", "--yes"), 0)
	if ls := h2.lines(); len(ls) != 1 || ls[0].Actor != "cli:unknown" {
		t.Errorf("audit = %+v", ls)
	}
	h3 := newHarness(t, "a@example.test")
	h3.d.getenv = func(string) string { return "" }
	h3.wantRC(h3.run("add", "b@example.test", "--yes", "--operator=alice.b-1"), 0)
	if ls := h3.lines(); len(ls) != 1 || ls[0].Actor != "cli:alice.b-1" {
		t.Errorf("audit = %+v", ls)
	}
	h4 := newHarness(t, "a@example.test") // SUDO_USER wins over --operator
	h4.wantRC(h4.run("add", "b@example.test", "--yes", "--operator=alice"), 0)
	if ls := h4.lines(); len(ls) != 1 || ls[0].Actor != "cli:tester" {
		t.Errorf("audit = %+v", ls)
	}
}

func TestOperatorValidation(t *testing.T) {
	long := strings.Repeat("a", 33)
	for _, bad := range []string{"--operator=", "--operator=a b", "--operator=a;b", "--operator=a/b", "--operator=" + long} {
		h := newHarness(t, "a@example.test")
		h.wantRC(h.run("add", "b@example.test", "--yes", bad), 2)
		if len(h.fake.Requests()) != 0 {
			t.Errorf("%q: requests on a usage error", bad)
		}
	}
	h := newHarness(t, "a@example.test")
	h.wantRC(h.run("ls", "--operator=a", "--operator=b"), 2)
	h2 := newHarness(t, "a@example.test")
	h2.wantRC(h2.run("ls", "--operator=alice"), 0)
}

func TestReportUnknownResultFailsClosed(t *testing.T) {
	h := newHarness(t, "a@example.test")
	h.d.stdout, h.d.stderr = &h.out, &h.errb
	rc := report(h.d, membership.OpAdd, "b@example.test", membership.Result{Code: "bogus"}, nil)
	if rc != rcError || !strings.Contains(h.errb.String(), "unknown result bogus") {
		t.Errorf("rc = %d, stderr = %q", rc, h.errb.String())
	}
}
