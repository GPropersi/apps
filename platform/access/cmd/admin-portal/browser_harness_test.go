package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"math/big"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
)

// harnessHost is the name the browser uses; the form guard compares Origin to "https://admin." + PLATFORM_DOMAIN.
var harnessHost = strings.TrimPrefix(testOrigin, "https://")

// harnessTTL bounds how long the harness stays up when nobody stops it.
const harnessTTL = 30 * time.Minute

// selfSigned returns a throwaway certificate for harnessHost (nothing here is a credential).
func selfSigned(t *testing.T) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: harnessHost},
		DNSNames:     []string{harnessHost},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

// TestBrowserHarness runs the real portal for a real browser, with no Cloudflare Access and no Cloudflare API: the JWKS
// and the group API are fakes, and a TLS proxy adds the one signed Cf-Access-Jwt-Assertion header Access would add. The
// proxy never touches Origin, Sec-Fetch-Site or Referer, so the form guard sees what the browser sent.
//
// It is skipped unless PORTAL_HARNESS_READY names a file. When up, it writes {"port":N,"audit":"..."} there and runs until
// "<that file>.stop" exists (or harnessTTL passes). Not part of the normal suite.
func TestBrowserHarness(t *testing.T) {
	ready := os.Getenv("PORTAL_HARNESS_READY")
	if ready == "" {
		t.Skip("set PORTAL_HARNESS_READY to run the browser harness")
	}
	// A stale stop file from an earlier run would end this one immediately.
	if err := os.Remove(ready + ".stop"); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	opts, sign := jwksAndSigner(t, nil)
	f := newAdminFake(t, okAdmins)
	f.SetStoredFor(gid, okMembers)
	dir := t.TempDir()
	auditPath := filepath.Join(dir, "audit.log")
	base, _, _ := start(t, deps{
		AccessOptions: opts,
		CFOptions:     []cfgroup.Option{cfgroup.WithBaseURL(f.URL())},
		LockPath:      filepath.Join(dir, "lock"),
		AuditPath:     auditPath,
	})
	target, err := url.Parse(base)
	if err != nil {
		t.Fatal(err)
	}
	proxy := &httputil.ReverseProxy{Rewrite: func(r *httputil.ProxyRequest) {
		r.SetURL(target)
		r.Out.Host = r.In.Host
		r.Out.Header.Set("Cf-Access-Jwt-Assertion", sign(adminEmail, wantAud))
	}}
	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{selfSigned(t)}, MinVersion: tls.VersionTLS12})
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: proxy, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })

	info, _ := json.Marshal(map[string]any{"port": ln.Addr().(*net.TCPAddr).Port, "audit": auditPath})
	// Write then rename so a poller never reads a partial file.
	if err := os.WriteFile(ready+".tmp", info, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(ready+".tmp", ready); err != nil {
		t.Fatal(err)
	}
	deadline := time.After(harnessTTL)
	for {
		if _, err := os.Stat(ready + ".stop"); err == nil {
			return
		}
		select {
		case <-deadline:
			return
		case <-time.After(200 * time.Millisecond):
		}
	}
}
