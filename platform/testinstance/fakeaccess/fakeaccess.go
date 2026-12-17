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
	"errors"
	"flag"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	kid          = "fakeaccess-1"
	maxKeyBytes  = 16 * 1024
	minTTL       = 1
	maxTTL       = 300
	iatSkew      = 30 * time.Second
	certsPath    = "/cdn-cgi/access/certs"
	fileCA       = "ca.pem"
	fileTLS      = "tls.pem"
	fileTLSKey   = "tls-key.pem"
	fileJWKS     = "jwks.json"
	fileJWTKey   = "jwt-key.pem"
	fileJWT      = "jwt"
	readTimeout  = 10 * time.Second
	defaultServe = ":443"
)

var (
	teamRE  = regexp.MustCompile(`^[a-z0-9-]+\.cloudflareaccess\.com$`)
	audRE   = regexp.MustCompile(`^[0-9a-f]{64}$`)
	emailRE = regexp.MustCompile(`^[a-z][a-z0-9-]{0,15}@example\.test$`)
)

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func writeFile(path string, data []byte, mode os.FileMode) error {
	if err := os.WriteFile(path, data, mode); err != nil {
		return err
	}
	// WriteFile only applies the mode to a new file, and the umask can narrow it: set it exactly.
	return os.Chmod(path, mode)
}

func certPEM(der []byte) []byte {
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

// initFiles writes the CA, TLS leaf (SAN = team), JWKS and RSA signing key into dir (which must already exist).
func initFiles(team, dir string) error {
	if !teamRE.MatchString(team) {
		return errors.New("bad -team")
	}
	if dir == "" {
		return errors.New("-out is required")
	}
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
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
	if err != nil {
		return err
	}
	caCert, err := x509.ParseCertificate(caDER)
	if err != nil {
		return err
	}
	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	leafTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: team},
		DNSNames:     []string{team},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, caCert, &leafKey.PublicKey, caKey)
	if err != nil {
		return err
	}
	leafKeyDER, err := x509.MarshalECPrivateKey(leafKey)
	if err != nil {
		return err
	}
	jwtKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return err
	}
	jwks, err := json.Marshal(map[string]any{"keys": []map[string]string{{
		"kty": "RSA", "kid": kid, "use": "sig", "alg": "RS256",
		"n": b64(jwtKey.N.Bytes()), "e": b64(big.NewInt(int64(jwtKey.E)).Bytes()),
	}}})
	if err != nil {
		return err
	}
	files := []struct {
		name string
		data []byte
		mode os.FileMode
	}{
		{fileJWTKey, pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(jwtKey)}), 0o600},
		{fileTLSKey, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: leafKeyDER}), 0o600},
		{fileTLS, certPEM(leafDER), 0o600},
		{fileJWKS, jwks, 0o644},
		{fileCA, certPEM(caDER), 0o644},
	}
	for _, f := range files {
		if err := writeFile(filepath.Join(dir, f.name), f.data, f.mode); err != nil {
			return err
		}
	}
	return nil
}

func newHandler(jwks []byte) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET "+certsPath, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(jwks)
	})
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	mux.HandleFunc("/", http.NotFound)
	return mux
}

// newServer builds the TLS server from the files init wrote in dir.
func newServer(dir, addr string) (*http.Server, error) {
	jwks, err := os.ReadFile(filepath.Join(dir, fileJWKS))
	if err != nil {
		return nil, err
	}
	pair, err := tls.LoadX509KeyPair(filepath.Join(dir, fileTLS), filepath.Join(dir, fileTLSKey))
	if err != nil {
		return nil, err
	}
	return &http.Server{
		Addr:              addr,
		Handler:           newHandler(jwks),
		TLSConfig:         &tls.Config{Certificates: []tls.Certificate{pair}, MinVersion: tls.VersionTLS12},
		ReadHeaderTimeout: readTimeout,
	}, nil
}

// mintToken signs one JWT with the PEM key; every argument is validated before anything is signed.
func mintToken(keyPEM []byte, team, aud, email string, ttl int, now time.Time) (string, error) {
	if !teamRE.MatchString(team) {
		return "", errors.New("bad -team")
	}
	if !audRE.MatchString(aud) {
		return "", errors.New("bad -aud")
	}
	if !emailRE.MatchString(email) {
		return "", errors.New("bad -email")
	}
	if ttl < minTTL || ttl > maxTTL {
		return "", errors.New("bad -ttl")
	}
	block, _ := pem.Decode(keyPEM)
	if block == nil || block.Type != "RSA PRIVATE KEY" {
		return "", errors.New("stdin is not a PEM RSA private key")
	}
	key, err := x509.ParsePKCS1PrivateKey(block.Bytes)
	if err != nil {
		return "", errors.New("stdin is not a PEM RSA private key")
	}
	return signJWT(key, map[string]any{
		"iss":   "https://" + team,
		"aud":   []string{aud},
		"sub":   "test-call:" + strings.SplitN(email, "@", 2)[0],
		"email": email,
		"iat":   now.Add(-iatSkew).Unix(),
		"exp":   now.Add(time.Duration(ttl) * time.Second).Unix(),
	})
}

