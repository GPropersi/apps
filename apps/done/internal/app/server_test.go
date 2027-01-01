package app

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gpropersi/apps/apps/done/internal/platform"
)

func decode(t *testing.T, body string, into any) {
	t.Helper()
	if err := json.Unmarshal([]byte(body), into); err != nil {
		t.Fatalf("response is not the expected JSON: %q: %v", body, err)
	}
}

func wantError(t *testing.T, status int, body, code string, rec interface {
	Header() http.Header
}) {
	t.Helper()
	var got struct{ Error string }
	decode(t, body, &got)
	if got.Error != code {
		t.Fatalf("status %d error %q, want %q (body %q)", status, got.Error, code, body)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
		t.Fatalf("Content-Type %q, want application/json", ct)
	}
}

func TestHealthzNeedsNoAuthAndNoDatabase(t *testing.T) {
	hn := newHarness(t)
	hn.store.failRecordMember = errBoom
	hn.store.failSearchMembers = errBoom
	rec := hn.do(req{method: "GET", path: "/healthz", noAuth: true})
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != "ok" {
		t.Fatalf("healthz = %d %q", rec.Code, rec.Body.String())
	}
}

func TestEveryAPIRouteIs401WithoutIdentity(t *testing.T) {
	hn := newHarness(t)
	for _, c := range []struct{ method, path string }{
		{"GET", "/api/me"}, {"GET", "/api/members?q=ab"}, {"POST", "/api/members"}, {"DELETE", "/api/me"}, {"POST", "/api/items"},
		{"GET", "/api/items"}, {"GET", "/api/items/1"}, {"PUT", "/api/items/1"}, {"POST", "/api/tasks"}, {"GET", "/api/notify/ntfy"}, {"POST", "/api/notify/ntfy"},
		{"PUT", "/api/items/1/archive"}, {"PUT", "/api/items/1/position"}, {"GET", "/api/items/1/members"}, {"POST", "/api/items/1/members"},
		{"DELETE", "/api/items/1/members"},
		{"PUT", "/api/items/1/sharing"}, {"DELETE", "/api/items/1"}, {"POST", "/api/items/1/logs"},
		{"GET", "/api/unknown"}, {"GET", "/api"}, {"GET", "/api/settings"}, {"PATCH", "/api/settings"},
		{"GET", "/api/home"}, {"POST", "/api/home"}, {"GET", "/api/items/1/stats"}, {"POST", "/api/items/1/stats"},
		{"GET", "/api/items/1/month"}, {"POST", "/api/items/1/month"}, {"GET", "/api/calendar"}, {"POST", "/api/calendar"},
		{"GET", "/api/export.csv"}, {"POST", "/api/export.csv"},
	} {
		rec := hn.do(req{method: c.method, path: c.path, noAuth: true, json: true, body: `{"text":"x"}`})
		if rec.Code != 401 {
			t.Errorf("%s %s = %d, want 401", c.method, c.path, rec.Code)
		}
	}
	if hn.store.count() != 0 {
		t.Fatal("an unauthenticated request had an effect")
	}
}

func TestMe(t *testing.T) {
	hn := newHarness(t)
	for name, c := range map[string]struct {
		identity, want string
		status         int
	}{
		"plain":       {testEmail, `{"email":"user@example.test"}`, 200},
		"mixed case":  {"  User@Example.TEST ", `{"email":"user@example.test"}`, 200},
		"only spaces": {"   ", `{"error":"unauthenticated"}`, 401},
	} {
		rec := hn.do(req{method: "GET", path: "/api/me", header: map[string]string{"X-Test-Email": c.identity}})
		if rec.Code != c.status || strings.TrimSpace(rec.Body.String()) != c.want {
			t.Errorf("%s: me = %d %q, want %d %s", name, rec.Code, rec.Body.String(), c.status, c.want)
		}
	}
}

func TestEveryAPIResponseIsNoStore(t *testing.T) {
	hn := newHarness(t)
	for name, r := range map[string]req{
		"200":     {method: "GET", path: "/api/me"},
		"200 mem": {method: "GET", path: "/api/members?q=ab"},
		"401":     {method: "GET", path: "/api/me", noAuth: true},
		"401 bad": {method: "GET", path: "/api/nope", noAuth: true},
		"404":     {method: "GET", path: "/api/nope"},
		"405":     {method: "DELETE", path: "/api/me"},
	} {
		rec := hn.do(r)
		if got := rec.Header().Get("Cache-Control"); got != "no-store" {
			t.Errorf("%s (%d): Cache-Control %q, want no-store", name, rec.Code, got)
		}
	}
	// The SPA keeps its own caching.
	if got := hn.do(req{method: "GET", path: "/", noAuth: true}).Header().Get("Cache-Control"); got != "no-cache" {
		t.Errorf("SPA Cache-Control %q, want no-cache", got)
	}
}

