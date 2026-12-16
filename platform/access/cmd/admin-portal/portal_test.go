package main

import (
	"context"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/adminset"
	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
	"github.com/gpropersi/apps/platform/access/internal/cftest"
	"github.com/gpropersi/apps/platform/access/internal/platform"
)

const (
	adminEmail    = "admin@example.test"
	nonAdminEmail = "alice@example.test"
	wantAud       = "SENTINEL-AUD"
	meta403       = "If you were just added, wait a minute and reload."
	sentence503   = "If it keeps failing, the admins group may need fixing by the platform operator; check the portal logs. The CLI still works for member changes."
	fail500       = `{"success":false,"errors":[],"result":null}`
)

func adminGroup(include, exclude, require string) string {
	return `{"name":"admins","include":[` + include + `],"exclude":[` + exclude + `],"require":[` + require + `]}`
}

func emailRule(e string) string { return `{"email":{"email":"` + e + `"}}` }

var okAdmins = adminGroup(emailRule(adminEmail), "", "")

// syncBuf is a goroutine-safe log sink.
type syncBuf struct {
	mu sync.Mutex
	sb strings.Builder
}

func (b *syncBuf) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.sb.Write(p)
}

func (b *syncBuf) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.sb.String()
}

// captureLog routes the standard logger into a buffer for the test.
func captureLog(t *testing.T) *syncBuf {
	t.Helper()
	b := &syncBuf{}
	log.SetOutput(b)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	return b
}

// newAdminFake serves the admins group and, at cleanup, fails the test when any request was not a GET.
func newAdminFake(t *testing.T, stored string) *cftest.Fake {
	t.Helper()
	f := cftest.New(t, sentinel, acct, adminGID, stored)
	t.Cleanup(func() {
		for _, r := range f.Requests() {
			if r.Method != http.MethodGet {
				t.Errorf("admin fake saw a %s request", r.Method)
			}
		}
	})
	return f
}

// hangAdmin blocks every admin-group request until the test ends (registered after cftest.New, so it runs first).
func hangAdmin(t *testing.T, f *cftest.Fake) {
	t.Helper()
	release := make(chan struct{})
	var once sync.Once
	t.Cleanup(func() { once.Do(func() { close(release) }) })
	f.SetIntercept(func(cftest.Request) *cftest.Reply {
		<-release
		return nil
	})
}

type resp struct {
	status int
	header http.Header
	body   string
}

// doErr is do without t, so it is safe to call from a goroutine; the caller checks the error on the test goroutine.
func doErr(method, url, token string) (resp, error) {
	req, err := http.NewRequest(method, url, nil)
	if err != nil {
		return resp{}, err
	}
	if token != "" {
		req.Header.Set("Cf-Access-Jwt-Assertion", token)
	}
	r, err := (&http.Client{Timeout: 3 * wait}).Do(req)
	if err != nil {
		return resp{}, err
	}
	defer r.Body.Close()
	b, _ := io.ReadAll(r.Body)
	return resp{r.StatusCode, r.Header, string(b)}, nil
}

