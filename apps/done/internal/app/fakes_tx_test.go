package app

import (
	"context"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// undo reverses one write; it runs under fakeStore.mu.
type undo func()

// ---- transactions -----------------------------------------------------------------------------------------------------

// txStore is the view InTx hands to fn: it reads and writes the parent's live state, and records the inverse of every
// write so a failed or cancelled transaction can be rolled back.
type txStore struct {
	*fakeStore
	ctx  context.Context
	undo []undo
}

// InTx runs fn on a transaction view. fn's error, or a context that ended by the time fn returned, rolls back every
// write the view made (in reverse order); success discards the log.
func (s *fakeStore) InTx(ctx context.Context, fn func(db.Querier) error) error {
	tx := &txStore{fakeStore: s, ctx: ctx}
	done := false
	defer func() {
		if !done { // fn panicked: roll back like a real aborted transaction, then let the panic continue
			tx.rollback()
		}
	}()
	err := fn(tx)
	done = true
	if err == nil {
		err = ctx.Err() // a context that ended fails the commit, as with pgx
	}
	if err != nil {
		tx.rollback()
		return err
	}
	return nil
}

func (t *txStore) rollback() {
	t.mu.Lock()
	defer t.mu.Unlock()
	for i := len(t.undo) - 1; i >= 0; i-- {
		t.undo[i]()
	}
	t.undo = nil
}

func (t *txStore) record(u undo) {
	if u != nil {
		t.undo = append(t.undo, u)
	}
}

// EnsureUserSettings inside a transaction records its inverse.
func (t *txStore) EnsureUserSettings(_ context.Context, email string) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.record(t.ensureUserSettingsLocked(email))
	return nil
}

// UpdateUserSettings inside a transaction records its inverse.
func (t *txStore) UpdateUserSettings(_ context.Context, arg db.UpdateUserSettingsParams) (db.UserSetting, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	row, u, err := t.updateUserSettingsLocked(arg)
	t.record(u)
	return row, err
}

// UpdateItem inside a transaction records its inverse.
func (t *txStore) UpdateItem(_ context.Context, arg db.UpdateItemParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.updateItemLocked(arg)
	t.record(u)
	return n, err
}

// InsertItem inside a transaction records its inverse.
func (t *txStore) InsertItem(_ context.Context, arg db.InsertItemParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	id, u, err := t.insertItemLocked(arg)
	t.record(u)
	return id, err
}

// InsertItemMember inside a transaction records its inverse.
func (t *txStore) InsertItemMember(_ context.Context, arg db.InsertItemMemberParams) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	u, err := t.insertItemMemberLocked(arg)
	t.record(u)
	return err
}

// SetItemSharingMode inside a transaction records its inverse.
func (t *txStore) SetItemSharingMode(_ context.Context, arg db.SetItemSharingModeParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.setItemSharingModeLocked(arg)
	t.record(u)
	return n, err
}

// SetItemArchived inside a transaction records its inverse.
func (t *txStore) SetItemArchived(_ context.Context, arg db.SetItemArchivedParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.setItemArchivedLocked(arg)
	t.record(u)
	return n, err
}

// SetViewerPositions inside a transaction records its inverse.
func (t *txStore) SetViewerPositions(_ context.Context, arg db.SetViewerPositionsParams) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	u, err := t.setViewerPositionsLocked(arg)
	t.record(u)
	return err
}

// DeleteItemMember inside a transaction records its inverse.
func (t *txStore) DeleteItemMember(_ context.Context, arg db.DeleteItemMemberParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.deleteItemMemberLocked(arg)
	t.record(u)
	return n, err
}

// DeleteMemberLogs inside a transaction records its inverse.
func (t *txStore) DeleteMemberLogs(_ context.Context, arg db.DeleteMemberLogsParams) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	u, err := t.deleteMemberLogsLocked(arg)
	t.record(u)
	return err
}

// DeleteMemberAppliedOps inside a transaction records its inverse.
func (t *txStore) DeleteMemberAppliedOps(_ context.Context, arg db.DeleteMemberAppliedOpsParams) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	u, err := t.deleteMemberAppliedOpsLocked(arg)
	t.record(u)
	return err
}

// SetLog inside a transaction records its inverse.
func (t *txStore) SetLog(_ context.Context, arg db.SetLogParams) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	u, err := t.setLogLocked(arg)
	t.record(u)
	return err
}

// DeleteLog inside a transaction records its inverse.
func (t *txStore) DeleteLog(_ context.Context, arg db.DeleteLogParams) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	u, err := t.deleteLogLocked(arg)
	t.record(u)
	return err
}

// DeleteDayLogsWithoutNote inside a transaction records its inverse.
func (t *txStore) DeleteDayLogsWithoutNote(_ context.Context, arg db.DeleteDayLogsWithoutNoteParams) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	u, err := t.deleteDayLogsLocked(arg)
	t.record(u)
	return err
}

// ZeroDayCounts inside a transaction records its inverse.
func (t *txStore) ZeroDayCounts(_ context.Context, arg db.ZeroDayCountsParams) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	u, err := t.zeroDayCountsLocked(arg)
	t.record(u)
	return err
}

// InsertAppliedOp inside a transaction records its inverse.
func (t *txStore) InsertAppliedOp(_ context.Context, arg db.InsertAppliedOpParams) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	u, err := t.insertAppliedOpLocked(arg)
	t.record(u)
	return err
}

// PruneAppliedOps inside a transaction records its inverse.
func (t *txStore) PruneAppliedOps(_ context.Context, arg db.PruneAppliedOpsParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.pruneAppliedOpsLocked(arg)
	t.record(u)
	return n, err
}

// DeleteItem inside a transaction records its inverse.
func (t *txStore) DeleteItem(_ context.Context, id int64) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	u, err := t.deleteItemLocked(id)
	t.record(u)
	return err
}

// RecordMember is the one write that survives in the product; inside a transaction it records its inverse.
func (t *txStore) RecordMember(_ context.Context, email string) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.recordMemberCalls++
	if t.failRecordMember != nil {
		return t.failRecordMember
	}
	if !t.members[email] {
		t.members[email] = true
		t.record(func() { delete(t.members, email) })
	}
	return nil
}