func TestServerClockDefaultsToTimeNow(t *testing.T) {
	s := &Server{}
	if d := time.Since(s.now()); d < 0 || d > time.Minute {
		t.Fatalf("a nil Now must read time.Now, got offset %v", d)
	}
	fixed := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	s.Now = func() time.Time { return fixed }
	if got := s.now(); !got.Equal(fixed) {
		t.Fatalf("now() = %v, want the injected clock %v", got, fixed)
	}
}

func TestAPIUnknownAndWrongMethod(t *testing.T) {
	hn := newHarness(t)
	for _, c := range []struct{ method, path string }{
		{"GET", "/api/nope"}, {"GET", "/api/nope/1"}, {"GET", "/api/"}, {"GET", "/api"}, {"GET", "/api/notify/ntfy"},
		{"GET", "/api/notify/destinations"}, {"POST", "/api/tasks"}, {"GET", "/api/tasks"},
	} {
		rec := hn.do(req{method: c.method, path: c.path, json: true, body: `{}`})
		if rec.Code != 404 {
			t.Errorf("%s %s = %d, want 404", c.method, c.path, rec.Code)
			continue
		}
		wantError(t, rec.Code, rec.Body.String(), "not_found", rec)
	}
	for _, c := range []struct{ method, path string }{
		{"DELETE", "/api/me"}, {"PUT", "/api/me"}, {"POST", "/api/me"}, {"POST", "/api/members"},
		{"POST", "/api/home"}, {"PUT", "/api/home"}, {"DELETE", "/api/home"},
		{"POST", "/api/items/1/stats"}, {"PUT", "/api/items/1/stats"}, {"DELETE", "/api/items/1/stats"}, {"PATCH", "/api/items/1/stats"},
		{"POST", "/api/items/1/month"}, {"PUT", "/api/items/1/month"}, {"DELETE", "/api/items/1/month"}, {"PATCH", "/api/items/1/month"},
		{"POST", "/api/calendar"}, {"PUT", "/api/calendar"}, {"DELETE", "/api/calendar"}, {"PATCH", "/api/calendar"},
		{"POST", "/api/export.csv"}, {"PUT", "/api/export.csv"}, {"DELETE", "/api/export.csv"}, {"PATCH", "/api/export.csv"},
		{"DELETE", "/api/settings"}, {"DELETE", "/api/items"}, {"PATCH", "/api/items/1"},
		{"PATCH", "/api/items/1/members"}, {"GET", "/api/items/1/sharing"}, {"GET", "/api/items/1/logs"}, {"PUT", "/api/items/1/logs"}, {"DELETE", "/api/items/1/logs"}, {"PATCH", "/api/items/1/logs"}, {"POST", "/api/items/1/sharing"}, {"GET", "/api/items/1/archive"}, {"POST", "/api/items/1/archive"}, {"GET", "/api/items/1/position"}, {"POST", "/api/items/1/position"},
	} {
		rec := hn.do(req{method: c.method, path: c.path, json: true, body: `{}`})
		if rec.Code != 405 {
			t.Errorf("%s %s = %d, want 405", c.method, c.path, rec.Code)
			continue
		}
		wantError(t, rec.Code, rec.Body.String(), "method_not_allowed", rec)
	}
}

func TestAPanicAnswers500WithSecurityHeaders(t *testing.T) {
	srv := &Server{
		Store: newFakeStore(), Queue: &fakeQueue{}, Static: testStatic, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		Jobs: http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("boom") }),
		Auth: fakeAuth.Middleware, EmailOf: fakeAuth.EmailOf,
	}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest("POST", "/_jobs/anything", nil))
	if rec.Code != 500 || rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("panic = %d, headers %v", rec.Code, rec.Header())
	}
}

func TestNeverAnswers502503504(t *testing.T) {
	hn := newHarness(t)
	hn.store.failRecordMember = errBoom
	hn.store.failSearchMembers = errBoom
	for _, r := range []req{
		{method: "GET", path: "/api/me"}, {method: "GET", path: "/api/members?q=ab"},
		{method: "GET", path: "/api/items"}, {method: "POST", path: "/api/tasks", json: true, body: `{}`},
		{method: "POST", path: "/api/items", json: true, body: `{"text":"x"}`}, {method: "GET", path: "/nope"},
	} {
		if rec := hn.do(r); rec.Code >= 502 && rec.Code <= 504 {
			t.Errorf("%s %s = %d", r.method, r.path, rec.Code)
		}
	}
}