func do(t *testing.T, method, url, token string) resp {
	t.Helper()
	r, err := doErr(method, url, token)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// portal is a RunServe instance with an admin fake and a JWT signer.
type portal struct {
	base string
	fake *cftest.Fake
	sign func(email, aud string) string
	stop context.CancelFunc
	done chan error
}

func startPortal(t *testing.T, stored string) *portal {
	t.Helper()
	opts, sign := jwksAndSigner(t, nil)
	f := newAdminFake(t, stored)
	base, stop, done := start(t, deps{AccessOptions: opts, CFOptions: []cfgroup.Option{cfgroup.WithBaseURL(f.URL())}})
	return &portal{base, f, sign, stop, done}
}

func (p *portal) get(t *testing.T, path, email string) resp {
	t.Helper()
	return do(t, http.MethodGet, p.base+path, p.sign(email, wantAud))
}

func (p *portal) shutdown(t *testing.T) {
	t.Helper()
	p.stop()
	if err := waitDone(t, p.done, "shutdown"); err != nil {
		t.Fatal(err)
	}
}

func noInline(t *testing.T, name, body string) {
	t.Helper()
	if strings.Contains(body, "<script") || strings.Contains(body, " style=") {
		t.Fatalf("%s page has inline script or style", name)
	}
}

func checkTitle(t *testing.T, body, h1 string) {
	t.Helper()
	if !strings.Contains(body, "<title>"+h1+" - Admin portal</title>") {
		t.Fatalf("title for %q missing in %q", h1, body)
	}
	if !strings.Contains(body, `<h1 tabindex="-1">`+h1+`</h1>`) {
		t.Fatalf("h1 for %q missing or without tabindex", h1)
	}
}

func TestUnauthenticatedIs401EverywhereButHealthz(t *testing.T) {
	p := startPortal(t, okAdmins)
	for _, path := range []string{"/", "/nope", "/assets/portal.css", "/a//b"} {
		for _, m := range []string{http.MethodGet, http.MethodPost} {
			for name, tok := range map[string]string{"missing": "", "malformed": "not.a.jwt", "wildcard aud": p.sign(adminEmail, "OTHER-AUD")} {
				r := do(t, m, p.base+path, tok)
				if r.status != 401 || r.body != "Sign-in required" || !strings.HasPrefix(r.header.Get("Content-Type"), "text/plain") {
					t.Fatalf("%s %s (%s): %d %q", m, path, name, r.status, r.body)
				}
				checkHeaders(t, r.header)
			}
		}
	}
	if r := do(t, http.MethodGet, p.base+"/healthz", ""); r.status != 200 || r.body != "ok" {
		t.Fatalf("healthz: %d %q", r.status, r.body)
	}
	p.shutdown(t)
}

func TestAdminSignedInPage(t *testing.T) {
	p := startPortal(t, okAdmins)
	r := p.get(t, "/", "Admin@Example.Test")
	if r.status != 200 {
		t.Fatalf("status %d: %s", r.status, r.body)
	}
	checkHeaders(t, r.header)
	if r.header.Get("Cache-Control") != "no-store" || r.header.Get("Content-Type") != "text/html; charset=utf-8" {
		t.Fatalf("headers: %v", r.header)
	}
	checkTitle(t, r.body, "Access members")
	for _, want := range []string{adminEmail, `href="/cdn-cgi/access/logout"`, `href="https://status.example.test/"`, `<html lang="en">`, `<h2 id="h-members">Members</h2>`, `name="viewport"`, `href="/assets/portal.css"`, "Adding and removing people here is not switched on yet. Until it is, use the CLI."} {
		if !strings.Contains(r.body, want) {
			t.Fatalf("200 page lacks %q: %s", want, r.body)
		}
	}
	if strings.Contains(r.body, "Admin@Example.Test") {
		t.Fatal("email not lowercased")
	}
	noInline(t, "200", r.body)
	p.shutdown(t)
}

func TestNonAdmin403Page(t *testing.T) {
	p := startPortal(t, okAdmins)
	r := p.get(t, "/", nonAdminEmail)
	if r.status != 403 {
		t.Fatalf("status %d", r.status)
	}
	checkHeaders(t, r.header)
	checkTitle(t, r.body, "Not an admin")
	for _, want := range []string{nonAdminEmail, meta403, "This page is for platform admins", "You are signed in as " + nonAdminEmail + ", which is not on the admin list. Nothing here is available to you.", `<a class="button" href="https://status.example.test/">Go to the status page</a>`} {
		if !strings.Contains(r.body, want) {
			t.Fatalf("403 body lacks %q: %s", want, r.body)
		}
	}
	if strings.Contains(r.body, adminEmail) {
		t.Fatal("403 page leaks an admin email")
	}
	noInline(t, "403", r.body)

	// Unknown paths and methods are 403 for a non-admin, never 404/405.
	if g := p.get(t, "/nope", nonAdminEmail); g.status != 403 {
		t.Fatalf("GET /nope: %d", g.status)
	}
	if po := do(t, http.MethodPost, p.base+"/", p.sign(nonAdminEmail, wantAud)); po.status != 403 {
		t.Fatalf("POST /: %d", po.status)
	}
	p.shutdown(t)
}

func TestEmailIsEscaped(t *testing.T) {
	p := startPortal(t, okAdmins)
	r := p.get(t, "/", "a<b@example.test")
	if r.status != 403 || strings.Contains(r.body, "a<b@") || !strings.Contains(r.body, "a&lt;b@example.test") {
		t.Fatalf("escape: %d %s", r.status, r.body)
	}
	p.shutdown(t)
}

func TestAdminListFailuresAre503(t *testing.T) {
	cases := map[string]struct {
		stored string
		reply  *cftest.Reply
	}{
		"500":          {okAdmins, &cftest.Reply{Status: 500, Body: fail500}},
		"unparseable":  {okAdmins, &cftest.Reply{Body: "not json"}},
		"no emails":    {adminGroup("", "", ""), nil},
		"exclude rule": {adminGroup(emailRule(adminEmail), emailRule("x@example.test"), ""), nil},
		"require rule": {adminGroup(emailRule(adminEmail), "", emailRule("x@example.test")), nil},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			p := startPortal(t, c.stored)
			if c.reply != nil {
				p.fake.SetIntercept(func(cftest.Request) *cftest.Reply { return c.reply })
			}
			for _, email := range []string{adminEmail, nonAdminEmail} {
				r := p.get(t, "/", email)
				if r.status != 503 || r.header.Get("Retry-After") != "60" || !strings.Contains(r.body, `role="alert"`) {
					t.Fatalf("%s: %d %v %s", email, r.status, r.header, r.body)
				}
				checkHeaders(t, r.header)
				checkTitle(t, r.body, "Admin check unavailable")
				if !strings.Contains(r.body, "Your admin access could not be confirmed.") || !strings.Contains(r.body, sentence503) {
					t.Fatalf("503 body lacks the operator sentence: %s", r.body)
				}
				noInline(t, "503", r.body)
			}
			// A non-existent path and a POST are 503 too, not 404/405.
			if g := p.get(t, "/nope", adminEmail); g.status != 503 {
				t.Fatalf("GET /nope: %d", g.status)
			}
			if po := do(t, http.MethodPost, p.base+"/", p.sign(adminEmail, wantAud)); po.status != 503 {
				t.Fatalf("POST /: %d", po.status)
			}
			p.shutdown(t)
		})
	}
}

