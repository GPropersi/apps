package app

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"github.com/a-h/templ"
	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/app/db"
	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/app/views"
	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/platform"
)

// phoneState is one person's phone state as the store holds it.
type phoneState struct {
	ntfyUserID   string // empty when not set up
	destinations []db.ListDestinationsRow
}

// readPhoneState reads one person's phone state. A person with no notifs_users row is simply not set up.
func (s *Server) readPhoneState(ctx context.Context, email string) (phoneState, error) {
	var p phoneState
	if id, err := s.Store.GetNtfyUserID(ctx, email); err == nil {
		p.ntfyUserID = id
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return phoneState{}, fmt.Errorf("ntfy user: %w", err)
	}
	rows, err := s.Store.ListDestinations(ctx, email)
	if err != nil {
		return phoneState{}, fmt.Errorf("destinations: %w", err)
	}
	p.destinations = rows
	return p, nil
}

// destinationView maps a stored row to its view model: label, kind and the 3-character hint, never the address.
func destinationView(id int64, kind, label, hint string, stale bool) views.DestinationView {
	return views.DestinationView{ID: id, Kind: kind, Label: label, Hint: hint, Stale: stale}
}

// phoneBody maps the state to the view model. collapsed hides the setup panel; the person's setup link is built from
// the stored ntfy id.
func (s *Server) phoneBody(p phoneState, collapsed bool) views.PhoneBody {
	b := views.PhoneBody{SetUp: p.ntfyUserID != "", Collapsed: collapsed}
	if b.SetUp {
		b.SetupURL = s.setupURL(p.ntfyUserID)
	}
	for _, d := range p.destinations {
		b.Destinations = append(b.Destinations, destinationView(d.ID, d.Kind, d.Label, d.Hint, d.Stale))
	}
	return b
}

func (s *Server) setupURL(userID string) string {
	return platform.NotifsSetupURL(s.NotifsAppID, userID, s.NotifsName)
}

// phoneSection is the phone section of the full page. A failed phone read never fails the page: the shell renders with
// an empty #phone-body and the message in #phone-alert.
func (s *Server) phoneSection(r *http.Request) views.PhoneSection {
	if !s.NotifsEnabled {
		return views.PhoneSection{}
	}
	sec := views.PhoneSection{Enabled: true}
	email, ok := s.memberViewer(r)
	if !ok {
		sec.ReadFailed, sec.Alert = true, views.PhoneUnknownText
		return sec
	}
	st, err := s.readPhoneState(r.Context(), email)
	if err != nil {
		s.Logger.Error("phone state read failed", "step", "page", "class", errClass(err))
		sec.ReadFailed, sec.Alert = true, views.PhoneUnknownText
		return sec
	}
	sec.Body = s.phoneBody(st, false)
	return sec
}

// handleNotify answers GET /notify: the #phone-body fragment, the setup panel expanded or, with ?setup=hidden,
// collapsed (any other value is plain). The Hide/Show button carries autofocus because this swap replaced it.
func (s *Server) handleNotify(w http.ResponseWriter, r *http.Request) {
	email, ok := s.memberViewer(r)
	if !ok {
		plain(w, http.StatusUnauthorized, "unauthenticated") // unreachable behind Auth; fail closed anyway
		return
	}
	st, err := s.readPhoneState(r.Context(), email)
	if err != nil {
		s.Logger.Error("phone state read failed", "step", "notify", "class", errClass(err))
		s.phoneFail(w, r, http.StatusInternalServerError, views.PhoneUnknownText)
		return
	}
	body := s.phoneBody(st, r.URL.Query().Get("setup") == "hidden")
	body.FocusToggle = true
	s.fragment(w, r, views.PhoneBodyContent(body))
}

// phoneFail writes a server-side phone error into #phone-alert.
func (s *Server) phoneFail(w http.ResponseWriter, r *http.Request, status int, msg string) {
	s.fragmentError(w, r, status, "#phone-alert", views.PhoneAlertFragment(msg))
}

// testFail writes a test send's 409/429 into #test-status, with the alternating suffix like every status write.
func (s *Server) testFail(w http.ResponseWriter, r *http.Request, status int, msg string) {
	s.fragmentError(w, r, status, "#test-status", views.TestStatusContent(s.statusText(msg)))
}

// internal answers 500 internal and logs the step and the error class only (an error text can carry an email, a URL or a
// secret).
func (s *Server) internal(w http.ResponseWriter, r *http.Request, step string, err error) {
	s.Logger.Error("request failed", "method", r.Method, "path", r.URL.Path, "step", step, "class", errClass(err))
	s.phoneFail(w, r, http.StatusInternalServerError, views.PhoneInternalText)
}

// notifyUnavailable answers 500 notify_unavailable and logs the step and the status code or class only: never the error
// text, an email, a URL or a secret. A nil err means no notifier is configured.
func (s *Server) notifyUnavailable(w http.ResponseWriter, r *http.Request, step string, err error) {
	attrs := []any{"method", r.Method, "path", r.URL.Path, "step", step}
	var ne *platform.NotifsError
	switch {
	case errors.As(err, &ne):
		attrs = append(attrs, "status", ne.Status)
	case errors.Is(err, platform.ErrNotifsUnconfigured):
		attrs = append(attrs, "class", "unconfigured")
	case err == nil:
		attrs = append(attrs, "class", "no_client")
	default:
		attrs = append(attrs, "class", "unavailable")
	}
	s.Logger.Error("notify failed", attrs...)
	s.phoneFail(w, r, http.StatusInternalServerError, views.NotifyUnavailableText)
}

// phoneMutated answers a completed phone mutation: the new #phone-body, the out-of-band password panel when one was
// issued, and (clearConfirm) the emptied confirm slot. If the phone-state read after the mutation fails the answer is
// still 200 (never a 500: the one-time password would be lost) with HX-Reswap none, so #phone-body is untouched and only
// the out-of-band parts apply, plus the refresh-failed message in #phone-alert. The secret collapses the setup panel
// because its own panel already shows the setup link.
func (s *Server) phoneMutated(w http.ResponseWriter, r *http.Request, email, step string, m phoneMutation) {
	st, err := s.readPhoneState(r.Context(), email)
	if err != nil {
		s.Logger.Error("phone state read failed", "step", step, "class", errClass(err))
		w.Header().Set("HX-Reswap", "none")
		s.fragment(w, r, views.PhoneReadFailed(m.secret, m.clearConfirm))
		return
	}
	body := s.phoneBody(st, m.secret != nil)
	body.FocusDest, body.FocusLabel, body.FocusHeading = m.focusDest, m.focusLabel, m.focusHeading
	status := ""
	if m.status != "" {
		status = s.statusText(m.status)
	}
	s.fragment(w, r, views.PhoneMutated(body, m.secret, m.clearConfirm, status))
}

// phoneMutation is what a completed phone mutation adds to the refreshed #phone-body: the one-time secret panel (nil
// when none was issued), the emptied confirm slot, a #destinations-status message and at most one focus target.
type phoneMutation struct {
	secret       templ.Component
	clearConfirm bool
	status       string
	focusDest    int64 // that row's Send test (Check again when stale) gets data-focus
	focusLabel   bool  // #dest-label gets autofocus
	focusHeading bool  // the response carries the marker that focuses #phone-h
}
