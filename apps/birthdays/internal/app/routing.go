package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"

	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

// The stored routing rules: where a viewer wants each kind's (or one date's) reminders to go. SendReminder (jobs.go)
// reads them through ListReminderRules and plans each envelope in route.go: date rule, else the kind rule for the
// viewer-effective kind, else the default.

// ruleBody is a validated rule body: ntfy is off, main or own; ids are distinct and ascending.
type ruleBody struct {
	Ntfy string
	IDs  []int64
}

// parseRuleBody decodes and validates the PUT body. It answers 413 / 400 invalid_rule itself on failure.
func parseRuleBody(w http.ResponseWriter, r *http.Request) (ruleBody, bool) {
	raw, tooLarge := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return ruleBody{}, false
	}
	rule, ok := interpretRule(raw)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid_rule")
		return ruleBody{}, false
	}
	return rule, true
}

// interpretRule reads {"ntfy": "off"|"main"|"own", "destination_ids": [int >= 1, ...]}; both keys are required.
// Duplicate ids are removed before the count, and the ids come back sorted ascending.
func interpretRule(raw []byte) (ruleBody, bool) {
	var in struct {
		Ntfy json.RawMessage `json:"ntfy"`
		IDs  json.RawMessage `json:"destination_ids"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return ruleBody{}, false
	}
	var ntfy string
	if len(in.Ntfy) == 0 || json.Unmarshal(in.Ntfy, &ntfy) != nil || (ntfy != "off" && ntfy != "main" && ntfy != "own") {
		return ruleBody{}, false
	}
	if len(in.IDs) == 0 || string(bytes.TrimSpace(in.IDs)) == "null" {
		return ruleBody{}, false
	}
	var elems []json.RawMessage
	if err := json.Unmarshal(in.IDs, &elems); err != nil {
		return ruleBody{}, false
	}
	ids := make([]int64, 0, len(elems))
	for _, e := range elems {
		var id int64
		if string(bytes.TrimSpace(e)) == "null" || json.Unmarshal(e, &id) != nil || id < 1 {
			return ruleBody{}, false
		}
		ids = append(ids, id)
	}
	slices.Sort(ids)
	ids = slices.Compact(ids)
	if len(ids) > maxDestinations {
		return ruleBody{}, false
	}
	return ruleBody{Ntfy: ntfy, IDs: ids}, true
}

// ownsDestinations reports whether every id is one of the caller's own destinations rows (stale ones included).
func ownsDestinations(ctx context.Context, q db.Querier, userID int64, ids []int64) (bool, error) {
	if len(ids) == 0 {
		return true, nil
	}
	n, err := q.CountOwnDestinationsByIds(ctx, db.CountOwnDestinationsByIdsParams{UserID: userID, Ids: ids})
	if err != nil {
		return false, err
	}
	return n == int64(len(ids)), nil
}

type kindRuleJSON struct {
	KindID         int64   `json:"kind_id"`
	Ntfy           string  `json:"ntfy"`
	DestinationIDs []int64 `json:"destination_ids"`
}

type dateRuleJSON struct {
	BirthdayID     int64   `json:"birthday_id"`
	Ntfy           string  `json:"ntfy"`
	DestinationIDs []int64 `json:"destination_ids"`
}

func idsOrEmpty(ids []int64) []int64 {
	if ids == nil {
		return []int64{}
	}
	return ids
}

// routingView is the caller's stored rules and the notifs setup link (null without an ntfy id).
func (s *Server) routingView(ctx context.Context, v viewer) (map[string]any, error) {
	kr, err := s.Store.ListKindRoutes(ctx, v.user.ID)
	if err != nil {
		return nil, err
	}
	dr, err := s.Store.ListDateRoutes(ctx, db.ListDateRoutesParams{UserID: v.user.ID, ViewerEmail: v.email})
	if err != nil {
		return nil, err
	}
	kinds := make([]kindRuleJSON, 0, len(kr))
	for _, r := range kr {
		kinds = append(kinds, kindRuleJSON{KindID: r.KindID, Ntfy: r.Ntfy, DestinationIDs: idsOrEmpty(r.DestinationIds)})
	}
	dates := make([]dateRuleJSON, 0, len(dr))
	for _, r := range dr {
		dates = append(dates, dateRuleJSON{BirthdayID: r.BirthdayID, Ntfy: r.Ntfy, DestinationIDs: idsOrEmpty(r.DestinationIds)})
	}
	var setup any
	if v.user.NtfyUserID.Valid {
		topics, err := ownTopics(ctx, s.Store, v.user.ID, v.email)
		if err != nil {
			return nil, err
		}
		setup = s.setupURL(v.user.NtfyUserID.String, topics)
	}
	return map[string]any{"kind_rules": kinds, "date_rules": dates, "setup_url": setup}, nil
}

func (s *Server) writeRoutingView(w http.ResponseWriter, r *http.Request, v viewer, op string) {
	view, err := s.routingView(r.Context(), v)
	if err != nil {
		s.internal(w, r, op, err)
		return
	}
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleGetRouting(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	s.writeRoutingView(w, r, v, "get routing")
}

// ruleKindVisible reports whether id is a kind the caller may route: built-in 1, 2 or 3, or one of their own customs.
// It never goes through the builtin_kind_immutable check or validKindTarget (which rejects 3).
func ruleKindVisible(ctx context.Context, q db.Querier, userID, id int64) (bool, error) {
	_, err := q.GetKind(ctx, db.GetKindParams{UserID: userID, KindID: id})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// handlePutKindRouting stores the caller's rule for one kind. Check order: path id (404 kind_not_found), body (400
// invalid_rule), then in one transaction under LockUser the kind (404 kind_not_found) and the destinations (404
// destination_not_found) before the upsert.
func (s *Server) handlePutKindRouting(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := kindPathID(w, r)
	if !ok {
		return
	}
	rule, ok := parseRuleBody(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	var noKind, noDest bool
	err := s.Tx.InTx(ctx, func(q db.Querier) error {
		if _, err := q.LockUser(ctx, v.user.ID); err != nil {
			return err
		}
		if visible, err := ruleKindVisible(ctx, q, v.user.ID, id); err != nil {
			return err
		} else if !visible {
			noKind = true
			return nil
		}
		if owns, err := ownsDestinations(ctx, q, v.user.ID, rule.IDs); err != nil {
			return err
		} else if !owns {
			noDest = true
			return nil
		}
		return q.UpsertKindRoute(ctx, db.UpsertKindRouteParams{UserID: v.user.ID, KindID: id, Ntfy: rule.Ntfy, DestinationIds: rule.IDs})
	})
	switch {
	case err != nil:
		s.internal(w, r, "put kind routing", err)
	case noKind:
		writeError(w, http.StatusNotFound, "kind_not_found")
	case noDest:
		writeError(w, http.StatusNotFound, "destination_not_found")
	default:
		s.writeRoutingView(w, r, v, "put kind routing")
	}
}

// handleDeleteKindRouting clears the caller's rule for one kind: 204 whether or not one exists.
func (s *Server) handleDeleteKindRouting(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := kindPathID(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	visible, err := ruleKindVisible(ctx, s.Store, v.user.ID, id)
	if err != nil {
		s.internal(w, r, "clear kind routing", err)
		return
	}
	if !visible {
		writeError(w, http.StatusNotFound, "kind_not_found")
		return
	}
	if err := s.Store.DeleteKindRoute(ctx, db.DeleteKindRouteParams{UserID: v.user.ID, KindID: id}); err != nil {
		s.internal(w, r, "clear kind routing", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// handlePutBirthdayRouting stores the caller's rule for one date. Check order: path id (404 not_found), body (400
// invalid_rule), visibility (404 not_found), then in one transaction the per-role locks (recipient: LockBirthdayShared,
// LockUser; owner: LockUser, LockBirthdayShared), the visibility re-check and the destinations before the upsert. A date
// that vanished or was unshared at any step answers 404 not_found and stores nothing.
func (s *Server) handlePutBirthdayRouting(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	rule, ok := parseRuleBody(w, r)
	if !ok {
		return
	}
	cur, ok := s.viewerBirthday(w, r, v, id)
	if !ok {
		return
	}
	ctx := r.Context()
	var gone, noDest bool
	lockShared := func(q db.Querier) (bool, error) {
		if _, err := q.LockBirthdayShared(ctx, id); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return false, nil
			}
			return false, err
		}
		return true, nil
	}
	err := s.Tx.InTx(ctx, func(q db.Querier) error {
		if cur.IsMine {
			if _, err := q.LockUser(ctx, v.user.ID); err != nil {
				return err
			}
			if found, err := lockShared(q); err != nil || !found {
				gone = err == nil
				return err
			}
		} else {
			if found, err := lockShared(q); err != nil || !found {
				gone = err == nil
				return err
			}
			if _, err := q.LockUser(ctx, v.user.ID); err != nil {
				return err
			}
		}
		if _, err := q.GetViewerBirthday(ctx, db.GetViewerBirthdayParams{ViewerID: v.user.ID, BirthdayID: id, ViewerEmail: v.email}); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				gone = true
				return nil
			}
			return err
		}
		if owns, err := ownsDestinations(ctx, q, v.user.ID, rule.IDs); err != nil {
			return err
		} else if !owns {
			noDest = true
			return nil
		}
		return q.UpsertDateRoute(ctx, db.UpsertDateRouteParams{UserID: v.user.ID, BirthdayID: id, Ntfy: rule.Ntfy, DestinationIds: rule.IDs})
	})
	switch {
	case err != nil:
		s.internal(w, r, "put date routing", err)
	case gone:
		writeError(w, http.StatusNotFound, "not_found")
	case noDest:
		writeError(w, http.StatusNotFound, "destination_not_found")
	default:
		s.writeRoutingView(w, r, v, "put date routing")
	}
}

// handleDeleteBirthdayRouting clears the caller's rule for one date: 204 whether or not one exists.
func (s *Server) handleDeleteBirthdayRouting(w http.ResponseWriter, r *http.Request) {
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
	if err := s.Store.DeleteDateRoute(r.Context(), db.DeleteDateRouteParams{UserID: v.user.ID, BirthdayID: id}); err != nil {
		s.internal(w, r, "clear date routing", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