func TestAdminUnknownRoutes(t *testing.T) {
	p := startPortal(t, okAdmins)
	if g := p.get(t, "/nope", adminEmail); g.status != 404 {
		t.Fatalf("GET /nope: %d", g.status)
	}
	before := len(p.fake.Requests())
	r := do(t, http.MethodPost, p.base+"/", p.sign(adminEmail, wantAud))
	if r.status != 405 || !strings.HasPrefix(r.header.Get("Content-Type"), "text/plain") {
		t.Fatalf("POST /: %d %v", r.status, r.header)
	}
	for _, q := range p.fake.Requests()[before:] {
		if q.Method != http.MethodGet {
			t.Fatalf("POST / made a %s request", q.Method)
		}
	}
	p.shutdown(t)
}

func TestCSSRoute(t *testing.T) {
	p := startPortal(t, okAdmins)
	r := p.get(t, "/assets/portal.css", nonAdminEmail)
	if r.status != 200 || r.header.Get("Content-Type") != "text/css; charset=utf-8" || r.header.Get("Cache-Control") != "no-cache" || r.body != portalCSS {
		t.Fatalf("css: %d %v", r.status, r.header)
	}
	checkHeaders(t, r.header)
	if n := do(t, http.MethodGet, p.base+"/assets/portal.css", ""); n.status != 401 {
		t.Fatalf("css without token: %d", n.status)
	}
	p.fake.SetIntercept(func(cftest.Request) *cftest.Reply { return &cftest.Reply{Status: 500, Body: fail500} })
	if c := p.get(t, "/assets/portal.css", adminEmail); c.status != 200 {
		t.Fatalf("css with failing admin list: %d", c.status)
	}
	p.shutdown(t)
}

