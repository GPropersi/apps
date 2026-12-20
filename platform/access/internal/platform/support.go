// Package platform holds the admin portal's Cloudflare Access check. access.go is a byte-identical copy of
// templates/go-react/internal/platform/access.go (platform/lint/check-template-copies.sh enforces it); this file holds
// the two small declarations that copy needs from the template's config.go, plus the portal-specific middleware.
// There is no dev identity bypass in this build: access_dev.go and middleware.go are not copied.
package platform

import (
	"context"
	"errors"
	"log"
	"net/http"
	"regexp"
)

var teamRE = regexp.MustCompile(`^[a-z0-9-]+\.cloudflareaccess\.com$`)

// ConfigError names the key that is missing or invalid and why. It never carries the value.
type ConfigError struct {
	Key     string
	Problem string
}

func (e *ConfigError) Error() string { return "config: " + e.Key + " " + e.Problem }

// SignInRequired is the body of every 401: text only, no data.
const SignInRequired = "Sign-in required"

func WriteSignInRequired(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusUnauthorized)
	_, _ = w.Write([]byte(SignInRequired))
}

// RequireOption configures RequireAccess.
type RequireOption func(*requireConfig)

type requireConfig struct {
	denied func(w http.ResponseWriter, r *http.Request)
}

// WithDenied sets the writer for a missing or invalid JWT (the Verify-failure branch only; the budget-expired or
// cancelled denial stays plain text). It must write a 401 with no member data.
func WithDenied(f func(w http.ResponseWriter, r *http.Request)) RequireOption {
	return func(c *requireConfig) { c.denied = f }
}

// RequireAccess answers 401 "Sign-in required" with no data on any Verify error (a service token with no email is
// ReasonNoEmail and is a 401 too), and otherwise puts the validated Identity in the request context. Only the reason
// class is logged, never the token or the email.
func RequireAccess(v *AccessVerifier, next http.Handler, opts ...RequireOption) http.Handler {
	var cfg requireConfig
	for _, o := range opts {
		o(&cfg)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Verify runs in a goroutine so the request context bounds the JWKS fetch even though the key set was built
		// with the server-lifetime context. The buffered channel lets an abandoned goroutine end on its own.
		type outcome struct {
			id  Identity
			err error
		}
		ctx, token := r.Context(), r.Header.Get(accessHeader)
		res := make(chan outcome, 1)
		go func() {
			defer func() {
				if p := recover(); p != nil {
					res <- outcome{err: &AccessError{Reason: ReasonInvalid}}
				}
			}()
			id, err := v.Verify(ctx, token)
			res <- outcome{id, err}
		}()
		ctxDenied := func() {
			reason := "canceled"
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				reason = "budget"
			}
			log.Printf("admin-portal: access denied path=%q reason=%q", r.URL.Path, reason)
			WriteSignInRequired(w)
		}
		var id Identity
		var err error
		select {
		case o := <-res:
			id, err = o.id, o.err
		case <-ctx.Done():
			ctxDenied()
			return
		}
		if err != nil {
			if ctx.Err() != nil {
				ctxDenied()
				return
			}
			reason := ReasonInvalid
			if ae, ok := err.(*AccessError); ok {
				reason = ae.Reason
			}
			log.Printf("admin-portal: access denied path=%q reason=%q", r.URL.Path, reason)
			if cfg.denied != nil {
				cfg.denied(w, r)
				return
			}
			WriteSignInRequired(w)
			return
		}
		next.ServeHTTP(w, r.WithContext(withIdentity(r.Context(), id)))
	})
}

// AdminCheck reports whether the email belongs to an admin. Any error means the answer is unknown.
type AdminCheck func(ctx context.Context, email string) (bool, error)

// DenyPages renders the two denial pages. Forbidden is a real non-admin (403); Unavailable is an unknown answer (503).
type DenyPages struct {
	Forbidden, Unavailable func(w http.ResponseWriter, email string)
}

// errorClass names a failed admin check for the log: a classed error's own class first (even when it wraps a context
// error), then canceled for a bare context cancel or deadline, otherwise unknown. Never empty.
func errorClass(err error) string {
	var classed interface{ Class() string }
	if errors.As(err, &classed) {
		if c := classed.Class(); c != "" {
			return c
		}
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return "canceled"
	}
	return "unknown"
}

// RequireAdmin runs after RequireAccess. Only (true, nil) reaches next: false is the Forbidden page, any error the
// Unavailable page, and a missing identity (a wiring mistake) a 401. The log line never carries an email.
func RequireAdmin(check AdminCheck, pages DenyPages, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, ok := IdentityFrom(r.Context())
		if !ok {
			log.Printf("admin-portal: access denied path=%q reason=%q", r.URL.Path, "no identity")
			WriteSignInRequired(w)
			return
		}
		admin, err := check(r.Context(), id.Email)
		if err != nil {
			log.Printf("admin-portal: admin check failed path=%q class=%q", r.URL.Path, errorClass(err))
			pages.Unavailable(w, id.Email)
			return
		}
		if !admin {
			pages.Forbidden(w, id.Email)
			return
		}
		next.ServeHTTP(w, r)
	})
}
