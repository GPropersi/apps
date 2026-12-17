package main

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const (
	testTeam = "ti-0123456789ab.cloudflareaccess.com"
	testAud  = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
)

func initDir(t *testing.T, team string) string {
	t.Helper()
	dir := t.TempDir()
	if err := cmdInit([]string{"-team", team, "-out", dir}); err != nil {
		t.Fatalf("init: %v", err)
	}
	return dir
}

func keyOf(t *testing.T, dir string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, fileJWTKey))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func runMint(stdin string, args ...string) (string, error) {
	var out bytes.Buffer
	err := cmdMint(args, strings.NewReader(stdin), &out)
	return out.String(), err
}

func claimsOf(t *testing.T, tok string) map[string]any {
	t.Helper()
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		t.Fatalf("token has %d parts", len(parts))
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		t.Fatal(err)
	}
	var c map[string]any
	if err := json.Unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	return c
}

func TestMintRefusals(t *testing.T) {
	key := string(keyOf(t, initDir(t, testTeam)))
	good := []string{"-team", testTeam, "-aud", testAud, "-email", "alice@example.test", "-ttl", "120"}
	with := func(flagName, val string) []string {
		out := append([]string{}, good...)
		for i := 0; i < len(out); i += 2 {
			if out[i] == flagName {
				out[i+1] = val
			}
		}
		return out
	}
	cases := map[string][]string{
		"ttl 0":           with("-ttl", "0"),
		"ttl 301":         with("-ttl", "301"),
		"other domain":    with("-email", "alice@example.com"),
		"uppercase email": with("-email", "Alice@example.test"),
		"digit first":     with("-email", "1a@example.test"),
		"bad team":        with("-team", "evil.example.com"),
		"bad aud":         with("-aud", "XYZ"),
		"short aud":       with("-aud", testAud[:63]),
	}
	for name, args := range cases {
		out, err := runMint(key, args...)
		if err == nil || out != "" {
			t.Errorf("%s: err=%v stdout=%q, want refusal with empty stdout", name, err, out)
		}
	}
	for _, ttl := range []string{"1", "300"} {
		if out, err := runMint(key, with("-ttl", ttl)...); err != nil || out == "" {
			t.Errorf("ttl %s refused: %v", ttl, err)
		}
	}
}

func TestMintKeyHandling(t *testing.T) {
	args := []string{"-team", testTeam, "-aud", testAud, "-email", "bob@example.test", "-ttl", "60"}
	for name, stdin := range map[string]string{
		"empty stdin":   "",
		"not pem":       "not a key",
		"certificate":   string(certPEM([]byte("x"))),
		"oversize":      strings.Repeat("A", maxKeyBytes+1),
		"a path in key": "/etc/passwd",
	} {
		out, err := runMint(stdin, args...)
		if err == nil || out != "" {
			t.Errorf("%s: err=%v stdout=%q, want refusal with empty stdout", name, err, out)
		}
	}
	if _, err := runMint("", append(args, "/some/key.pem")...); err == nil {
		t.Error("a positional key path was accepted")
	}
}

func TestMintClaims(t *testing.T) {
	key := keyOf(t, initDir(t, testTeam))
	now := time.Unix(1_800_000_000, 0)
	tok, err := mintToken(key, testTeam, testAud, "carol@example.test", 120, now)
	if err != nil {
		t.Fatal(err)
	}
	c := claimsOf(t, tok)
	iat, exp := int64(c["iat"].(float64)), int64(c["exp"].(float64))
	if exp-iat != 150 {
		t.Errorf("exp-iat = %d, want ttl+30 = 150", exp-iat)
	}
	if c["iss"] != "https://"+testTeam || c["sub"] != "test-call:carol" || c["email"] != "carol@example.test" {
		t.Errorf("claims = %v", c)
	}
	// Through the CLI path: one line, compact JWS.
	out, err := runMint(string(key), "-team", testTeam, "-aud", testAud, "-email", "carol@example.test", "-ttl", "120")
	if err != nil || strings.Count(out, "\n") != 1 || strings.Count(out, ".") != 2 {
		t.Errorf("cli output %q err %v", out, err)
	}
}

