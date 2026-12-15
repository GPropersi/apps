package main

import (
	"bufio"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"io/fs"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/hostfs"
	"github.com/gpropersi/apps/platform/access/internal/platform"
)

const (
	sentinel = "SENTINEL-TOKEN-NOT-REAL"
	acct     = "0123456789abcdef0123456789abcdef"
	gid      = "00000000-0000-0000-0000-000000000000"
	adminGID = "11111111-1111-1111-1111-111111111111"
	team     = "example.cloudflareaccess.com"
	goodEnv  = "ACCESS_TEAM_DOMAIN=" + team + "\nACCESS_AUD=SENTINEL-AUD\n"
	wait     = 5 * time.Second
)

type nopCloser struct{}

func (nopCloser) Close() error { return nil }

// fakeFS stands in for the host: only the reads LoadPortalConfig needs are real; writes are unused.
type fakeFS struct {
	nodes   map[string]hostfs.Info
	content map[string]string
}

func (f *fakeFS) Lstat(p string) (hostfs.Info, error) {
	i, ok := f.nodes[p]
	if !ok {
		return hostfs.Info{}, fs.ErrNotExist
	}
	return i, nil
}
func (f *fakeFS) ReadFile(p string) ([]byte, error) {
	c, ok := f.content[p]
	if !ok {
		return nil, fs.ErrNotExist
	}
	return []byte(c), nil
}
func (f *fakeFS) MkdirAll(string, fs.FileMode) error { return nil }
func (f *fakeFS) Chown(string, int, int) error       { return nil }
func (f *fakeFS) Chmod(string, fs.FileMode) error    { return nil }
func (f *fakeFS) OpenFile(string, int, fs.FileMode) (io.Closer, error) {
	return nopCloser{}, nil
}
func (f *fakeFS) Geteuid() int                                   { return 0 }
func (f *fakeFS) LookupGroup(string) (hostfs.Group, bool, error) { return hostfs.Group{}, false, nil }
func (f *fakeFS) PrimaryGIDs() ([]int, error)                    { return nil, nil }

// goodFS is a valid host with the three-line group.env the portal needs.
func goodFS() *fakeFS {
	return &fakeFS{
		nodes: map[string]hostfs.Info{
			hostfs.TokenDir:     {Mode: fs.ModeDir | 0o750, UID: 0, GID: hostfs.AccessGID},
			hostfs.TokenFile:    {Mode: 0o640, UID: 0, GID: hostfs.AccessGID},
			hostfs.GroupEnvFile: {Mode: 0o640, UID: 0, GID: hostfs.AccessGID},
		},
		content: map[string]string{
			hostfs.TokenFile: sentinel + "\n",
			hostfs.GroupEnvFile: "ACCESS_ACCOUNT_ID=" + acct + "\nACCESS_GROUP_ID=" + gid +
				"\nACCESS_ADMIN_GROUP_ID=" + adminGID + "\n",
		},
	}
}

