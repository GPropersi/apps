package app

import (
	"errors"
	"net/http"

	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// handleWebPushKey relays whether the hub has browser push on. It always answers 200 with exactly one state: only the
// hub's own disabled answer and a missing Notifier are "disabled"; any failure to learn the state (5xx, timeout,
// unconfigured client, unreadable answer) is "unavailable", so the web can retry instead of hiding the feature.
func (s *Server) handleWebPushKey(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.ensureUser(w, r); !ok {
		return
	}
	if s.Notifs == nil {
		writeJSON(w, http.StatusOK, map[string]string{"state": "disabled"})
		return
	}
	key, err := s.Notifs.WebPushKey(r.Context())
	switch {
	case err == nil && key.State == platform.WebPushKeyEnabled:
		writeJSON(w, http.StatusOK, map[string]string{"state": "enabled", "public_key": key.PublicKey})
	case err == nil && key.State == platform.WebPushKeyDisabled:
		writeJSON(w, http.StatusOK, map[string]string{"state": "disabled"})
	default: // an error, or any state that is not explicitly enabled or disabled, fails closed to unavailable
		attrs := []any{"method", r.Method, "path", r.URL.Path, "step", "webpush_key"}
		var ne *platform.NotifsError
		switch {
		case errors.As(err, &ne):
			attrs = append(attrs, "status", ne.Status)
		case errors.Is(err, platform.ErrNotifsUnconfigured):
			attrs = append(attrs, "class", "unconfigured")
		case errors.Is(err, platform.ErrNotifsRetryable):
			attrs = append(attrs, "class", "retryable")
		default:
			attrs = append(attrs, "class", "unavailable")
		}
		s.Logger.Error("notify failed", attrs...)
		writeJSON(w, http.StatusOK, map[string]string{"state": "unavailable"})
	}
}
