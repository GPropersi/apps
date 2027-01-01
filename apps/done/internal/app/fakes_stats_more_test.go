package app

import (
	"context"
	"sort"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// scopedDayTotalsLocked mirrors the stats SQL's per-day CTE: per-day sums of counted rows in the scope (a NULL email
// covers every member). Caller holds s.mu.
func (s *fakeStore) scopedDayTotalsLocked(itemID int64, scope pgtype.Text) map[time.Time]int64 {
	sums := map[time.Time]int64{}
	for _, l := range s.logs {
		if l.ItemID == itemID && l.Count > 0 && (!scope.Valid || l.Email == scope.String) {
			sums[l.Day.Time] += int64(l.Count)
		}
	}
	return sums
}

// inDays reports whether day is within the inclusive range.
func inDays(day time.Time, from, to pgtype.Date) bool {
	return !day.Before(from.Time) && !day.After(to.Time)
}

// ItemWindowTallies mirrors the SQL: sums and done-day counts of the week, 30-day and year windows.
func (s *fakeStore) ItemWindowTallies(_ context.Context, arg db.ItemWindowTalliesParams) (db.ItemWindowTalliesRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	if s.failItemWindowTallies != nil {
		return db.ItemWindowTalliesRow{}, s.failItemWindowTallies
	}
	var out db.ItemWindowTalliesRow
	for day, total := range s.scopedDayTotalsLocked(arg.ItemID, arg.Email) {
		if inDays(day, arg.WeekFrom, arg.WeekTo) {
			out.WeekSum += total
			out.WeekDays++
		}
		if inDays(day, arg.MonthFrom, arg.ToDay) {
			out.MonthSum += total
			out.MonthDays++
		}
		if inDays(day, arg.YearFrom, arg.ToDay) {
			out.YearSum += total
			out.YearDays++
		}
	}
	return out, nil
}

// ListWeekdayDoneDays mirrors the SQL: done days per ISO weekday over all time.
func (s *fakeStore) ListWeekdayDoneDays(_ context.Context, arg db.ListWeekdayDoneDaysParams) ([]db.ListWeekdayDoneDaysRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	if s.failListWeekdayDone != nil {
		return nil, s.failListWeekdayDone
	}
	byDow := map[int32]int64{}
	for day := range s.scopedDayTotalsLocked(arg.ItemID, arg.Email) {
		iso := int32(day.Weekday())
		if day.Weekday() == time.Sunday {
			iso = 7
		}
		byDow[iso]++
	}
	var rows []db.ListWeekdayDoneDaysRow
	for iso, n := range byDow {
		rows = append(rows, db.ListWeekdayDoneDaysRow{Isodow: iso, Days: n})
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].Isodow < rows[j].Isodow })
	return rows, nil
}

// ListRecentNotes mirrors the SQL: up to 10 noted rows, newest day, then newest update, then email.
func (s *fakeStore) ListRecentNotes(_ context.Context, itemID int64) ([]db.ListRecentNotesRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	if s.failListRecentNotes != nil {
		return nil, s.failListRecentNotes
	}
	var logs []db.Log
	for _, l := range s.logs {
		if l.ItemID == itemID && l.Note.Valid {
			logs = append(logs, l)
		}
	}
	sort.Slice(logs, func(i, j int) bool {
		a, b := logs[i], logs[j]
		if !a.Day.Time.Equal(b.Day.Time) {
			return a.Day.Time.After(b.Day.Time)
		}
		if !a.UpdatedAt.Time.Equal(b.UpdatedAt.Time) {
			return a.UpdatedAt.Time.After(b.UpdatedAt.Time)
		}
		return a.Email < b.Email
	})
	rows := []db.ListRecentNotesRow{}
	for _, l := range logs[:min(len(logs), 10)] {
		rows = append(rows, db.ListRecentNotesRow{Day: l.Day, Email: l.Email, Note: l.Note})
	}
	return rows, nil
}

// ListMemberTallies mirrors the SQL: each member's counted rows this week and all time.
func (s *fakeStore) ListMemberTallies(_ context.Context, arg db.ListMemberTalliesParams) ([]db.ListMemberTalliesRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	if s.failListMemberTallies != nil {
		return nil, s.failListMemberTallies
	}
	byEmail := map[string]*db.ListMemberTalliesRow{}
	for _, l := range s.logs {
		if l.ItemID != arg.ItemID || l.Count <= 0 {
			continue
		}
		r := byEmail[l.Email]
		if r == nil {
			r = &db.ListMemberTalliesRow{Email: l.Email}
			byEmail[l.Email] = r
		}
		r.AllSum += int64(l.Count)
		r.AllDays++
		if inDays(l.Day.Time, arg.WeekFrom, arg.WeekTo) {
			r.WeekSum += int64(l.Count)
			r.WeekDays++
		}
	}
	var rows []db.ListMemberTalliesRow
	for _, r := range byEmail {
		rows = append(rows, *r)
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].Email < rows[j].Email })
	return rows, nil
}
