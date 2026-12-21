package platform

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

const (
	testTeam = "acme.cloudflareaccess.com"
	testAud  = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
)

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return b
}

// newVerifier builds an AccessVerifier against a local JWKS server holding one throwaway key (nothing here is a real
// credential), and returns a function that signs claims with it.
func newVerifier(t *testing.T) (*AccessVerifier, func(map[string]any) string) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	jwks := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{{
			"kty": "RSA", "kid": "k1", "alg": "RS256", "use": "sig",
			"n": b64(key.N.Bytes()), "e": b64(big.NewInt(int64(key.E)).Bytes()),
		}}})
	}))
	t.Cleanup(jwks.Close)
	v, err := NewAccessVerifier(context.Background(), testTeam, testAud, WithJWKSURL(jwks.URL), WithMinRefetchInterval(0))
	if err != nil {
		t.Fatalf("verifier: %v", err)
	}
	sign := func(c map[string]any) string {
		signing := b64(mustJSON(t, map[string]any{"alg": "RS256", "typ": "JWT", "kid": "k1"})) + "." + b64(mustJSON(t, c))
		sum := sha256.Sum256([]byte(signing))
		sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, sum[:])
		if err != nil {
			t.Fatalf("sign: %v", err)
		}
		return signing + "." + b64(sig)
	}
	return v, sign
}

func validClaims(email string) map[string]any {
	now := time.Now()
	c := map[string]any{
		"iss": "https://" + testTeam, "aud": []string{testAud},
		"exp": now.Add(time.Hour).Unix(), "nbf": now.Add(-time.Minute).Unix(), "iat": now.Add(-time.Minute).Unix(),
	}
	if email != "" {
		c["email"] = email
	}
	return c
}

func serve(h http.Handler, token string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	if token != "" {
		req.Header.Set("Cf-Access-Jwt-Assertion", token)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// captureLog redirects the standard logger into a buffer until the returned function is called.
func captureLog(t *testing.T) (*bytes.Buffer, func()) {
	t.Helper()
	var buf bytes.Buffer
	log.SetOutput(&buf)
	restore := func() { log.SetOutput(os.Stderr) }
	t.Cleanup(restore)
	return &buf, restore
}

// tamper flips one character in the middle of the signature (the last character carries spare bits, so it is not used).
func tamper(tok string) string {
	i := len(tok) - 100
	c := byte('A')
	if tok[i] == 'A' {
		c = 'B'
	}
	return tok[:i] + string(c) + tok[i+1:]
}

func TestRequireAccessValidTokenPutsIdentityInContext(t *testing.T) {
	v, sign := newVerifier(t)
	var got string
	h := RequireAccess(v, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, ok := IdentityFrom(r.Context())
		if !ok {
			t.Error("no identity in context")
		}
		got = id.Email
	}))
	if rec := serve(h, sign(validClaims("Alice@Example.com"))); rec.Code != http.StatusOK {
		t.Fatalf("status %d", rec.Code)
	}
	if got != "alice@example.com" {
		t.Fatalf("identity email %q", got)
	}
}

func TestRequireAccessRejectsWithNoData(t *testing.T) {
	v, sign := newVerifier(t)
	h := RequireAccess(v, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("SECRET")) }))

	expired := validClaims("a@example.com")
	expired["exp"] = time.Now().Add(-time.Hour).Unix()
	otherAud := validClaims("a@example.com")
	otherAud["aud"] = []string{"ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"}
	cases := map[string]string{
		"missing":                  "",
		"garbage":                  "not-a-jwt",
		"expired":                  sign(expired),
		"other aud":                sign(otherAud),
		"no email (service token)": sign(validClaims("")),
		"bad signature":            tamper(sign(validClaims("a@example.com"))),
	}
	for name, tok := range cases {
		buf, restore := captureLog(t)
		rec := serve(h, tok)
		restore()
		if rec.Code != http.StatusUnauthorized {
			t.Errorf("%s: status %d, want 401", name, rec.Code)
		}
		if rec.Body.String() != SignInRequired {
			t.Errorf("%s: body %q, want only %q", name, rec.Body.String(), SignInRequired)
		}
		logged := buf.String()
		if !strings.Contains(logged, "admin-portal: access denied") || !strings.Contains(logged, `reason="`) {
			t.Errorf("%s: log %q lacks the reason class", name, logged)
		}
		if tok != "" && strings.Contains(logged, tok) {
			t.Errorf("%s: log carries the token", name)
		}
		if strings.Contains(logged, "a@example.com") {
			t.Errorf("%s: log carries the email", name)
		}
	}
}

