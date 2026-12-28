package app

import (
	"context"
	"net/http"
	"slices"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// Per-person archive and move touch only the acting viewer's own item_members rows. Neither takes the item lock, and
// there is no lock cycle with the paths that do: a move locks one person's membership rows in a fixed item_id order
// (LockViewerPositions) and never an item lock, while leave (items_leave.go) takes the item lock first and then that
// person's membership rows in the same item_id order. pg_leave_integration_test.go proves a move racing the same
// viewer's leave of an item.

// archiveFields and positionFields are the allowed body keys of the two routes.
var (
	archiveFields  = []string{"archived"}
	positionFields = []string{"before_id"}
)

// archiveItem sets or clears the viewer's archived flag and re-reads the item for the viewer. found is false for a
// missing item and for a non-member (no row was touched).
func archiveItem(ctx context.Context, tx Transactor, email string, id int64, archived bool) (row db.GetViewerItemRow, found bool, err error) {
	err = tx.InTx(ctx, func(q db.Querier) error {
		n, err := q.SetItemArchived(ctx, db.SetItemArchivedParams{Archived: archived, ItemID: id, Email: email})
		if err != nil {
			return err
		}
		if n != 1 {
			return nil
		}
		row, err = q.GetViewerItem(ctx, db.GetViewerItemParams{ItemID: id, ViewerEmail: email})
		if err != nil {
			return err
		}
		found = true
		return nil
	})
	return row, found, err
}

func (s *Server) handleArchiveItem(w http.ResponseWriter, r *http.Request) {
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
	o, be := decodeObject(r, archiveFields...)
	if be != nil {
		be.write(w)
		return
	}
	var archived bool
	if o.value("archived", false, &archived) != valueSet {
		writeInvalid(w, "archived")
		return
	}
	row, found, err := archiveItem(r.Context(), s.Tx, email, id, archived)
	if err != nil {
		s.Logger.Error("archive item failed", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	if !found {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	writeJSON(w, http.StatusOK, itemFromViewerRow(row))
}

// moveOutcome is the typed result of a move.
type moveOutcome int

const (
	moveDone     moveOutcome = iota + 1 // the order was rewritten
	moveNotFound                        // {id} is not one of the viewer's items
	moveStale                           // before_id is not one of the viewer's items
)

// reorder returns ids with id moved to just before beforeID (nil = the end). found is false when id is absent from
// ids; stale is true when a non-nil beforeID is absent.
func reorder(ids []int64, id int64, beforeID *int64) (out []int64, found, stale bool) {
	from := slices.Index(ids, id)
	if from < 0 {
		return nil, false, false
	}
	rest := slices.Delete(slices.Clone(ids), from, from+1)
	at := len(rest)
	if beforeID != nil {
		at = slices.Index(rest, *beforeID)
		if at < 0 {
			return nil, true, true
		}
	}
	return slices.Insert(rest, at, id), true, false
}

// moveItem locks the viewer's membership rows, reads their order (only after the locks are held, never from the
// locking query: ORDER BY ... FOR UPDATE can return the pre-wait order after a concurrent move commits), moves id and
// rewrites positions 0..n-1. It answers the viewer's full list. Accepted race: a concurrent create by the same viewer
// is not locked, so it can tie or land mid-order; (position, item_id) keeps the order deterministic and the next move
// compacts it.
func moveItem(ctx context.Context, tx Transactor, email string, id int64, beforeID *int64) (moveOutcome, []db.ListViewerItemsRow, error) {
	var (
		outcome moveOutcome
		list    []db.ListViewerItemsRow
	)
	err := tx.InTx(ctx, func(q db.Querier) error {
		if err := q.LockViewerPositions(ctx, email); err != nil {
			return err
		}
		ids, err := q.ListViewerPositions(ctx, email)
		if err != nil {
			return err
		}
		order, found, stale := reorder(ids, id, beforeID)
		switch {
		case !found:
			outcome = moveNotFound
			return nil
		case stale:
			outcome = moveStale
			return nil
		}
		if err := q.SetViewerPositions(ctx, db.SetViewerPositionsParams{Email: email, ItemIds: order}); err != nil {
			return err
		}
		list, err = q.ListViewerItems(ctx, email)
		if err != nil {
			return err
		}
		outcome = moveDone
		return nil
	})
	return outcome, list, err
}

func (s *Server) handleMoveItem(w http.ResponseWriter, r *http.Request) {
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
	o, be := decodeObject(r, positionFields...)
	if be != nil {
		be.write(w)
		return
	}
	var before int64
	var beforeID *int64
	switch o.value("before_id", true, &before) {
	case valueNull:
	case valueSet:
		if before < 1 || before == id {
			writeInvalid(w, "before_id")
			return
		}
		beforeID = &before
	default: // absent (the key is required) or a bad value
		writeInvalid(w, "before_id")
		return
	}
	outcome, list, err := moveItem(r.Context(), s.Tx, email, id, beforeID)
	if err != nil {
		s.Logger.Error("move item failed", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	switch outcome {
	case moveDone:
		out := itemsAnswer{Items: make([]itemJSON, 0, len(list))}
		for _, row := range list {
			out.Items = append(out.Items, itemFromListRow(row))
		}
		writeJSON(w, http.StatusOK, out)
	case moveStale:
		writeError(w, http.StatusConflict, "order_stale")
	default: // moveNotFound, and anything unexpected: fail closed
		writeError(w, http.StatusNotFound, "not_found")
	}
}