// accessDir writes admin-access.env (and, when wildcard is not empty, access.env) and returns the directory.
func accessDir(t *testing.T, adminEnv, wildcard string) string {
	t.Helper()
	dir := t.TempDir()
	if adminEnv != "" {
		if err := os.WriteFile(filepath.Join(dir, "admin-access.env"), []byte(adminEnv), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if wildcard != "" {
		if err := os.WriteFile(filepath.Join(dir, "access.env"), []byte(wildcard), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func env(dir string) func(string) string {
	m := map[string]string{"PORTAL_ACCESS_DIR": dir, "PLATFORM_DOMAIN": "example.test"}
	return func(k string) string { return m[k] }
}

func TestLoadAccessEnvGood(t *testing.T) {
	dir := accessDir(t, "# c\n\nACCESS_TEAM_DOMAIN=\""+team+"\"\nACCESS_AUD='abc'\n", "")
	tm, aud, err := LoadAccessEnv(dir)
	if err != nil || tm != team || aud != "abc" {
		t.Fatalf("got team=%q aud=%q err=%v", tm, aud, err)
	}
}

func TestLoadAccessEnvBad(t *testing.T) {
	secret := "SECRETVALUE"
	cases := map[string]struct{ admin, wildcard string }{
		"empty":            {"\n", ""},
		"missing aud":      {"ACCESS_TEAM_DOMAIN=" + secret + "\n", ""},
		"missing team":     {"ACCESS_AUD=" + secret + "\n", ""},
		"unknown key":      {goodEnv + "EXTRA=" + secret + "\n", ""},
		"no equals":        {secret + "\n", ""},
		"absent file":      {"", ""},
		"wildcard present": {"", goodEnv},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			_, _, err := LoadAccessEnv(accessDir(t, c.admin, c.wildcard))
			if err == nil {
				t.Fatal("want error")
			}
			if strings.Contains(err.Error(), secret) || strings.Contains(err.Error(), "SENTINEL-AUD") {
				t.Fatalf("error leaks a value: %v", err)
			}
		})
	}
}

func TestLoadServeConfig(t *testing.T) {
	c, err := LoadServeConfig(func(k string) string {
		if k == "PLATFORM_DOMAIN" {
			return "Example.Test"
		}
		return ""
	})
	if err != nil {
		t.Fatal(err)
	}
	if c.AccessDir != "/etc/platform/admin-portal" || c.Addr != ":8080" || c.Domain != "example.test" {
		t.Fatalf("defaults: %+v", c)
	}
	for _, bad := range []string{"", "-bad.test", "a b", "x/y"} {
		_, err := LoadServeConfig(func(k string) string {
			if k == "PLATFORM_DOMAIN" {
				return bad
			}
			return ""
		})
		if err == nil {
			t.Fatalf("domain %q accepted", bad)
		}
	}
}

func newListener(t *testing.T) net.Listener {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	return ln
}

func TestRunServeConfigErrorsNeverListen(t *testing.T) {
	cases := map[string]struct {
		dir    string
		mutate func(f *fakeFS)
	}{
		"missing admin-access.env": {accessDir(t, "", goodEnv), nil},
		"invalid team domain":      {accessDir(t, "ACCESS_TEAM_DOMAIN=evil.example.com\nACCESS_AUD=x\n", ""), nil},
		"empty aud":                {accessDir(t, "ACCESS_TEAM_DOMAIN="+team+"\nACCESS_AUD=\n", ""), nil},
		"no admin group id": {accessDir(t, goodEnv, ""), func(f *fakeFS) {
			f.content[hostfs.GroupEnvFile] = "ACCESS_ACCOUNT_ID=" + acct + "\nACCESS_GROUP_ID=" + gid + "\n"
		}},
		"token dir check failure": {accessDir(t, goodEnv, ""), func(f *fakeFS) {
			f.nodes[hostfs.TokenDir] = hostfs.Info{Mode: fs.ModeDir | 0o755, GID: hostfs.AccessGID}
		}},
		"token dir missing": {accessDir(t, goodEnv, ""), func(f *fakeFS) { delete(f.nodes, hostfs.TokenDir) }},
		"token file not root-owned": {accessDir(t, goodEnv, ""), func(f *fakeFS) {
			f.nodes[hostfs.TokenFile] = hostfs.Info{Mode: 0o640, UID: 1000, GID: hostfs.AccessGID}
		}},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			ffs := goodFS()
			if c.mutate != nil {
				c.mutate(ffs)
			}
			ln := newListener(t)
			err := RunServe(context.Background(), env(c.dir), "test", deps{FS: ffs, Listener: ln})
			if err == nil {
				t.Fatal("want error")
			}
			if strings.Contains(err.Error(), sentinel) || strings.Contains(err.Error(), "SENTINEL-AUD") {
				t.Fatalf("error leaks a value: %v", err)
			}
			client := &http.Client{Timeout: 300 * time.Millisecond}
			resp, gerr := client.Get("http://" + ln.Addr().String() + "/healthz")
			if gerr == nil {
				_ = resp.Body.Close()
				t.Fatalf("listener was served: status %d", resp.StatusCode)
			}
		})
	}
}

// start runs RunServe on a fresh listener and returns its base URL, a stop func and the result channel.
func start(t *testing.T, d deps) (base string, stop context.CancelFunc, done chan error) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	ln := newListener(t)
	d.FS = goodFS()
	d.Listener = ln
	done = make(chan error, 1)
	getenv := env(accessDir(t, goodEnv, ""))
	go func() { done <- RunServe(ctx, getenv, "test", d) }()
	return "http://" + ln.Addr().String(), cancel, done
}

