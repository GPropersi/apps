package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/adminset"
	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
	"github.com/gpropersi/apps/platform/access/internal/hostfs"
	"github.com/gpropersi/apps/platform/access/internal/platform"
)

// contentSecurityPolicy is sent on every response.
const contentSecurityPolicy = "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'"

// referrerPolicy is sent on every response. It must not be no-referrer: under that policy a browser serializes the Origin
// of a same-origin form POST as "null" (Fetch spec; seen on iOS Safari), which the form guard refuses as cross-site.
// same-origin keeps the real Origin on our own POSTs and sends no referrer to any other site.
const referrerPolicy = "same-origin"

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
	// Listener, when set, is served instead of listening on ServeConfig.Addr.
	Listener net.Listener
	// WrapHandler, when set, wraps the finished handler (tests add a blocked route).
	WrapHandler func(http.Handler) http.Handler
	// LockPath and AuditPath, when set, replace the state-dir lock and audit files (tests only).
	LockPath  string
	AuditPath string
	// BeforeCancelSrv, when set, runs after the stop signal and before the server-lifetime context is cancelled.
	BeforeCancelSrv func()
}

// shutdownDrain is how long shutdown waits for in-flight requests, so a change under way finishes. It is above
// requestBudget, so the request budget (not the drain) ends a slow change.
const shutdownDrain = 13 * time.Second

// requestBudget bounds the whole authenticated request (JWKS fetch plus admin fetch); it sits below writeTimeout so
// the page is still delivered.
const requestBudget = 12 * time.Second

// Server is the portal's request handling state.
type Server struct {
	verifier *platform.AccessVerifier
	adminset *adminset.Set
	// client reads the member group (lock-free); cfg names it. fs is the host file system the review and confirm handlers
	// re-check the token against.
	client *cfgroup.Client
	cfg    hostfs.Config
	fs     hostfs.FS
	domain string
	// origin is the configured "https://admin." + domain the form guard compares Origin to.
	origin string
	// mut applies member changes (mutate.go).
	mut *mutator
	// logf receives the form guard's refusal lines; nil logs nothing (tests).
	logf func(string)
	// key signs the result tokens (32 random bytes per process).
	key []byte
	// budget overrides requestBudget when non-zero (tests only).
	budget time.Duration
	// life is the server-lifetime context; cancelling it ends every in-flight request's context. go-oidc detaches its
	// key fetch from the verifier's context (context.WithoutCancel), so this is what ends a stuck sign-in at shutdown.
	life context.Context
}

// Handler serves /healthz openly, /assets/portal.css behind RequireAccess, and everything else behind RequireAccess
// then RequireAdmin. All of it except /healthz runs under the request budget.
func (s *Server) Handler() http.Handler {
	inner := http.NewServeMux()
	inner.HandleFunc("GET /{$}", s.list)
	inner.HandleFunc("GET /add", s.expired)
	inner.HandleFunc("GET /rm", s.expired)
	inner.Handle("POST /add", formGuard(s.origin, s.logf, http.HandlerFunc(s.reviewAdd)))
	inner.Handle("POST /rm", formGuard(s.origin, s.logf, http.HandlerFunc(s.reviewRm)))
	inner.HandleFunc("GET /add/confirm", s.expired)
	inner.HandleFunc("GET /rm/confirm", s.expired)
	inner.Handle("POST /add/confirm", formGuard(s.origin, s.logf, http.HandlerFunc(s.confirmAdd)))
	inner.Handle("POST /rm/confirm", formGuard(s.origin, s.logf, http.HandlerFunc(s.confirmRm)))
	// DenyPages receive no request, so each admin-check wrapper is built with its own flags: GET and every other
	// method use the cached check; every POST re-reads the admins group (IsAdminFresh) and its denial pages say
	// nothing was changed (the confirm routes also point back to the list).
	cached := platform.RequireAdmin(s.adminset.IsAdmin, s.pages(false, false), inner)
	freshReview := platform.RequireAdmin(s.adminset.IsAdminFresh, s.pages(true, false), inner)
	freshConfirm := platform.RequireAdmin(s.adminset.IsAdminFresh, s.pages(true, true), inner)
	routed := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/assets/portal.css":
			serveCSS(w, r)
		case r.Method == http.MethodGet && r.URL.Path == "/assets/portal.js":
			serveJS(w, r)
		case r.Method != http.MethodPost:
			cached.ServeHTTP(w, r)
		case strings.HasSuffix(r.URL.Path, "/confirm"):
			freshConfirm.ServeHTTP(w, r)
		default:
			freshReview.ServeHTTP(w, r)
		}
	})
	budget := s.budget
	if budget <= 0 {
		budget = requestBudget
	}
	access := platform.RequireAccess(s.verifier, routed, platform.WithDenied(denyUnauthenticated))
	protected := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), budget)
		defer cancel()
		if s.life != nil {
			defer context.AfterFunc(s.life, cancel)()
		}
		access.ServeHTTP(w, r.WithContext(ctx))
	})

	// No ServeMux at the top: it answers an unclean path (//x, /a/../b) with an unauthenticated 301 before any auth runs.
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", contentSecurityPolicy)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", referrerPolicy)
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
// in-flight requests for up to shutdownDrain.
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
	client := cfgroup.NewClient(hc.Token, copts...)
	set := adminset.New(client, hc.AccountID, hc.AdminGroupID,
		adminset.WithBaseContext(srvCtx), adminset.WithLog(logf))

	key, err := newResultKey()
	if err != nil {
		return err
	}
	s := &Server{verifier: v, adminset: set, client: client, cfg: hc, fs: d.FS, mut: newMutator(client, hc, d.LockPath, d.AuditPath, logf), domain: cfg.Domain, origin: "https://admin." + cfg.Domain, key: key, life: srvCtx, logf: logf}
	handler := s.Handler()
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
		shutdown, cancel := context.WithTimeout(context.Background(), shutdownDrain)
		defer cancel()
		if err := srv.Shutdown(shutdown); err != nil {
			_ = srv.Close()
			return fmt.Errorf("shutdown: %w", err)
		}
		return nil
	}
}

// RunHealthcheck succeeds when PORTAL_HEALTHZ_URL answers 200. When unset, the
// URL is http://127.0.0.1:<port>/healthz with the port taken from PORTAL_ADDR (default :8080).
func RunHealthcheck(ctx context.Context, getenv func(string) string) error {
	port := "8080"
	if _, p, err := net.SplitHostPort(def(getenv, "PORTAL_ADDR", ":8080")); err == nil && p != "" {
		port = p
	}
	url := def(getenv, "PORTAL_HEALTHZ_URL", "http://127.0.0.1:"+port+"/healthz")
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
