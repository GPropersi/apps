package main

import (
	"bytes"
	_ "embed"
	"html/template"
	"io"
	"log"
	"net/http"

	"github.com/gpropersi/apps/platform/access/internal/platform"
)

//go:embed templates/page.html
var pageSource string

//go:embed static/portal.css
var portalCSS string

var pageTemplate = template.Must(template.New("page").Parse(pageSource))

// Page kinds. The template switches on them.
const (
	kindSignedIn    = "signed-in"
	kindForbidden   = "forbidden"
	kindUnavailable = "unavailable"
)

type pageData struct {
	Kind           string
	Heading        string
	Email          string
	StatusURL      string
	ShowStatusLink bool
}

// renderPage renders into a buffer first so a template error is a clean 500 instead of a half-written page.
func renderPage(w http.ResponseWriter, status int, d pageData) {
	var buf bytes.Buffer
	if err := pageTemplate.Execute(&buf, d); err != nil {
		log.Printf("admin-portal: render failed kind=%s: %v", d.Kind, err)
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = io.WriteString(w, "internal error")
		return
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	if status == http.StatusServiceUnavailable {
		h.Set("Retry-After", "60")
	}
	w.WriteHeader(status)
	_, _ = w.Write(buf.Bytes())
}

func (s *Server) statusURL() string { return "https://status." + s.domain + "/" }

// pages is the set of denial pages RequireAdmin needs.
func (s *Server) pages() platform.DenyPages {
	return platform.DenyPages{
		Forbidden: func(w http.ResponseWriter, email string) {
			renderPage(w, http.StatusForbidden, pageData{Kind: kindForbidden, Heading: "Not an admin", Email: email, StatusURL: s.statusURL()})
		},
		Unavailable: func(w http.ResponseWriter, email string) {
			renderPage(w, http.StatusServiceUnavailable, pageData{Kind: kindUnavailable, Heading: "Admin check unavailable", Email: email, StatusURL: s.statusURL()})
		},
	}
}

// signedIn serves the admin's page. It is reached only after RequireAccess and RequireAdmin.
func (s *Server) signedIn(w http.ResponseWriter, r *http.Request) {
	id, ok := platform.IdentityFrom(r.Context())
	if !ok {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, platform.SignInRequired)
		return
	}
	renderPage(w, http.StatusOK, pageData{Kind: kindSignedIn, Heading: "Access members", Email: id.Email, StatusURL: s.statusURL(), ShowStatusLink: true})
}

func serveCSS(w http.ResponseWriter, _ *http.Request) {
	h := w.Header()
	h.Set("Content-Type", "text/css; charset=utf-8")
	h.Set("Cache-Control", "no-cache")
	_, _ = io.WriteString(w, portalCSS)
}
