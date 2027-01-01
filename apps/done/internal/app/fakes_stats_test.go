package app

import (
	"context"
	"sort"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// viewerItemIDsLocked is the set of item ids the viewer belongs to. Caller holds s.mu.
func (s *fakeStore) viewerItemIDsLocked(viewer string) map[int64]bool {
	ids := map[int64]bool{}
	for _, m := range s.itemMembers {
		if m.Email == viewer {
			ids[m.ItemID] = true
		}
	}
	return ids
}

// ListViewerItemMembers mirrors the SQL: every member of every item the viewer is on, ordered item, join time, email.
func (s *fakeStore) ListViewerItemMembers(_ context.Context, viewer string) ([]db.ListViewerItemMembersRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	if s.failListViewerItemMembers != nil {
		return nil, s.failListViewerItemMembers
	}
	ids := s.viewerItemIDsLocked(viewer)
	var rows []db.ListViewerItemMembersRow
	for _, m := range s.itemMembers {
		if ids[m.ItemID] {
			rows = append(rows, db.ListViewerItemMembersRow{ItemID: m.ItemID, Email: m.Email, JoinedAt: m.JoinedAt, Pending: !s.members[m.Email]})
		}
	}
	sort.Slice(rows, func(i, j int) bool {
		a, b := rows[i], rows[j]
		if a.ItemID != b.ItemID {
			return a.ItemID < b.ItemID
		}
		if !a.JoinedAt.Time.Equal(b.JoinedAt.Time) {
			return a.JoinedAt.Time.Before(b.JoinedAt.Time)
		}
		return a.Email < b.Email
	})
	return rows, nil
}

// ListViewerTodayLogs mirrors the SQL: counted rows of one day for the viewer's items, ordered item then email.
func (s *fakeStore) ListViewerTodayLogs(_ context.Context, arg db.ListViewerTodayLogsParams) ([]db.ListViewerTodayLogsRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	if s.failListViewerTodayLogs != nil {
		return nil, s.failListViewerTodayLogs
	}
	ids := s.viewerItemIDsLocked(arg.ViewerEmail)
	var rows []db.ListViewerTodayLogsRow
	for _, l := range s.logs {
		if ids[l.ItemID] && l.Day.Time.Equal(arg.Day.Time) && l.Count > 0 {
			rows = append(rows, db.ListViewerTodayLogsRow{ItemID: l.ItemID, Email: l.Email, Count: l.Count})
		}
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].ItemID != rows[j].ItemID {
			return rows[i].ItemID < rows[j].ItemID
		}
		return rows[i].Email < rows[j].Email
	})
	return rows, nil
}

// ListViewerWeekTotals mirrors the SQL: per item and day sums of counted rows over the inclusive range, with the
// scope chosen per item (every member for a Together item, the viewer only otherwise).
func (s *fakeStore) ListViewerWeekTotals(_ context.Context, arg db.ListViewerWeekTotalsParams) ([]db.ListViewerWeekTotalsRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	if s.failListViewerWeekTotals != nil {
		return nil, s.failListViewerWeekTotals
	}
	ids := s.viewerItemIDsLocked(arg.ViewerEmail)
	type key struct {
		item int64
		day  time.Time
	}
	sums := map[key]int64{}
	for _, l := range s.logs {
		if !ids[l.ItemID] || l.Count <= 0 || l.Day.Time.Before(arg.FromDay.Time) || l.Day.Time.After(arg.ToDay.Time) {
			continue
		}
		if l.Email == arg.ViewerEmail || s.items[l.ItemID].SharingMode == "together" {
			sums[key{l.ItemID, l.Day.Time}] += int64(l.Count)
		}
	}
	var rows []db.ListViewerWeekTotalsRow
	for k, v := range sums {
		rows = append(rows, db.ListViewerWeekTotalsRow{ItemID: k.item, Day: pgtype.Date{Time: k.day, Valid: true}, Total: v})
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].ItemID != rows[j].ItemID {
			return rows[i].ItemID < rows[j].ItemID
		}
		return rows[i].Day.Time.Before(rows[j].Day.Time)
	})
	return rows, nil
}
