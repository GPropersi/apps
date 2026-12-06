package app

import (
	"errors"
	"net/http"

	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/app/views"
	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/platform"
)

// handleTaskEnqueue answers POST /tasks (behind formGuard, which parsed and ignored the body): it queues the add-note
// job. htmx gets the Refresh notes button plus the out-of-band status; a plain form post gets 303 to /?queued=1. A full
// queue is 429 and any other failure 500, both retargeted at #task-alert (no-JS: the full page with the same status).
func (s *Server) handleTaskEnqueue(w http.ResponseWriter, r *http.Request) {
	email, ok := s.memberViewer(r) // trimmed like /members: a whitespace-only identity is no identity
	if !ok {
		plain(w, http.StatusUnauthorized, "unauthenticated") // unreachable behind Auth; fail closed anyway
		return
	}
	_, err := s.Queue.Enqueue(r.Context(), "add-note", map[string]string{"by": email})
	status, msg := 0, "" // set only on a failure; a success carries no status here
	switch {
	case err == nil:
	case errors.Is(err, platform.ErrQueueFull):
		s.Logger.Warn("enqueue refused: queue full", "job", "add-note")
		status, msg = http.StatusTooManyRequests, views.TaskQueueFullText
	default:
		s.Logger.Error("enqueue failed", "job", "add-note", "class", errClass(err))
		status, msg = http.StatusInternalServerError, views.TaskFailedText
	}
	if msg != "" {
		if isHX(r) {
			s.fragmentError(w, r, status, "#task-alert", views.TaskAlertFragment(msg))
			return
		}
		s.fullPageError(w, r, status, func(p *views.Page) { p.Task.Alert = msg })
		return
	}
	if !isHX(r) {
		http.Redirect(w, r, "/?queued=1", http.StatusSeeOther)
		return
	}
	s.fragment(w, r, views.TaskQueued(s.statusText(views.TaskQueuedText)))
}
