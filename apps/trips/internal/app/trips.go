package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"github.com/go-chi/chi/v5"
)

// tripsOut is the GET /api/trips answer; Trips is never null.
type tripsOut struct {
	Trips []tripOut `json:"trips"`
}

// parseTripID parses the {tripID} path value. A malformed, zero or negative id answers 404 trip_not_found (never the router's
// not_found), so it looks the same as a trip the caller cannot see.
func parseTripID(w http.ResponseWriter, r *http.Request) (int64, bool) {
	rawID := chi.URLParam(r, "tripID")
	id, err := strconv.ParseInt(rawID, 10, 64)
	// Only the canonical decimal form is accepted: "+5" and "005" are aliases of 5 and answer 404.
	if err != nil || id < 1 || strconv.FormatInt(id, 10) != rawID {
		writeError(w, http.StatusNotFound, "trip_not_found")
		return 0, false
	}
	return id, true
}

// decodeTripRequest reads the capped body and requires a JSON object; it checks no field (validation lives in the
// service). An oversized body is 413 too_large; an empty body, null, an array, a string or invalid JSON is 400
// invalid_body.
func decodeTripRequest(w http.ResponseWriter, r *http.Request) (tripRequest, bool) {
	body, tooLarge := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return tripRequest{}, false
	}
	var req tripRequest
	if trimmed := bytes.TrimSpace(body); len(trimmed) == 0 || trimmed[0] != '{' || json.Unmarshal(trimmed, &req) != nil {
		writeError(w, http.StatusBadRequest, "invalid_body")
		return tripRequest{}, false
	}
	return req, true
}

func (s *Server) handleTripsList(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	views, err := s.Trips.List(r.Context(), email)
	if err != nil {
		s.writeTripError(w, r, "list trips", err)
		return
	}
	out := tripsOut{Trips: make([]tripOut, 0, len(views))}
	for _, v := range views {
		out.Trips = append(out.Trips, tripJSON(v))
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleTripCreate(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	req, ok := decodeTripRequest(w, r)
	if !ok {
		return
	}
	v, err := s.Trips.Create(r.Context(), email, req)
	if err != nil {
		s.writeTripError(w, r, "create trip", err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]tripOut{"trip": tripJSON(v)})
}

func (s *Server) handleTripGet(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	id, ok := parseTripID(w, r)
	if !ok {
		return
	}
	v, err := s.Trips.Get(r.Context(), email, id)
	if err != nil {
		s.writeTripError(w, r, "get trip", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]tripOut{"trip": tripJSON(v)})
}

func (s *Server) handleTripUpdate(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	id, ok := parseTripID(w, r)
	if !ok {
		return
	}
	req, ok := decodeTripRequest(w, r)
	if !ok {
		return
	}
	v, err := s.Trips.Update(r.Context(), email, id, req)
	if err != nil {
		s.writeTripError(w, r, "update trip", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]tripOut{"trip": tripJSON(v)})
}

func (s *Server) handleTripDelete(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	id, ok := parseTripID(w, r)
	if !ok {
		return
	}
	req, ok := decodeTripRequest(w, r)
	if !ok {
		return
	}
	if err := s.Trips.Delete(r.Context(), email, id, req); err != nil {
		s.writeTripError(w, r, "delete trip", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// writeConflict answers 409 version_conflict with the stored record under "current". The key is generic so later
// steps reuse the shape for other record kinds.
func writeConflict(w http.ResponseWriter, current any) {
	writeJSON(w, http.StatusConflict, map[string]any{"error": "version_conflict", "current": current})
}

// writeTripError maps a service error to its status and code. A conflict is logged with ids and versions only; any other
// failure is logged as "<op> failed" with the class of the innermost error. Neither logs an email or a trip name.
func (s *Server) writeTripError(w http.ResponseWriter, r *http.Request, op string, err error) {
	var ve *validationError
	var vc *versionConflictError
	var ru *recordsInUseError
	switch {
	case errors.As(err, &ru):
		writeRecordsInUse(w, ru)
	case errors.Is(err, errTripNotFound):
		writeError(w, http.StatusNotFound, "trip_not_found")
	case errors.Is(err, errRoleDenied):
		writeError(w, http.StatusForbidden, "role_denied")
	case errors.Is(err, errTooManyTrips):
		writeError(w, http.StatusConflict, "too_many_trips")
	case errors.As(err, &ve):
		writeError(w, http.StatusBadRequest, ve.code)
	case errors.As(err, &vc):
		s.Logger.Info("trip version conflict", "trip_id", vc.current.Trip.ID, "expected", vc.expected,
			"current", vc.current.Trip.Version, "op", op)
		writeConflict(w, tripJSON(vc.current))
	default:
		inner := err
		for u := errors.Unwrap(inner); u != nil; u = errors.Unwrap(inner) {
			inner = u
		}
		s.Logger.Error(op+" failed", "class", errClass(inner))
		writeError(w, http.StatusInternalServerError, "internal")
	}
}
