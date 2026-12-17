//go:build accessclient

package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	platform "github.com/gpropersi/apps/platform/testinstance/fakeaccess/internal/accessclient"
)

// verifierFor serves `serve`'s handler on init's output over TLS and builds the template's real verifier that trusts
// only that init's CA.
func verifierFor(t *testing.T, dir, team, aud string, now func() time.Time) *platform.AccessVerifier {
	t.Helper()
	srv, err := newServer(dir, ":0")
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewUnstartedServer(srv.Handler)
	ts.TLS = srv.TLSConfig
	ts.StartTLS()
	t.Cleanup(ts.Close)
	caPEM, err := os.ReadFile(filepath.Join(dir, fileCA))
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(caPEM) {
		t.Fatal("ca.pem has no certificate")
	}
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, ServerName: testTeam}}}
	opts := []platform.AccessOption{
		platform.WithJWKSURL(ts.URL + certsPath), platform.WithHTTPClient(client), platform.WithMinRefetchInterval(0),
	}
	if now != nil {
		opts = append(opts, platform.WithClock(now))
	}
	v, err := platform.NewAccessVerifier(context.Background(), team, aud, opts...)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func TestMintedTokenVerifiesWithTemplateVerifier(t *testing.T) {
	dir := initDir(t, testTeam)
	other := initDir(t, testTeam)
	tok, err := mintToken(keyOf(t, dir), testTeam, testAud, "alice@example.test", 120, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	id, err := verifierFor(t, dir, testTeam, testAud, nil).Verify(ctx, tok)
	if err != nil || id.Email != "alice@example.test" {
		t.Fatalf("valid token: %v %v", id, err)
	}

	otherAud := "f" + testAud[1:]
	if _, err := verifierFor(t, dir, testTeam, otherAud, nil).Verify(ctx, tok); err == nil {
		t.Error("a different aud verified")
	}
	if _, err := verifierFor(t, dir, "ti-ffffffffffff.cloudflareaccess.com", testAud, nil).Verify(ctx, tok); err == nil {
		t.Error("a different team verified")
	}
	late := func() time.Time { return time.Now().Add(10 * time.Minute) }
	if _, err := verifierFor(t, dir, testTeam, testAud, late).Verify(ctx, tok); err == nil {
		t.Error("an expired token verified")
	}
	forged, err := mintToken(keyOf(t, other), testTeam, testAud, "alice@example.test", 120, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := verifierFor(t, dir, testTeam, testAud, nil).Verify(ctx, forged); err == nil {
		t.Error("a token signed by another init's key verified")
	}
}
