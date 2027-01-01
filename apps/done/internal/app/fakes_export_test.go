package app

import (
	"context"
	"sort"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// ListExportLogs mirrors the SQL: the viewer's own rows of the items they are a member of, in (item, day) order after
// the keyset cursor, at most MaxRows. It counts calls and can fail from a given call on.
func (s *fakeStore) ListExportLogs(_ context.Context, arg db.ListExportLogsParams) ([]db.ListExportLogsRow, error) {
	s.mu.Lock()
	s.storeCalls++
	s.exportCalls++
	call := s.exportCalls
	hook := s.onListExportLogs
	s.mu.Unlock()
	if hook != nil {
		hook(call, arg)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failListExportLogs != nil && (s.failExportFromCall == 0 || call >= s.failExportFromCall) {
		return nil, s.failListExportLogs
	}
	ids := s.viewerItemIDsLocked(arg.ViewerEmail)
	var rows []db.ListExportLogsRow
	for _, l := range s.logs {
		if l.Email != arg.ViewerEmail || !ids[l.ItemID] {
			continue
		}
		after := l.ItemID > arg.AfterItemID || (l.ItemID == arg.AfterItemID && l.Day.Time.After(arg.AfterDay.Time))
		if !after {
			continue
		}
		rows = append(rows, db.ListExportLogsRow{ItemID: l.ItemID, Name: s.items[l.ItemID].Name, Day: l.Day, Count: l.Count,
			Note: l.Note, LoggedAt: l.LoggedAt})
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].ItemID != rows[j].ItemID {
			return rows[i].ItemID < rows[j].ItemID
		}
		return rows[i].Day.Time.Before(rows[j].Day.Time)
	})
	if len(rows) > int(arg.MaxRows) {
		rows = rows[:arg.MaxRows]
	}
	return rows, nil
}
