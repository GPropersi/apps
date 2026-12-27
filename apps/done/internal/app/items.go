package app

import (
	"context"
	"errors"
	"net/http"
	"strconv"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// itemJSON is the item answer. Every key is always present; the nullable targets encode as null.
type itemJSON struct {
	ID          int64  `json:"id"`
	Name        string `json:"name"`
	Emoji       string `json:"emoji"`
	Color       int    `json:"color"`
	Mode        string `json:"mode"`
	TargetKind  string `json:"target_kind"`
	TargetValue *int32 `json:"target_value"`
	DailyGoal   *int32 `json:"daily_goal"`
	SharingMode string `json:"sharing_mode"`
	Archived    bool   `json:"archived"`
	HasLogs     bool   `json:"has_logs"`
}

// nullableInt is a nullable column as the JSON pointer (nil encodes as null).
func nullableInt(v pgtype.Int4) *int32 {
	if !v.Valid {
		return nil
	}
	return &v.Int32
}

// itemFromViewerRow converts a GetViewerItem row (the one place that maps it; Step 6's home handler reuses it).
func itemFromViewerRow(r db.GetViewerItemRow) itemJSON {
	return itemJSON{
		ID: r.ID, Name: r.Name, Emoji: r.Emoji, Color: int(r.Color), Mode: r.Mode, TargetKind: r.TargetKind,
		TargetValue: nullableInt(r.TargetValue), DailyGoal: nullableInt(r.DailyGoal), SharingMode: r.SharingMode,
		Archived: r.ArchivedAt.Valid, HasLogs: r.HasLogs,
	}
}

// itemFromListRow converts a ListViewerItems row.
func itemFromListRow(r db.ListViewerItemsRow) itemJSON {
	return itemFromViewerRow(db.GetViewerItemRow(r))
}

// itemsAnswer is the list answer: items is always an array, never null.
type itemsAnswer struct {
	Items []itemJSON `json:"items"`
}

// pathItemID parses the {id} path value: a positive integer, else not ok (the handler answers 404).
func pathItemID(r *http.Request) (int64, bool) {
	raw := chi.URLParam(r, "id")
	id, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || id < 1 || strconv.FormatInt(id, 10) != raw { // canonical digits only: "+5" and "05" are 404
		return 0, false
	}
	return id, true
}

func (s *Server) handleListItems(w http.ResponseWriter, r *http.Request) {
	email, ok := s.memberViewer(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}
	rows, err := s.Store.ListViewerItems(r.Context(), email)
	if err != nil {
		s.Logger.Error("list items failed", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	out := itemsAnswer{Items: make([]itemJSON, 0, len(rows))}
	for _, row := range rows {
		out.Items = append(out.Items, itemFromListRow(row))
	}
	writeJSON(w, http.StatusOK, out)
}

// errTooManyItems aborts a create's transaction when the viewer already holds maxItemsPerPerson memberships.
var errTooManyItems = errors.New("too many items")

// createItem inserts the item and the creator's only membership at the end of their order, then re-reads it, in one
// transaction. The cap is soft: count-then-insert with no lock, so concurrent creates by one person may overshoot.
func createItem(ctx context.Context, tx Transactor, email string, in itemInput) (db.GetViewerItemRow, error) {
	var row db.GetViewerItemRow
	err := tx.InTx(ctx, func(q db.Querier) error {
		n, err := q.CountViewerItems(ctx, email)
		if err != nil {
			return err
		}
		if n >= maxItemsPerPerson {
			return errTooManyItems
		}
		id, err := q.InsertItem(ctx, db.InsertItemParams{
			Name: in.Name, Emoji: in.Emoji, Color: in.Color, Mode: in.Mode, TargetKind: in.TargetKind,
			TargetValue: in.TargetValue, DailyGoal: in.DailyGoal,
		})
		if err != nil {
			return err
		}
		if err := q.InsertItemMember(ctx, db.InsertItemMemberParams{ItemID: id, Email: email}); err != nil {
			return err
		}
		row, err = q.GetViewerItem(ctx, db.GetViewerItemParams{ItemID: id, ViewerEmail: email})
		return err
	})
	return row, err
}

func (s *Server) handleCreateItem(w http.ResponseWriter, r *http.Request) {
	email, ok := s.memberViewer(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}
	o, be := decodeObject(r, itemFields...)
	if be != nil {
		be.write(w)
		return
	}
	in, field, ok := parseItemInput(o)
	if !ok {
		writeInvalid(w, field)
		return
	}
	row, err := createItem(r.Context(), s.Tx, email, in)
	if errors.Is(err, errTooManyItems) {
		writeError(w, http.StatusConflict, "too_many_items")
		return
	}
	if err != nil {
		status, code := classifyDBError(err)
		s.Logger.Error("create item failed", "err_class", errClass(err), "status", status)
		if status == http.StatusBadRequest {
			writeInvalid(w, "")
			return
		}
		writeError(w, status, code)
		return
	}
	writeJSON(w, http.StatusCreated, itemFromViewerRow(row))
}

// itemUpdateOutcome is the typed result of a whole-item update.
type itemUpdateOutcome int

const (
	itemUpdated    itemUpdateOutcome = iota + 1 // the item was written and re-read
	itemNotFound                                // a missing item or a non-member
	itemModeLocked                              // the mode would change but the item has a logs row
)

// applyItemUpdate is the update transaction body, run on the transaction's querier q. The item lock comes first
// (lockItemForMember), then the current mode is read; only a requested mode change checks ItemHasLogs (a log
// committed by a transaction that held the lock is already visible here), then the write and the re-read. It is a
// plain function over db.Querier so the handler and the integration test run the same code. A mode-locked outcome
// writes nothing.
func applyItemUpdate(ctx context.Context, q db.Querier, email string, id int64, in itemInput) (itemUpdateOutcome, db.GetViewerItemRow, error) {
	if err := lockItemForMember(ctx, q, id, email); err != nil {
		if errors.Is(err, errItemNotFound) {
			return itemNotFound, db.GetViewerItemRow{}, nil
		}
		return 0, db.GetViewerItemRow{}, err
	}
	cur, err := q.GetViewerItem(ctx, db.GetViewerItemParams{ItemID: id, ViewerEmail: email})
	if errors.Is(err, pgx.ErrNoRows) {
		return itemNotFound, db.GetViewerItemRow{}, nil
	}
	if err != nil {
		return 0, db.GetViewerItemRow{}, err
	}
	if in.Mode != cur.Mode {
		locked, err := q.ItemHasLogs(ctx, id)
		if err != nil {
			return 0, db.GetViewerItemRow{}, err
		}
		if locked {
			return itemModeLocked, db.GetViewerItemRow{}, nil
		}
	}
	n, err := q.UpdateItem(ctx, db.UpdateItemParams{
		ID: id, Name: in.Name, Emoji: in.Emoji, Color: in.Color, Mode: in.Mode, TargetKind: in.TargetKind,
		TargetValue: in.TargetValue, DailyGoal: in.DailyGoal,
	})
	if err != nil {
		return 0, db.GetViewerItemRow{}, err
	}
	if n != 1 { // the row was locked a moment ago, so this is not expected; fail closed as not found
		return itemNotFound, db.GetViewerItemRow{}, nil
	}
	row, err := q.GetViewerItem(ctx, db.GetViewerItemParams{ItemID: id, ViewerEmail: email})
	if err != nil {
		return 0, db.GetViewerItemRow{}, err
	}
	return itemUpdated, row, nil
}

// updateItem runs applyItemUpdate in one transaction.
func updateItem(ctx context.Context, tx Transactor, email string, id int64, in itemInput) (itemUpdateOutcome, db.GetViewerItemRow, error) {
	var (
		outcome itemUpdateOutcome
		row     db.GetViewerItemRow
	)
	err := tx.InTx(ctx, func(q db.Querier) error {
		var err error
		outcome, row, err = applyItemUpdate(ctx, q, email, id, in)
		return err
	})
	return outcome, row, err
}

func (s *Server) handleUpdateItem(w http.ResponseWriter, r *http.Request) {
	email, ok := s.memberViewer(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}
	id, ok := pathItemID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	o, be := decodeObject(r, itemFields...)
	if be != nil {
		be.write(w)
		return
	}
	in, field, ok := parseItemInput(o)
	if !ok {
		writeInvalid(w, field)
		return
	}
	outcome, row, err := updateItem(r.Context(), s.Tx, email, id, in)
	if err != nil {
		status, code := classifyDBError(err)
		s.Logger.Error("update item failed", "err_class", errClass(err), "status", status)
		if status == http.StatusBadRequest {
			writeInvalid(w, "")
			return
		}
		writeError(w, status, code)
		return
	}
	switch outcome {
	case itemUpdated:
		writeJSON(w, http.StatusOK, itemFromViewerRow(row))
	case itemModeLocked:
		writeError(w, http.StatusConflict, "mode_locked")
	default: // itemNotFound and anything unexpected: fail closed
		writeError(w, http.StatusNotFound, "not_found")
	}
}

func (s *Server) handleGetItem(w http.ResponseWriter, r *http.Request) {
	email, ok := s.memberViewer(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}
	id, ok := pathItemID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	row, err := s.Store.GetViewerItem(r.Context(), db.GetViewerItemParams{ItemID: id, ViewerEmail: email})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	if err != nil {
		s.Logger.Error("get item failed", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, itemFromViewerRow(row))
}
