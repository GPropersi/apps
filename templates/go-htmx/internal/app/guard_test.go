package app

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
)

const formType = "application/x-www-form-urlencoded"

// formHeaders is a same-origin htmx-style form post's headers, with extra overriding.
func formHeaders(extra map[string]string) map[string]string {
	h := map[string]string{"Content-Type": formType, "Origin": "https://" + testHost, "Sec-Fetch-Site": "same-origin"}
	for k, v := range extra {
		h[k] = v
	}
	return h
}

// formPost is a same-origin form POST to /notes; the header map is used as given (no defaults), so a test can omit a
// header.
func formPost(body string, headers map[string]string) req {
	return req{method: "POST", path: "/notes", body: body, header: headers}
}

func assertRefused(t *testing.T, name string, hn *harness, rec *httptest.ResponseRecorder, want int) {
	t.Helper()
	if rec.Code != want {
		t.Errorf("%s = %d, want %d", name, rec.Code, want)
	}
	if rec.Header().Get("X-App-Fragment") != "" {
		t.Errorf("%s carries X-App-Fragment", name)
	}
	if !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/plain") {
		t.Errorf("%s Content-Type = %q, want text/plain", name, rec.Header().Get("Content-Type"))
	}
	if hn.store.count() != 0 || hn.store.recordMemberCalls != 0 {
		t.Errorf("%s touched the database", name)
	}
}

func TestFormGuardRefusals(t *testing.T) {
	big := bodyOf(maxFormBody + 1) // exactly one byte over the cap (the boundary itself: TestFormGuardBodyCapBoundary)
	cases := []struct {
		name    string
		r       req
		want    int
		chunked bool
	}{
		{"foreign origin", formPost("text=hi", formHeaders(map[string]string{"Origin": "https://evil.example"})), 403, false},
		{"null origin", formPost("text=hi", formHeaders(map[string]string{"Origin": "null"})), 403, false},
		{"other port", formPost("text=hi", formHeaders(map[string]string{"Origin": "https://" + testHost + ":8443"})), 403, false},
		{"subdomain", formPost("text=hi", formHeaders(map[string]string{"Origin": "https://evil." + testHost})), 403, false},
		{"cross-site fetch", formPost("text=hi", formHeaders(map[string]string{"Sec-Fetch-Site": "cross-site"})), 403, false},
		{"same-site fetch", formPost("text=hi", formHeaders(map[string]string{"Sec-Fetch-Site": "same-site"})), 403, false},
		{"foreign origin with same-origin fetch", formPost("text=hi", formHeaders(map[string]string{"Origin": "https://evil.example", "Sec-Fetch-Site": "same-origin"})), 403, false},
		{"both headers missing", formPost("text=hi", map[string]string{"Content-Type": formType}), 403, false},
		{"json content type", formPost(`{"text":"hi"}`, formHeaders(map[string]string{"Content-Type": "application/json"})), 415, false},
		{"no content type", formPost("text=hi", formHeaders(map[string]string{"Content-Type": ""})), 415, false},
		{"oversized json is 415 not 413", formPost(big, formHeaders(map[string]string{"Content-Type": "application/json"})), 415, false},
		{"foreign origin with json body", formPost(`{"text":"hi"}`, formHeaders(map[string]string{"Origin": "https://evil.example", "Content-Type": "application/json"})), 403, false},
		{"over the cap", formPost(big, formHeaders(nil)), 413, false},
		{"over the cap, chunked", func() req { r := formPost(big, formHeaders(nil)); r.chunk = true; return r }(), 413, true},
		{"malformed body", formPost("text=%zz", formHeaders(nil)), 400, false},
	}
	for _, c := range cases {
		hn := newHarness(t)
		rec := hn.do(c.r)
		assertRefused(t, c.name, hn, rec, c.want)
	}
}

func TestFormGuardPassesSameOriginAndMatchingOriginWithoutFetchMetadata(t *testing.T) {
	for name, h := range map[string]map[string]string{
		"same-origin":                formHeaders(nil),
		"origin only, no fetch site": formHeaders(map[string]string{"Sec-Fetch-Site": ""}),
	} {
		hn := newHarness(t)
		if name == "origin only, no fetch site" {
			delete(h, "Sec-Fetch-Site")
		}
		rec := hn.do(formPost("text=hi", h))
		if rec.Code != http.StatusSeeOther || hn.store.count() != 1 {
			t.Errorf("%s = %d with %d notes, want 303 and one note", name, rec.Code, hn.store.count())
		}
	}
}

