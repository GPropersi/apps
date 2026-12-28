package app

import (
	"context"
	"errors"
	"net/http"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// removeOutcome is the typed result of removing another member.
type removeOutcome int

const (
	memberRemoved    removeOutcome = iota + 1 // the target's membership, logs and ops were deleted
	memberNotPresent                          // the target was not a member; nothing was written
	removeNotFound                            // a missing item or a viewer who is not a member
)

// removeMember takes email off the item in one transaction: item lock first, then the target's membership check (the
// removal core ignores the delete's row count, so a non-member must be caught here), then the removal core. The viewer
// stays, so the item is never deleted. It returns the re-read member list for the viewer.
func removeMember(ctx context.Context, tx Transactor, viewer string, itemID int64, email string) (removeOutcome, []db.ListItemMembersRow, error) {
	var (
		outcome removeOutcome
		rows    []db.ListItemMembersRow
	)
	err := tx.InTx(ctx, func(q db.Querier) error {
		if err := lockItemForMember(ctx, q, itemID, viewer); err != nil {
			if errors.Is(err, errItemNotFound) {
				outcome = removeNotFound
				return nil
			}
			return err
		}
		present, err := q.IsItemMember(ctx, db.IsItemMemberParams{ItemID: itemID, Email: email})
		if err != nil {
			return err
		}
		if present {
			if _, err := removeMemberFromItem(ctx, q, itemID, email); err != nil {
				return err
			}
			outcome = memberRemoved
		} else {
			outcome = memberNotPresent
		}
		rows, err = q.ListItemMembers(ctx, db.ListItemMembersParams{ItemID: itemID, ViewerEmail: viewer})
		return err
	})
	return outcome, rows, err
}

func (s *Server) handleRemoveItemMember(w http.ResponseWriter, r *http.Request) {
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
	o, be := decodeObject(r, memberFields...)
	if be != nil {
		be.write(w)
		return
	}
	var raw string
	if o.value("email", false, &raw) != valueSet {
		writeInvalid(w, "email")
		return
	}
	email, ok := normalizeMemberEmail(raw)
	if !ok || email == viewer { // leaving is DELETE /api/items/{id}, which answers differently
		writeInvalid(w, "email")
		return
	}
	outcome, rows, err := removeMember(r.Context(), s.Tx, viewer, id, email)
	if err != nil {
		s.Logger.Error("remove member failed", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	switch outcome {
	case memberRemoved, memberNotPresent:
		writeJSON(w, http.StatusOK, membersFromRows(rows))
	default: // removeNotFound, and anything unexpected: fail closed
		writeError(w, http.StatusNotFound, "not_found")
	}
}
