package app

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// guarded wraps a test handler in stateChanging inside securityHeaders, as Handler() composes them, so the middleware
// is exercised with no production POST route. reached counts requests that got past the middleware.
type guarded struct {
	t       *testing.T
	h       http.Handler
	reached int
	read    int // bytes the handler read from the body
}

func newGuarded(t *testing.T) *guarded {
	t.Helper()
	g := &guarded{t: t}
	s := &Server{Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	g.h = s.securityHeaders(s.stateChanging(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		g.reached++
		body, tooLarge, _ := readBody(r)
		if tooLarge {
			writeError(w, http.StatusRequestEntityTooLarge, "too_large")
			return
		}
		g.read = len(body)
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})))
	return g
}

func (g *guarded) do(r req) *httptest.ResponseRecorder {
	g.t.Helper()
	hr := httptest.NewRequest("POST", "/guarded", strings.NewReader(r.body))
	hr.Host = testHost
	if r.chunk {
		hr.ContentLength = -1
	}
	if r.json {
		hr.Header.Set("Content-Type", "application/json")
	}
	for k, v := range r.header {
		hr.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	g.h.ServeHTTP(rec, hr)
	return rec
}

func TestCrossSiteStateChangesAreRefused(t *testing.T) {
	cases := map[string]map[string]string{
		"foreign origin":      {"Origin": "https://evil.example"},
		"null origin":         {"Origin": "null"},
		"origin other port":   {"Origin": "https://" + testHost + ":8443"},
		"fetch cross-site":    {"Sec-Fetch-Site": "cross-site"},
		"origin and fetch":    {"Origin": "https://" + testHost, "Sec-Fetch-Site": "cross-site"},
		"origin as subdomain": {"Origin": "https://x." + testHost},
	}
	for name, header := range cases {
		g := newGuarded(t)
		rec := g.do(req{json: true, body: `{"text":"x"}`, header: header})
		if rec.Code != 403 {
			t.Errorf("%s = %d, want 403", name, rec.Code)
			continue
		}
		wantError(t, rec.Code, rec.Body.String(), "cross_site", rec)
		if g.reached != 0 {
			t.Errorf("%s reached the handler", name)
		}
	}
}

func TestSameOriginStateChangesPass(t *testing.T) {
	for name, header := range map[string]map[string]string{
		"origin matches host": {"Origin": "https://" + testHost},
		"same-origin fetch":   {"Origin": "https://" + testHost, "Sec-Fetch-Site": "same-origin"},
		"no origin":           nil,
	} {
		g := newGuarded(t)
		if rec := g.do(req{json: true, body: `{"text":"x"}`, header: header}); rec.Code != 200 || g.reached != 1 {
			t.Errorf("%s = %d (reached %d), want 200 (1)", name, rec.Code, g.reached)
		}
	}
}

func TestStateChangesNeedJSONContentType(t *testing.T) {
	for _, ct := range []string{"", "text/plain", "application/x-www-form-urlencoded", "application/jsonx", "multipart/form-data; boundary=x"} {
		g := newGuarded(t)
		header := map[string]string{}
		if ct != "" {
			header["Content-Type"] = ct
		}
		rec := g.do(req{body: `{"text":"x"}`, header: header})
		if rec.Code != 415 {
			t.Errorf("content type %q = %d, want 415", ct, rec.Code)
			continue
		}
		wantError(t, rec.Code, rec.Body.String(), "unsupported_media_type", rec)
		if g.reached != 0 {
			t.Errorf("content type %q reached the handler", ct)
		}
	}
	g := newGuarded(t)
	if rec := g.do(req{body: `{"text":"x"}`, header: map[string]string{"Content-Type": "application/json; charset=utf-8"}}); rec.Code != 200 {
		t.Errorf("json with a charset = %d, want 200", rec.Code)
	}
}

func TestBodiesOver4KiBAre413(t *testing.T) {
	big := `{"text":"x","pad":"` + strings.Repeat("p", 4096) + `"}`

	// Known length: refused before the body is read.
	g := newGuarded(t)
	rec := g.do(req{json: true, body: big})
	if rec.Code != 413 {
		t.Fatalf("known length = %d, want 413", rec.Code)
	}
	wantError(t, rec.Code, rec.Body.String(), "too_large", rec)
	if g.reached != 0 {
		t.Fatal("an over-cap body reached the handler")
	}

	// Unknown length (chunked): refused by the capped reader.
	g = newGuarded(t)
	rec = g.do(req{json: true, body: big, chunk: true})
	if rec.Code != 413 {
		t.Fatalf("chunked = %d, want 413", rec.Code)
	}
	wantError(t, rec.Code, rec.Body.String(), "too_large", rec)

	// Exactly 4 KiB still passes.
	g = newGuarded(t)
	exact := `{"text":"x","pad":"` + strings.Repeat("p", 4096-len(`{"text":"x","pad":""}`)) + `"}`
	if len(exact) != 4096 {
		t.Fatalf("test body is %d bytes", len(exact))
	}
	if rec := g.do(req{json: true, body: exact}); rec.Code != 200 || g.read != 4096 {
		t.Fatalf("a 4096-byte body = %d (read %d), want 200 (4096)", rec.Code, g.read)
	}
}

func TestUnsupportedMediaTypeWinsOverTooLarge(t *testing.T) {
	g := newGuarded(t)
	rec := g.do(req{body: strings.Repeat("p", 5000)})
	if rec.Code != 415 {
		t.Fatalf("an oversized non-JSON body = %d, want 415 (the content-type gate runs first)", rec.Code)
	}
}

func TestStateChangingResponsesCarrySecurityHeaders(t *testing.T) {
	big := strings.Repeat("p", 5000)
	for name, r := range map[string]req{
		"200": {json: true, body: `{}`},
		"403": {json: true, body: `{}`, header: map[string]string{"Origin": "https://evil.example"}},
		"413": {json: true, body: big},
		"415": {body: `{}`},
	} {
		rec := newGuarded(t).do(r)
		for header, want := range map[string]string{
			"Content-Security-Policy": cspValue,
			"X-Content-Type-Options":  "nosniff",
			"Referrer-Policy":         "same-origin",
		} {
			if got := rec.Header().Get(header); got != want {
				t.Errorf("%s (%d): %s = %q, want %q", name, rec.Code, header, got, want)
			}
		}
	}
}
