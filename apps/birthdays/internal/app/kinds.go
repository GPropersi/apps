package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

// kindJSON is the kind object of the HTTP API contract.
type kindJSON struct {
	ID        int64  `json:"id"`
	Name      string `json:"name"`
	BuiltIn   bool   `json:"built_in"`
	Tint      int16  `json:"tint"`
	GiftIdeas bool   `json:"gift_ideas"`
	Notes     bool   `json:"notes"`
	DateCount int64  `json:"date_count"`
}

// isBuiltInKindID reports whether id is one of the three fixed built-in kinds (compared against the constants, no lookup).
func isBuiltInKindID(id int64) bool {
	return id == kindBirthdayID || id == kindAnniversaryID || id == kindOtherID
}

// kindPathID reads the {id} path value. It answers 404 kind_not_found itself for a bad or non-numeric id.
func kindPathID(w http.ResponseWriter, r *http.Request) (int64, bool) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "kind_not_found")
		return 0, false
	}
	return id, true
}

// validKindName trims the name and checks 1-maxKindNameLen runes with no NUL.
func validKindName(name string) (string, bool) {
	name = strings.TrimSpace(name)
	n := utf8.RuneCountInString(name)
	if n < 1 || n > maxKindNameLen || strings.ContainsRune(name, 0) {
		return "", false
	}
	return name, true
}

// kindBody is a validated create / PATCH body. A nil field is absent (or JSON null).
type kindBody struct {
	Name *string
	Tint *int16
}

// parseKindBody decodes and validates the POST and PATCH body; on failure it has written the response. A type error
// maps per field (name -> invalid_name, tint -> invalid_setting) and the first one in document order wins over any
// value error; otherwise the name is validated before the tint. requireName makes an absent name invalid_name (create);
// a body that sets nothing is always invalid_name (so PATCH has no no-op 200).
func parseKindBody(w http.ResponseWriter, r *http.Request, requireName bool) (kindBody, bool) {
	var out kindBody
	raw, tooLarge := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return out, false
	}
	var in struct {
		Name *string `json:"name"`
		Tint *int    `json:"tint"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		code := "invalid_name"
		var te *json.UnmarshalTypeError
		if errors.As(err, &te) && te.Field == "tint" {
			code = "invalid_setting"
		}
		writeError(w, http.StatusBadRequest, code)
		return out, false
	}
	if in.Name != nil {
		name, ok := validKindName(*in.Name)
		if !ok {
			writeError(w, http.StatusBadRequest, "invalid_name")
			return out, false
		}
		out.Name = &name
	} else if requireName {
		writeError(w, http.StatusBadRequest, "invalid_name")
		return out, false
	}
	if in.Tint != nil {
		if *in.Tint < 0 || *in.Tint > 5 {
			writeError(w, http.StatusBadRequest, "invalid_setting")
			return out, false
		}
		t := int16(*in.Tint)
		out.Tint = &t
	}
	if out.Name == nil && out.Tint == nil {
		writeError(w, http.StatusBadRequest, "invalid_name")
		return out, false
	}
	return out, true
}

func (s *Server) handleListKinds(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	rows, err := s.Store.ListKinds(r.Context(), v.user.ID)
	if err != nil {
		s.internal(w, r, "list kinds", err)
		return
	}
	out := make([]kindJSON, 0, len(rows))
	for _, k := range rows {
		out = append(out, kindJSON(k))
	}
	writeJSON(w, http.StatusOK, map[string]any{"kinds": out})
}

func (s *Server) handleCreateKind(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	b, ok := parseKindBody(w, r, true)
	if !ok {
		return
	}
	var tint int16
	if b.Tint != nil {
		tint = *b.Tint
	}
	var out kindJSON
	var tooMany, dup bool
	err := s.Tx.InTx(r.Context(), func(q db.Querier) error {
		if _, err := q.LockUser(r.Context(), v.user.ID); err != nil { // serializes this person's cap and name checks
			return err
		}
		n, err := q.CountCustomKinds(r.Context(), v.user.ID)
		if err != nil {
			return err
		}
		if n >= maxCustomKinds {
			tooMany = true
			return nil
		}
		row, err := q.InsertKind(r.Context(), db.InsertKindParams{UserID: v.user.ID, Name: *b.Name, Tint: tint})
		if errors.Is(err, pgx.ErrNoRows) {
			dup = true
			return nil
		}
		if err != nil {
			return err
		}
		out = kindJSON{ID: row.ID, Name: row.Name, Tint: row.Tint, GiftIdeas: row.GiftIdeas, Notes: row.Notes}
		return nil
	})
	switch {
	case err != nil:
		s.internal(w, r, "create kind", err)
	case tooMany:
		writeError(w, http.StatusConflict, "too_many_kinds")
	case dup:
		writeError(w, http.StatusConflict, "duplicate_kind")
	default:
		writeJSON(w, http.StatusCreated, out)
	}
}

func (s *Server) handlePatchKind(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := kindPathID(w, r)
	if !ok {
		return
	}
	if isBuiltInKindID(id) {
		writeError(w, http.StatusForbidden, "builtin_kind_immutable")
		return
	}
	b, ok := parseKindBody(w, r, false)
	if !ok {
		return
	}
	p := db.UpdateOwnedKindParams{KindID: id, UserID: v.user.ID}
	if b.Name != nil {
		p.Name = pgtype.Text{String: *b.Name, Valid: true}
	}
	if b.Tint != nil {
		p.Tint = pgtype.Int2{Int16: *b.Tint, Valid: true}
	}
	var out kindJSON
	var notFound, dup bool
	err := s.Tx.InTx(r.Context(), func(q db.Querier) error {
		if _, err := q.LockUser(r.Context(), v.user.ID); err != nil {
			return err
		}
		cur, err := q.GetKind(r.Context(), db.GetKindParams{UserID: v.user.ID, KindID: id})
		if errors.Is(err, pgx.ErrNoRows) {
			notFound = true
			return nil
		}
		if err != nil {
			return err
		}
		row, err := q.UpdateOwnedKind(r.Context(), p) // after GetKind, so no row here is always a name clash
		if errors.Is(err, pgx.ErrNoRows) {
			dup = true
			return nil
		}
		if err != nil {
			return err
		}
		out = kindJSON{ID: row.ID, Name: row.Name, Tint: row.Tint, GiftIdeas: row.GiftIdeas, Notes: row.Notes, DateCount: cur.DateCount}
		return nil
	})
	switch {
	case err != nil:
		s.internal(w, r, "update kind", err)
	case notFound:
		writeError(w, http.StatusNotFound, "kind_not_found")
	case dup:
		writeError(w, http.StatusConflict, "duplicate_kind")
	default:
		writeJSON(w, http.StatusOK, out)
	}
}

// parseDeleteKindBody reads the optional {target_kind_id}. An empty or whitespace-only body, {} and a null target all
// mean no target. It answers 413 / 400 invalid_kind_target itself on failure.
func parseDeleteKindBody(w http.ResponseWriter, r *http.Request) (*int64, bool) {
	raw, tooLarge := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return nil, false
	}
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 {
		return nil, true
	}
	var in struct {
		Target *int64 `json:"target_kind_id"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_kind_target")
		return nil, false
	}
	return in.Target, true
}

