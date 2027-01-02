package app

import (
	"context"
	"errors"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// errLogsContentCheck is what the fake SetLog returns for a row the real table would refuse.
var errLogsContentCheck = errors.New(`new row for relation "logs" violates check constraint "logs_content_check"`)

// logIndexLocked is the index of the (item, email, day) row in s.logs, or -1. Caller holds s.mu.
func (s *fakeStore) logIndexLocked(itemID int64, email string, day pgtype.Date) int {
	for i, l := range s.logs {
		if l.ItemID == itemID && l.Email == email && l.Day.Time.Equal(day.Time) {
			return i
		}
	}
	return -1
}

// GetLog mirrors the SQL: one row or pgx.ErrNoRows.
func (s *fakeStore) GetLog(_ context.Context, arg db.GetLogParams) (db.Log, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	if s.failGetLog != nil {
		return db.Log{}, s.failGetLog
	}
	if i := s.logIndexLocked(arg.ItemID, arg.Email, arg.Day); i >= 0 {
		return s.logs[i], nil
	}
	return db.Log{}, pgx.ErrNoRows
}

// setLogLocked mirrors the upsert: a new row sets logged_at and updated_at to now, an update keeps logged_at. It
// refuses what logs_content_check refuses. It returns an undo. Caller holds s.mu.
func (s *fakeStore) setLogLocked(arg db.SetLogParams) (undo, error) {
	s.storeCalls++
	if s.failSetLog != nil {
		return nil, s.failSetLog
	}
	if arg.Count == 0 && !arg.Note.Valid {
		return nil, errLogsContentCheck
	}
	old := s.logs
	next := append([]db.Log(nil), old...)
	if i := s.logIndexLocked(arg.ItemID, arg.Email, arg.Day); i >= 0 {
		next[i].Count, next[i].Note, next[i].UpdatedAt = arg.Count, arg.Note, arg.Now
	} else {
		next = append(next, db.Log{ItemID: arg.ItemID, Email: arg.Email, Day: arg.Day, Count: arg.Count, Note: arg.Note,
			LoggedAt: arg.Now, UpdatedAt: arg.Now})
	}
	s.logs = next
	return func() { s.logs = old }, nil
}

// SetLog outside a transaction (no undo); inside one, txStore's override records the inverse.
func (s *fakeStore) SetLog(_ context.Context, arg db.SetLogParams) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.setLogLocked(arg)
	return err
}

// deleteLogLocked removes the row if present and returns an undo. Caller holds s.mu.
func (s *fakeStore) deleteLogLocked(arg db.DeleteLogParams) (undo, error) {
	s.storeCalls++
	if s.failDeleteLog != nil {
		return nil, s.failDeleteLog
	}
	old := s.logs
	i := s.logIndexLocked(arg.ItemID, arg.Email, arg.Day)
	if i < 0 {
		return func() {}, nil
	}
	next := append([]db.Log(nil), old[:i]...)
	s.logs = append(next, old[i+1:]...)
	return func() { s.logs = old }, nil
}

// DeleteLog outside a transaction (no undo); inside one, txStore's override records the inverse.
func (s *fakeStore) DeleteLog(_ context.Context, arg db.DeleteLogParams) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.deleteLogLocked(arg)
	return err
}

// deleteDayLogsLocked mirrors DeleteDayLogsWithoutNote: every member's row of the day with no note goes. It returns an
// undo. Caller holds s.mu.
func (s *fakeStore) deleteDayLogsLocked(arg db.DeleteDayLogsWithoutNoteParams) (undo, error) {
	s.storeCalls++
	if s.failDeleteDayLogs != nil {
		return nil, s.failDeleteDayLogs
	}
	old := s.logs
	next := make([]db.Log, 0, len(old))
	for _, l := range old {
		if l.ItemID == arg.ItemID && l.Day.Time.Equal(arg.Day.Time) && !l.Note.Valid {
			continue
		}
		next = append(next, l)
	}
	s.logs = next
	return func() { s.logs = old }, nil
}

// DeleteDayLogsWithoutNote outside a transaction (no undo); inside one, txStore's override records the inverse.
func (s *fakeStore) DeleteDayLogsWithoutNote(_ context.Context, arg db.DeleteDayLogsWithoutNoteParams) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.deleteDayLogsLocked(arg)
	return err
}

// zeroDayCountsLocked mirrors ZeroDayCounts: rows of the day with count above 0 get count 0 and updated_at now. It
// refuses what logs_content_check refuses (a row left at count 0 with no note). It returns an undo. Caller holds s.mu.
func (s *fakeStore) zeroDayCountsLocked(arg db.ZeroDayCountsParams) (undo, error) {
	s.storeCalls++
	if s.failZeroDayCounts != nil {
		return nil, s.failZeroDayCounts
	}
	old := s.logs
	next := append([]db.Log(nil), old...)
	for i := range next {
		l := &next[i]
		if l.ItemID != arg.ItemID || !l.Day.Time.Equal(arg.Day.Time) || l.Count <= 0 {
			continue
		}
		if !l.Note.Valid {
			return nil, errLogsContentCheck
		}
		l.Count, l.UpdatedAt = 0, arg.Now
	}
	s.logs = next
	return func() { s.logs = old }, nil
}

// ZeroDayCounts outside a transaction (no undo); inside one, txStore's override records the inverse.
func (s *fakeStore) ZeroDayCounts(_ context.Context, arg db.ZeroDayCountsParams) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.zeroDayCountsLocked(arg)
	return err
}

// SumItemCount mirrors the SQL: a NULL email sums every row of the item.
func (s *fakeStore) SumItemCount(_ context.Context, arg db.SumItemCountParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	if s.failSumItemCount != nil {
		return 0, s.failSumItemCount
	}
	var total int64
	for _, l := range s.logs {
		if l.ItemID == arg.ItemID && (!arg.Email.Valid || l.Email == arg.Email.String) {
			total += int64(l.Count)
		}
	}
	return total, nil
}

