package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const (
	guardOrigin = "https://admin.example.test"
	formType    = "application/x-www-form-urlencoded"
)

// guardRun posts body through formGuard and reports the response and whether the handler ran.
type guardRun struct {
	rec     *httptest.ResponseRecorder
	called  bool
	postVal string
	query   string
}

func formHeaders(extra map[string]string) map[string]string {
	h := map[string]string{"Content-Type": formType, "Origin": guardOrigin, "Sec-Fetch-Site": "same-origin"}
	for k, v := range extra {
		if v == "" {
			delete(h, k)
		} else {
			h[k] = v
		}
	}
	return h
}

func bodyOf(n int) string { return "text=" + strings.Repeat("a", n-5) }

func guardPost(t *testing.T, target, body string, headers map[string]string, chunked bool) *guardRun {
	t.Helper()
	g := &guardRun{}
	h := formGuard(guardOrigin, nil, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		g.called = true
		g.postVal = r.PostForm.Get("text")
		g.query = r.URL.RawQuery
		w.WriteHeader(http.StatusNoContent)
	}))
	r := httptest.NewRequest(http.MethodPost, target, strings.NewReader(body))
	r.Host = "admin.example.test"
	if chunked {
		r.ContentLength = -1
	}
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	g.rec = httptest.NewRecorder()
	h.ServeHTTP(g.rec, r)
	return g
}

func assertRefused(t *testing.T, name string, g *guardRun, status int) {
	t.Helper()
	if g.rec.Code != status || g.called {
		t.Errorf("%s: status %d (want %d), handler called %v", name, g.rec.Code, status, g.called)
		return
	}
	if !strings.HasPrefix(g.rec.Header().Get("Content-Type"), "text/plain") || g.rec.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("%s: refusal headers %v", name, g.rec.Header())
	}
}

func TestFormGuardRefusals(t *testing.T) {
	cases := []struct {
		name    string
		body    string
		headers map[string]string
		chunked bool
		status  int
	}{
		{"foreign origin", "text=x", formHeaders(map[string]string{"Origin": "https://evil.example"}), false, 403},
		{"null origin", "text=x", formHeaders(map[string]string{"Origin": "null"}), false, 403},
		{"other port", "text=x", formHeaders(map[string]string{"Origin": guardOrigin + ":8443"}), false, 403},
		{"subdomain", "text=x", formHeaders(map[string]string{"Origin": "https://a.admin.example.test"}), false, 403},
		{"plain http", "text=x", formHeaders(map[string]string{"Origin": "http://admin.example.test"}), false, 403},
		{"other host", "text=x", formHeaders(map[string]string{"Origin": "https://other.example.test"}), false, 403},
		{"host case differs", "text=x", formHeaders(map[string]string{"Origin": "https://Admin.example.test"}), false, 403},
		{"cross-site fetch", "text=x", formHeaders(map[string]string{"Sec-Fetch-Site": "cross-site"}), false, 403},
		{"same-site fetch", "text=x", formHeaders(map[string]string{"Sec-Fetch-Site": "same-site"}), false, 403},
		{"foreign origin with same-origin fetch", "text=x", formHeaders(map[string]string{"Origin": "https://evil.example", "Sec-Fetch-Site": "same-origin"}), false, 403},
		{"both headers missing", "text=x", formHeaders(map[string]string{"Origin": "", "Sec-Fetch-Site": ""}), false, 403},
		{"json type", `{"a":1}`, formHeaders(map[string]string{"Content-Type": "application/json"}), false, 415},
		{"no content type", "text=x", formHeaders(map[string]string{"Content-Type": ""}), false, 415},
		{"oversized json is 415 not 413", bodyOf(maxFormBody + 1), formHeaders(map[string]string{"Content-Type": "application/json"}), false, 415},
		{"foreign origin with json body", `{"a":1}`, formHeaders(map[string]string{"Origin": "https://evil.example", "Content-Type": "application/json"}), false, 403},
		{"over the cap", bodyOf(maxFormBody + 1), formHeaders(nil), false, 413},
		{"over the cap chunked", bodyOf(maxFormBody + 1), formHeaders(nil), true, 413},
		{"malformed body", "text=%zz", formHeaders(nil), false, 400},
	}
	for _, c := range cases {
		assertRefused(t, c.name, guardPost(t, "/stub", c.body, c.headers, c.chunked), c.status)
	}
}