func waitDone(t *testing.T, done chan error, step string) error {
	t.Helper()
	select {
	case err := <-done:
		return err
	case <-time.After(wait):
		t.Fatalf("timeout waiting for %s", step)
		return nil
	}
}

func checkHeaders(t *testing.T, h http.Header) {
	t.Helper()
	if h.Get("Content-Security-Policy") != contentSecurityPolicy || h.Get("X-Content-Type-Options") != "nosniff" || h.Get("Referrer-Policy") != "no-referrer" {
		t.Fatalf("missing security headers: %v", h)
	}
}

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

// jwksAndSigner serves one throwaway key and returns the verifier options plus a token signer (nothing here is a credential).
func jwksAndSigner(t *testing.T) ([]platform.AccessOption, func() string) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	jwks := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{{
			"kty": "RSA", "kid": "k1", "alg": "RS256", "use": "sig",
			"n": b64(key.N.Bytes()), "e": b64(big.NewInt(int64(key.E)).Bytes()),
		}}})
	}))
	t.Cleanup(jwks.Close)
	sign := func() string {
		now := time.Now()
		hdr, _ := json.Marshal(map[string]any{"alg": "RS256", "typ": "JWT", "kid": "k1"})
		claims, _ := json.Marshal(map[string]any{
			"iss": "https://" + team, "aud": []string{"SENTINEL-AUD"}, "email": "someone@example.test",
			"exp": now.Add(time.Hour).Unix(), "nbf": now.Add(-time.Minute).Unix(), "iat": now.Add(-time.Minute).Unix(),
		})
		signing := b64(hdr) + "." + b64(claims)
		sum := sha256.Sum256([]byte(signing))
		sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, sum[:])
		if err != nil {
			t.Fatal(err)
		}
		return signing + "." + b64(sig)
	}
	return []platform.AccessOption{platform.WithJWKSURL(jwks.URL), platform.WithMinRefetchInterval(0)}, sign
}

// TestValidJWTStill401: until Step 5 wires the pages, even a valid JWT gets the 401 (nothing authorised is served).
func TestValidJWTStill401(t *testing.T) {
	opts, sign := jwksAndSigner(t)
	base, stop, done := start(t, deps{AccessOptions: opts})
	client := &http.Client{Timeout: wait}
	for name, tok := range map[string]string{"valid": sign(), "garbage": "not.a.jwt"} {
		req, _ := http.NewRequest(http.MethodGet, base+"/", nil)
		req.Header.Set("Cf-Access-Jwt-Assertion", tok)
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != 401 || string(b) != "Sign-in required" {
			t.Fatalf("%s JWT: %d %q", name, resp.StatusCode, b)
		}
		checkHeaders(t, resp.Header)
	}
	stop()
	if err := waitDone(t, done, "shutdown"); err != nil {
		t.Fatal(err)
	}
}

// TestUncleanPathIs401 sends raw unclean paths: a ServeMux would answer them with an unauthenticated 301.
func TestUncleanPathIs401(t *testing.T) {
	base, stop, done := start(t, deps{})
	addr := strings.TrimPrefix(base, "http://")
	for _, p := range []string{"//x", "/a/../b", "/healthz/../x"} {
		conn, err := net.DialTimeout("tcp", addr, wait)
		if err != nil {
			t.Fatal(err)
		}
		_ = conn.SetDeadline(time.Now().Add(wait))
		if _, err := io.WriteString(conn, "GET "+p+" HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"); err != nil {
			t.Fatal(err)
		}
		line, err := bufio.NewReader(conn).ReadString('\n')
		_ = conn.Close()
		if err != nil || !strings.Contains(line, " 401 ") {
			t.Fatalf("path %q: status line %q err=%v", p, line, err)
		}
	}
	stop()
	if err := waitDone(t, done, "shutdown"); err != nil {
		t.Fatal(err)
	}
}

