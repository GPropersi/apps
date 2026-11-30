package main

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"html"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/gpropersi/apps/platform/status/internal/platform"
)

const (
	testTeam = "acme.cloudflareaccess.com"
	testAud  = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
)

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

// fixture is a running page over a temp tree of snapshot files, with a signer for valid tokens (a throwaway key; no
// token or credential is committed).
type fixture struct {
	t    *testing.T
	cfg  ServeConfig
	h    http.Handler
	sign func(email string) string
	now  time.Time
}

func newFixture(t *testing.T, w *world) *fixture {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	jwks := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(rw).Encode(map[string]any{"keys": []map[string]string{{
			"kty": "RSA", "kid": "k1", "alg": "RS256", "use": "sig",
			"n": b64(key.N.Bytes()), "e": b64(big.NewInt(int64(key.E)).Bytes()),
		}}})
	}))
	t.Cleanup(jwks.Close)
	v, err := platform.NewAccessVerifier(context.Background(), testTeam, testAud, platform.WithJWKSURL(jwks.URL), platform.WithMinRefetchInterval(0))
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	cfg := ServeConfig{StatusDir: filepath.Join(dir, "status"), BackupDir: filepath.Join(dir, "backup"), JobsDir: filepath.Join(dir, "jobs"), Domain: "example.test"}
	now := t0
	src := w.sources(now)
	put := func(d, name string, s Src) {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(d, name), s.Data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	put(cfg.StatusDir, "host.tsv", src.Host)
	put(cfg.StatusDir, "apps.tsv", src.Apps)
	put(cfg.StatusDir, "services.tsv", src.Services)
	put(cfg.BackupDir, "last-run.tsv", src.LastRun)
	put(cfg.JobsDir, "jobs.tsv", src.Jobs)
	put(cfg.JobsDir, "runner.tsv", src.Runner)
	for i, r := range src.Runs {
		put(cfg.JobsDir, "runs-2026-11-0"+string(rune('1'+i))+".tsv", r)
	}
	s, err := NewServer(cfg, v, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	sign := func(email string) string {
		c := map[string]any{
			"iss": "https://" + testTeam, "aud": []string{testAud},
			"exp": time.Now().Add(time.Hour).Unix(), "nbf": time.Now().Add(-time.Minute).Unix(), "iat": time.Now().Add(-time.Minute).Unix(),
		}
		if email != "" {
			c["email"] = email
		}
		hdr, _ := json.Marshal(map[string]any{"alg": "RS256", "typ": "JWT", "kid": "k1"})
		pl, _ := json.Marshal(c)
		signing := b64(hdr) + "." + b64(pl)
		sum := sha256.Sum256([]byte(signing))
		sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, sum[:])
		if err != nil {
			t.Fatal(err)
		}
		return signing + "." + b64(sig)
	}
	return &fixture{t: t, cfg: cfg, h: s.Handler(), sign: sign, now: now}
}

func (f *fixture) get(path, token string) (*httptest.ResponseRecorder, string) {
	req := httptest.NewRequest(http.MethodGet, path, nil)
	if token != "" {
		req.Header.Set("Cf-Access-Jwt-Assertion", token)
	}
	rec := httptest.NewRecorder()
	f.h.ServeHTTP(rec, req)
	b, _ := io.ReadAll(rec.Result().Body)
	return rec, string(b)
}

func TestEveryRouteButHealthzNeedsAccess(t *testing.T) {
	f := newFixture(t, newWorld())
	for _, p := range []string{"/", "/api/status", "/assets/status.css", "/assets/status.js", "/nope"} {
		for name, tok := range map[string]string{"missing": "", "malformed": "abc.def.ghi"} {
			rec, body := f.get(p, tok)
			if rec.Code != http.StatusUnauthorized || body != "Sign-in required" {
				t.Errorf("%s (%s): %d %q", p, name, rec.Code, body)
			}
			if rec.Header().Get("Content-Security-Policy") != contentSecurityPolicy {
				t.Errorf("%s (%s): CSP missing on the 401", p, name)
			}
		}
	}
	rec, body := f.get("/api/status", f.sign(""))
	if rec.Code != http.StatusUnauthorized || strings.Contains(body, "banner") {
		t.Errorf("service token (no email): %d %q", rec.Code, body)
	}
	rec, body = f.get("/healthz", "")
	if rec.Code != http.StatusOK || body != "ok" {
		t.Errorf("healthz: %d %q", rec.Code, body)
	}
}