// stubRouter serves one POST route behind formGuard (and requireHX when hx is set), counting handler calls.
func stubRouter(s *Server, hx bool, got *[]string) http.Handler {
	r := chi.NewRouter()
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		*got = append(*got, r.PostForm.Get("text"))
		w.WriteHeader(http.StatusNoContent)
	})
	if hx {
		r.With(s.formGuard, requireHX).Post("/stub", h)
	} else {
		r.With(s.formGuard).Post("/stub", h)
	}
	return r
}

func stubPost(h http.Handler, body string, headers map[string]string, chunked bool) *httptest.ResponseRecorder {
	hr := httptest.NewRequest("POST", "/stub", strings.NewReader(body))
	hr.Host = testHost
	if chunked {
		hr.ContentLength = -1
	}
	for k, v := range headers {
		hr.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, hr)
	return rec
}

func TestFormGuardHandlerSeesTheParsedForm(t *testing.T) {
	var got []string
	rec := stubPost(stubRouter(&Server{}, false, &got), "text=hello+world", formHeaders(nil), false)
	if rec.Code != 204 || len(got) != 1 || got[0] != "hello world" {
		t.Fatalf("stub = %d, handler saw %q", rec.Code, got)
	}
}

func TestFormGuardChunkedOverCapWritesNothing(t *testing.T) {
	var got []string
	rec := stubPost(stubRouter(&Server{}, false, &got), "text="+strings.Repeat("a", maxFormBody), formHeaders(nil), true)
	if rec.Code != 413 || len(got) != 0 || rec.Header().Get("X-App-Fragment") != "" {
		t.Fatalf("chunked over-cap = %d, handler calls %d", rec.Code, len(got))
	}
}

func TestRequireHXOnAStubRoute(t *testing.T) {
	var got []string
	h := stubRouter(&Server{}, true, &got)

	rec := stubPost(h, "text=hi", formHeaders(nil), false)
	if rec.Code != 400 || strings.TrimSpace(rec.Body.String()) != "JavaScript required" || rec.Header().Get("X-App-Fragment") != "" || len(got) != 0 {
		t.Fatalf("no HX-Request = %d %q, handler calls %d", rec.Code, rec.Body.String(), len(got))
	}
	rec = stubPost(h, "text=hi", formHeaders(map[string]string{"HX-Request": "true"}), false)
	if rec.Code != 204 || len(got) != 1 {
		t.Fatalf("with HX-Request = %d, handler calls %d", rec.Code, len(got))
	}
	got = nil
	// The guard wins over requireHX: a refusal is never a 400.
	if rec = stubPost(h, "text=hi", formHeaders(map[string]string{"Origin": "https://evil.example"}), false); rec.Code != 403 {
		t.Errorf("cross-site without HX-Request = %d, want 403", rec.Code)
	}
	if rec = stubPost(h, "{}", formHeaders(map[string]string{"Content-Type": "application/json"}), false); rec.Code != 415 {
		t.Errorf("JSON without HX-Request = %d, want 415", rec.Code)
	}
	if rec = stubPost(h, "text="+strings.Repeat("a", maxFormBody), formHeaders(nil), false); rec.Code != 413 {
		t.Errorf("oversized without HX-Request = %d, want 413", rec.Code)
	}
	if len(got) != 0 {
		t.Error("a refused request reached the handler")
	}
}

// bodyOf is a form body of exactly n bytes.
func bodyOf(n int) string { return "text=" + strings.Repeat("a", n-len("text=")) }

func TestFormGuardBodyCapBoundary(t *testing.T) {
	for _, chunked := range []bool{false, true} {
		var got []string
		h := stubRouter(&Server{}, false, &got)
		if rec := stubPost(h, bodyOf(maxFormBody), formHeaders(nil), chunked); rec.Code != 204 || len(got) != 1 {
			t.Errorf("exactly %d bytes (chunked %v) = %d, want 204", maxFormBody, chunked, rec.Code)
		}
		got = nil
		if rec := stubPost(h, bodyOf(maxFormBody+1), formHeaders(nil), chunked); rec.Code != 413 || len(got) != 0 {
			t.Errorf("%d bytes (chunked %v) = %d, want 413", maxFormBody+1, chunked, rec.Code)
		}
	}
}