func TestRequireAccessWithDeniedWritesCustomDenial(t *testing.T) {
	v, _ := newVerifier(t)
	nextCalled, deniedCalled := false, false
	h := RequireAccess(v, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { nextCalled = true }),
		WithDenied(func(w http.ResponseWriter, _ *http.Request) {
			deniedCalled = true
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte("custom denial"))
		}))
	_, restore := captureLog(t)
	rec := serve(h, "not-a-jwt")
	restore()
	if !deniedCalled || nextCalled {
		t.Fatalf("denied called %v, next called %v", deniedCalled, nextCalled)
	}
	if rec.Code != http.StatusUnauthorized || rec.Body.String() != "custom denial" {
		t.Fatalf("got %d %q", rec.Code, rec.Body.String())
	}
}

func TestRequireAccessWithoutDeniedIsPlainSignInRequired(t *testing.T) {
	v, _ := newVerifier(t)
	nextCalled := false
	h := RequireAccess(v, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { nextCalled = true }))
	_, restore := captureLog(t)
	rec := serve(h, "not-a-jwt")
	restore()
	if nextCalled || rec.Code != http.StatusUnauthorized || rec.Body.String() != SignInRequired {
		t.Fatalf("next %v, got %d %q", nextCalled, rec.Code, rec.Body.String())
	}
}

func TestNoDevIdentityHookInThePortalBuild(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.Contains(e.Name(), "dev") || e.Name() == "middleware.go" {
			t.Errorf("%s must not exist in the portal build (no dev identity bypass)", e.Name())
		}
		if strings.HasSuffix(e.Name(), ".go") && !strings.HasSuffix(e.Name(), "_test.go") {
			b, _ := os.ReadFile(e.Name())
			if strings.Contains(string(b), "go:build dev") {
				t.Errorf("%s carries a dev build tag", e.Name())
			}
		}
	}
}

// classedErr is an error carrying a Class, like the adminset's.
type classedErr struct {
	class string
	wrap  error
}

func (e *classedErr) Error() string {
	if e.wrap != nil {
		return "classed: " + e.class + ": " + e.wrap.Error()
	}
	return "classed: " + e.class
}
func (e *classedErr) Class() string { return e.class }
func (e *classedErr) Unwrap() error { return e.wrap }

const adminEmail = "someone@example.com"

// adminRequest runs RequireAdmin with a stub check and an identity in the context (none when email is empty).
func adminRequest(t *testing.T, email string, check AdminCheck) (rec *httptest.ResponseRecorder, nextCalled bool, logged string) {
	t.Helper()
	pages := DenyPages{
		Forbidden: func(w http.ResponseWriter, _ string) {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte("FORBIDDEN-PAGE"))
		},
		Unavailable: func(w http.ResponseWriter, _ string) {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("UNAVAILABLE-PAGE"))
		},
	}
	h := RequireAdmin(check, pages, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		nextCalled = true
		_, _ = w.Write([]byte("NEXT"))
	}))
	req := httptest.NewRequest(http.MethodGet, "/x", nil)
	if email != "" {
		req = req.WithContext(withIdentity(req.Context(), Identity{Email: email}))
	}
	buf, restore := captureLog(t)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	restore()
	return rec, nextCalled, buf.String()
}