func TestHealthzAndCatchAll(t *testing.T) {
	base, stop, done := start(t, deps{})
	client := &http.Client{Timeout: wait}
	resp, err := client.Get(base + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != 200 || string(body) != "ok" || resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("healthz: %d %q %q", resp.StatusCode, body, resp.Header.Get("Cache-Control"))
	}
	checkHeaders(t, resp.Header)

	for _, m := range []string{http.MethodGet, http.MethodPost} {
		req, _ := http.NewRequest(m, base+"/anything", nil)
		r2, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b2, _ := io.ReadAll(r2.Body)
		_ = r2.Body.Close()
		if r2.StatusCode != 401 || string(b2) != "Sign-in required" {
			t.Fatalf("%s catch-all: %d %q", m, r2.StatusCode, b2)
		}
		checkHeaders(t, r2.Header)
	}
	stop()
	if err := waitDone(t, done, "shutdown"); err != nil {
		t.Fatal(err)
	}
}

func TestHealthcheck(t *testing.T) {
	ln := newListener(t)
	addr := ln.Addr().String()
	_ = ln.Close()
	closed := func(k string) string {
		if k == "PORTAL_HEALTHZ_URL" {
			return "http://" + addr + "/healthz"
		}
		return ""
	}
	if err := RunHealthcheck(context.Background(), closed); err == nil {
		t.Fatal("closed port: want error")
	}

	ok := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "ok") }))
	defer ok.Close()
	if err := RunHealthcheck(context.Background(), func(string) string { return ok.URL + "/healthz" }); err != nil {
		t.Fatalf("healthy: %v", err)
	}

	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(500) }))
	defer bad.Close()
	if err := RunHealthcheck(context.Background(), func(string) string { return bad.URL }); err == nil {
		t.Fatal("500: want error")
	}
}

func TestShutdownDrain(t *testing.T) {
	entered := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	var cancelObserved atomic.Bool
	d := deps{
		WrapHandler: func(next http.Handler) http.Handler {
			mux := http.NewServeMux()
			mux.HandleFunc("GET /block", func(w http.ResponseWriter, _ *http.Request) {
				once.Do(func() { close(entered) })
				<-release
				_, _ = io.WriteString(w, "done")
			})
			mux.Handle("/", next)
			return mux
		},
		BeforeCancelSrv: func() { cancelObserved.Store(true) },
	}
	base, stop, done := start(t, d)

	type result struct {
		body string
		err  error
	}
	res := make(chan result, 1)
	go func() {
		resp, err := (&http.Client{Timeout: wait}).Get(base + "/block")
		if err != nil {
			res <- result{err: err}
			return
		}
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		res <- result{body: string(b)}
	}()
	select {
	case <-entered:
	case <-time.After(wait):
		t.Fatal("timeout waiting for the blocked request to arrive")
	}
	stop()
	// Shutdown must not finish while the request is in flight.
	select {
	case err := <-done:
		t.Fatalf("RunServe returned with a request in flight: %v", err)
	case <-time.After(200 * time.Millisecond):
	}
	close(release)
	select {
	case r := <-res:
		if r.err != nil || r.body != "done" {
			t.Fatalf("in-flight request: body=%q err=%v", r.body, r.err)
		}
	case <-time.After(wait):
		t.Fatal("timeout waiting for the in-flight response")
	}
	if err := waitDone(t, done, "RunServe return"); err != nil {
		t.Fatalf("RunServe: %v", err)
	}
	if !cancelObserved.Load() {
		t.Fatal("BeforeCancelSrv was not called")
	}
	client := &http.Client{Timeout: time.Second}
	if resp, err := client.Get(base + "/healthz"); err == nil {
		_ = resp.Body.Close()
		t.Fatal("listener still accepts after shutdown")
	}
}
