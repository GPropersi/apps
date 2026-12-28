package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

// Link-group write paths: cut or uncut one person (PUT .../linked-with), Unlink a copy (DELETE .../link) and the
// last-copy cleanup the owner delete shares. Lock order everywhere: user row(s) in ascending id, then the date row.

// errLinkRolledBack makes a link-write transaction roll back; the handler maps it to 404 not_found. It is always
// wrapped by rolledBack so the log names the branch that decided it.
var errLinkRolledBack = errors.New("link write rolled back")

// rolledBack is the rollback sentinel carrying the branch that decided it.
func rolledBack(reason string) error {
	return fmt.Errorf("%w: %s", errLinkRolledBack, reason)
}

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

// lockUserAndOwnedGroup takes the user row lock, then the user's own date row lock, and returns the date's group. A
// missing row is a wrapped pgx.ErrNoRows naming which lock found nothing.
func lockUserAndOwnedGroup(ctx context.Context, q db.Querier, userID, id int64) (db.LockOwnedBirthdayGroupRow, error) {
	if _, err := q.LockUserNoKey(ctx, userID); err != nil {
		return db.LockOwnedBirthdayGroupRow{}, fmt.Errorf("lock user: %w", err)
	}
	row, err := q.LockOwnedBirthdayGroup(ctx, db.LockOwnedBirthdayGroupParams{BirthdayID: id, OwnerID: userID})
	if err != nil {
		return db.LockOwnedBirthdayGroupRow{}, fmt.Errorf("lock date: %w", err)
	}
	return row, nil
}

// deleteOwnedBirthday is the owner delete under the lock order user -> date. The group is read from the locked row
// (a concurrent linked send could have grouped the date after an unlocked pre-read), and the user's cuts in it are
// dropped when this was their last copy. A missing user or row means there is nothing to delete.
func (s *Server) deleteOwnedBirthday(ctx context.Context, q db.Querier, userID, id int64) error {
	row, err := lockUserAndOwnedGroup(ctx, q, userID, id)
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
	var groupID int64
	err := s.Tx.InTx(ctx, func(q db.Querier) error {
		var err error
		groupID, err = s.unlinkCopy(ctx, q, v.user.ID, id)
		return err
	})
	s.writeLinkResult(w, r, "unlink", err, "user_id", v.user.ID, "group_id", groupID, "birthday_id", id)
}

// unlinkCopy clears the user's own copy's group inside a transaction and returns that group, or a rollback error
// naming the branch that decided it.
func (s *Server) unlinkCopy(ctx context.Context, q db.Querier, userID, id int64) (int64, error) {
	row, err := lockUserAndOwnedGroup(ctx, q, userID, id)
	if err != nil {
		return 0, noRowsIsNotFound(err)
	}
	if !row.LinkGroupID.Valid {
		return 0, rolledBack("date is not grouped")
	}
	n, err := q.ClearBirthdayLinkGroup(ctx, db.ClearBirthdayLinkGroupParams{BirthdayID: id, OwnerID: userID})
	if err != nil {
		return 0, err
	}
	if n != 1 {
		return 0, rolledBack("locked row not cleared") // fail closed
	}
	return row.LinkGroupID.Int64, s.leaveGroupIfLastCopy(ctx, q, userID, row.LinkGroupID.Int64)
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
	var groupID int64
	err = s.Tx.InTx(ctx, func(q db.Querier) error {
		var err error
		groupID, err = s.setCut(ctx, q, v.user.ID, targetID, id, sharing)
		return err
	})
	s.writeLinkResult(w, r, "put linked-with", err, "user_id", v.user.ID, "group_id", groupID, "target_id", targetID, "sharing", sharing)
}

// setCut cuts (sharing false) or restores (sharing true) the user's side with the target in the group of the user's
// own date, under the sorted double user lock. It returns the group, or a rollback error naming the deciding branch.
func (s *Server) setCut(ctx context.Context, q db.Querier, userID, targetID, id int64, sharing bool) (int64, error) {
	lockIDs := []int64{userID, targetID}
	slices.Sort(lockIDs)
	for _, uid := range lockIDs {
		if _, err := q.LockUserNoKey(ctx, uid); err != nil {
			return 0, noRowsIsNotFound(fmt.Errorf("lock user: %w", err))
		}
	}
	g, err := q.GetOwnedBirthdayLinkGroup(ctx, db.GetOwnedBirthdayLinkGroupParams{BirthdayID: id, OwnerID: userID})
	if err != nil {
		return 0, noRowsIsNotFound(fmt.Errorf("read date group: %w", err))
	}
	if !g.Valid {
		return 0, rolledBack("date is not grouped")
	}
	member, err := q.ListUserLinkGroups(ctx, db.ListUserLinkGroupsParams{UserID: targetID, Groups: []int64{g.Int64}})
	if err != nil {
		return 0, err
	}
	if len(member) == 0 {
		return 0, rolledBack("target is not in the group")
	}
	cut := db.InsertLinkCutParams{GroupID: g.Int64, CutterID: userID, TargetID: targetID}
	if !sharing {
		return g.Int64, q.InsertLinkCut(ctx, cut)
	}
	_, err = q.DeleteLinkCut(ctx, db.DeleteLinkCutParams(cut))
	return g.Int64, err
}

// noRowsIsNotFound maps a missing row to the 404 rollback (keeping which lookup missed) and passes any other error
// through.
func noRowsIsNotFound(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return rolledBack(err.Error())
	}
	return err
}

// writeLinkResult answers 204 on success (one Info log with the deciding ids), 404 not_found for the rollback
// sentinel (one Info log with the reason), 500 for anything else. attrs are slog key/value pairs.
func (s *Server) writeLinkResult(w http.ResponseWriter, r *http.Request, what string, err error, attrs ...any) {
	switch {
	case errors.Is(err, errLinkRolledBack):
		s.Logger.Info(what+" rolled back", append(attrs, "reason", err.Error())...)
		writeError(w, http.StatusNotFound, "not_found")
	case err != nil:
		s.internal(w, r, what, err)
	default:
		s.Logger.Info(what, attrs...)
		w.WriteHeader(http.StatusNoContent)
	}
}
