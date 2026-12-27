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
	Name      *string
	Tint      *int16
	GiftIdeas *bool
	Notes     *bool
}

// parseKindBody decodes and validates the POST and PATCH body; on failure it has written the response. A type error
// maps per field (name -> invalid_name, tint, gift_ideas and notes -> invalid_setting) and the first one in document
// order wins over any value error; otherwise the name is validated before the tint. requireName makes an absent name
// invalid_name (create); a body that sets none of the four fields is always invalid_name (so PATCH has no no-op 200).
func parseKindBody(w http.ResponseWriter, r *http.Request, requireName bool) (kindBody, bool) {
	var out kindBody
	raw, tooLarge := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return out, false
	}
	var in struct {
		Name      *string `json:"name"`
		Tint      *int    `json:"tint"`
		GiftIdeas *bool   `json:"gift_ideas"`
		Notes     *bool   `json:"notes"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		code := "invalid_name"
		var te *json.UnmarshalTypeError
		if errors.As(err, &te) && (te.Field == "tint" || te.Field == "gift_ideas" || te.Field == "notes") {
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
	out.GiftIdeas = in.GiftIdeas
	out.Notes = in.Notes
	if out.Name == nil && out.Tint == nil && out.GiftIdeas == nil && out.Notes == nil {
		writeError(w, http.StatusBadRequest, "invalid_name")
		return out, false
	}
	return out, true
}

// parseBuiltinKindToggles reads the PATCH body for Birthday or Anniversary, where only the two toggles are editable.
// Classification, first match wins: too large -> 413; a name or tint key present (even null) -> 403; a malformed,
// empty or non-object body -> 403; a toggle that is neither a boolean nor null -> 400 invalid_setting; no boolean
// toggle -> 403; otherwise ok. On failure it has written the response. Unknown keys are ignored.
func parseBuiltinKindToggles(w http.ResponseWriter, r *http.Request) (giftIdeas, notes pgtype.Bool, ok bool) {
	raw, tooLarge := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return giftIdeas, notes, false
	}
	var decoded map[string]json.RawMessage
	if err := json.Unmarshal(raw, &decoded); err != nil || decoded == nil { // a non-object or a JSON null
		writeError(w, http.StatusForbidden, "builtin_kind_immutable")
		return giftIdeas, notes, false
	}
	// Keys match case-insensitively, as encoding/json does for the custom-kind struct decode.
	fields := make(map[string]json.RawMessage, len(decoded))
	for key, val := range decoded {
		for _, known := range []string{"name", "tint", "gift_ideas", "notes"} {
			if strings.EqualFold(key, known) {
				fields[known] = val
			}
		}
	}
	for _, key := range []string{"name", "tint"} {
		if _, has := fields[key]; has {
			writeError(w, http.StatusForbidden, "builtin_kind_immutable")
			return giftIdeas, notes, false
		}
	}
	toggle := func(key string) (pgtype.Bool, bool) {
		v, has := fields[key]
		if !has {
			return pgtype.Bool{}, true
		}
		var b *bool
		if err := json.Unmarshal(v, &b); err != nil {
			return pgtype.Bool{}, false
		}
		if b == nil {
			return pgtype.Bool{}, true
		}
		return pgtype.Bool{Bool: *b, Valid: true}, true
	}
	var gOK, nOK bool
	giftIdeas, gOK = toggle("gift_ideas")
	notes, nOK = toggle("notes")
	if !gOK || !nOK {
		writeError(w, http.StatusBadRequest, "invalid_setting")
		return pgtype.Bool{}, pgtype.Bool{}, false
	}
	if !giftIdeas.Valid && !notes.Valid {
		writeError(w, http.StatusForbidden, "builtin_kind_immutable")
		return pgtype.Bool{}, pgtype.Bool{}, false
	}
	return giftIdeas, notes, true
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
		row, err := q.InsertKind(r.Context(), db.InsertKindParams{UserID: v.user.ID, Name: *b.Name, Tint: tint,
			GiftIdeas: boolPtrToPg(b.GiftIdeas), Notes: boolPtrToPg(b.Notes)})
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
	if id == kindOtherID { // unconditional, before the body is read
		writeError(w, http.StatusForbidden, "builtin_kind_immutable")
		return
	}
	if isBuiltInKindID(id) {
		s.patchBuiltinKind(w, r, v, id)
		return
	}
	b, ok := parseKindBody(w, r, false)
	if !ok {
		return
	}
	p := db.UpdateOwnedKindParams{KindID: id, UserID: v.user.ID, GiftIdeas: boolPtrToPg(b.GiftIdeas), Notes: boolPtrToPg(b.Notes)}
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

// boolPtrToPg maps an optional bool to a nullable one (nil is NULL).
func boolPtrToPg(b *bool) pgtype.Bool {
	if b == nil {
		return pgtype.Bool{}
	}
	return pgtype.Bool{Bool: *b, Valid: true}
}

// patchBuiltinKind upserts the caller's own toggles for Birthday or Anniversary (id is 1 or 2) and answers with the
// effective kind. Nothing else about a built-in is editable.
func (s *Server) patchBuiltinKind(w http.ResponseWriter, r *http.Request, v viewer, id int64) {
	giftIdeas, notes, ok := parseBuiltinKindToggles(w, r)
	if !ok {
		return
	}
	var out kindJSON
	err := s.Tx.InTx(r.Context(), func(q db.Querier) error {
		if _, err := q.LockUser(r.Context(), v.user.ID); err != nil {
			return err
		}
		if err := q.UpsertKindSettings(r.Context(), db.UpsertKindSettingsParams{UserID: v.user.ID, KindID: id, GiftIdeas: giftIdeas, Notes: notes}); err != nil {
			return err
		}
		row, err := q.GetKind(r.Context(), db.GetKindParams{UserID: v.user.ID, KindID: id})
		if err != nil {
			return err
		}
		out = kindJSON(row)
		return nil
	})
	if err != nil {
		s.internal(w, r, "update built-in kind settings", err)
		return
	}
	writeJSON(w, http.StatusOK, out)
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
	// The kind's re-files follow the reassign target, or go with the kind when there is none; its kind rules go either
	// way. Both reference the kind with NO ACTION, so they must go before the delete. Runs only after every refusal.
	if target != nil {
		if err := q.RepointKindOverrides(ctx, db.RepointKindOverridesParams{ToKind: *target, UserID: userID, FromKind: id}); err != nil {
			return 0, err
		}
	} else if err := q.DeleteKindOverridesForKind(ctx, db.DeleteKindOverridesForKindParams{UserID: userID, KindID: id}); err != nil {
		return 0, err
	}
	if err := q.DeleteKindRoute(ctx, db.DeleteKindRouteParams{UserID: userID, KindID: id}); err != nil {
		return 0, err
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
)

// classifyBulkIDs splits the (sorted, deduplicated) ids into the viewer's own dates, dates shared with them and ids
// they cannot see (missing, or no access). Zero and negative ids never reach the query: they classify as not visible.
func classifyBulkIDs(ctx context.Context, q db.Querier, v viewer, ids []int64) (owned, shared, missing []int64, err error) {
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
			return nil, nil, nil, err
		}
		for _, row := range rows {
			access[row.ID] = row.IsMine
		}
	}
	for _, id := range ids {
		mine, visible := access[id]
		switch {
		case !visible:
			missing = append(missing, id)
		case mine:
			owned = append(owned, id)
		default:
			shared = append(shared, id)
		}
	}
	return owned, shared, missing, nil
}

// handleBulkSetKind moves many dates to one kind, all or nothing: an owned date's stored kind, a shared date's
// per-viewer re-file. The check order is fixed: body shape (empty), count (too_many_ids), target shape and validity
// (invalid_kind_target), invisible ids (not_found), all decided before any lock; then, in one transaction, the shared
// LockUser, then the shared locks in ascending id order, and the same checks again under the locks.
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

	// (1) Unlocked pre-check, so the 400 and the invisible-id 404 are decided before any lock (400 first, as in the single-date re-file).
	ctx := r.Context()
	if _, valid, err := validKindTarget(ctx, s.Store, v.user.ID, *target); err != nil {
		s.internal(w, r, "bulk change kind", err)
		return
	} else if !valid {
		writeError(w, http.StatusBadRequest, "invalid_kind_target")
		return
	}
	_, shared, missing, err := classifyBulkIDs(ctx, s.Store, v, ids)
	if err != nil {
		s.internal(w, r, "bulk change kind", err)
		return
	}
	if len(missing) > 0 {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}

	res := bulkOK
	err = s.Tx.InTx(ctx, func(q db.Querier) error {
		// (2) LockUser, then (3) each shared date's lock in ascending id order (ids is sorted): the global order.
		if _, err := q.LockUser(ctx, v.user.ID); err != nil {
			return err
		}
		for _, id := range shared {
			if _, err := q.LockBirthdayShared(ctx, id); err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					res = bulkNotFound
					return errBulkRolledBack
				}
				return err
			}
		}
		// (4) re-check the target and re-classify under the locks.
		if _, valid, err := validKindTarget(ctx, q, v.user.ID, *target); err != nil {
			return err
		} else if !valid {
			res = bulkBadTarget
			return errBulkRolledBack
		}
		owned, shared, missing, err := classifyBulkIDs(ctx, q, v, ids)
		if err != nil {
			return err
		}
		if len(missing) > 0 { // deleted or unshared since the pre-check
			res = bulkNotFound
			return errBulkRolledBack
		}
		if len(owned) > 0 {
			n, err := q.SetOwnedBirthdaysKind(ctx, db.SetOwnedBirthdaysKindParams{TargetKindID: *target, OwnerID: v.user.ID, Ids: owned})
			if err != nil {
				return err
			}
			if n != int64(len(owned)) { // a date deleted since the classify step (delete takes no LockUser)
				res = bulkNotFound
				return errBulkRolledBack
			}
		}
		for _, id := range shared {
			if err := q.UpsertKindOverride(ctx, db.UpsertKindOverrideParams{UserID: v.user.ID, BirthdayID: id, KindID: *target}); err != nil {
				return err
			}
		}
		return nil
	})
	switch {
	case errors.Is(err, errBulkRolledBack):
		switch res {
		case bulkBadTarget:
			writeError(w, http.StatusBadRequest, "invalid_kind_target")
		default: // fail closed: anything else is the not-found answer
			writeError(w, http.StatusNotFound, "not_found")
		}
	case err != nil:
		s.internal(w, r, "bulk change kind", err)
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

// handlePutBirthdayKind re-files one date into one of the caller's kinds: an owner changes the stored kind, a recipient
// gets a per-viewer override. Check order: path id (404 not_found), body shape (400 invalid_kind_target), visibility
// (404 not_found), then in one transaction the per-role locks, the target (400 for Other kinds, 404 kind_not_found for a
// missing or foreign custom kind) and the write. A date that vanished at any step is 404 not_found.
func (s *Server) handlePutBirthdayKind(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	raw, tooLarge := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return
	}
	var in struct {
		KindID json.RawMessage `json:"kind_id"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_kind_target")
		return
	}
	target, ok := interpretKindID(in.KindID)
	if !ok || target == nil {
		writeError(w, http.StatusBadRequest, "invalid_kind_target")
		return
	}
	cur, ok := s.viewerBirthday(w, r, v, id)
	if !ok {
		return
	}
	ctx := r.Context()
	var out birthdayJSON
	var gone, badTarget, kindMissing bool
	err := s.Tx.InTx(ctx, func(q db.Querier) error {
		if cur.IsMine {
			if _, err := q.LockUser(ctx, v.user.ID); err != nil { // as handlePutBirthday: no birthday lock for the owner
				return err
			}
		} else {
			// Global order user -> date, then the visibility re-check: an unshare racing this write wins.
			if _, err := q.LockUser(ctx, v.user.ID); err != nil {
				return err
			}
			if _, err := q.LockBirthdayShared(ctx, id); err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					gone = true
					return nil
				}
				return err
			}
			if _, err := q.GetViewerBirthday(ctx, db.GetViewerBirthdayParams{ViewerID: v.user.ID, BirthdayID: id, ViewerEmail: v.email}); err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					gone = true
					return nil
				}
				return err
			}
		}
		if _, valid, err := validKindTarget(ctx, q, v.user.ID, *target); err != nil {
			return err
		} else if !valid {
			if *target == kindOtherID {
				badTarget = true
			} else {
				kindMissing = true
			}
			return nil
		}
		if cur.IsMine {
			n, err := q.SetOwnedBirthdaysKind(ctx, db.SetOwnedBirthdaysKindParams{TargetKindID: *target, OwnerID: v.user.ID, Ids: []int64{id}})
			if err != nil {
				return err
			}
			if n == 0 {
				gone = true
				return nil
			}
		} else if err := q.UpsertKindOverride(ctx, db.UpsertKindOverrideParams{UserID: v.user.ID, BirthdayID: id, KindID: *target}); err != nil {
			return err
		}
		row, err := q.GetViewerBirthday(ctx, db.GetViewerBirthdayParams{ViewerID: v.user.ID, BirthdayID: id, ViewerEmail: v.email})
		if errors.Is(err, pgx.ErrNoRows) {
			gone = true
			return nil
		}
		if err != nil {
			return err
		}
		out = birthdayFromViewerRow(row)
		return nil
	})
	switch {
	case err != nil:
		s.internal(w, r, "re-file birthday", err)
	case gone:
		writeError(w, http.StatusNotFound, "not_found")
	case badTarget:
		writeError(w, http.StatusBadRequest, "invalid_kind_target")
	case kindMissing:
		writeError(w, http.StatusNotFound, "kind_not_found")
	default:
		writeJSON(w, http.StatusOK, map[string]any{"birthday": out})
	}
}

// handleDeleteBirthdayKind clears the caller's re-file of one date: 204 whether or not one exists (an owner never has one).
func (s *Server) handleDeleteBirthdayKind(w http.ResponseWriter, r *http.Request) {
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
	if err := s.Store.DeleteKindOverride(r.Context(), db.DeleteKindOverrideParams{UserID: v.user.ID, BirthdayID: id}); err != nil {
		s.internal(w, r, "clear re-file", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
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
