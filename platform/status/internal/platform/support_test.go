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
		var buf bytes.Buffer
		log.SetOutput(&buf)
		t.Cleanup(func() { log.SetOutput(os.Stderr) })
		rec := serve(h, tok)
		log.SetOutput(os.Stderr)
		if rec.Code != http.StatusUnauthorized {
			t.Errorf("%s: status %d, want 401", name, rec.Code)
		}
		if rec.Body.String() != SignInRequired {
			t.Errorf("%s: body %q, want only %q", name, rec.Body.String(), SignInRequired)
		}
		logged := buf.String()
		if !strings.Contains(logged, "access denied") || !strings.Contains(logged, `reason="`) {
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

func TestNoDevIdentityHookInTheStatusBuild(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.Contains(e.Name(), "dev") || e.Name() == "middleware.go" {
			t.Errorf("%s must not exist in the status build (no dev identity bypass)", e.Name())
		}
		if strings.HasSuffix(e.Name(), ".go") && !strings.HasSuffix(e.Name(), "_test.go") {
			b, _ := os.ReadFile(e.Name())
			if strings.Contains(string(b), "go:build dev") {
				t.Errorf("%s carries a dev build tag", e.Name())
			}
		}
	}
}
