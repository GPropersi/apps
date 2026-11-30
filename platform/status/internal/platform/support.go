// Package platform holds the status page's Cloudflare Access check. access.go is a byte-identical copy of
// templates/go-react/internal/platform/access.go (platform/lint/check-template-copies.sh enforces it); this file holds
// the two small declarations that copy needs from the template's config.go, plus the status-specific middleware.
// There is no dev identity bypass in this build: access_dev.go and middleware.go are not copied.
package platform

import (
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

// RequireAccess answers 401 "Sign-in required" with no data on any Verify error (a service token with no email is
// ReasonNoEmail and is a 401 too), and otherwise puts the validated Identity in the request context. Only the reason
// class is logged, never the token or the email.
func RequireAccess(v *AccessVerifier, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, err := v.Verify(r.Context(), r.Header.Get(accessHeader))
		if err != nil {
			reason := ReasonInvalid
			if ae, ok := err.(*AccessError); ok {
				reason = ae.Reason
			}
			log.Printf("status: access denied path=%q reason=%q", r.URL.Path, reason)
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(SignInRequired))
			return
		}
		next.ServeHTTP(w, r.WithContext(withIdentity(r.Context(), id)))
	})
}
