package app

import (
	"context"
	"sort"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// ListItemMonthLogs mirrors the SQL: the item's counted rows of every member and the viewer's own rows of any kind over
// the inclusive range, with a note only on the viewer's own row, ordered day then email.
func (s *fakeStore) ListItemMonthLogs(_ context.Context, arg db.ListItemMonthLogsParams) ([]db.ListItemMonthLogsRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	if s.failListItemMonthLogs != nil {
		return nil, s.failListItemMonthLogs
	}
	var rows []db.ListItemMonthLogsRow
	for _, l := range s.logs {
		if l.ItemID != arg.ItemID || !inDays(l.Day.Time, arg.FromDay, arg.ToDay) || (l.Count <= 0 && l.Email != arg.ViewerEmail) {
			continue
		}
		r := db.ListItemMonthLogsRow{Day: l.Day, Email: l.Email, Count: l.Count}
		if l.Email == arg.ViewerEmail {
			r.Note, r.HasNote = l.Note.String, l.Note.Valid
		}
		rows = append(rows, r)
	}
	sort.Slice(rows, func(i, j int) bool {
		if !rows[i].Day.Time.Equal(rows[j].Day.Time) {
			return rows[i].Day.Time.Before(rows[j].Day.Time)
		}
		return rows[i].Email < rows[j].Email
	})
	return rows, nil
}

// ListViewerCalendarDays mirrors the SQL: distinct (item, day) pairs with a counted row in the viewer's scope, for the
// viewer's non-archived items, ordered day then item id.
func (s *fakeStore) ListViewerCalendarDays(_ context.Context, arg db.ListViewerCalendarDaysParams) ([]db.ListViewerCalendarDaysRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	if s.failListViewerCalendarDays != nil {
		return nil, s.failListViewerCalendarDays
	}
	live := map[int64]bool{}
	for _, m := range s.itemMembers {
		if m.Email == arg.ViewerEmail && !m.ArchivedAt.Valid {
			live[m.ItemID] = true
		}
	}
	type key struct {
		item int64
		day  time.Time
	}
	seen := map[key]bool{}
	var rows []db.ListViewerCalendarDaysRow
	for _, l := range s.logs {
		if !live[l.ItemID] || l.Count <= 0 || !inDays(l.Day.Time, arg.FromDay, arg.ToDay) {
			continue
		}
		if l.Email != arg.ViewerEmail && s.items[l.ItemID].SharingMode != "together" {
			continue
		}
		k := key{l.ItemID, l.Day.Time}
		if !seen[k] {
			seen[k] = true
			rows = append(rows, db.ListViewerCalendarDaysRow{ItemID: l.ItemID, Day: pgtype.Date{Time: l.Day.Time, Valid: true}})
		}
	}
	sort.Slice(rows, func(i, j int) bool {
		if !rows[i].Day.Time.Equal(rows[j].Day.Time) {
			return rows[i].Day.Time.Before(rows[j].Day.Time)
		}
		return rows[i].ItemID < rows[j].ItemID
	})
	return rows, nil
}
