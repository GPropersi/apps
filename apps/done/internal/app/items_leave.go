package app

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// removeMemberFromItem is the removal core shared by leave and by removing another member. It runs inside the caller's
// transaction, after the item lock (lockItemForMember). In order: lock all of the person's membership rows (item_id
// order, the order moveItem uses, so a leave can wait on a move but never forms a cycle with it), delete the person's
// logs and applied ops on the item, delete the membership row, compact the person's remaining order to 0..n-1, and
// delete the item row (cascading the rest) when no membership row, pending included, remains. It never touches another
// person's rows and never takes a second item lock. It reports whether the item row was deleted.
func removeMemberFromItem(ctx context.Context, q db.Querier, itemID int64, email string) (itemDeleted bool, err error) {
	if err := q.LockViewerPositions(ctx, email); err != nil {
		return false, err
	}
	if err := q.DeleteMemberLogs(ctx, db.DeleteMemberLogsParams{ItemID: itemID, Email: email}); err != nil {
		return false, err
	}
	if err := q.DeleteMemberAppliedOps(ctx, db.DeleteMemberAppliedOpsParams{ItemID: itemID, Email: email}); err != nil {
		return false, err
	}
	if _, err := q.DeleteItemMember(ctx, db.DeleteItemMemberParams{ItemID: itemID, Email: email}); err != nil {
		return false, err
	}
	ids, err := q.ListViewerPositions(ctx, email)
	if err != nil {
		return false, err
	}
	if err := q.SetViewerPositions(ctx, db.SetViewerPositionsParams{Email: email, ItemIds: ids}); err != nil {
		return false, err
	}
	left, err := q.CountItemMembers(ctx, itemID)
	if err != nil {
		return false, err
	}
	if left > 0 {
		return false, nil
	}
	if err := q.DeleteItem(ctx, itemID); err != nil {
		return false, err
	}
	return true, nil
}

// leaveItem removes the viewer from the item in one transaction: item lock first, then the removal core. found is
// false for a missing item and for a non-member (nothing was written). itemDeleted is true when the item row went too.
func leaveItem(ctx context.Context, tx Transactor, viewer string, itemID int64) (itemDeleted, found bool, err error) {
	err = tx.InTx(ctx, func(q db.Querier) error {
		if err := lockItemForMember(ctx, q, itemID, viewer); err != nil {
			if errors.Is(err, errItemNotFound) {
				return nil
			}
			return err
		}
		deleted, err := removeMemberFromItem(ctx, q, itemID, viewer)
		if err != nil {
			return err
		}
		itemDeleted, found = deleted, true
		return nil
	})
	if err != nil {
		return false, false, err
	}
	return itemDeleted, found, nil
}

// leaveAnswer is the DELETE /api/items/{id} answer.
type leaveAnswer struct {
	ItemDeleted bool `json:"item_deleted"`
}

func (s *Server) handleLeaveItem(w http.ResponseWriter, r *http.Request) {
	viewer, ok := s.memberViewer(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}
	id, ok := pathItemID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	// An empty (or whitespace-only) body is allowed; decodeObject alone would reject it, so it only sees a body that
	// has content, and with no allowed keys it accepts {} and names any key in the 400.
	body, tooLarge, failed := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return
	}
	if failed { // a failed read must not pass as an empty body
		writeError(w, http.StatusBadRequest, "invalid")
		return
	}
	if len(bytes.Trim(body, " \t\r\n")) > 0 { // the same whitespace set decodeObject skips
		r.Body = io.NopCloser(bytes.NewReader(body))
		if _, be := decodeObject(r); be != nil {
			be.write(w)
			return
		}
	}
	deleted, found, err := leaveItem(r.Context(), s.Tx, viewer, id)
	if err != nil {
		s.Logger.Error("leave item failed", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	if !found {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	writeJSON(w, http.StatusOK, leaveAnswer{ItemDeleted: deleted})
}