// CountItemDoneDays mirrors the SQL: days whose scope sum of counts is above 0; a NULL email covers every row.
func (s *fakeStore) CountItemDoneDays(_ context.Context, arg db.CountItemDoneDaysParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	if s.failCountItemDoneDays != nil {
		return 0, s.failCountItemDoneDays
	}
	sums := map[time.Time]int64{}
	for _, l := range s.logs {
		if l.ItemID == arg.ItemID && (!arg.Email.Valid || l.Email == arg.Email.String) {
			sums[l.Day.Time] += int64(l.Count)
		}
	}
	var n int64
	for _, v := range sums {
		if v > 0 {
			n++
		}
	}
	return n, nil
}

// ListDayCounts mirrors the SQL: per-day sums over the inclusive range, ordered by day; a note-only row sums 0.
func (s *fakeStore) ListDayCounts(_ context.Context, arg db.ListDayCountsParams) ([]db.ListDayCountsRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	if s.failListDayCounts != nil {
		return nil, s.failListDayCounts
	}
	var rows []db.ListDayCountsRow
	for _, l := range s.logs {
		if l.ItemID != arg.ItemID || (arg.Email.Valid && l.Email != arg.Email.String) {
			continue
		}
		if l.Day.Time.Before(arg.FromDay.Time) || l.Day.Time.After(arg.ToDay.Time) {
			continue
		}
		found := false
		for i := range rows {
			if rows[i].Day.Time.Equal(l.Day.Time) {
				rows[i].Total += int64(l.Count)
				found = true
				break
			}
		}
		if !found {
			rows = append(rows, db.ListDayCountsRow{Day: l.Day, Total: int64(l.Count)})
		}
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].Day.Time.Before(rows[j].Day.Time) })
	return rows, nil
}

// GetAppliedOp mirrors the SQL: the stored hash and result, or pgx.ErrNoRows.
func (s *fakeStore) GetAppliedOp(_ context.Context, arg db.GetAppliedOpParams) (db.GetAppliedOpRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	if s.failGetAppliedOp != nil {
		return db.GetAppliedOpRow{}, s.failGetAppliedOp
	}
	for _, o := range s.appliedOps {
		if o.ItemID == arg.ItemID && o.Email == arg.Email && o.OpID == arg.OpID {
			return db.GetAppliedOpRow{PayloadHash: o.PayloadHash, Result: o.Result}, nil
		}
	}
	return db.GetAppliedOpRow{}, pgx.ErrNoRows
}

// insertAppliedOpLocked mirrors the insert, including the primary key and the hash-length check. It returns an undo.
// Caller holds s.mu.
func (s *fakeStore) insertAppliedOpLocked(arg db.InsertAppliedOpParams) (undo, error) {
	s.storeCalls++
	if s.failInsertAppliedOp != nil {
		return nil, s.failInsertAppliedOp
	}
	if len(arg.PayloadHash) != 32 {
		return nil, errors.New(`new row for relation "applied_ops" violates check constraint "applied_ops_payload_hash_check"`)
	}
	for _, o := range s.appliedOps {
		if o.ItemID == arg.ItemID && o.Email == arg.Email && o.OpID == arg.OpID {
			return nil, errors.New(`duplicate key value violates unique constraint "applied_ops_pkey"`)
		}
	}
	old := s.appliedOps
	next := append([]db.AppliedOp(nil), old...)
	s.appliedOps = append(next, db.AppliedOp{ItemID: arg.ItemID, Email: arg.Email, OpID: arg.OpID,
		PayloadHash: arg.PayloadHash, Result: arg.Result, CreatedAt: arg.CreatedAt})
	return func() { s.appliedOps = old }, nil
}

// InsertAppliedOp outside a transaction (no undo); inside one, txStore's override records the inverse.
func (s *fakeStore) InsertAppliedOp(_ context.Context, arg db.InsertAppliedOpParams) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.insertAppliedOpLocked(arg)
	return err
}

// pruneAppliedOpsLocked deletes up to batch rows with created_at strictly before the cutoff, oldest first, and returns
// the count and an undo. Caller holds s.mu. (Row locks held by other transactions do not exist in the fake.)
func (s *fakeStore) pruneAppliedOpsLocked(arg db.PruneAppliedOpsParams) (int64, undo, error) {
	s.storeCalls++
	s.pruneCalls++
	s.pruneBatchLimit = int(arg.Batch)
	if s.failPruneAppliedOps != nil {
		return 0, nil, s.failPruneAppliedOps
	}
	old := s.appliedOps
	var idx []int
	for i, o := range old {
		if o.CreatedAt.Time.Before(arg.Cutoff.Time) {
			idx = append(idx, i)
		}
	}
	sort.SliceStable(idx, func(a, b int) bool { return old[idx[a]].CreatedAt.Time.Before(old[idx[b]].CreatedAt.Time) })
	if len(idx) > int(arg.Batch) {
		idx = idx[:max(int(arg.Batch), 0)]
	}
	drop := map[int]bool{}
	for _, i := range idx {
		drop[i] = true
	}
	kept := make([]db.AppliedOp, 0, len(old))
	for i, o := range old {
		if !drop[i] {
			kept = append(kept, o)
		}
	}
	s.appliedOps = kept
	return int64(len(idx)), func() { s.appliedOps = old }, nil
}

// PruneAppliedOps outside a transaction (no undo); inside one, txStore's override records the inverse.
func (s *fakeStore) PruneAppliedOps(_ context.Context, arg db.PruneAppliedOpsParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.pruneAppliedOpsLocked(arg)
	return n, err
}