// rule returns the declarations of the first rule whose selector is exactly sel.
func rule(t *testing.T, css, sel string) string {
	t.Helper()
	i := strings.Index(css, "\n"+sel+" {")
	if i < 0 {
		t.Fatalf("css has no %q rule", sel)
	}
	rest := css[i+1:]
	return rest[:strings.Index(rest, "}")]
}

func TestPortalCSSContent(t *testing.T) {
	if !strings.Contains(portalCSS, ":focus-visible") {
		t.Fatal("no :focus-visible rule")
	}
	if strings.Contains(rule(t, portalCSS, ".who a"), "text-decoration") {
		t.Fatal(".who a must keep its underline (no text-decoration)")
	}
	for _, sel := range []string{".who a", "a.button"} {
		if !strings.Contains(rule(t, portalCSS, sel), "min-height: 2.75rem") {
			t.Fatalf("%s lacks min-height: 2.75rem", sel)
		}
	}
	for _, sel := range []string{"p", ".who", ".alert"} {
		if !strings.Contains(rule(t, portalCSS, sel), "overflow-wrap: anywhere") {
			t.Fatalf("%s lacks overflow-wrap: anywhere", sel)
		}
	}
	if strings.Contains(portalCSS, "<") {
		t.Fatal("css holds markup")
	}
}

func TestConstantOrdering(t *testing.T) {
	if !(adminset.DefaultFetchTimeout < adminset.MaxFetchTimeout && adminset.MaxFetchTimeout < requestBudget && requestBudget < writeTimeout) {
		t.Fatalf("ordering broken: %v %v %v %v", adminset.DefaultFetchTimeout, adminset.MaxFetchTimeout, requestBudget, writeTimeout)
	}
}

// direct builds a Server (no RunServe) so a test can pick the budget and the adminset options.
func direct(t *testing.T, jwksOpts []platform.AccessOption, f *cftest.Fake, budget time.Duration, aopts ...adminset.Option) *httptest.Server {
	t.Helper()
	v, err := platform.NewAccessVerifier(context.Background(), team, wantAud, jwksOpts...)
	if err != nil {
		t.Fatal(err)
	}
	set := adminset.New(cfgroup.NewClient(sentinel, cfgroup.WithBaseURL(f.URL())), acct, adminGID, aopts...)
	srv := httptest.NewServer((&Server{verifier: v, adminset: set, domain: "example.test", budget: budget}).Handler())
	t.Cleanup(srv.Close)
	return srv
}

func TestHangingAdminFetchIs503AndNegativelyCached(t *testing.T) {
	opts, sign := jwksAndSigner(t, nil)
	f := newAdminFake(t, okAdmins)
	hangAdmin(t, f)
	const fetch = 300 * time.Millisecond
	srv := direct(t, opts, f, 0, adminset.WithFetchTimeout(fetch))
	tok := sign(adminEmail, wantAud)
	start := time.Now()
	r := do(t, http.MethodGet, srv.URL+"/", tok)
	if r.status != 503 || r.header.Get("Retry-After") != "60" || time.Since(start) > fetch+2*time.Second {
		t.Fatalf("hang: %d %v after %v", r.status, r.header, time.Since(start))
	}
	n := len(f.Requests())
	if r2 := do(t, http.MethodGet, srv.URL+"/", tok); r2.status != 503 {
		t.Fatalf("second: %d", r2.status)
	}
	if len(f.Requests()) != n {
		t.Fatal("second request inside the negative-cache window reached the fake")
	}
}