func TestFormGuardPassesSameOriginAndOriginOnly(t *testing.T) {
	for name, h := range map[string]map[string]string{
		"same-origin and origin": formHeaders(nil),
		"origin only":            formHeaders(map[string]string{"Sec-Fetch-Site": ""}),
		"fetch metadata only":    formHeaders(map[string]string{"Origin": ""}),
	} {
		g := guardPost(t, "/stub", "text=ok", h, false)
		if g.rec.Code != 204 || !g.called {
			t.Errorf("%s: %d called=%v", name, g.rec.Code, g.called)
		}
	}
}

func TestFormGuardHandlerSeesTheParsedForm(t *testing.T) {
	g := guardPost(t, "/stub", "text=hello+world", formHeaders(nil), false)
	if !g.called || g.postVal != "hello world" {
		t.Fatalf("called=%v value=%q", g.called, g.postVal)
	}
}

func TestFormGuardBodyCapBoundary(t *testing.T) {
	for _, chunked := range []bool{false, true} {
		if g := guardPost(t, "/stub", bodyOf(maxFormBody), formHeaders(nil), chunked); g.rec.Code != 204 || !g.called {
			t.Errorf("exactly the cap, chunked=%v: %d", chunked, g.rec.Code)
		}
		assertRefused(t, "one over", guardPost(t, "/stub", bodyOf(maxFormBody+1), formHeaders(nil), chunked), 413)
	}
}

func TestFormGuardDeclaredSmallButSentLarger(t *testing.T) {
	g := &guardRun{}
	h := formGuard(guardOrigin, nil, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { g.called = true }))
	r := httptest.NewRequest(http.MethodPost, "/stub", strings.NewReader(bodyOf(maxFormBody+100)))
	for k, v := range formHeaders(nil) {
		r.Header.Set(k, v)
	}
	r.ContentLength = 10
	g.rec = httptest.NewRecorder()
	h.ServeHTTP(g.rec, r)
	assertRefused(t, "lying content-length", g, 413)
}

func TestFormGuardReadsTheBodyNotTheQuery(t *testing.T) {
	g := guardPost(t, "/stub?text=query&bad=%zz", "text=body&text=second", formHeaders(nil), false)
	if g.rec.Code != 204 || g.postVal != "body" || g.query != "" {
		t.Fatalf("code=%d value=%q query=%q", g.rec.Code, g.postVal, g.query)
	}
}

func TestFormGuardOriginAndFetchSiteEdgeCases(t *testing.T) {
	run := func(origins []string, site string) *guardRun {
		g := &guardRun{}
		h := formGuard(guardOrigin, nil, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			g.called = true
			w.WriteHeader(http.StatusNoContent)
		}))
		r := httptest.NewRequest(http.MethodPost, "/stub", strings.NewReader("text=x"))
		r.Header.Set("Content-Type", formType)
		for _, o := range origins {
			r.Header.Add("Origin", o)
		}
		if site != "" {
			r.Header.Set("Sec-Fetch-Site", site)
		}
		g.rec = httptest.NewRecorder()
		h.ServeHTTP(g.rec, r)
		return g
	}
	assertRefused(t, "two origins one foreign", run([]string{guardOrigin, "https://evil.example"}, "same-origin"), 403)
	if g := run([]string{guardOrigin, guardOrigin}, "same-origin"); g.rec.Code != 204 {
		t.Errorf("two matching origins: %d", g.rec.Code)
	}
	for _, site := range []string{"Same-Origin", "SAME-ORIGIN", "same-origin "} {
		assertRefused(t, "fetch site "+site, run([]string{guardOrigin}, site), 403)
	}
}

