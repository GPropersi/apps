package main

import (
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
)

// maxFormBody caps every form POST body.
const maxFormBody = 4 << 10

// plain writes a short text/plain, no-store refusal.
func plain(w http.ResponseWriter, status int, msg string) {
	h := w.Header()
	h.Set("Content-Type", "text/plain; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, msg)
}

// formGuard guards every form POST route (a port of templates/go-htmx's guard). Fail closed, in this order:
//  1. an Origin header, when present, must be origin (always checked, whatever Sec-Fetch-Site says);
//  2. Sec-Fetch-Site must be same-origin, or absent with a passing Origin (both headers missing is refused);
//  3. the body must be application/x-www-form-urlencoded (415), so an oversized JSON body is 415, not 413;
//  4. the body is capped at 4 KiB (413), by Content-Length up front or by the capped reader for a chunked body.
//
// origin is the configured "https://admin.<domain>", not r.Host. The guard parses the form itself: handlers read
// r.PostForm only and never parse the body. A refusal is a short text/plain no-store reply that never reaches the handler.
func formGuard(origin string, logf func(string), next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		refuse := func(status int, reason, msg string) {
			if logf != nil {
				origins := r.Header.Values("Origin")
				clipped := make([]string, len(origins))
				for i, o := range origins {
					clipped[i] = clipLog(o)
				}
				logf(fmt.Sprintf("form guard refused: %q %q status=%d reason=%s origin=%q sec-fetch-site=%q want-origin=%q content-type=%q",
					r.Method, r.URL.Path, status, reason, clipped, r.Header.Get("Sec-Fetch-Site"), origin, clipLog(r.Header.Get("Content-Type"))))
			}
			plain(w, status, msg)
		}
		if crossSite(r, origin) {
			refuse(http.StatusForbidden, "cross-site", "forbidden")
			return
		}
		if !sameOriginProven(r) {
			refuse(http.StatusForbidden, "same-origin-unproven", "forbidden")
			return
		}
		if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/x-www-form-urlencoded" {
			refuse(http.StatusUnsupportedMediaType, "content-type", "unsupported media type")
			return
		}
		if r.ContentLength > maxFormBody {
			refuse(http.StatusRequestEntityTooLarge, "content-length", "too large")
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
				refuse(http.StatusRequestEntityTooLarge, "body-too-large", "too large")
				return
			}
			refuse(http.StatusBadRequest, "body-parse", "bad request")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// maxLoggedHeader bounds each client-controlled header value written to the refusal log.
const maxLoggedHeader = 200

// clipLog cuts s to maxLoggedHeader bytes, appending "..." when it cut.
func clipLog(s string) string {
	if len(s) <= maxLoggedHeader {
		return s
	}
	return s[:maxLoggedHeader] + "..."
}

// crossSite is true for a cross-site fetch or any Origin header that is not exactly origin (every Origin header is checked).
func crossSite(r *http.Request, origin string) bool {
	if r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		return true
	}
	for _, o := range r.Header.Values("Origin") {
		if o != origin {
			return true
		}
	}
	return false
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
