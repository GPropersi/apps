package app

import (
	"context"
	"errors"
	"net/http"
	"slices"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// sharingFields is the allowed body key of the sharing route; sharingModes the allowed values (the items table's
// sharing_mode check).
var (
	sharingFields = []string{"sharing_mode"}
	sharingModes  = []string{"each", "together"}
)

// setSharingMode switches the item's sharing mode in one transaction: item lock first, then the write and the
// re-read for the viewer. found is false for a missing item and for a non-member (nothing was written). Stored logs
// never change; only how later reads count them.
func setSharingMode(ctx context.Context, tx Transactor, viewer string, itemID int64, mode string) (row db.GetViewerItemRow, found bool, err error) {
	err = tx.InTx(ctx, func(q db.Querier) error {
		if err := lockItemForMember(ctx, q, itemID, viewer); err != nil {
			if errors.Is(err, errItemNotFound) {
				return nil
			}
			return err
		}
		n, err := q.SetItemSharingMode(ctx, db.SetItemSharingModeParams{SharingMode: mode, ID: itemID})
		if err != nil {
			return err
		}
		if n != 1 { // the row was locked a moment ago, so this is not expected; fail closed as not found
			return nil
		}
		row, err = q.GetViewerItem(ctx, db.GetViewerItemParams{ItemID: itemID, ViewerEmail: viewer})
		if err != nil {
			return err
		}
		found = true
		return nil
	})
	return row, found, err
}

func (s *Server) handleSetSharingMode(w http.ResponseWriter, r *http.Request) {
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
	o, be := decodeObject(r, sharingFields...)
	if be != nil {
		be.write(w)
		return
	}
	var mode string
	if o.value("sharing_mode", false, &mode) != valueSet || !slices.Contains(sharingModes, mode) {
		writeInvalid(w, "sharing_mode")
		return
	}
	row, found, err := setSharingMode(r.Context(), s.Tx, viewer, id, mode)
	if err != nil {
		status, code := classifyDBError(err)
		s.Logger.Error("set sharing mode failed", "err_class", errClass(err), "status", status)
		if status == http.StatusBadRequest {
			writeInvalid(w, "sharing_mode")
			return
		}
		writeError(w, status, code)
		return
	}
	if !found {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	writeJSON(w, http.StatusOK, itemFromViewerRow(row))
}
