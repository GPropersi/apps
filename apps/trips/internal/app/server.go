// Package app is the Trips server: the JSON API, the jobs wiring, the embedded SPA and the startup sequence.
package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"mime"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
	"github.com/gpropersi/apps/apps/trips/internal/platform"
)

const (
	maxBody = 4 << 10
	// maxItemBody is sized so any valid item fits under any JSON escaping: about 2570 runes of text at up to 12 bytes
	// each (escaped surrogate pairs) plus a 2000-byte link at up to 6 bytes per byte is under 64 KiB.
	maxItemBody = 64 << 10
	cspValue    = "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'"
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

	// Phone notifications. The notify routes exist only when NotifsEnabled (app.yaml `notifs: true`); Notifs nil means
	// every notify call answers notify_unavailable.
	Tx            Transactor
	Notifs        platform.Notifier
	NotifsAppID   string
	NotifsEnabled bool
	NotifsName    string           // the app name from app.yaml, shown on the setup page
	Now           func() time.Time // nil means time.Now; read only through now()

	Trips *tripService // the only path to trip reads and writes
	Items *itemService // the only path to custom type and item reads and writes

	Members *memberService // the only path to a trip's member writes (owner only)
	Ideas   *ideaService   // the only path to idea writes

	Choices *choiceService // the only path to choice writes

	Todos *todoService // the only path to to-do writes

	limiterOnce sync.Once
	limiter     *platform.TestLimiter

	memberLimiterOnce sync.Once
	memberLimiter     *platform.WindowLimiter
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
		api.NotFound(func(w http.ResponseWriter, _ *http.Request) { writeError(w, http.StatusNotFound, "not_found") })
		api.MethodNotAllowed(func(w http.ResponseWriter, _ *http.Request) {
			writeError(w, http.StatusMethodNotAllowed, "method_not_allowed")
		})
		if s.NotifsEnabled { // fail closed: without the flag these paths fall to the JSON 404
			api.Get("/notify/destinations", s.handleListDestinations)
			api.With(s.stateChanging).Post("/notify/destinations", s.handleDestinationCreate)
			api.With(s.stateChanging).Post("/notify/destinations/{id}/check", s.handleDestinationCheck)
			api.With(s.stateChanging).Post("/notify/destinations/{id}/test", s.handleDestinationTest)
			api.With(s.stateChanging).Delete("/notify/destinations/{id}", s.handleDestinationDelete)
			api.With(s.stateChanging).Post("/notify/ntfy", s.handleNtfy)
			api.With(s.stateChanging).Post("/notify/ntfy/reset", s.handleNtfyReset)
			api.With(s.stateChanging).Post("/notify/ntfy/test", s.handleNtfyTest)
		}
		api.Get("/me", s.handleMe)
		api.With(s.stateChanging).Patch("/settings", s.handleSettingsPatch)
		api.Get("/members", s.handleSearchMembers)
		api.Get("/trips", s.handleTripsList)
		api.With(s.stateChanging).Post("/trips", s.handleTripCreate)
		api.Get("/trips/{tripID}", s.handleTripGet)
		api.Get("/trips/{tripID}/view", s.handleTripView)
		api.With(s.stateChanging).Put("/trips/{tripID}", s.handleTripUpdate)
		api.With(s.stateChanging).Delete("/trips/{tripID}", s.handleTripDelete)
		api.With(s.stateChanging).Post("/trips/{tripID}/members", s.handleMemberAdd)
		api.With(s.stateChanging).Put("/trips/{tripID}/members", s.handleMemberSetRole)
		api.With(s.stateChanging).Delete("/trips/{tripID}/members", s.handleMemberRemove)
		api.Get("/trips/{tripID}/types", s.handleTypeList)
		api.With(s.stateChanging).Post("/trips/{tripID}/types", s.handleTypeCreate)
		api.With(s.stateChanging).Put("/trips/{tripID}/types/{typeID}", s.handleTypeUpdate)
		api.With(s.stateChanging).Delete("/trips/{tripID}/types/{typeID}", s.handleTypeDelete)
		api.Get("/trips/{tripID}/items", s.handleItemList)
		api.With(s.stateChangingItems).Post("/trips/{tripID}/items", s.handleItemCreate)
		api.With(s.stateChangingItems).Put("/trips/{tripID}/items/{itemID}", s.handleItemUpdate)
		api.With(s.stateChanging).Delete("/trips/{tripID}/items/{itemID}", s.handleItemDelete)
		api.With(s.stateChangingItems).Post("/trips/{tripID}/ideas", s.handleIdeaCreate)
		api.With(s.stateChangingItems).Put("/trips/{tripID}/ideas/{ideaID}", s.handleIdeaUpdate)
		api.With(s.stateChangingItems).Delete("/trips/{tripID}/ideas/{ideaID}", s.handleIdeaDelete)
		api.With(s.stateChangingItems).Post("/trips/{tripID}/ideas/{ideaID}/add-to-plan", s.handleIdeaAddToPlan)
		api.With(s.stateChangingItems).Post("/trips/{tripID}/items/{itemID}/undo-add-to-plan", s.handleItemUndoAddToPlan)
		api.With(s.stateChanging).Post("/trips/{tripID}/choices", s.handleChoiceCreate)
		api.With(s.stateChanging).Put("/trips/{tripID}/choices/{choiceID}", s.handleChoiceUpdate)
		api.With(s.stateChanging).Delete("/trips/{tripID}/choices/{choiceID}", s.handleChoiceDelete)
		api.With(s.stateChanging).Put("/trips/{tripID}/marks", s.handleMarkSet)
		api.With(s.stateChangingItems).Post("/trips/{tripID}/todos", s.handleTodoCreate)
		api.With(s.stateChangingItems).Put("/trips/{tripID}/todos/{todoID}", s.handleTodoUpdate)
		api.With(s.stateChanging).Delete("/trips/{tripID}/todos/{todoID}", s.handleTodoDelete)
		api.With(s.stateChanging).Put("/trips/{tripID}/todos/{todoID}/done", s.handleTodoDone)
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

// stateChanging guards the POST, PUT, PATCH and DELETE routes with the 4 KiB body cap (see writeGuard).
func (s *Server) stateChanging(next http.Handler) http.Handler { return writeGuard(maxBody, next) }

// stateChangingItems is stateChanging with the 64 KiB cap; the item create and update routes and every idea write use it
// (a 500-rune note can exceed 4 KiB once JSON-escaped).
func (s *Server) stateChangingItems(next http.Handler) http.Handler {
	return writeGuard(maxItemBody, next)
}

// writeGuard is the shared write guard: a foreign Origin or a cross-site fetch is 403, a body that is not JSON is 415 and
// a body over limit bytes is 413 (checked up front by Content-Length, and by the capped reader when the length is unknown).
func writeGuard(limit int64, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if crossSite(r) {
			writeError(w, http.StatusForbidden, "cross_site")
			return
		}
		if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
			writeError(w, http.StatusUnsupportedMediaType, "unsupported_media_type")
			return
		}
		if r.ContentLength > limit {
			writeError(w, http.StatusRequestEntityTooLarge, "too_large")
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, limit)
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

// email is the signed-in person's identity, trimmed and lower-cased once so every handler keys on the same form. It
// answers 401 when nothing is left.
func (s *Server) email(w http.ResponseWriter, r *http.Request) (string, bool) {
	email, ok := s.EmailOf(r)
	email = strings.ToLower(strings.TrimSpace(email))
	if !ok || email == "" {
		// Unreachable behind Auth; fail closed anyway.
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return "", false
	}
	return email, true
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	me := meJSON{Email: email, Notifs: s.NotifsEnabled}
	// Settings fail open like the phone section: a failed read answers the defaults and still 200.
	settings, err := s.settingsFor(r.Context(), email)
	if err != nil {
		s.Logger.Error("settings read failed", "class", errClass(err))
		settings = settingsJSON{ColorScheme: defaultColorScheme}
	}
	me.Settings = settings
	if s.NotifsEnabled {
		// The phone section is optional: a failed read never fails the app load; the web reads a missing phone as
		// "status unavailable".
		if p, err := s.phoneState(r.Context(), email); err != nil {
			s.Logger.Error("phone state read failed", "step", "me", "class", errClass(err))
		} else {
			me.Phone = &p
		}
	}
	writeJSON(w, http.StatusOK, me)
}

// readBody reads the capped request body. tooLarge is true when the cap was hit; any other read error yields whatever
// was read (the caller's JSON parse then rejects it).
func readBody(r *http.Request) (body []byte, tooLarge bool) {
	body, err := io.ReadAll(r.Body)
	var mbe *http.MaxBytesError
	if errors.As(err, &mbe) {
		return nil, true
	}
	return body, false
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
