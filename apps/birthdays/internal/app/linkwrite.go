package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

// Link-group write paths: cut or uncut one person (PUT .../linked-with), Unlink a copy (DELETE .../link) and the
// last-copy cleanup the owner delete shares. Lock order everywhere: user row(s) in ascending id, then the date row.

// errLinkRolledBack makes a link-write transaction roll back; the handler maps it to 404 not_found.
var errLinkRolledBack = errors.New("link write rolled back")

// leaveGroupIfLastCopy drops the user's cuts in the group when none of their dates still carries it. It must run
// inside a transaction after the user and date locks, so "last copy" is decided under the same locks every
// link_group_id writer takes.
func (s *Server) leaveGroupIfLastCopy(ctx context.Context, q db.Querier, userID, groupID int64) error {
	still, err := q.ListUserLinkGroups(ctx, db.ListUserLinkGroupsParams{UserID: userID, Groups: []int64{groupID}})
	if err != nil {
		return err
	}
	if len(still) > 0 {
		return nil
	}
	dropped, err := q.DeleteUserGroupCuts(ctx, db.DeleteUserGroupCutsParams{GroupID: groupID, UserID: userID})
	if err != nil {
		return err
	}
	s.Logger.Info("group leave", "user_id", userID, "group_id", groupID, "cuts_dropped", dropped)
	return nil
}

// deleteOwnedBirthday is the owner delete under the lock order user -> date. The group is read from the locked row
// (a concurrent linked send could have grouped the date after an unlocked pre-read), and the user's cuts in it are
// dropped when this was their last copy. A missing user or row means there is nothing to delete.
func (s *Server) deleteOwnedBirthday(ctx context.Context, q db.Querier, userID, id int64) error {
	if _, err := q.LockUserNoKey(ctx, userID); err != nil {
		return noRowsIsNothingToDo(err)
	}
	row, err := q.LockOwnedBirthdayGroup(ctx, db.LockOwnedBirthdayGroupParams{BirthdayID: id, OwnerID: userID})
	if err != nil {
		return noRowsIsNothingToDo(err)
	}
	if _, err := q.DeleteOwnedBirthday(ctx, db.DeleteOwnedBirthdayParams{BirthdayID: id, OwnerID: userID}); err != nil {
		return err
	}
	if !row.LinkGroupID.Valid {
		return nil
	}
	return s.leaveGroupIfLastCopy(ctx, q, userID, row.LinkGroupID.Int64)
}

// noRowsIsNothingToDo treats a missing row as success (the delete is idempotent) and passes any other error through.
func noRowsIsNothingToDo(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	return err
}

// handleDeleteLink unlinks the viewer's own copy: the date stays, its group is cleared. Everything that is not the
// viewer's own grouped date (including a live-share viewer) is the same 404.
func (s *Server) handleDeleteLink(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	ctx := r.Context()
	err := s.Tx.InTx(ctx, func(q db.Querier) error {
		if _, err := q.LockUserNoKey(ctx, v.user.ID); err != nil {
			return noRowsIsNotFound(err)
		}
		row, err := q.LockOwnedBirthdayGroup(ctx, db.LockOwnedBirthdayGroupParams{BirthdayID: id, OwnerID: v.user.ID})
		if err != nil {
			return noRowsIsNotFound(err)
		}
		if !row.LinkGroupID.Valid {
			return errLinkRolledBack
		}
		n, err := q.ClearBirthdayLinkGroup(ctx, db.ClearBirthdayLinkGroupParams{BirthdayID: id, OwnerID: v.user.ID})
		if err != nil {
			return err
		}
		if n != 1 {
			return errLinkRolledBack // fail closed: the locked row was not cleared
		}
		return s.leaveGroupIfLastCopy(ctx, q, v.user.ID, row.LinkGroupID.Int64)
	})
	s.writeLinkResult(w, r, "unlink", err)
}

// handlePutLinkedWith cuts (sharing:false) or restores (sharing:true) the viewer's side of one person's sharing.
func (s *Server) handlePutLinkedWith(w http.ResponseWriter, r *http.Request) {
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
		Email   *string `json:"email"`
		Sharing *bool   `json:"sharing"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.Email == nil || in.Sharing == nil {
		writeError(w, http.StatusBadRequest, "empty") // invalid JSON, wrong type, missing or null
		return
	}
	sharing := *in.Sharing
	email := strings.ToLower(strings.TrimSpace(*in.Email))
	if email == "" {
		writeError(w, http.StatusBadRequest, "empty")
		return
	}
	ctx := r.Context()
	targetID, err := s.Store.GetUserIDByEmail(ctx, email)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && targetID == v.user.ID) {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	if err != nil {
		s.internal(w, r, "put linked-with lookup", err)
		return
	}
	err = s.Tx.InTx(ctx, func(q db.Querier) error {
		lockIDs := []int64{v.user.ID, targetID}
		slices.Sort(lockIDs)
		for _, uid := range lockIDs {
			if _, err := q.LockUserNoKey(ctx, uid); err != nil {
				return noRowsIsNotFound(err)
			}
		}
		g, err := q.GetOwnedBirthdayLinkGroup(ctx, db.GetOwnedBirthdayLinkGroupParams{BirthdayID: id, OwnerID: v.user.ID})
		if err != nil {
			return noRowsIsNotFound(err)
		}
		if !g.Valid {
			return errLinkRolledBack
		}
		member, err := q.ListUserLinkGroups(ctx, db.ListUserLinkGroupsParams{UserID: targetID, Groups: []int64{g.Int64}})
		if err != nil {
			return err
		}
		if len(member) == 0 {
			return errLinkRolledBack
		}
		cut := db.InsertLinkCutParams{GroupID: g.Int64, CutterID: v.user.ID, TargetID: targetID}
		if !sharing {
			return q.InsertLinkCut(ctx, cut)
		}
		_, err = q.DeleteLinkCut(ctx, db.DeleteLinkCutParams(cut))
		return err
	})
	s.writeLinkResult(w, r, "put linked-with", err)
}

// noRowsIsNotFound maps a missing row to the 404 rollback and passes any other error through.
func noRowsIsNotFound(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return errLinkRolledBack
	}
	return err
}

// writeLinkResult answers 204 on success, 404 not_found for the rollback sentinel, 500 for anything else.
func (s *Server) writeLinkResult(w http.ResponseWriter, r *http.Request, what string, err error) {
	switch {
	case errors.Is(err, errLinkRolledBack):
		writeError(w, http.StatusNotFound, "not_found")
	case err != nil:
		s.internal(w, r, what, err)
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}