func TestBudgetCutsAdminFetch(t *testing.T) {
	const budget, jwksDelay, margin = 4 * time.Second, 2 * time.Second, time.Second
	if budget <= jwksDelay+margin {
		t.Fatal("precondition: budget must exceed JWKS delay plus margin")
	}
	opts, sign := jwksAndSigner(t, func(*http.Request) { time.Sleep(jwksDelay) })
	f := newAdminFake(t, okAdmins)
	hangAdmin(t, f)
	srv := direct(t, opts, f, budget)
	start := time.Now()
	r := do(t, http.MethodGet, srv.URL+"/", sign(adminEmail, wantAud))
	took := time.Since(start)
	if r.status != 503 || r.header.Get("Retry-After") != "60" {
		t.Fatalf("budget: %d %v", r.status, r.header)
	}
	if took < jwksDelay {
		t.Fatalf("JWKS did not run first: %v", took)
	}
	if took > budget-margin+3*margin/4 {
		t.Fatalf("admin fetch was not cut to the time left: %v", took)
	}
	if n := len(f.Requests()); n != 1 {
		t.Fatalf("admin fake saw %d requests", n)
	}
}

// blockedJWKS returns verifier options whose JWKS handler blocks until the test ends; entered is closed on the first hit.
func blockedJWKS(t *testing.T) (opts []platform.AccessOption, sign func(email, aud string) string, entered chan struct{}) {
	t.Helper()
	release := make(chan struct{})
	entered = make(chan struct{})
	var once, relOnce sync.Once
	opts, sign = jwksAndSigner(t, func(*http.Request) {
		once.Do(func() { close(entered) })
		<-release
	})
	t.Cleanup(func() { relOnce.Do(func() { close(release) }) })
	return opts, sign, entered
}

func TestBudgetExpiryDuringJWKSIs401(t *testing.T) {
	logs := captureLog(t)
	opts, sign, _ := blockedJWKS(t)
	f := newAdminFake(t, okAdmins)
	const budget = time.Second
	srv := direct(t, opts, f, budget)
	tok := sign(adminEmail, wantAud)
	start := time.Now()
	r := do(t, http.MethodGet, srv.URL+"/", tok)
	if r.status != 401 || r.body != "Sign-in required" || time.Since(start) > budget+time.Second {
		t.Fatalf("budget expiry: %d %q after %v", r.status, r.body, time.Since(start))
	}
	if len(f.Requests()) != 0 {
		t.Fatal("admin group was read after the budget expired")
	}
	out := logs.String()
	if !strings.Contains(out, `reason="budget"`) || strings.Contains(out, tok) || strings.Contains(out, adminEmail) {
		t.Fatalf("log: %s", out)
	}
}

func TestClientDisconnectDuringJWKSLogsCanceled(t *testing.T) {
	logs := captureLog(t)
	opts, sign, entered := blockedJWKS(t)
	f := newAdminFake(t, okAdmins)
	srv := direct(t, opts, f, 0)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/", nil)
	req.Header.Set("Cf-Access-Jwt-Assertion", sign(adminEmail, wantAud))
	errc := make(chan error, 1)
	go func() {
		r, err := http.DefaultClient.Do(req)
		if err == nil {
			_ = r.Body.Close()
		}
		errc <- err
	}()
	select {
	case <-entered:
	case <-time.After(wait):
		t.Fatal("JWKS never requested")
	}
	cancel()
	<-errc
	deadline := time.Now().Add(wait)
	for !strings.Contains(logs.String(), `reason="canceled"`) {
		if time.Now().After(deadline) {
			t.Fatalf("no canceled reason in log: %s", logs.String())
		}
		time.Sleep(10 * time.Millisecond)
	}
	if strings.Contains(logs.String(), `reason="budget"`) {
		t.Fatal("a disconnect was logged as budget")
	}
}