// Authentication precedes routing: a bad signature, and any method other than GET, never reach a handler. (Expired,
// wrong-audience and no-email tokens are covered against the verifier in internal/platform/support_test.go.)
func TestBadSignatureAndOtherMethodsAreRefused(t *testing.T) {
	f := newFixture(t, newWorld())
	tok := f.sign("a@example.test")
	i := strings.LastIndex(tok, ".") + 10
	flipped := byte('A')
	if tok[i] == 'A' {
		flipped = 'B'
	}
	bad := tok[:i] + string(flipped) + tok[i+1:]
	if rec, body := f.get("/api/status", bad); rec.Code != http.StatusUnauthorized || strings.Contains(body, "banner") {
		t.Errorf("tampered signature: %d %q", rec.Code, body)
	}
	for _, p := range []string{"/", "/api/status", "/healthz"} {
		for _, m := range []string{http.MethodPost, http.MethodHead, http.MethodPut} {
			if p == "/healthz" && m == http.MethodHead {
				continue // HEAD is the open GET route's own method
			}
			req := httptest.NewRequest(m, p, nil)
			rec := httptest.NewRecorder()
			f.h.ServeHTTP(rec, req)
			if rec.Code != http.StatusUnauthorized {
				t.Errorf("%s %s without a token: %d", m, p, rec.Code)
			}
		}
	}
}

func TestPageCarriesTheBannerKeyTheScriptCompares(t *testing.T) {
	f := newFixture(t, newWorld())
	_, body := f.get("/", f.sign("a@example.test"))
	_, api := f.get("/api/status", f.sign("a@example.test"))
	var d struct {
		Banner Banner `json:"banner"`
	}
	if err := json.Unmarshal([]byte(api), &d); err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`data-banner="([^"]*)"`).FindStringSubmatch(body)
	if m == nil {
		t.Fatal("no data-banner attribute")
	}
	if got, want := html.UnescapeString(m[1]), bannerKey(d.Banner); got != want {
		t.Errorf("data-banner = %s, want %s", got, want)
	}
}

func TestAuthorisedResponses(t *testing.T) {
	f := newFixture(t, newWorld())
	tok := f.sign("Family@Example.test")
	rec, body := f.get("/", tok)
	if rec.Code != 200 || !strings.Contains(body, "family@example.test") || !strings.Contains(body, `href="/cdn-cgi/access/logout"`) {
		t.Fatalf("index: %d, identity or sign-out missing", rec.Code)
	}
	if rec.Header().Get("Content-Security-Policy") != "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'" {
		t.Errorf("CSP %q", rec.Header().Get("Content-Security-Policy"))
	}
	rec, body = f.get("/api/status", tok)
	if rec.Code != 200 || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("api: %d cache %q", rec.Code, rec.Header().Get("Cache-Control"))
	}
	var v PageView
	if err := json.Unmarshal([]byte(body), &v); err != nil || v.Banner.Headline != "All systems healthy." {
		t.Fatalf("api body: %v %q", err, v.Banner.Headline)
	}
	if rec, _ = f.get("/assets/status.js", tok); rec.Code != 200 || !strings.Contains(rec.Header().Get("Content-Type"), "javascript") {
		t.Errorf("js asset: %d %q", rec.Code, rec.Header().Get("Content-Type"))
	}
	if rec, _ = f.get("/assets/status.css", tok); rec.Code != 200 || !strings.Contains(rec.Header().Get("Content-Type"), "css") {
		t.Errorf("css asset: %d %q", rec.Code, rec.Header().Get("Content-Type"))
	}
}

func TestOneSectionFailingLeavesTheOthers(t *testing.T) {
	w := newWorld()
	w.jobs = "garbage"
	f := newFixture(t, w)
	_, body := f.get("/", f.sign("a@example.test"))
	if !strings.Contains(body, "Couldn&#39;t read job history.") && !strings.Contains(body, "Couldn't read job history.") {
		t.Errorf("jobs error card missing")
	}
	for _, want := range []string{"web", "Postgres", "Host memory used", "Finished"} {
		if !strings.Contains(body, want) {
			t.Errorf("the other sections must still render: %q missing", want)
		}
	}
}

func TestLoadAccessEnv(t *testing.T) {
	dir := t.TempDir()
	write := func(s string) {
		if err := os.WriteFile(filepath.Join(dir, "access.env"), []byte(s), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("# c\nACCESS_TEAM_DOMAIN=acme.cloudflareaccess.com\nACCESS_AUD=abc\n")
	if team, aud, err := LoadAccessEnv(dir); err != nil || team != "acme.cloudflareaccess.com" || aud != "abc" {
		t.Fatalf("good file: %q %q %v", team, aud, err)
	}
	for _, bad := range []string{"", "ACCESS_AUD=abc\n", "ACCESS_TEAM_DOMAIN=x\n", "SOMETHING=else\nACCESS_AUD=a\nACCESS_TEAM_DOMAIN=b\n"} {
		write(bad)
		_, _, err := LoadAccessEnv(dir)
		if err == nil {
			t.Errorf("%q must fail", bad)
		} else if strings.Contains(err.Error(), "else") {
			t.Errorf("error leaks a value: %v", err)
		}
	}
	if _, _, err := LoadAccessEnv(t.TempDir()); err == nil {
		t.Error("an absent access.env must fail (the container exits non-zero)")
	}
}

func TestRunServeExitsWithoutAccessEnv(t *testing.T) {
	env := map[string]string{"STATUS_ACCESS_DIR": t.TempDir(), "STATUS_ADDR": "127.0.0.1:0"}
	err := RunServe(context.Background(), func(k string) string { return env[k] }, "test")
	if err == nil {
		t.Fatal("serve must fail at startup when access.env is absent")
	}
}
