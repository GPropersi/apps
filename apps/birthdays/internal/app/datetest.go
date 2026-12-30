package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"

	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// zoneLookups hands each request its own zoneLookup. A *zoneCache holds plain unsynchronised maps and is documented as
// per job run, so a handler never shares one: the real factory returns a fresh cache for every call.
type zoneLookups interface {
	newLookup() zoneLookup
}

// zoneCacheFactory is the real zoneLookups: a fresh zoneCache per request, as SendReminder builds one per run.
type zoneCacheFactory struct {
	log *slog.Logger
}

func (f zoneCacheFactory) newLookup() zoneLookup { return newZoneCache(f.log) }

// zoneLookupForRequest is this request's own zone lookup (the real factory unless a test set Server.Zones).
func (s *Server) zoneLookupForRequest() zoneLookup {
	if s.Zones != nil {
		return s.Zones.newLookup()
	}
	return zoneCacheFactory{log: s.Logger}.newLookup()
}

// responseRecorder passes everything through to the real writer and remembers the first status and the error code of
// the body writeError writes, so a caller can log which outcome a shared helper answered.
type responseRecorder struct {
	http.ResponseWriter
	status int
	code   string
}

func (r *responseRecorder) WriteHeader(status int) {
	if r.status == 0 {
		r.status = status
	}
	r.ResponseWriter.WriteHeader(status)
}

func (r *responseRecorder) Write(b []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	if r.code == "" {
		var body struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(b, &body) == nil {
			r.code = body.Error
		}
	}
	return r.ResponseWriter.Write(b)
}

type dateTestRequest struct {
	DestinationID int64 `json:"destination_id"`
}

// dateTestUnavailable answers 500 notify_unavailable and adds a Warn that names the destination and the step: the
// shared notifyUnavailable log does not carry the destination id. Never the endpoint, URL, title or error text.
func (s *Server) dateTestUnavailable(w http.ResponseWriter, r *http.Request, step string, destID int64, err error) {
	s.Logger.Warn("date test unavailable", "destination_id", destID, "step", step)
	s.notifyUnavailable(w, r, step, err)
}

// handleBirthdayTest sends one date's real reminder now to one of the caller's own web push devices and to nothing
// else. It records nothing (no reminders_sent, job_runs or queue), so the real reminder still goes out once.
func (s *Server) handleBirthdayTest(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	if _, ok := s.viewerBirthday(w, r, v, id); !ok {
		return
	}
	var in dateTestRequest
	if ok, handled := decodeBody(w, r, &in); !ok {
		if !handled {
			writeError(w, http.StatusBadRequest, "invalid_destination")
		}
		return
	}
	if in.DestinationID < 1 {
		writeError(w, http.StatusBadRequest, "invalid_destination")
		return
	}
	ctx := r.Context()
	dest, err := s.Store.GetOwnDestination(ctx, db.GetOwnDestinationParams{DestinationID: in.DestinationID, UserID: v.user.ID})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "destination_not_found")
		return
	}
	if err != nil {
		s.internal(w, r, "get destination", err)
		return
	}
	if dest.Kind != "webpush" {
		writeError(w, http.StatusConflict, "not_webpush")
		return
	}
	if dest.Stale {
		writeError(w, http.StatusConflict, "destination_stale")
		return
	}
	if s.Notifs == nil {
		s.dateTestUnavailable(w, r, "date test", dest.ID, nil)
		return
	}
	rc, err := s.Store.GetReminderContext(ctx, db.GetReminderContextParams{UserID: v.user.ID, BirthdayID: id})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !rc.HasAccess) {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	if err != nil {
		s.internal(w, r, "get reminder context", err)
		return
	}
	now := s.now()
	occ, days, ok, err := nextReminderOccurrence(rc, v.user.ID, now, s.zoneLookupForRequest())
	if err != nil {
		s.dateTestUnavailable(w, r, "date test zone", dest.ID, err)
		return
	}
	if !ok {
		writeError(w, http.StatusConflict, "date_passed")
		return
	}
	title, body, url := reminderContent(rc, id, occ, days, s.NotifsReturnURL)
	if url == "" {
		s.dateTestUnavailable(w, r, "date test return url", dest.ID, errors.New("no return url"))
		return
	}
	if wait, ok := s.limiter().Allow(fmt.Sprintf("%d|date-%d-dst-%d", v.user.ID, id, dest.ID)); !ok {
		s.testRateLimited(w, wait)
		return
	}
	key := fmt.Sprintf("test-date-%d-%d-%d-%d", id, v.user.ID, dest.ID, now.UnixNano())
	m := reminderMessage(delivery{Email: v.email, Key: key, Title: title, Body: body, URL: url},
		envelope{Via: "personal", Channel: "all", IDs: []int64{dest.NotifsID}})
	if _, err = s.Notifs.Send(ctx, m); err != nil {
		s.mapDateTestSendError(w, r, v, dest, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// mapDateTestSendError answers a failed hub send like handleDestinationTest, except that a device the hub no longer
// has answers 404 destination_not_found (never not_found, which means the date is gone).
func (s *Server) mapDateTestSendError(w http.ResponseWriter, r *http.Request, v viewer, dest db.GetOwnDestinationRow, err error) {
	switch {
	case platform.IsNotifsMsg(err, platform.MsgNoPersonalDst):
		switch s.staleAfterRejectedTest(w, r, v, dest, "destination_not_found") {
		case outcomeCASFailed:
			s.Logger.Warn("date test destination changed", "destination_id", dest.ID)
		case outcomeUnavailable:
			s.Logger.Warn("date test unavailable", "destination_id", dest.ID, "step", "date test lookup")
		}
	case platform.NotifsStatus(err) == http.StatusTooManyRequests:
		writeError(w, http.StatusTooManyRequests, "rate_limited")
	default:
		s.dateTestUnavailable(w, r, "date test", dest.ID, err)
	}
}
