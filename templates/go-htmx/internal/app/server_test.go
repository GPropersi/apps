package app

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/platform"
)

// routeTable is every non-health, non-jobs route plus the unknown-path and wrong-method cases. Each must answer 401
// without an identity. Later steps append their routes (method + path; notifs on for the /notify* rows).
var routeTable = []struct {
	method, path string
	notifs       bool
}{
	{method: "GET", path: "/"},
	{method: "GET", path: "/static/app.css"},
	{method: "GET", path: "/static/missing.js"},
	{method: "GET", path: "/static/"},
	{method: "GET", path: "/nope"},
	{method: "POST", path: "/"},
	{method: "DELETE", path: "/"},
	{method: "POST", path: "/static/app.css"},
	{method: "POST", path: "/healthz"},
	{method: "GET", path: "/notes"},
	{method: "POST", path: "/notes"},
	{method: "POST", path: "/tasks"},
	{method: "GET", path: "/members?q=us"},

	// Notifications off: the /notify* paths are unknown routes, still behind Auth.
	{method: "GET", path: "/notify"},
	{method: "POST", path: "/notify/ntfy"},
	// Notifications on: every route, wrong methods included, is behind Auth.
	{method: "GET", path: "/notify", notifs: true},
	{method: "POST", path: "/notify", notifs: true},
	{method: "DELETE", path: "/notify", notifs: true},
	{method: "GET", path: "/notify/ntfy", notifs: true},
	{method: "POST", path: "/notify/ntfy", notifs: true},
	{method: "GET", path: "/notify/ntfy/reset-confirm", notifs: true},
	{method: "POST", path: "/notify/ntfy/reset", notifs: true},
	{method: "POST", path: "/notify/ntfy/test", notifs: true},
	{method: "POST", path: "/notify/destinations", notifs: true},
	{method: "GET", path: "/notify/destinations", notifs: true},
	{method: "POST", path: "/notify/destinations/1/check", notifs: true},
	{method: "POST", path: "/notify/destinations/1/test", notifs: true},
	{method: "POST", path: "/notify/destinations/1/remove", notifs: true},
	{method: "GET", path: "/notify/destinations/1/remove-confirm", notifs: true},
	{method: "POST", path: "/notify/destinations/1/remove-confirm", notifs: true},
	{method: "POST", path: "/notify/destinations/abc/check", notifs: true},
}

// seedPhone makes the viewer already set up for phone.
func seedPhone(hn *harness) { hn.store.ntfyUsers[testEmail] = "u-9" }

// newTableHarness is the harness the shared tables use: the committed assets, notifications on when the row says so.
func newTableHarness(t *testing.T, notifs bool) *harness {
	t.Helper()
	static := realStatic(t)
	return newHarnessWith(t, func(s *Server) {
		static(s)
		if notifs {
			s.NotifsEnabled, s.NotifsName, s.NotifsAppID = true, "demo", "apps_demo"
			s.Notifs = newFakeNotifs()
		}
	})
}

// doKind runs a table row on hn, after its prep.
func (hn *harness) doKind(r req) *httptest.ResponseRecorder {
	hn.t.Helper()
	if r.prep != nil {
		r.prep(hn)
	}
	return hn.do(r)
}

