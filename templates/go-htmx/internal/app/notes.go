package app

import (
	"context"
	"net/http"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/app/db"
	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/app/views"
	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/platform"
)

const (
	maxTextRunes = 200
	timeLayout   = "Jan 2, 2006, 3:04 PM MST"
	listFailed   = "Something went wrong on our side. Try again in a minute."
)

// statusSeq counts status renders on one Server (a field of the Server, never package-level).
type statusSeq struct{ n atomic.Uint64 }

// statusText makes a repeated identical status message re-announce: the first render on a Server has no suffix, the
// second an invisible U+200B, then alternating. Shared by every status region and every user (best effort).
func (s *Server) statusText(msg string) string {
	if (s.statusRenders.n.Add(1)-1)%2 == 1 {
		return msg + "\u200b"
	}
	return msg
}

// validNoteText trims the text and checks 1-200 runes with no NUL (Postgres text cannot hold NUL).
func validNoteText(raw string) (string, bool) {
	text := strings.TrimSpace(raw)
	if n := utf8.RuneCountInString(text); n < 1 || n > maxTextRunes || strings.ContainsRune(text, 0) {
		return "", false
	}
	return text, true
}

// noteViews maps stored rows to view models, with times in the schedule zone (UTC if the zone cannot load, which the
// startup sequence has already reported).
func (s *Server) noteViews(rows []db.Item) []views.NoteView {
	loc, err := platform.ScheduleZone()
	if err != nil {
		loc = time.UTC
	}
	out := make([]views.NoteView, 0, len(rows))
	for _, row := range rows {
		t := row.CreatedAt.Time
		out = append(out, views.NoteView{
			Text: row.Text, By: row.CreatedBy,
			Datetime: t.UTC().Format(time.RFC3339), Label: t.In(loc).Format(timeLayout),
		})
	}
	return out
}

// loadNotes reads the newest notes; on a store error it logs and reports listError.
func (s *Server) loadNotes(ctx context.Context) (notes []views.NoteView, listError bool) {
	rows, err := s.Store.ListItems(ctx)
	if err != nil {
		s.Logger.Error("list notes failed", "class", errClass(err))
		return nil, true
	}
	return s.noteViews(rows), false
}

// buildPage is the full page's view model: the viewer and the notes (a list error still renders the page).
func (s *Server) buildPage(r *http.Request) views.Page {
	email, _ := s.EmailOf(r)
	notes, listError := s.loadNotes(r.Context())
	page := views.Page{
		Title: s.displayName(), Email: email,
		Notes: views.NotesSection{Notes: notes, ListError: listError},
		Phone: s.phoneSection(r),
	}
	if r.Method == http.MethodGet && r.URL.Query().Get("queued") == "1" { // the no-JS queued state; any other value is ignored
		page.Task = views.TaskSection{Queued: true, Status: s.statusText(views.TaskQueuedText)}
	}
	return page
}

// handleNotesList answers GET /notes: the list region plus a "Notes refreshed." status. A store failure is a
// retargeted list-error fragment (that region is the list, so nothing else is lost). ?status=task puts the status in
// #task-status (the task section's Refresh notes button); any other value behaves as plain.
func (s *Server) handleNotesList(w http.ResponseWriter, r *http.Request) {
	notes, listError := s.loadNotes(r.Context())
	if listError {
		s.fragmentError(w, r, http.StatusInternalServerError, "#notes-region", views.NotesRegion(nil, true))
		return
	}
	s.fragment(w, r, views.NotesRefreshed(notes, false, s.statusText("Notes refreshed."), r.URL.Query().Get("status") == "task"))
}

// handleNoteCreate answers POST /notes (behind formGuard, which parsed the form): htmx gets the new list plus
// out-of-band resets, a plain form post gets 303 back to /. Errors follow "Error responses" in the plan.
func (s *Server) handleNoteCreate(w http.ResponseWriter, r *http.Request) {
	email, ok := s.memberViewer(r) // same identity form as tasks and the members table
	if !ok {
		plain(w, http.StatusUnauthorized, "unauthenticated") // unreachable behind Auth; fail closed anyway
		return
	}
	raw := r.PostForm.Get("text")
	text, valid := validNoteText(raw)
	if !valid {
		if isHX(r) {
			s.fragmentError(w, r, http.StatusUnprocessableEntity, "#add-alert", views.NoteFieldErrorFragment(raw))
			return
		}
		s.fullPageError(w, r, http.StatusUnprocessableEntity, func(p *views.Page) {
			p.Notes.Value, p.Notes.FieldError, p.Notes.Autofocus = raw, true, true
		})
		return
	}
	if _, err := s.Store.CreateItem(r.Context(), db.CreateItemParams{Text: text, CreatedBy: email, Source: "user"}); err != nil {
		s.Logger.Error("create note failed", "class", errClass(err))
		if isHX(r) {
			s.fragmentError(w, r, http.StatusInternalServerError, "#add-alert", views.AddAlertFragment(listFailed))
			return
		}
		s.fullPageError(w, r, http.StatusInternalServerError, func(p *views.Page) { p.Notes.AddAlert = listFailed })
		return
	}
	if !isHX(r) {
		http.Redirect(w, r, "/", http.StatusSeeOther)
		return
	}
	notes, listError := s.loadNotes(r.Context())
	s.fragment(w, r, views.NoteAdded(notes, listError, s.statusText("Note added.")))
}
