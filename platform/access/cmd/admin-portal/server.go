package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/adminset"
	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
	"github.com/gpropersi/apps/platform/access/internal/hostfs"
	"github.com/gpropersi/apps/platform/access/internal/platform"
)

// contentSecurityPolicy is sent on every response.
const contentSecurityPolicy = "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'"

// writeTimeout is the http.Server WriteTimeout. The admin-group fetch deadline stays below it so the 503 page is delivered.
const writeTimeout = 15 * time.Second

// deps carries what tests replace. In production only FS is set (to hostfs.OSFS{}); every other field is nil.
type deps struct {
	// FS is the host file system the token and group.env are read from.
	FS hostfs.FS
	// CFOptions configure the Cloudflare client (e.g. cfgroup.WithBaseURL).
	CFOptions []cfgroup.Option
	// AccessOptions configure the JWT verifier (e.g. platform.WithJWKSURL).
	AccessOptions []platform.AccessOption
	// AdminOptions are appended after the adminset defaults.
	AdminOptions []adminset.Option
	// Listener, when set, is served instead of listening on ServeConfig.Addr.
	Listener net.Listener
	// WrapHandler, when set, wraps the finished handler (tests add a blocked route).
	WrapHandler func(http.Handler) http.Handler
	// BeforeCancelSrv, when set, runs after the stop signal and before the server-lifetime context is cancelled.
	BeforeCancelSrv func()
}

// Server is the portal's request handling state.
type Server struct {
	verifier *platform.AccessVerifier
	adminset *adminset.Set
	domain   string
}

// Handler serves /healthz openly and everything else behind RequireAccess. Until the pages are wired in, the
// catch-all answers 401 even to a valid JWT, because nothing authorised is served yet.
func (s *Server) Handler() http.Handler {
	protected := platform.RequireAccess(s.verifier, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, platform.SignInRequired)
	}))

	// No ServeMux here: it answers an unclean path (//x, /a/../b) with an unauthenticated 301 before any auth runs.
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", contentSecurityPolicy)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		if r.Method == http.MethodGet && r.URL.Path == "/healthz" {
			h.Set("Content-Type", "text/plain; charset=utf-8")
			h.Set("Cache-Control", "no-store")
			_, _ = io.WriteString(w, "ok")
			return
		}
		protected.ServeHTTP(w, r)
	})
}

// RunServe loads every config source and returns the first error before it listens. On cancel of ctx it drains
// in-flight requests for up to 5 s.
func RunServe(ctx context.Context, getenv func(string) string, version string, d deps) error {
	// The server-lifetime context is not derived from ctx: ctx is cancelled first and must not abort fetches before the drain.
	srvCtx, cancelSrv := context.WithCancel(context.Background())
	defer cancelSrv()

	cfg, err := LoadServeConfig(getenv)
	if err != nil {
		return err
	}
	team, aud, err := LoadAccessEnv(cfg.AccessDir)
	if err != nil {
		return err
	}
	v, err := platform.NewAccessVerifier(srvCtx, team, aud, d.AccessOptions...)
	if err != nil {
		return err
	}
	if d.FS == nil {
		return errors.New("config: no host file system")
	}
	hc, err := hostfs.LoadPortalConfig(d.FS)
	if err != nil {
		return err
	}
	logf := func(s string) { log.Printf("admin-portal: %s", s) }
	copts := append([]cfgroup.Option{cfgroup.WithLog(logf)}, d.CFOptions...)
	aopts := append([]adminset.Option{adminset.WithBaseContext(srvCtx), adminset.WithLog(logf)}, d.AdminOptions...)
	set := adminset.New(cfgroup.NewClient(hc.Token, copts...), hc.AccountID, hc.AdminGroupID, aopts...)

	s := &Server{verifier: v, adminset: set, domain: cfg.Domain}
	var handler http.Handler = s.Handler()
	if d.WrapHandler != nil {
		handler = d.WrapHandler(handler)
	}
	srv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      writeTimeout,
		IdleTimeout:       60 * time.Second,
	}
	ln := d.Listener
	if ln == nil {
		ln, err = net.Listen("tcp", cfg.Addr)
		if err != nil {
			return err
		}
	}
	errc := make(chan error, 1)
	go func() { errc <- srv.Serve(ln) }()
	log.Printf("admin-portal: serve start version=%s addr=%s", version, ln.Addr())
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
		log.Printf("admin-portal: serve stopping")
		if d.BeforeCancelSrv != nil {
			d.BeforeCancelSrv()
		}
		cancelSrv()
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdown); err != nil {
			_ = srv.Close()
			return fmt.Errorf("shutdown: %w", err)
		}
		return nil
	}
}

// RunHealthcheck succeeds when PORTAL_HEALTHZ_URL (default http://127.0.0.1:8080/healthz) answers 200.
func RunHealthcheck(ctx context.Context, getenv func(string) string) error {
	url := def(getenv, "PORTAL_HEALTHZ_URL", "http://127.0.0.1:8080/healthz")
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("GET /healthz: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("/healthz answered %d", resp.StatusCode)
	}
	return nil
}