// signJWT signs the claims as an RS256 JWT with the fixed kid; the one signing path of mint and standalone.
func signJWT(key *rsa.PrivateKey, claims map[string]any) (string, error) {
	header, err := json.Marshal(map[string]string{"alg": "RS256", "kid": kid, "typ": "JWT"})
	if err != nil {
		return "", err
	}
	body, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	signing := b64(header) + "." + b64(body)
	digest := sha256.Sum256([]byte(signing))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
	if err != nil {
		return "", err
	}
	return signing + "." + b64(sig), nil
}

func cmdInit(args []string) error {
	fs := flag.NewFlagSet("init", flag.ContinueOnError)
	team := fs.String("team", "", "fake team domain host name")
	out := fs.String("out", "", "output directory (must exist)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	return initFiles(*team, *out)
}

func cmdServe(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	dir := fs.String("dir", "", "directory written by init")
	addr := fs.String("addr", defaultServe, "listen address")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *dir == "" {
		return errors.New("-dir is required")
	}
	srv, err := newServer(*dir, *addr)
	if err != nil {
		return err
	}
	return srv.ListenAndServeTLS("", "")
}

func cmdMint(args []string, stdin io.Reader, stdout io.Writer) error {
	fs := flag.NewFlagSet("mint", flag.ContinueOnError)
	team := fs.String("team", "", "fake team domain host name")
	aud := fs.String("aud", "", "audience tag (64 hex)")
	email := fs.String("email", "", "email claim")
	ttl := fs.Int("ttl", 0, "lifetime in seconds (1-300)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 0 {
		return errors.New("unexpected arguments")
	}
	key, err := io.ReadAll(io.LimitReader(stdin, maxKeyBytes+1))
	if err != nil {
		return err
	}
	if len(key) > maxKeyBytes {
		return errors.New("key on stdin is too large")
	}
	tok, err := mintToken(key, *team, *aud, *email, *ttl, time.Now())
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(stdout, tok)
	return err
}

// cmdStandalone is the template tests' mode: init into a scratch dir, write <out>/jwt (1 h, for -email), then <out>/ca.pem
// last as the ready marker, and serve until killed. The template tests use arbitrary audience and email values, so only
// the team is validated.
func cmdStandalone(args []string, stdout io.Writer) error {
	srv, err := standaloneSetup(args, stdout)
	if err != nil {
		return err
	}
	return srv.ListenAndServeTLS("", "")
}

// standaloneSetup validates the flags, writes <out>/jwt and <out>/ca.pem and returns the configured, not yet serving, server.
func standaloneSetup(args []string, stdout io.Writer) (*http.Server, error) {
	fs := flag.NewFlagSet("standalone", flag.ContinueOnError)
	team := fs.String("team", "", "team domain host name")
	aud := fs.String("aud", "", "audience tag")
	email := fs.String("email", "", "email claim")
	out := fs.String("out", "", "output directory")
	if err := fs.Parse(args); err != nil {
		return nil, err
	}
	if *team == "" || *aud == "" || *email == "" || *out == "" {
		return nil, errors.New("-team, -aud, -email and -out are required")
	}
	work, err := os.MkdirTemp("", "fakeaccess-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(work)
	if err := initFiles(*team, work); err != nil {
		return nil, err
	}
	keyPEM, err := os.ReadFile(filepath.Join(work, fileJWTKey))
	if err != nil {
		return nil, err
	}
	tok, err := signFree(keyPEM, *team, *aud, *email, time.Now())
	if err != nil {
		return nil, err
	}
	srv, err := newServer(work, defaultServe)
	if err != nil {
		return nil, err
	}
	ca, err := os.ReadFile(filepath.Join(work, fileCA))
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(filepath.Join(*out, fileJWT), []byte(tok), 0o644); err != nil {
		return nil, err
	}
	if err := os.WriteFile(filepath.Join(*out, fileCA), ca, 0o644); err != nil {
		return nil, err
	}
	fmt.Fprintln(stdout, "fakeaccess: serving", *team)
	return srv, nil
}

// signFree signs a 1 h token for the template tests, whose aud and email are free-form (unlike mint's).
func signFree(keyPEM []byte, team, aud, email string, now time.Time) (string, error) {
	block, _ := pem.Decode(keyPEM)
	if block == nil {
		return "", errors.New("no key")
	}
	key, err := x509.ParsePKCS1PrivateKey(block.Bytes)
	if err != nil {
		return "", err
	}
	return signJWT(key, map[string]any{
		"iss": "https://" + team, "aud": []string{aud}, "sub": "fakeaccess-subject", "email": email,
		"iat": now.Add(-time.Minute).Unix(), "exp": now.Add(time.Hour).Unix(),
	})
}