// responseKinds is one request per kind of response the server writes; every one carries the security headers. Later
// steps append their response kinds (fragments, guard refusals, 303 redirects).
var responseKinds = map[string]req{
	"200 healthz":       {method: "GET", path: "/healthz", noAuth: true},
	"200 head healthz":  {method: "HEAD", path: "/healthz", noAuth: true},
	"200 page":          {method: "GET", path: "/"},
	"200 static":        {method: "GET", path: "/static/app.css"},
	"304 static":        {method: "GET", path: "/static/app.css", header: map[string]string{"If-None-Match": "*"}},
	"401":               {method: "GET", path: "/", noAuth: true},
	"404 route":         {method: "GET", path: "/nope"},
	"404 static":        {method: "GET", path: "/static/missing.js"},
	"405":               {method: "DELETE", path: "/"},
	"jobs route":        {method: "POST", path: "/_jobs/add-note", noAuth: true},
	"cdn-cgi route 401": {method: "GET", path: "/cdn-cgi/access/logout", noAuth: true},

	"200 notes fragment": {method: "GET", path: "/notes", header: map[string]string{"HX-Request": "true"}},
	"200 add fragment":   formPost("text=hi", formHeaders(map[string]string{"HX-Request": "true"})),
	"303 add":            formPost("text=hi", formHeaders(nil)),
	"422 add fragment":   formPost("text=", formHeaders(map[string]string{"HX-Request": "true"})),
	"422 add no-JS":      formPost("text=", formHeaders(nil)),
	"403 guard":          formPost("text=hi", formHeaders(map[string]string{"Origin": "https://evil.example"})),
	"413 guard":          formPost("text="+strings.Repeat("a", maxFormBody), formHeaders(nil)),
	"415 guard":          formPost("{}", formHeaders(map[string]string{"Content-Type": "application/json"})),
	"400 guard":          formPost("text=%zz", formHeaders(nil)),
	"401 add":            {method: "POST", path: "/notes", noAuth: true, header: formHeaders(nil)},
	"405 notes":          {method: "DELETE", path: "/notes"},

	"200 task fragment": taskPost(true),
	"303 task":          taskPost(false),
	"401 task":          {method: "POST", path: "/tasks", noAuth: true, header: formHeaders(nil)},
	"200 members":       {method: "GET", path: "/members?q=us"},

	// The phone section (notifications on): fragments, guard refusals, requireHX and the server-written errors.
	"404 notify (notifs off)": {method: "GET", path: "/notify"},
	"401 notify":              {method: "GET", path: "/notify", noAuth: true, notifs: true},
	"200 notify fragment":     {method: "GET", path: "/notify", notifs: true, header: map[string]string{"HX-Request": "true"}},
	"500 notify read failed":  {method: "GET", path: "/notify", notifs: true, header: map[string]string{"HX-Request": "true"}, prep: func(hn *harness) { hn.store.failPhone = errBoom }},
	"200 confirm fragment":    {method: "GET", path: "/notify/ntfy/reset-confirm", notifs: true, prep: seedPhone},
	"200 setup (secret)":      notifyPost("/notify/ntfy", nil),
	"200 setup read failed":   notifyPost("/notify/ntfy", func(hn *harness) { hn.store.failCounts = errBoom }),
	"200 test sent":           notifyPost("/notify/ntfy/test", seedPhone),
	"400 notify requireHX":    {method: "POST", path: "/notify/ntfy", notifs: true, header: formHeaders(nil)},
	"403 notify guard":        {method: "POST", path: "/notify/ntfy", notifs: true, header: formHeaders(map[string]string{"Origin": "https://evil.example"})},
	"413 notify guard":        {method: "POST", path: "/notify/ntfy", notifs: true, body: strings.Repeat("a", maxFormBody+1), header: formHeaders(nil)},
	"415 notify guard":        {method: "POST", path: "/notify/ntfy", notifs: true, body: "{}", header: formHeaders(map[string]string{"Content-Type": "application/json"})},
	"401 notify post":         {method: "POST", path: "/notify/ntfy", notifs: true, noAuth: true, header: formHeaders(nil)},
	"405 notify":              {method: "DELETE", path: "/notify", notifs: true},
	"405 notify/ntfy":         {method: "GET", path: "/notify/ntfy", notifs: true},
	"409 reset":               notifyPost("/notify/ntfy/reset", nil),
	"409 test":                notifyPost("/notify/ntfy/test", nil),
	"429 test": notifyPost("/notify/ntfy/test", func(hn *harness) {
		seedPhone(hn)
		hn.do(hx("/notify/ntfy/test"))
	}),
	"500 notify unavailable": notifyPost("/notify/ntfy", func(hn *harness) { hn.srv.Notifs = nil }),
	"500 notify internal":    notifyPost("/notify/ntfy/reset", func(hn *harness) { seedPhone(hn); hn.store.failPhone = errBoom }),

	// Destinations.
	"200 dest created":        notifyPostBody("/notify/destinations", discordForm, seedPhone),
	"200 dest created secret": notifyPostBody("/notify/destinations", "kind=webhook&label=Home&url=https%3A%2F%2Fexample.com%2Fhook", seedPhone),
	"200 dest read failed":    notifyPostBody("/notify/destinations", discordForm, func(hn *harness) { seedPhone(hn); hn.store.failCounts = errBoom }),
	"422 dest field errors":   notifyPostBody("/notify/destinations", "kind=webhook&label=&url=nope", seedPhone),
	"409 dest limit":          notifyPostBody("/notify/destinations", discordForm, func(hn *harness) { seedPhone(hn); seedDests(hn, maxDestinations, false) }),
	"200 dest check cleared": notifyPost("/notify/destinations/1/check", func(hn *harness) {
		seedPhone(hn)
		seedDests(hn, 1, true)
		hn.srv.Notifs.(*fakeNotifs).lookups = map[int64]bool{900: true}
	}),
	"200 dest check stale":     notifyPost("/notify/destinations/1/check", func(hn *harness) { seedPhone(hn); seedDests(hn, 1, true) }),
	"200 dest removed":         notifyPost("/notify/destinations/1/remove", func(hn *harness) { seedPhone(hn); seedDests(hn, 1, false) }),
	"200 dest test sent":       notifyPost("/notify/destinations/1/test", func(hn *harness) { seedPhone(hn); seedDests(hn, 1, false) }),
	"409 dest test stale":      notifyPost("/notify/destinations/1/test", func(hn *harness) { seedPhone(hn); seedDests(hn, 1, true) }),
	"404 dest":                 notifyPost("/notify/destinations/99/check", seedPhone),
	"200 dest remove confirm":  {method: "GET", path: "/notify/destinations/1/remove-confirm", notifs: true, prep: func(hn *harness) { seedPhone(hn); seedDests(hn, 1, false) }},
	"404 dest remove confirm":  {method: "GET", path: "/notify/destinations/99/remove-confirm", notifs: true, header: map[string]string{"HX-Request": "true"}, prep: seedPhone},
	"400 dest requireHX":       {method: "POST", path: "/notify/destinations", notifs: true, header: formHeaders(nil)},
	"403 dest guard":           {method: "POST", path: "/notify/destinations/1/remove", notifs: true, header: formHeaders(map[string]string{"Origin": "https://evil.example"})},
	"401 dest post":            {method: "POST", path: "/notify/destinations", notifs: true, noAuth: true, header: formHeaders(nil)},
	"405 notify/destinations":  {method: "GET", path: "/notify/destinations", notifs: true},
	"500 dest unavailable":     notifyPostBody("/notify/destinations", discordForm, func(hn *harness) { seedPhone(hn); hn.srv.Notifs = nil }),
	"500 dest create internal": notifyPostBody("/notify/destinations", discordForm, func(hn *harness) { seedPhone(hn); hn.store.failInsert = errBoom }),
	"404 dest test":            notifyPost("/notify/destinations/99/test", seedPhone),
	"404 dest remove":          notifyPost("/notify/destinations/99/remove", seedPhone),
	"429 dest test": notifyPost("/notify/destinations/1/test", func(hn *harness) {
		seedPhone(hn)
		seedDests(hn, 1, false)
		hn.do(hx("/notify/destinations/1/test"))
	}),
	"500 dest test internal":    notifyPost("/notify/destinations/1/test", seedBrokenLookup),
	"500 dest check internal":   notifyPost("/notify/destinations/1/check", seedBrokenLookup),
	"500 dest confirm internal": {method: "GET", path: "/notify/destinations/1/remove-confirm", notifs: true, header: map[string]string{"HX-Request": "true"}, prep: seedBrokenLookup},
}

