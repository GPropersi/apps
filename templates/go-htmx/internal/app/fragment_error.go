package app

import (
	"net/http"

	"github.com/a-h/templ"

	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/app/views"
)

// isHX is true for an htmx request.
func isHX(r *http.Request) bool { return r.Header.Get("HX-Request") == "true" }

// fragment writes a successful fragment: X-App-Fragment (app.js swaps only replies that carry it) and Vary.
func (s *Server) fragment(w http.ResponseWriter, r *http.Request, body templ.Component) {
	s.writeFragment(w, r, http.StatusOK, "", body)
}

// fragmentError writes a server-side fragment error: X-App-Fragment, HX-Retarget at the section's persistent region
// and HX-Reswap innerHTML, so the message never replaces a form, list or phone rows. body may be an empty component (a
// field-error 422 holds only out-of-band elements and leaves the retargeted alert region empty).
func (s *Server) fragmentError(w http.ResponseWriter, r *http.Request, status int, retarget string, body templ.Component) {
	s.writeFragment(w, r, status, retarget, body)
}

func (s *Server) writeFragment(w http.ResponseWriter, r *http.Request, status int, retarget string, body templ.Component) {
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Add("Vary", "HX-Request")
	h.Set("X-App-Fragment", "1")
	// The retarget headers are for htmx only: a direct navigation gets the bare fragment without them.
	if retarget != "" && isHX(r) {
		h.Set("HX-Retarget", retarget)
		h.Set("HX-Reswap", "innerHTML")
	}
	w.WriteHeader(status)
	if err := body.Render(r.Context(), w); err != nil {
		s.Logger.Error("render fragment failed", "class", errClass(err))
	}
}

// fullPageError answers a no-JS failure: the full page (the GET / layout) with the same status. mutate puts the message
// in the section's alert region (or, for a field error, the field's message container with the value kept).
func (s *Server) fullPageError(w http.ResponseWriter, r *http.Request, status int, mutate func(*views.Page)) {
	page := s.buildPage(r)
	if mutate != nil {
		mutate(&page)
	}
	s.writePage(w, r, status, page)
}

// writePage renders the full page with the given status.
func (s *Server) writePage(w http.ResponseWriter, r *http.Request, status int, page views.Page) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Add("Vary", "HX-Request")
	w.WriteHeader(status)
	if err := views.Layout(page).Render(r.Context(), w); err != nil {
		s.Logger.Error("render page failed", "class", errClass(err))
	}
}