func TestInitFiles(t *testing.T) {
	dir := initDir(t, testTeam)
	modes := map[string]os.FileMode{fileJWTKey: 0o600, fileTLSKey: 0o600, fileTLS: 0o600, fileJWKS: 0o644, fileCA: 0o644}
	for name, want := range modes {
		st, err := os.Stat(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		if st.Mode().Perm() != want {
			t.Errorf("%s mode %v, want %v", name, st.Mode().Perm(), want)
		}
	}
	b, _ := os.ReadFile(filepath.Join(dir, fileTLS))
	block, _ := pem.Decode(b)
	leaf, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	if len(leaf.DNSNames) != 1 || leaf.DNSNames[0] != testTeam {
		t.Errorf("leaf SAN = %v", leaf.DNSNames)
	}
}

func TestInitUnwritableDir(t *testing.T) {
	file := filepath.Join(t.TempDir(), "plain-file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	// A directory that is really a file cannot be written into, whoever runs the test.
	if err := cmdInit([]string{"-team", testTeam, "-out", file}); err == nil {
		t.Error("init into a non-directory succeeded")
	}
	if err := cmdInit([]string{"-team", testTeam, "-out", filepath.Join(file, "sub")}); err == nil {
		t.Error("init under a file succeeded")
	}
	if err := cmdInit([]string{"-team", "evil.example.com", "-out", t.TempDir()}); err == nil {
		t.Error("init accepted a bad team")
	}
}

func TestServe(t *testing.T) {
	dir := initDir(t, testTeam)
	srv, err := newServer(dir, ":0")
	if err != nil {
		t.Fatal(err)
	}
	if srv.ReadHeaderTimeout != 10*time.Second || srv.TLSConfig.MinVersion != tls.VersionTLS12 {
		t.Errorf("server hardening: %v %v", srv.ReadHeaderTimeout, srv.TLSConfig.MinVersion)
	}
	ts := httptest.NewServer(srv.Handler)
	defer ts.Close()
	want, _ := os.ReadFile(filepath.Join(dir, fileJWKS))
	get := func(method, path string) (int, string, string) {
		req, _ := http.NewRequest(method, ts.URL+path, nil)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, resp.Header.Get("Content-Type"), string(b)
	}
	if code, ct, body := get("GET", certsPath); code != 200 || ct != "application/json" || body != string(want) {
		t.Errorf("certs: %d %q body-equal=%v", code, ct, body == string(want))
	}
	if code, _, _ := get("GET", "/healthz"); code != 200 {
		t.Errorf("healthz = %d", code)
	}
	for _, p := range []string{"/", "/cdn-cgi/access/certs/x", "/nope", "/cdn-cgi/access"} {
		if code, _, _ := get("GET", p); code != 404 {
			t.Errorf("GET %s = %d, want 404", p, code)
		}
	}
	if code, _, _ := get("POST", certsPath); code == 200 {
		t.Error("POST to certs answered 200")
	}
}

func TestRunUsage(t *testing.T) {
	if got := run(nil, os.Stdin, os.Stdout, os.Stderr); got != 2 {
		t.Errorf("no args rc = %d", got)
	}
	if got := run([]string{"bogus"}, os.Stdin, os.Stdout, os.Stderr); got != 2 {
		t.Errorf("unknown subcommand rc = %d", got)
	}
}

// TestStandalone covers cmdStandalone through standaloneSetup (the part before it blocks serving).
func TestStandalone(t *testing.T) {
	full := func(out string) []string {
		return []string{"-team", testTeam, "-aud", "free-form-aud", "-email", "viewer@example.test", "-out", out}
	}
	// without returns the flag list with one flag and its value removed.
	without := func(out, flagName string) []string {
		var args []string
		skip := false
		for _, a := range full(out) {
			if skip {
				skip = false
				continue
			}
			if a == flagName {
				skip = true
				continue
			}
			args = append(args, a)
		}
		return args
	}
	for _, flagName := range []string{"-team", "-aud", "-email", "-out"} {
		if _, err := standaloneSetup(without(t.TempDir(), flagName), io.Discard); err == nil {
			t.Errorf("missing %s: want an error", flagName)
		}
	}
	out := t.TempDir()
	srv, err := standaloneSetup(full(out), io.Discard)
	if err != nil {
		t.Fatalf("valid run: %v", err)
	}
	if srv == nil {
		t.Fatal("valid run returned no server")
	}
	if _, err := os.Stat(filepath.Join(out, "ca.pem")); err != nil {
		t.Errorf("ca.pem: %v", err)
	}
	tok, err := os.ReadFile(filepath.Join(out, "jwt"))
	if err != nil {
		t.Fatalf("jwt: %v", err)
	}
	if got := len(strings.Split(string(tok), ".")); got != 3 {
		t.Errorf("jwt has %d parts, want 3", got)
	}
}
