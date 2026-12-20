package main

import (
	"bytes"
	_ "embed"
	"errors"
	"html/template"
	"io"
	"log"
	"net/http"

	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
	"github.com/gpropersi/apps/platform/access/internal/platform"
)

//go:embed templates/page.html
var pageSource string

//go:embed static/portal.css
var portalCSS string

var pageTemplate = template.Must(template.New("page").Parse(pageSource))

// Page kinds. The template switches on them.
const (
	kindList        = "list"
	kindForbidden   = "forbidden"
	kindUnavailable = "unavailable"
)

type pageData struct {
	Kind           string
	Heading        string
	Email          string
	StatusURL      string
	ShowStatusLink bool

	// List page only.
	Rows       []memberRow
	Count      int
	Warnings   []string
	ReadFailed bool
	// AlertTitle and AlertBody render a role=alert block right after the empty #result live region.
	AlertTitle string
	AlertBody  string
	// AddEmail re-fills the Add input.
	AddEmail string
}

// memberRow is one member of the group; Admin and Self rows cannot be removed here.
type memberRow struct {
	Email string
	Admin bool
	Self  bool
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

// readFailure maps a failed member-group read to the alert title and the HTTP-status class for the log. A Cloudflare
// 401 or 403 means the token is refused, 404 a missing group, anything else (other statuses, transport, timeout,
// unparseable) an unreachable Cloudflare.
func readFailure(err error) (title, class string) {
	var api *cfgroup.APIError
	if errors.As(err, &api) {
		switch api.Status {
		case http.StatusUnauthorized, http.StatusForbidden:
			return "Cloudflare refused the portal's token.", "refused"
		case http.StatusNotFound:
			return "The member group was not found.", "not-found"
		}
	}
	return "Couldn't reach Cloudflare.", "unreachable"
}

const readFailureBody = "The member list was left unchanged. Try again in a minute; if it keeps failing, use the CLI."

// list serves the member list. It is reached only after RequireAccess and RequireAdmin.
func (s *Server) list(w http.ResponseWriter, r *http.Request) {
	id, ok := platform.IdentityFrom(r.Context())
	if !ok {
		platform.WriteSignInRequired(w)
		return
	}
	base := pageData{Kind: kindList, Heading: "Access members", Email: id.Email, StatusURL: s.statusURL(), ShowStatusLink: true}

	g, err := s.client.Get(r.Context(), s.cfg.AccountID, s.cfg.GroupID)
	if err != nil {
		title, class := readFailure(err)
		var api *cfgroup.APIError
		status, codes := 0, []int(nil)
		if errors.As(err, &api) {
			status, codes = api.Status, api.Codes
		}
		log.Printf("admin-portal: member list read failed class=%s status=%d codes=%v", class, status, codes)
		base.ReadFailed, base.AlertTitle, base.AlertBody = true, title, readFailureBody
		renderPage(w, http.StatusBadGateway, base)
		return
	}
	admins, err := s.adminset.Admins(r.Context())
	if err != nil {
		// Same as RequireAdmin: an admin list that cannot be read denies.
		log.Printf("admin-portal: admin list for the member page failed: %v", err)
		s.pages().Unavailable(w, id.Email)
		return
	}
	isAdmin := make(map[string]bool, len(admins))
	for _, a := range admins {
		isAdmin[a] = true
	}
	self, _ := cfgroup.NormalizeEmail(id.Email)

	emails := cfgroup.Emails(g)
	base.Rows = make([]memberRow, 0, len(emails))
	for _, e := range emails {
		base.Rows = append(base.Rows, memberRow{Email: e, Admin: isAdmin[e], Self: self != "" && e == self})
	}
	base.Count = len(emails)
	base.Warnings = cfgroup.Warnings(g)
	renderPage(w, http.StatusOK, base)
}

func serveCSS(w http.ResponseWriter, _ *http.Request) {
	h := w.Header()
	h.Set("Content-Type", "text/css; charset=utf-8")
	h.Set("Cache-Control", "no-cache")
	_, _ = io.WriteString(w, portalCSS)
}
