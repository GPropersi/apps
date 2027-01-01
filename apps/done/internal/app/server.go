// Package app is the template's server: the JSON API, the jobs wiring, the embedded SPA and the startup sequence.
package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"mime"
	"net/http"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
	"github.com/gpropersi/apps/apps/done/internal/platform"
)

const (
	maxBody  = 4 << 10
	cspValue = "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'"
)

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

	Tx  Transactor
	Now func() time.Time // nil means time.Now; read only through now()

	memberLimiterOnce sync.Once
	memberLimiter     *platform.WindowLimiter

	exportLimiterOnce sync.Once
	exportLimiter     *platform.WindowLimiter
}

// Handler builds the router. Security headers and request logging wrap every response, including 401, 404, 405 and 413.
func (s *Server) Handler() http.Handler {
	r := chi.NewRouter()
	r.Use(s.securityHeaders, s.requestLog)

	healthz := func(w http.ResponseWriter, _ *http.Request) { plain(w, http.StatusOK, "ok") }
	r.Get("/healthz", healthz)
	r.Head("/healthz", healthz)
	r.Handle("/_jobs/*", s.Jobs)

	r.Route("/api", func(api chi.Router) {
		api.Use(noStore, s.Auth, s.recordMember)
		write := api.With(s.stateChanging)
		api.NotFound(func(w http.ResponseWriter, _ *http.Request) { writeError(w, http.StatusNotFound, "not_found") })
		api.MethodNotAllowed(func(w http.ResponseWriter, _ *http.Request) {
			writeError(w, http.StatusMethodNotAllowed, "method_not_allowed")
		})
		api.Get("/me", s.handleMe)
		api.Get("/members", s.handleSearchMembers)
		api.Get("/settings", s.handleGetSettings)
		write.Patch("/settings", s.handlePatchSettings)
		api.Get("/home", s.handleHome)
		api.Get("/items", s.handleListItems)
		write.Post("/items", s.handleCreateItem)
		api.Get("/items/{id}", s.handleGetItem)
		api.Get("/items/{id}/stats", s.handleItemStats)
		api.Get("/items/{id}/month", s.handleItemMonth)
		api.Get("/calendar", s.handleCalendar)
		api.Get("/export.csv", s.handleExport)
		write.Put("/items/{id}", s.handleUpdateItem)
		write.Delete("/items/{id}", s.handleLeaveItem)
		write.Put("/items/{id}/archive", s.handleArchiveItem)
		write.Put("/items/{id}/position", s.handleMoveItem)
		write.Put("/items/{id}/sharing", s.handleSetSharingMode)
		write.Post("/items/{id}/logs", s.handleLogWrite)
		api.Get("/items/{id}/members", s.handleListItemMembers)
		write.Post("/items/{id}/members", s.handleAddItemMember)
		write.Delete("/items/{id}/members", s.handleRemoveItemMember)
	})

	r.Handle("/*", spaHandler{files: s.Static})
	return r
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

// requestLog writes one line per request: method, path without the query, status and duration. No email, no headers.
// A panic is logged and answered 500 (never 502-504).
func (s *Server) requestLog(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		ww := middleware.NewWrapResponseWriter(w, r.ProtoMajor)
		defer func() {
			if p := recover(); p != nil {
				if p == http.ErrAbortHandler {
					panic(p) // net/http's silent-abort sentinel keeps its meaning
				}
				s.Logger.Error("request panicked", "method", r.Method, "path", r.URL.Path, "panic", p)
				if ww.Status() == 0 {
					writeError(ww, http.StatusInternalServerError, "internal")
				}
			}
			status := ww.Status()
			if status == 0 {
				status = http.StatusOK
			}
			s.Logger.Info("request", "method", r.Method, "path", r.URL.Path, "status", status,
				"duration_ms", time.Since(start).Milliseconds())
		}()
		next.ServeHTTP(ww, r)
	})
}

// stateChanging guards every write method (POST, PUT, PATCH, DELETE): a foreign Origin or a cross-site fetch is 403, a
// request without Content-Type: application/json is 415 (even a body-less write) and a body over 4 KiB is 413
// (checked up front by Content-Length, and by the capped reader when the length is unknown).
func (s *Server) stateChanging(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if crossSite(r) {
			writeError(w, http.StatusForbidden, "cross_site")
			return
		}
		if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
			writeError(w, http.StatusUnsupportedMediaType, "unsupported_media_type")
			return
		}
		if r.ContentLength > maxBody {
			writeError(w, http.StatusRequestEntityTooLarge, "too_large")
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxBody)
		next.ServeHTTP(w, r)
	})
}

// crossSite is true unless every Origin header is https://<Host> (or, in the dev build, a dev origin) and the browser
// did not mark the fetch cross-site. A request with no Origin header passes the Origin test.
func crossSite(r *http.Request) bool {
	if r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		return true
	}
	for _, origin := range r.Header.Values("Origin") {
		if origin != "https://"+r.Host && !extraOriginAllowed(origin, r.Host) {
			return true
		}
	}
	return false
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	email, ok := s.memberViewer(r)
	if !ok {
		// Unreachable behind Auth; fail closed anyway.
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}
	writeJSON(w, http.StatusOK, meJSON{Email: email})
}

// meJSON is the GET /api/me answer: the signed-in person's normalised email.
type meJSON struct {
	Email string `json:"email"`
}

// noStore keeps every /api response (including 401) out of caches: it carries personal state.
func noStore(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

// now is the server clock; tests set Now.
func (s *Server) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// errClass names an error's type for logs, which never carry the error text of a failure that may hold an identity.
func errClass(err error) string { return fmt.Sprintf("%T", err) }

// readBody reads the capped request body. tooLarge is true when the cap was hit; failed is true for any other read
// error, which callers answer as 400 invalid.
func readBody(r *http.Request) (body []byte, tooLarge, failed bool) {
	body, err := io.ReadAll(r.Body)
	var mbe *http.MaxBytesError
	if errors.As(err, &mbe) {
		return nil, true, false
	}
	if err != nil {
		return nil, false, true
	}
	return body, false, false
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	var buf bytes.Buffer
	if err := json.NewEncoder(&buf).Encode(v); err != nil {
		status = http.StatusInternalServerError
		buf.Reset()
		buf.WriteString(`{"error":"internal"}` + "\n")
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(buf.Bytes())
}

func writeError(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}