// notifyPost is a same-origin htmx POST to a /notify* route on a notifications-on harness.
func notifyPost(path string, prep func(*harness)) req {
	r := hx(path)
	r.notifs, r.prep = true, prep
	return r
}

const discordForm = "kind=discord&label=Home&url=https%3A%2F%2Fdiscord.com%2Fapi%2Fwebhooks%2F1%2Fx"

// notifyPostBody is notifyPost with a urlencoded body.
func notifyPostBody(path, body string, prep func(*harness)) req {
	r := notifyPost(path, prep)
	r.body = body
	return r
}

// seedDests stores n destinations for the viewer (stale as asked); the first has id 1 and notifs id 900.
func seedDests(hn *harness, n int, stale bool) {
	for i := 0; i < n; i++ {
		hn.store.nextDestID++
		hn.store.dests = append(hn.store.dests, destRow{id: hn.store.nextDestID, notifsID: int64(900 + i), email: testEmail, kind: "discord", label: "d", hint: "abc", stale: stale})
	}
}

// realStatic makes the harness serve the committed assets instead of the fake file system.
func realStatic(t *testing.T) func(*Server) {
	t.Helper()
	files, err := Static()
	if err != nil {
		t.Fatal(err)
	}
	return func(s *Server) { s.Static = files }
}

