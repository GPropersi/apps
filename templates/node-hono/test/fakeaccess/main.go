// Command fakeaccess is a test double for Cloudflare Access, used only by test_image.sh: it serves the team domain's
// certs document over TLS (its own throwaway CA) and mints signed Access JWTs, so the real image can be probed with a
// valid identity. Standard library only; it is never built into the app image (the node-hono Dockerfile copies an
// explicit file set that excludes test/).
//
// Usage: fakeaccess -team <host> -aud <aud> -email <email> -out <dir>
// It writes <dir>/ca.pem and <dir>/jwt, then (ca.pem last, as the ready marker) serves https://<host>/cdn-cgi/access/certs
// on :443 until killed.
package main

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"flag"
	"fmt"
	"log"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func main() {
	team := flag.String("team", "", "team domain host name")
	aud := flag.String("aud", "", "audience tag")
	email := flag.String("email", "", "email claim")
	out := flag.String("out", "", "output directory")
	flag.Parse()
	if *team == "" || *aud == "" || *email == "" || *out == "" {
		log.Fatal("fakeaccess: -team, -aud, -email and -out are required")
	}

	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	check(err)
	now := time.Now()
	caTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "fakeaccess test CA"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(24 * time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	check(err)
	caCert, err := x509.ParseCertificate(caDER)
	check(err)

	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	check(err)
	leafTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: *team},
		DNSNames:     []string{*team},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, caCert, &leafKey.PublicKey, caKey)
	check(err)

	jwtKey, err := rsa.GenerateKey(rand.Reader, 2048)
	check(err)
	const kid = "fakeaccess-1"
	header, err := json.Marshal(map[string]string{"alg": "RS256", "kid": kid, "typ": "JWT"})
	check(err)
	claims, err := json.Marshal(map[string]any{
		"iss":   "https://" + *team,
		"aud":   []string{*aud},
		"sub":   "fakeaccess-subject",
		"email": *email,
		"iat":   now.Add(-time.Minute).Unix(),
		"exp":   now.Add(time.Hour).Unix(),
	})
	check(err)
	signing := b64(header) + "." + b64(claims)
	digest := sha256.Sum256([]byte(signing))
	sig, err := rsa.SignPKCS1v15(rand.Reader, jwtKey, crypto.SHA256, digest[:])
	check(err)
	token := signing + "." + b64(sig)

	certs, err := json.Marshal(map[string]any{"keys": []map[string]string{{
		"kty": "RSA", "kid": kid, "use": "sig", "alg": "RS256",
		"n": b64(jwtKey.N.Bytes()), "e": b64(big.NewInt(int64(jwtKey.E)).Bytes()),
	}}})
	check(err)

	mux := http.NewServeMux()
	mux.HandleFunc("/cdn-cgi/access/certs", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(certs)
	})
	leafKeyDER, err := x509.MarshalECPrivateKey(leafKey)
	check(err)
	pair, err := tls.X509KeyPair(
		pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leafDER}),
		pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: leafKeyDER}),
	)
	check(err)
	srv := &http.Server{
		Addr:              ":443",
		Handler:           mux,
		TLSConfig:         &tls.Config{Certificates: []tls.Certificate{pair}, MinVersion: tls.VersionTLS12},
		ReadHeaderTimeout: 10 * time.Second,
	}

	check(os.WriteFile(filepath.Join(*out, "jwt"), []byte(token), 0o644))
	check(os.WriteFile(filepath.Join(*out, "ca.pem"), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER}), 0o644))
	fmt.Println("fakeaccess: serving", *team)
	log.Fatal(srv.ListenAndServeTLS("", ""))
}

func check(err error) {
	if err != nil {
		log.Fatalf("fakeaccess: %v", err)
	}
}