// The origin is the configured one, not r.Host: a request whose Host differs but whose Origin matches passes.
func TestFormGuardComparesTheConfiguredOriginNotHost(t *testing.T) {
	g := &guardRun{}
	h := formGuard(guardOrigin, nil, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { g.called = true }))
	r := httptest.NewRequest(http.MethodPost, "/stub", strings.NewReader("text=x"))
	r.Host = "internal:8080"
	for k, v := range formHeaders(nil) {
		r.Header.Set(k, v)
	}
	h.ServeHTTP(httptest.NewRecorder(), r)
	if !g.called {
		t.Fatal("matching Origin with a different Host was refused")
	}
	r = httptest.NewRequest(http.MethodPost, "/stub", strings.NewReader("text=x"))
	r.Host = "admin.example.test"
	for k, v := range formHeaders(map[string]string{"Origin": "https://internal:8080"}) {
		r.Header.Set(k, v)
	}
	g.called = false
	h.ServeHTTP(httptest.NewRecorder(), r)
	if g.called {
		t.Fatal("Origin equal to the Host but not the configured origin was accepted")
	}
}

// TestFormGuardLogsRefusalReason: every refusal logs one line naming the failed check and the two headers that decided it,
// quoted so a hostile header value cannot add a log line; an accepted request logs nothing.
func TestFormGuardLogsRefusalReason(t *testing.T) {
	cases := []struct {
		name    string
		headers map[string]string
		want    []string
		body    string
		clen    int64
	}{
		{"foreign origin", formHeaders(map[string]string{"Origin": "https://evil.test"}),
			[]string{"status=403", "reason=cross-site", `origin=["https://evil.test"]`, `sec-fetch-site="same-origin"`, `want-origin="` + guardOrigin + `"`}, "", 0},
		{"both headers missing", formHeaders(map[string]string{"Origin": "", "Sec-Fetch-Site": ""}),
			[]string{"status=403", "reason=same-origin-unproven", "origin=[]", `sec-fetch-site=""`}, "", 0},
		{"same-site fetch", formHeaders(map[string]string{"Sec-Fetch-Site": "same-site"}),
			[]string{"status=403", "reason=same-origin-unproven", `sec-fetch-site="same-site"`}, "", 0},
		{"wrong content type", formHeaders(map[string]string{"Content-Type": "application/json"}),
			[]string{"status=415", "reason=content-type", `content-type="application/json"`}, "", 0},
		{"newline in origin stays on one line", formHeaders(map[string]string{"Origin": "https://evil.test\nforged: line"}),
			[]string{"reason=cross-site", `\nforged: line`}, "", 0},
		{"declared content length too large", formHeaders(nil),
			[]string{"status=413", "reason=content-length"}, "text=" + strings.Repeat("a", maxFormBody), 0},
		{"body larger than declared", formHeaders(nil),
			[]string{"status=413", "reason=body-too-large"}, "text=" + strings.Repeat("a", maxFormBody), 10},
		{"unparsable body", formHeaders(nil),
			[]string{"status=400", "reason=body-parse"}, "text=%zz", 0},
		{"huge origin is truncated", formHeaders(map[string]string{"Origin": "https://" + strings.Repeat("e", 5000)}),
			[]string{"reason=cross-site", `eeee..."`}, "", 0},
	}
	for _, c := range cases {
		var lines []string
		h := formGuard(guardOrigin, func(s string) { lines = append(lines, s) }, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
		body := c.body
		if body == "" {
			body = "text=a"
		}
		r := httptest.NewRequest(http.MethodPost, "/add", strings.NewReader(body))
		if c.clen != 0 {
			r.ContentLength = c.clen
		}
		for k, v := range c.headers {
			r.Header.Set(k, v)
		}
		h.ServeHTTP(httptest.NewRecorder(), r)
		if len(lines) != 1 || strings.Contains(lines[0], "\n") || len(lines[0]) > 1024 {
			t.Errorf("%s: want exactly one single-line log entry under 1 KiB, got %q", c.name, lines)
			continue
		}
		for _, w := range c.want {
			if !strings.Contains(lines[0], w) {
				t.Errorf("%s: log line %q lacks %q", c.name, lines[0], w)
			}
		}
	}

	var lines []string
	ok := formGuard(guardOrigin, func(s string) { lines = append(lines, s) }, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	r := httptest.NewRequest(http.MethodPost, "/add", strings.NewReader("text=a"))
	for k, v := range formHeaders(nil) {
		r.Header.Set(k, v)
	}
	ok.ServeHTTP(httptest.NewRecorder(), r)
	if len(lines) != 0 {
		t.Errorf("accepted request logged %q", lines)
	}
}