func TestHealthzNeedsNoAuthAndNoDatabase(t *testing.T) {
	hn := newHarness(t)
	hn.store.failList = errBoom
	for _, method := range []string{"GET", "HEAD"} {
		rec := hn.do(req{method: method, path: "/healthz", noAuth: true})
		if rec.Code != 200 {
			t.Fatalf("%s healthz = %d", method, rec.Code)
		}
		if method == "GET" && strings.TrimSpace(rec.Body.String()) != "ok" {
			t.Fatalf("healthz body = %q", rec.Body.String())
		}
	}
	if hn.store.recordMemberCalls != 0 {
		t.Fatal("healthz touched the database")
	}
}

func TestEveryRouteIs401WithoutIdentity(t *testing.T) {
	off, on := newTableHarness(t, false), newTableHarness(t, true)
	for _, c := range routeTable {
		hn := off
		if c.notifs {
			hn = on
		}
		rec := hn.do(req{method: c.method, path: c.path, noAuth: true, body: "x=1"})
		if rec.Code != 401 {
			t.Errorf("%s %s (notifs %v) = %d, want 401", c.method, c.path, c.notifs, rec.Code)
		}
	}
	for _, hn := range []*harness{off, on} {
		if hn.store.recordMemberCalls != 0 || len(hn.queue.calls) != 0 {
			t.Fatal("an unauthenticated request had an effect")
		}
	}
	if n := on.srv.Notifs.(*fakeNotifs); n.provisionCount() != 0 || n.resetCalls != 0 || n.sendCount() != 0 {
		t.Fatal("an unauthenticated request reached the notifier")
	}
}

func TestJobsRouteIsNotBehindAccessAndNeedsTheBearer(t *testing.T) {
	jobs, err := platform.JobsHandler([]byte("s3cret"), (&Jobs{}).Funcs())
	if err != nil {
		t.Fatal(err)
	}
	hn := newHarnessWith(t, func(s *Server) { s.Jobs = jobs })
	rec := hn.do(req{method: "POST", path: "/_jobs/add-note", noAuth: true})
	if rec.Code != 401 {
		t.Fatalf("/_jobs/add-note without the bearer = %d, want 401", rec.Code)
	}
}

func TestJobsRouteReachesTheJobsHandler(t *testing.T) {
	rec := newHarness(t).do(req{method: "POST", path: "/_jobs/add-note", noAuth: true})
	if rec.Code != http.StatusTeapot {
		t.Fatalf("/_jobs/add-note = %d, want the jobs handler", rec.Code)
	}
}

func TestRecordMemberRunsOnPagesNotOnStatic(t *testing.T) {
	hn := newHarnessWith(t, realStatic(t))
	if rec := hn.do(req{method: "GET", path: "/static/app.css"}); rec.Code != 200 {
		t.Fatalf("static = %d", rec.Code)
	}
	if hn.store.recordMemberCalls != 0 {
		t.Fatalf("recordMember ran on a static request (%d calls)", hn.store.recordMemberCalls)
	}
	if rec := hn.do(req{method: "GET", path: "/"}); rec.Code != 200 {
		t.Fatalf("page = %d", rec.Code)
	}
	if hn.store.recordMemberCalls != 1 || !hn.store.members[testEmail] {
		t.Fatalf("recordMember calls = %d, members = %v, want one call for the viewer", hn.store.recordMemberCalls, hn.store.members)
	}
}