type deleteKindResult int

const (
	kindDeleted deleteKindResult = iota
	kindMissing
	kindBadTarget
)

// deleteKind removes one custom kind and moves its dates to target in the caller's transaction (the caller holds
// LockUser). It writes nothing when it returns kindMissing or kindBadTarget. Any other failure returns an error so the
// caller's transaction rolls back the reassignment.
func deleteKind(ctx context.Context, q db.Querier, userID, id int64, target *int64) (deleteKindResult, error) {
	if _, err := q.GetKind(ctx, db.GetKindParams{UserID: userID, KindID: id}); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return kindMissing, nil
		}
		return 0, err
	}
	if target != nil {
		// Only built-in 1 or 2 or one of the caller's own customs (GetKind never returns another person's kind), never
		// Other kinds and never the kind being deleted.
		if *target == id || *target == kindOtherID {
			return kindBadTarget, nil
		}
		if _, err := q.GetKind(ctx, db.GetKindParams{UserID: userID, KindID: *target}); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return kindBadTarget, nil
			}
			return 0, err
		}
	}
	n, err := q.CountKindDates(ctx, db.CountKindDatesParams{OwnerID: userID, KindID: id})
	if err != nil {
		return 0, err
	}
	if n > 0 {
		if target == nil {
			return kindBadTarget, nil
		}
		if _, err := q.ReassignKindDates(ctx, db.ReassignKindDatesParams{TargetKindID: *target, OwnerID: userID, OldKindID: id}); err != nil {
			return 0, err
		}
	}
	rows, err := q.DeleteOwnedKind(ctx, db.DeleteOwnedKindParams{KindID: id, UserID: userID})
	if err != nil {
		return 0, err
	}
	if rows == 0 {
		// GetKind succeeded under LockUser, so this is unreachable; fail so ReassignKindDates is rolled back.
		return 0, errors.New("delete kind: owned kind vanished under lock")
	}
	return kindDeleted, nil
}

// interpretIDs reads the bulk body's ids: a JSON array of integer literals (a string, float, null or overflowing element
// is not an integer). ok is false for an absent, null or non-array value, a bad element or an empty array.
func interpretIDs(raw json.RawMessage) ([]int64, bool) {
	if raw == nil || string(raw) == "null" {
		return nil, false
	}
	var elems []json.RawMessage
	if err := json.Unmarshal(raw, &elems); err != nil || len(elems) == 0 {
		return nil, false
	}
	ids := make([]int64, 0, len(elems))
	for _, e := range elems {
		if string(bytes.TrimSpace(e)) == "null" {
			return nil, false
		}
		var id int64
		if err := json.Unmarshal(e, &id); err != nil {
			return nil, false
		}
		ids = append(ids, id)
	}
	return ids, true
}

