package app

import (
	"errors"
	"net/http"
)

// choiceOut is the one rendering of a choice: item_ids are the options in timeline order, never null.
type choiceOut struct {
	ID      int64   `json:"id"`
	Version int64   `json:"version"`
	ItemIDs []int64 `json:"item_ids"`
}

// optionIDsOut is the 409 body of an option-ids refusal: the error code and the offending ids, never null.
type optionIDsOut struct {
	Error string  `json:"error"`
	IDs   []int64 `json:"ids"`
}

// markSetOut is the answer of a mark write: the target and its marks after the write.
type markSetOut struct {
	ID    int64     `json:"id"`
	Kind  string    `json:"kind"`
	Marks []markOut `json:"marks"`
}

func (r choiceResult) out() choiceOut {
	ids := r.ItemIDs
	if ids == nil {
		ids = []int64{}
	}
	return choiceOut{ID: r.Choice.ID, Version: r.Choice.Version, ItemIDs: ids}
}

// writeChoiceError answers the choice-specific failures and passes the rest to writeItemError (410, 409 version_conflict,
// validation, role, trip not found, internal).
func (s *Server) writeChoiceError(w http.ResponseWriter, r *http.Request, op string, err error) {
	var oe *optionIDsError
	switch {
	case errors.As(err, &oe):
		ids := oe.ids
		if ids == nil {
			ids = []int64{}
		}
		writeJSON(w, http.StatusConflict, optionIDsOut{Error: oe.code, IDs: ids})
	case errors.Is(err, errTooFewOptions):
		writeError(w, http.StatusBadRequest, "too_few_options")
	case errors.Is(err, errTooManyOptions):
		writeError(w, http.StatusBadRequest, "too_many_options")
	case errors.Is(err, errNotMarkable):
		writeError(w, http.StatusConflict, "not_markable")
	case errors.Is(err, errOptionsNotTogether):
		writeError(w, http.StatusConflict, "options_not_together")
	default:
		s.writeItemError(w, r, op, err)
	}
}

func (s *Server) handleChoiceCreate(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req choiceRequest
	if !decodeObject(w, r, &req) {
		return
	}
	res, err := s.Choices.CreateChoice(r.Context(), email, tripID, req)
	if err != nil {
		s.writeChoiceError(w, r, "create choice", err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]choiceOut{"choice": res.out()})
}

func (s *Server) handleChoiceUpdate(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req choiceRequest
	if !decodeObject(w, r, &req) {
		return
	}
	choiceID, ok := parseRecordID(w, r, "choiceID")
	if !ok {
		return
	}
	res, err := s.Choices.UpdateChoice(r.Context(), email, tripID, choiceID, req)
	if err != nil {
		s.writeChoiceError(w, r, "update choice", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]choiceOut{"choice": res.out()})
}

func (s *Server) handleMarkSet(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req markRequest
	if !decodeObject(w, r, &req) {
		return
	}
	res, err := s.Choices.SetMark(r.Context(), email, tripID, req)
	if err != nil {
		s.writeChoiceError(w, r, "set mark", err)
		return
	}
	writeJSON(w, http.StatusOK, markSetOut{Kind: res.Kind, ID: res.ID, Marks: res.Marks})
}

func (s *Server) handleChoiceDelete(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req choiceRequest
	if !decodeObject(w, r, &req) {
		return
	}
	choiceID, ok := parseRecordID(w, r, "choiceID")
	if !ok {
		return
	}
	if err := s.Choices.DeleteChoice(r.Context(), email, tripID, choiceID, req); err != nil {
		s.writeChoiceError(w, r, "delete choice", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