func TestSecurityHeadersOnEveryResponse(t *testing.T) {
	const csp = "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'"
	for name, r := range responseKinds {
		rec := newTableHarness(t, r.notifs).doKind(r)
		for header, want := range map[string]string{
			"Content-Security-Policy": csp,
			"X-Content-Type-Options":  "nosniff",
			"Referrer-Policy":         "same-origin",
		} {
			if got := rec.Header().Get(header); got != want {
				t.Errorf("%s (%d): %s = %q, want %q", name, rec.Code, header, got, want)
			}
		}
	}
}

func TestPlaceholderPageIsNoStore(t *testing.T) {
	rec := newHarness(t).do(req{method: "GET", path: "/"})
	if got := rec.Header().Get("Cache-Control"); rec.Code != 200 || got != "no-store" {
		t.Fatalf("GET / = %d, Cache-Control %q, want 200 no-store", rec.Code, got)
	}
}

func TestUnknownPathAndWrongMethod(t *testing.T) {
	hn := newHarnessWith(t, realStatic(t))
	rec := hn.do(req{method: "GET", path: "/nope"})
	if rec.Code != 404 || rec.Body.String() != "not found\n" || !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/plain") {
		t.Fatalf("unknown path = %d %q %q", rec.Code, rec.Header().Get("Content-Type"), rec.Body.String())
	}
	rec = hn.do(req{method: "GET", path: "/../../etc/passwd"})
	if rec.Code != 404 {
		t.Fatalf("path traversal = %d, want 404", rec.Code)
	}
	for _, c := range []struct{ method, path, allow string }{
		{"POST", "/", "GET"},
		{"DELETE", "/static/app.css", "GET"},
	} {
		rec = hn.do(req{method: c.method, path: c.path})
		if rec.Code != 405 || !strings.Contains(rec.Header().Get("Allow"), c.allow) {
			t.Errorf("%s %s = %d, Allow %q, want 405 with %q", c.method, c.path, rec.Code, rec.Header().Get("Allow"), c.allow)
		}
		if rec.Header().Get("X-App-Fragment") != "" {
			t.Errorf("%s %s carries X-App-Fragment", c.method, c.path)
		}
	}
}

func TestNeverAnswers502503504(t *testing.T) {
	for name, r := range responseKinds {
		hn := newTableHarness(t, r.notifs)
		hn.store.failList = errBoom
		hn.store.failRecordMember = errBoom
		hn.queue.err = errBoom
		if rec := hn.doKind(r); rec.Code >= 502 && rec.Code <= 504 {
			t.Errorf("%s = %d", name, rec.Code)
		}
	}
}

func TestAPanicAnswers500WithSecurityHeaders(t *testing.T) {
	srv := &Server{
		Store: newFakeStore(), Queue: &fakeQueue{}, Static: testStatic, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		Jobs: http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("boom") }),
		Auth: fakeAuth.Middleware, EmailOf: fakeAuth.EmailOf,
	}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest("POST", "/_jobs/add-note", nil))
	if rec.Code != 500 || rec.Header().Get("X-Content-Type-Options") != "nosniff" || rec.Header().Get("X-App-Fragment") != "" {
		t.Fatalf("panic = %d, headers %v", rec.Code, rec.Header())
	}
}

func TestRealAccessGateFailsClosedWithoutAVerifier(t *testing.T) {
	// The real middleware with no verifier must 401, never pass (even if a dev shell exports ACCESS_DEV_EMAIL).
	t.Setenv("ACCESS_DEV_EMAIL", "")
	hn := newHarness(t)
	srv := &Server{
		Store: hn.store, Queue: hn.queue, Jobs: http.NotFoundHandler(), Static: testStatic,
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		Auth:   platform.RequireAccess(nil),
		EmailOf: func(r *http.Request) (string, bool) {
			id, ok := platform.IdentityFrom(r.Context())
			return id.Email, ok
		},
	}
	h := srv.Handler()
	for _, c := range routeTable {
		hr := httptest.NewRequest(c.method, c.path, strings.NewReader("x=1"))
		hr.Header.Set("Cf-Access-Jwt-Assertion", "not-a-jwt")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, hr)
		if rec.Code != 401 {
			t.Errorf("%s %s = %d, want 401", c.method, c.path, rec.Code)
		}
	}
	if hn.store.recordMemberCalls != 0 || len(hn.queue.calls) != 0 {
		t.Fatal("an unauthenticated request had an effect")
	}
}