func TestRequireAdminBranches(t *testing.T) {
	yes := func(context.Context, string) (bool, error) { return true, nil }
	no := func(context.Context, string) (bool, error) { return false, nil }

	rec, next, _ := adminRequest(t, adminEmail, yes)
	if !next || rec.Code != http.StatusOK || rec.Body.String() != "NEXT" {
		t.Errorf("admin: next=%v code=%d body=%q", next, rec.Code, rec.Body.String())
	}

	rec, next, _ = adminRequest(t, adminEmail, no)
	if next || rec.Code != http.StatusForbidden || rec.Body.String() != "FORBIDDEN-PAGE" {
		t.Errorf("non-admin: next=%v code=%d body=%q", next, rec.Code, rec.Body.String())
	}

	called := false
	rec, next, logged := adminRequest(t, "", func(context.Context, string) (bool, error) { called = true; return true, nil })
	if next || called || rec.Code != http.StatusUnauthorized || rec.Body.String() != SignInRequired {
		t.Errorf("no identity: next=%v called=%v code=%d body=%q", next, called, rec.Code, rec.Body.String())
	}
	if !strings.Contains(logged, "access denied") {
		t.Errorf("no identity: log %q", logged)
	}
}

// The no-identity wiring branch stays plain text on a mutation POST: only RequireAccess's Verify failure is customizable.
func TestRequireAdminNoIdentityOnMutationPostStaysPlainText(t *testing.T) {
	h := RequireAdmin(func(context.Context, string) (bool, error) { return true, nil },
		DenyPages{}, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/add", nil))
	if rec.Code != http.StatusUnauthorized || rec.Body.String() != SignInRequired || !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/plain") {
		t.Fatalf("no identity POST /add: %d %q %v", rec.Code, rec.Body.String(), rec.Header())
	}
}

func TestRequireAdminErrorsRender503AndLogClass(t *testing.T) {
	cases := []struct {
		name  string
		err   error
		class string
	}{
		{"classed", &classedErr{class: "rate_limited"}, "rate_limited"},
		{"classed wrapped in fmt", fmt.Errorf("outer: %w", &classedErr{class: "unsupported_rules"}), "unsupported_rules"},
		{"plain", errors.New("boom"), "unknown"},
		{"canceled", context.Canceled, "canceled"},
		{"wrapped deadline", fmt.Errorf("fetch: %w", context.DeadlineExceeded), "canceled"},
		{"classed timeout wrapping deadline", &classedErr{class: "timeout", wrap: context.DeadlineExceeded}, "timeout"},
		{"classed with empty class wrapping deadline", &classedErr{class: "", wrap: context.DeadlineExceeded}, "canceled"},
		{"classed with empty class", &classedErr{class: ""}, "unknown"},
	}
	for _, tc := range cases {
		rec, next, logged := adminRequest(t, adminEmail, func(context.Context, string) (bool, error) { return false, tc.err })
		if next || rec.Code != http.StatusServiceUnavailable || rec.Body.String() != "UNAVAILABLE-PAGE" {
			t.Errorf("%s: next=%v code=%d body=%q", tc.name, next, rec.Code, rec.Body.String())
		}
		want := fmt.Sprintf("admin-portal: admin check failed path=%q class=%q", "/x", tc.class)
		if !strings.Contains(logged, want) {
			t.Errorf("%s: log %q lacks %q", tc.name, logged, want)
		}
		if strings.Contains(logged, adminEmail) {
			t.Errorf("%s: log carries the email", tc.name)
		}
	}
}

func TestRequireAdminErrorWithTrueStillDenies(t *testing.T) {
	rec, next, _ := adminRequest(t, adminEmail, func(context.Context, string) (bool, error) { return true, errors.New("x") })
	if next || rec.Code != http.StatusServiceUnavailable {
		t.Errorf("(true, err): next=%v code=%d", next, rec.Code)
	}
}
