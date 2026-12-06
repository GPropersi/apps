package app

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5/middleware"

	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/platform"
)

const (
	memberSearchLimit   = 60
	memberSearchWindow  = time.Minute
	recordMemberTimeout = 5 * time.Second

	// testCooldown is how long one person must wait between test sends to the same target.
	testCooldown = 30 * time.Second
)

// memberViewer is the viewer identity in the form the members table and the limiter use: trimmed and lower-cased. ok is
// false when there is no identity.
func (s *Server) memberViewer(r *http.Request) (string, bool) {
	email, ok := s.EmailOf(r)
	email = strings.ToLower(strings.TrimSpace(email))
	if !ok || email == "" {
		return "", false
	}
	return email, true
}

// notifyWriteTimeout bounds the notifs call plus local write of a phone mutation that runs detached from the request.
const notifyWriteTimeout = 30 * time.Second

// detached is a bounded context that outlives the request: used where an issued one-time password must not be lost
// because the client went away.
func (s *Server) detached(r *http.Request) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(r.Context()), notifyWriteTimeout)
}

// recordMember records the viewer in the members table on every authenticated page or fragment request (idempotent).
// A store error is logged without the email and never fails the request.
func (s *Server) recordMember(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if email, ok := s.memberViewer(r); ok {
			ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), recordMemberTimeout)
			if err := s.Store.RecordMember(ctx, email); err != nil {
				s.Logger.Error("record member failed", "class", errClass(err))
			}
			cancel()
		}
		next.ServeHTTP(w, r)
	})
}

// memberLimit is the per-viewer search limiter, created on first use with a late-bound clock.
func (s *Server) memberLimit() *platform.WindowLimiter {
	s.memberLimiterOnce.Do(func() {
		s.memberLimiter = platform.NewWindowLimiter(memberSearchLimit, memberSearchWindow, func() time.Time { return s.now() })
	})
	return s.memberLimiter
}

// now is the server clock; tests set Now.
func (s *Server) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// testLimiter is the per-person, per-target test-send cooldown, created on first use with a late-bound clock.
func (s *Server) testLimiter() *platform.TestLimiter {
	s.limiterOnce.Do(func() {
		s.limiter = platform.NewTestLimiter(testCooldown, func() time.Time { return s.now() })
	})
	return s.limiter
}

// errClass names an error's type for logs, which never carry the error text of a notify failure.
func errClass(err error) string { return fmt.Sprintf("%T", err) }

// noStore keeps a response (including 401) out of caches: it carries personal state and one-time secrets.
func noStore(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

// crossSite is true unless every Origin header is https://<Host> (or, in the dev build, a dev origin) and the browser
// did not mark the fetch cross-site. A request with no Origin header passes the Origin test. The comparison is exact
// and case-sensitive and assumes https with no port (browsers send a lower-case Origin, so a Host with upper-case
// letters is refused: fail closed); the dev build's extraOriginAllowed covers localhost.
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
					plain(ww, http.StatusInternalServerError, "internal error")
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

// plain writes a short text/plain reply: the 404/405/refusal writer. It never sets X-App-Fragment.
func plain(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, msg+"\n")
}
