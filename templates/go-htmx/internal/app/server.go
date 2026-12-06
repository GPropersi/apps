// Package app is the template's server: the server-rendered pages and fragments, the jobs wiring, the embedded static
// files and the startup sequence.
package app

import (
	"context"
	"io/fs"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"gopkg.in/yaml.v3"

	tmplgohtmx "github.com/gpropersi/apps/apps/tmplgohtmx"
	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/app/db"
	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/platform"
)

const cspValue = "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'"

// Enqueuer queues a background job (platform.Enqueuer satisfies it).
type Enqueuer interface {
	Enqueue(ctx context.Context, job string, payload any) (string, error)
	// EnqueueUnique queues the job at most once per key within ttl; it returns enqueued=false (and no error) when
	// the key already exists.
	EnqueueUnique(ctx context.Context, job, key string, payload any, ttl time.Duration) (id string, enqueued bool, err error)
}

// Server holds what the HTTP handlers need.
//
// Edge note: Cloudflare's Traefik errors middleware replaces 502-504 bodies with the platform down page, so this
// server answers its own failures with 4xx or 500 and never with 502, 503 or 504.
type Server struct {
	Store   db.Querier
	Queue   Enqueuer
	Jobs    http.Handler
	Static  fs.FS
	Logger  *slog.Logger
	Auth    func(http.Handler) http.Handler // answers 401 unless the request carries a valid identity
	EmailOf func(*http.Request) (string, bool)

	// Phone notifications. The notify routes exist only when NotifsEnabled (app.yaml `notifs: true`); Notifs nil means
	// every notify call answers notify_unavailable.
	Tx            Transactor
	Notifs        platform.Notifier
	NotifsAppID   string
	NotifsEnabled bool
	NotifsName    string           // the app name from app.yaml, shown on the setup page
	Now           func() time.Time // nil means time.Now; read only through now()

	statusRenders statusSeq // the status-region render counter (notes.go statusText)

	limiterOnce sync.Once
	limiter     *platform.TestLimiter

	memberLimiterOnce sync.Once
	memberLimiter     *platform.WindowLimiter

	// AppYAML overrides the embedded app.yaml the display name is read from (tests set it; nil means the embedded one).
	AppYAML     []byte
	displayOnce sync.Once
	display     string
}

// Handler builds the router. Security headers and request logging wrap every response, including 401, 404 and 405.
// Everything except /healthz and /_jobs/* is behind s.Auth, unknown paths and wrong methods included.
func (s *Server) Handler() http.Handler {
	r := chi.NewRouter()
	r.Use(s.securityHeaders, s.requestLog)

	healthz := func(w http.ResponseWriter, _ *http.Request) { plain(w, http.StatusOK, "ok") }
	r.Get("/healthz", healthz)
	r.Head("/healthz", healthz)
	r.Handle("/_jobs/*", s.Jobs)

	static := staticHandler{files: s.Static}
	serveStatic := func(w http.ResponseWriter, r *http.Request) { static.serve(w, r, chi.URLParam(r, "*")) }
	r.With(s.Auth).Get("/static/*", serveStatic)
	r.With(s.Auth).Head("/static/*", serveStatic)
	r.With(s.Auth, noStore, s.recordMember).Get("/", s.handleIndex)
	r.With(s.Auth, noStore, s.recordMember).Head("/", s.handleIndex)
	r.With(s.Auth, noStore, s.recordMember).Get("/notes", s.handleNotesList)
	// The guard runs before recordMember: a refused request never touches the database.
	r.With(s.Auth, noStore, s.formGuard, s.recordMember).Post("/notes", s.handleNoteCreate)

	r.With(s.Auth, noStore, s.formGuard, s.recordMember).Post("/tasks", s.handleTaskEnqueue)
	r.With(s.Auth, noStore, s.recordMember).Get("/members", s.handleSearchMembers)

	if s.NotifsEnabled {
		// Every notify POST: the guard, then requireHX (400 without JavaScript), both before recordMember so a refused
		// request never touches the database.
		post := func(h http.HandlerFunc, path string) {
			r.With(s.Auth, noStore, s.formGuard, requireHX, s.recordMember).Post(path, h)
		}
		r.With(s.Auth, noStore, s.recordMember).Get("/notify", s.handleNotify)
		r.With(s.Auth, noStore, s.recordMember).Get("/notify/ntfy/reset-confirm", s.handleNtfyResetConfirm)
		post(s.handleNtfy, "/notify/ntfy")
		post(s.handleNtfyReset, "/notify/ntfy/reset")
		post(s.handleNtfyTest, "/notify/ntfy/test")
		r.With(s.Auth, noStore, s.recordMember).Get("/notify/destinations/{id}/remove-confirm", s.handleDestinationRemoveConfirm)
		post(s.handleDestinationCreate, "/notify/destinations")
		post(s.handleDestinationCheck, "/notify/destinations/{id}/check")
		post(s.handleDestinationTest, "/notify/destinations/{id}/test")
		post(s.handleDestinationDelete, "/notify/destinations/{id}/remove")
	}

	r.NotFound(noStore(s.Auth(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		plain(w, http.StatusNotFound, "not found")
	}))).ServeHTTP)
	r.MethodNotAllowed(noStore(s.Auth(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("Allow", allowedMethods(r, req.URL.Path))
		plain(w, http.StatusMethodNotAllowed, "method not allowed")
	}))).ServeHTTP)
	return r
}

// allowedMethods lists the methods the router has a handler for at path, for the 405 Allow header.
func allowedMethods(r chi.Routes, path string) string {
	var out string
	for _, m := range []string{http.MethodGet, http.MethodHead, http.MethodPost} {
		if r.Match(chi.NewRouteContext(), m, path) {
			if out != "" {
				out += ", "
			}
			out += m
		}
	}
	return out
}

func (s *Server) securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", cspValue)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "same-origin")
		next.ServeHTTP(w, r)
	})
}

// displayName is the app's display_name from app.yaml, read once per Server (name when display_name is empty, and a
// generic label when app.yaml cannot be parsed, which the startup sequence has already reported).
func (s *Server) displayName() string {
	s.displayOnce.Do(func() {
		raw := s.AppYAML
		if raw == nil {
			raw = tmplgohtmx.AppYAML
		}
		var meta struct {
			Name        string `yaml:"name"`
			DisplayName string `yaml:"display_name"`
		}
		s.display = "App"
		if err := yaml.Unmarshal(raw, &meta); err != nil {
			return
		}
		if name := strings.TrimSpace(meta.DisplayName); name != "" {
			s.display = name
		} else if name := strings.TrimSpace(meta.Name); name != "" {
			s.display = name
		}
	})
	return s.display
}

// handleIndex renders the full page.
func (s *Server) handleIndex(w http.ResponseWriter, r *http.Request) {
	s.writePage(w, r, http.StatusOK, s.buildPage(r))
}