// errBulkRolledBack makes the bulk transaction roll back; the handler maps it to the answer in bulkResult.
var errBulkRolledBack = errors.New("bulk change kind rolled back")

type bulkResult int

const (
	bulkOK bulkResult = iota
	bulkBadTarget
	bulkNotFound
	bulkNotOwner
)

// handleBulkSetKind moves many of the caller's own dates to one kind, all or nothing. The check order is fixed:
// body shape (empty), count (too_many_ids), target shape (invalid_kind_target), then, in one transaction, target
// validity and id classification (404 wins over 403).
func (s *Server) handleBulkSetKind(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	raw, tooLarge := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return
	}
	var in struct {
		IDs    json.RawMessage `json:"ids"`
		KindID json.RawMessage `json:"kind_id"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		writeError(w, http.StatusBadRequest, "empty")
		return
	}
	ids, ok := interpretIDs(in.IDs)
	if !ok {
		writeError(w, http.StatusBadRequest, "empty")
		return
	}
	if len(ids) > maxBulkIDs {
		writeError(w, http.StatusBadRequest, "too_many_ids")
		return
	}
	target, ok := interpretKindID(in.KindID)
	if !ok || target == nil { // unlike create / PUT, an absent or null kind_id is an error here
		writeError(w, http.StatusBadRequest, "invalid_kind_target")
		return
	}
	slices.Sort(ids)
	ids = slices.Compact(ids)

	res := bulkOK
	err := s.Tx.InTx(r.Context(), func(q db.Querier) error {
		ctx := r.Context()
		if _, err := q.LockUser(ctx, v.user.ID); err != nil {
			return err
		}
		if _, valid, err := validKindTarget(ctx, q, v.user.ID, *target); err != nil {
			return err
		} else if !valid {
			res = bulkBadTarget
			return errBulkRolledBack
		}
		// Zero and negative ids never reach the query: they classify as not visible.
		positive := make([]int64, 0, len(ids))
		for _, id := range ids {
			if id > 0 {
				positive = append(positive, id)
			}
		}
		access := map[int64]bool{} // visible id -> is mine
		if len(positive) > 0 {
			rows, err := q.ListViewerAccessForIds(ctx, db.ListViewerAccessForIdsParams{ViewerID: v.user.ID, Ids: positive, ViewerEmail: v.email})
			if err != nil {
				return err
			}
			for _, row := range rows {
				access[row.ID] = row.IsMine
			}
		}
		missing, shared := false, false
		for _, id := range ids {
			mine, visible := access[id]
			switch {
			case !visible:
				missing = true
			case !mine:
				shared = true
			}
		}
		if missing { // 404 wins over 403
			res = bulkNotFound
			return errBulkRolledBack
		}
		if shared {
			res = bulkNotOwner
			return errBulkRolledBack
		}
		n, err := q.SetOwnedBirthdaysKind(ctx, db.SetOwnedBirthdaysKindParams{TargetKindID: *target, OwnerID: v.user.ID, Ids: ids})
		if err != nil {
			return err
		}
		if n != int64(len(ids)) { // a date deleted since the classify step (delete takes no LockUser)
			res = bulkNotFound
			return errBulkRolledBack
		}
		return nil
	})
	switch {
	case errors.Is(err, errBulkRolledBack):
		switch res {
		case bulkBadTarget:
			writeError(w, http.StatusBadRequest, "invalid_kind_target")
		case bulkNotOwner:
			writeError(w, http.StatusForbidden, "not_owner")
		default: // fail closed: anything else is the not-found answer
			writeError(w, http.StatusNotFound, "not_found")
		}
	case err != nil:
		s.internal(w, r, "bulk change kind", err)
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

func (s *Server) handleDeleteKind(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := kindPathID(w, r)
	if !ok {
		return
	}
	if isBuiltInKindID(id) {
		writeError(w, http.StatusForbidden, "builtin_kind_immutable")
		return
	}
	target, ok := parseDeleteKindBody(w, r)
	if !ok {
		return
	}
	var res deleteKindResult
	err := s.Tx.InTx(r.Context(), func(q db.Querier) error {
		if _, err := q.LockUser(r.Context(), v.user.ID); err != nil {
			return err
		}
		var err error
		res, err = deleteKind(r.Context(), q, v.user.ID, id, target)
		return err // kindMissing and kindBadTarget wrote nothing, so committing is harmless
	})
	switch {
	case err != nil:
		s.internal(w, r, "delete kind", err)
	case res == kindMissing:
		writeError(w, http.StatusNotFound, "kind_not_found")
	case res == kindBadTarget:
		writeError(w, http.StatusBadRequest, "invalid_kind_target")
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}
