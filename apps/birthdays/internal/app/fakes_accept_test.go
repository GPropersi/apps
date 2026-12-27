package app

import (
	"context"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

// Fakes for the accept queries: the batch's items and the copies made from them.

// ListBatchItems mirrors the SQL: a batch's item ids and snapshot groups, ascending id.
func (s *fakeStore) ListBatchItems(_ context.Context, batchID int64) ([]db.ListBatchItemsRow, error) {
	if s.failAcceptQuery == "ListBatchItems" {
		return nil, errBoom
	}
	var out []db.ListBatchItemsRow
	for _, it := range s.sendItems {
		if it.BatchID == batchID {
			out = append(out, db.ListBatchItemsRow{ID: it.ID, LinkGroupID: pgtype.Int8{Int64: it.LinkGroupID, Valid: it.LinkGroupID != 0}})
		}
	}
	slices.SortFunc(out, func(x, y db.ListBatchItemsRow) int { return int(x.ID - y.ID) })
	return out, nil
}

// InsertBirthdayCopies mirrors the SQL: kind by case-insensitive name among built-ins and the owner's customs (built-ins
// first) else Other; the group only when in joinable; ids from nextID, returned in item id order.
func (s *fakeStore) InsertBirthdayCopies(_ context.Context, a db.InsertBirthdayCopiesParams) ([]int64, error) {
	if s.failAcceptQuery == "InsertBirthdayCopies" {
		return nil, errBoom
	}
	var picked []fSendItem
	for _, it := range s.sendItems {
		if it.BatchID == a.BatchID && slices.Contains(a.ItemIds, it.ID) {
			picked = append(picked, it)
		}
	}
	slices.SortFunc(picked, func(x, y fSendItem) int { return int(x.ID - y.ID) })
	var out []int64
	for _, it := range picked {
		kind := int64(kindOtherID)
		var best *fKind
		for i, k := range s.kinds {
			if !strings.EqualFold(k.Name, it.KindName) || (k.UserID != 0 && k.UserID != a.OwnerID) {
				continue
			}
			if best == nil || (k.UserID == 0 && best.UserID != 0) {
				best = &s.kinds[i]
			}
		}
		if best != nil {
			kind = best.ID
		}
		b := fBirthday{OwnerID: a.OwnerID, Name: it.Name, Month: it.Month, Day: it.Day, KindID: kind, OneOff: !it.Yearly}
		if it.Year != 0 {
			b.Year = pgtype.Int2{Int16: it.Year, Valid: true}
		}
		if it.LinkGroupID != 0 && slices.Contains(a.Joinable, it.LinkGroupID) {
			b.LinkGroupID = it.LinkGroupID
		}
		s.nextID++
		b.ID = s.nextID
		s.birthdays = append(s.birthdays, b)
		out = append(out, b.ID)
	}
	if s.shortInsertCopies && len(out) > 0 {
		out = out[:len(out)-1]
	}
	return out, nil
}

// InsertCopyReminders mirrors the SQL: one reminder row per owned id.
func (s *fakeStore) InsertCopyReminders(_ context.Context, a db.InsertCopyRemindersParams) (int64, error) {
	if s.failAcceptQuery == "InsertCopyReminders" {
		return 0, errBoom
	}
	var n int64
	for _, b := range s.birthdays {
		if b.OwnerID == a.UserID && slices.Contains(a.Ids, b.ID) {
			s.reminders = append(s.reminders, fReminder{BirthdayID: b.ID, UserID: a.UserID, Offsets: slices.Clone(a.Offsets)})
			n++
		}
	}
	if s.shortCopyReminders && n > 0 {
		n--
	}
	return n, nil
}