func TestSecurityHeadersOnEveryResponse(t *testing.T) {
	// The middleware's 403, 413 and 415 carry the headers too: see TestStateChangingResponsesCarrySecurityHeaders.
	for name, r := range map[string]req{
		"200 healthz":   {method: "GET", path: "/healthz", noAuth: true},
		"200 spa":       {method: "GET", path: "/", noAuth: true},
		"200 api":       {method: "GET", path: "/api/me"},
		"401":           {method: "GET", path: "/api/me", noAuth: true},
		"404 api":       {method: "GET", path: "/api/nope"},
		"404 spa":       {method: "GET", path: "/favicon.ico", noAuth: true},
		"405 api":       {method: "DELETE", path: "/api/me"},
		"405 spa":       {method: "POST", path: "/", noAuth: true},
		"jobs route":    {method: "POST", path: "/_jobs/anything", noAuth: true},
		"cdn-cgi route": {method: "GET", path: "/cdn-cgi/access/logout", noAuth: true},
	} {
		rec := newHarness(t).do(r)
		for header, want := range map[string]string{
			"Content-Security-Policy": "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'",
			"X-Content-Type-Options":  "nosniff",
			"Referrer-Policy":         "same-origin",
		} {
			if got := rec.Header().Get(header); got != want {
				t.Errorf("%s (%d): %s = %q, want %q", name, rec.Code, header, got, want)
			}
		}
	}
}

func TestJobsRouteReachesTheJobsHandler(t *testing.T) {
	rec := newHarness(t).do(req{method: "POST", path: "/_jobs/anything", noAuth: true})
	if rec.Code != http.StatusTeapot {
		t.Fatalf("/_jobs/anything = %d, want the jobs handler", rec.Code)
	}
}

func TestSPAServing(t *testing.T) {
	hn := newHarness(t)
	index := string(testStatic["index.html"].Data)
	for name, c := range map[string]struct {
		method, path string
		status       int
		body         string
		cache        string
	}{
		"root":                 {"GET", "/", 200, index, "no-cache"},
		"index.html":           {"GET", "/index.html", 200, index, "no-cache"},
		"client route":         {"GET", "/some/route", 200, index, "no-cache"},
		"trailing slash":       {"GET", "/some/route/", 200, index, "no-cache"},
		"cdn-cgi falls to spa": {"GET", "/cdn-cgi/access/logout", 200, index, "no-cache"},
		"hashed asset":         {"GET", "/assets/app-abc123.js", 200, "console.log(1)", "public, max-age=31536000, immutable"},
		"root file":            {"GET", "/robots.txt", 200, "User-agent: *\n", "no-cache"},
		"missing asset":        {"GET", "/assets/x.js", 404, "not found\n", ""},
		"missing asset noext":  {"GET", "/assets/x", 404, "not found\n", ""},
		"assets dir":           {"GET", "/assets/", 404, "not found\n", ""},
		"favicon":              {"GET", "/favicon.ico", 404, "not found\n", ""},
		"missing with ext":     {"GET", "/docs/guide.html", 404, "not found\n", ""},
		"dot dot":              {"GET", "/../../etc/passwd", 200, index, "no-cache"},
		"head route":           {"HEAD", "/some/route", 200, "", "no-cache"},
		"head missing":         {"HEAD", "/favicon.ico", 404, "", ""},
		"post":                 {"POST", "/", 405, "method not allowed\n", ""},
		"put route":            {"PUT", "/some/route", 405, "method not allowed\n", ""},
		"post healthz":         {"POST", "/healthz", 405, "method not allowed\n", ""},
	} {
		rec := hn.do(req{method: c.method, path: c.path, noAuth: true})
		if rec.Code != c.status {
			t.Errorf("%s: %s %s = %d, want %d", name, c.method, c.path, rec.Code, c.status)
			continue
		}
		// net/http drops a HEAD response body on the wire; the recorder does not, so only GET bodies are compared.
		if c.method != "HEAD" && rec.Body.String() != c.body {
			t.Errorf("%s: body %q, want %q", name, rec.Body.String(), c.body)
		}
		if got := rec.Header().Get("Cache-Control"); got != c.cache {
			t.Errorf("%s: Cache-Control %q, want %q", name, got, c.cache)
		}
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
	for _, c := range []struct{ method, path string }{{"GET", "/api/me"}, {"GET", "/api/members?q=ab"}, {"GET", "/api/items"}, {"POST", "/api/items"}, {"POST", "/api/tasks"}} {
		hr := httptest.NewRequest(c.method, c.path, strings.NewReader(`{"text":"x"}`))
		hr.Header.Set("Content-Type", "application/json")
		hr.Header.Set("Cf-Access-Jwt-Assertion", "not-a-jwt")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, hr)
		if rec.Code != 401 {
			t.Errorf("%s %s = %d, want 401", c.method, c.path, rec.Code)
		}
	}
	if hn.store.count() != 0 {
		t.Fatal("an unauthenticated request had an effect")
	}
}
