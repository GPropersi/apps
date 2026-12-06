package app

import (
	"errors"
	"mime"
	"net/http"
)

// maxFormBody caps every form POST body.
const maxFormBody = 4 << 10

// formGuard guards every form POST route (never /_jobs/*). Fail closed, in go-react's stateChanging order:
//  1. an Origin header, when present, must be this site's own (always checked, whatever Sec-Fetch-Site says);
//  2. Sec-Fetch-Site must be same-origin, or absent with a passing Origin (both headers missing is refused);
//  3. the body must be application/x-www-form-urlencoded (415), so an oversized JSON body is 415, not 413;
//  4. the body is capped at 4 KiB (413), by Content-Length up front or by the capped reader for a chunked body.
//
// The guard parses the form itself: handlers read r.PostForm only and never parse the body. A refusal is a short
// text/plain reply without X-App-Fragment and never reaches the handler or the database.
func (s *Server) formGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if crossSite(r) || !sameOriginProven(r) {
			plain(w, http.StatusForbidden, "forbidden")
			return
		}
		if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/x-www-form-urlencoded" {
			plain(w, http.StatusUnsupportedMediaType, "unsupported media type")
			return
		}
		if r.ContentLength > maxFormBody {
			plain(w, http.StatusRequestEntityTooLarge, "too large")
			return
		}
		// ParseForm also parses the URL query; handlers read PostForm only, so a stray or malformed query must not
		// turn a valid body into a 400. Parse against a URL copy without the query.
		u := *r.URL
		u.RawQuery = ""
		r.URL = &u
		r.Body = http.MaxBytesReader(w, r.Body, maxFormBody)
		if err := r.ParseForm(); err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				plain(w, http.StatusRequestEntityTooLarge, "too large")
				return
			}
			plain(w, http.StatusBadRequest, "bad request")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// sameOriginProven is the positive half of the check (crossSite has already refused a foreign Origin or a cross-site
// fetch): Sec-Fetch-Site is same-origin, or it is absent and an Origin header was present. Both missing is false.
func sameOriginProven(r *http.Request) bool {
	switch r.Header.Get("Sec-Fetch-Site") {
	case "same-origin":
		return true
	case "":
		return len(r.Header.Values("Origin")) > 0
	default:
		return false
	}
}

// requireHX refuses a POST that did not come from htmx (JavaScript off) with a header-less 400 before any side effect.
// It is wired after formGuard.
func requireHX(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("HX-Request") != "true" {
			plain(w, http.StatusBadRequest, "JavaScript required")
			return
		}
		next.ServeHTTP(w, r)
	})
}