func TestShutdownDuringAdminOutage(t *testing.T) {
	logs := captureLog(t)
	opts, sign := jwksAndSigner(t, nil)
	f := newAdminFake(t, okAdmins)
	hangAdmin(t, f)
	base, stop, done := start(t, deps{AccessOptions: opts, CFOptions: []cfgroup.Option{cfgroup.WithBaseURL(f.URL())}})
	res := make(chan resp, 1)
	reqErr := make(chan error, 1)
	go func() {
		r, err := doErr(http.MethodGet, base+"/", sign(adminEmail, wantAud))
		reqErr <- err
		res <- r
	}()
	deadline := time.Now().Add(wait)
	for len(f.Requests()) == 0 {
		if time.Now().After(deadline) {
			t.Fatal("admin fetch never started")
		}
		time.Sleep(5 * time.Millisecond)
	}
	began := time.Now()
	stop()
	if err := waitDone(t, done, "RunServe return"); err != nil {
		t.Fatalf("RunServe: %v", err)
	}
	if time.Since(began) > 4*time.Second {
		t.Fatalf("shutdown took %v", time.Since(began))
	}
	if err := <-reqErr; err != nil {
		t.Fatalf("waiting request: %v", err)
	}
	r := <-res
	if r.status != 503 || !strings.Contains(r.body, `role="alert"`) {
		t.Fatalf("waiting request: %d %s", r.status, r.body)
	}
	if !strings.Contains(logs.String(), `class="canceled"`) {
		t.Fatalf("log lacks class=canceled: %s", logs.String())
	}
}

func TestShutdownDuringSlowJWKS(t *testing.T) {
	opts, sign, entered := blockedJWKS(t)
	f := newAdminFake(t, okAdmins)
	res := make(chan resp, 1)
	reqErr := make(chan error, 1)
	var hookRuns atomic.Int32
	var hookAt atomic.Int64
	var pendingAtHook atomic.Bool
	hook := func() {
		hookRuns.Add(1)
		pendingAtHook.Store(len(res) == 0)
		hookAt.Store(time.Now().UnixNano())
	}
	base, stop, done := start(t, deps{AccessOptions: opts, CFOptions: []cfgroup.Option{cfgroup.WithBaseURL(f.URL())}, BeforeCancelSrv: hook})
	var respAt atomic.Int64
	go func() {
		r, err := doErr(http.MethodGet, base+"/", sign(adminEmail, wantAud))
		respAt.Store(time.Now().UnixNano())
		reqErr <- err
		res <- r
	}()
	select {
	case <-entered:
	case <-time.After(wait):
		t.Fatal("JWKS never requested")
	}
	stop()
	if err := waitDone(t, done, "RunServe return"); err != nil {
		t.Fatalf("RunServe: %v", err)
	}
	if hookRuns.Load() != 1 || !pendingAtHook.Load() {
		t.Fatalf("hook runs=%d pending=%v", hookRuns.Load(), pendingAtHook.Load())
	}
	if err := <-reqErr; err != nil {
		t.Fatalf("request after cancel: %v", err)
	}
	r := <-res
	if r.status != 401 || r.body != "Sign-in required" {
		t.Fatalf("request after cancel: %d %q", r.status, r.body)
	}
	if respAt.Load() < hookAt.Load() {
		t.Fatal("the request ended before the srv context was cancelled")
	}
	if len(f.Requests()) != 0 {
		t.Fatal("admin group read after a failed sign-in")
	}
}

// TestNoMutationCode: until Step 6, nothing under cmd/admin-portal or internal/adminset may write a group.
func TestNoMutationCode(t *testing.T) {
	needles := []string{"." + "Put(", "internal/" + "membership"}
	for _, dir := range []string{".", filepath.Join("..", "..", "internal", "adminset")} {
		err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() || !strings.HasSuffix(p, ".go") || strings.HasSuffix(p, "_test.go") {
				return err
			}
			b, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			for _, n := range needles {
				if strings.Contains(string(b), n) {
					t.Errorf("%s contains %q", p, n)
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
}