func TestFormGuardDeclaredSmallButSentLarger(t *testing.T) {
	var got []string
	hr := httptest.NewRequest("POST", "/stub", strings.NewReader(bodyOf(maxFormBody+10)))
	hr.Host = testHost
	hr.ContentLength = 10 // the declared length lies; the capped reader still refuses
	for k, v := range formHeaders(nil) {
		hr.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	stubRouter(&Server{}, false, &got).ServeHTTP(rec, hr)
	if rec.Code != 413 || len(got) != 0 {
		t.Fatalf("lying Content-Length = %d, handler calls %d, want 413 and none", rec.Code, len(got))
	}
}

func TestFormGuardReadsTheBodyNotTheQuery(t *testing.T) {
	var got []string
	h := stubRouter(&Server{}, false, &got)
	for name, c := range map[string]struct{ path, body, want string }{
		"query text ignored":        {"/stub?text=query", "text=body", "body"},
		"query only is empty":       {"/stub?text=query", "other=1", ""},
		"malformed query is fine":   {"/stub?%zz", "text=body", "body"},
		"duplicate text first wins": {"/stub", "text=first&text=second", "first"},
	} {
		got = nil
		hr := httptest.NewRequest("POST", c.path, strings.NewReader(c.body))
		hr.RequestURI = ""
		hr.Host = testHost
		for k, v := range formHeaders(nil) {
			hr.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, hr)
		if rec.Code != 204 || len(got) != 1 || got[0] != c.want {
			t.Errorf("%s = %d, handler saw %q, want %q", name, rec.Code, got, c.want)
		}
	}
}

func TestFormGuardOriginAndFetchSiteEdgeCases(t *testing.T) {
	var got []string
	h := stubRouter(&Server{}, false, &got)
	post := func(host string, mutate func(http.Header)) int {
		hr := httptest.NewRequest("POST", "/stub", strings.NewReader("text=hi"))
		hr.Host = host
		hr.Header.Set("Content-Type", formType)
		mutate(hr.Header)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, hr)
		return rec.Code
	}
	good := "https://" + testHost
	if c := post(testHost, func(h http.Header) { h.Add("Origin", good); h.Add("Origin", "https://evil.example") }); c != 403 {
		t.Errorf("two Origin headers, one foreign = %d, want 403", c)
	}
	if c := post(testHost, func(h http.Header) { h.Add("Origin", good); h.Add("Origin", good) }); c != 204 {
		t.Errorf("two matching Origin headers = %d, want 204", c)
	}
	for _, v := range []string{"Same-Origin", "SAME-ORIGIN", "same-origin "} {
		if c := post(testHost, func(h http.Header) { h.Set("Origin", good); h.Set("Sec-Fetch-Site", v) }); c != 403 {
			t.Errorf("Sec-Fetch-Site %q = %d, want 403 (exact match only)", v, c)
		}
	}
	// A Host with upper-case letters never equals the browser's lower-case Origin: refused (fail closed).
	if c := post(strings.ToUpper(testHost), func(h http.Header) { h.Set("Origin", good); h.Set("Sec-Fetch-Site", "same-origin") }); c != 403 {
		t.Errorf("upper-case Host = %d, want 403", c)
	}
}

func TestRefusalsAnd404And405AreNoStore(t *testing.T) {
	for _, name := range []string{"403 guard", "413 guard", "415 guard", "400 guard", "404 route", "405"} {
		rec := newHarnessWith(t, realStatic(t)).do(responseKinds[name])
		if got := rec.Header().Get("Cache-Control"); got != "no-store" {
			t.Errorf("%s (%d): Cache-Control = %q, want no-store", name, rec.Code, got)
		}
	}
}

func TestJobsBearerPostIsNotRefusedByTheGuard(t *testing.T) {
	rec := newHarness(t).do(req{method: "POST", path: "/_jobs/add-note", noAuth: true, json: true, body: `{"by":"x"}`})
	if rec.Code != http.StatusTeapot {
		t.Fatalf("JSON POST /_jobs/add-note = %d, want the jobs handler (418)", rec.Code)
	}
}
