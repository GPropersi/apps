package app

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// monthBounds is the first and last day of a calendar month.
func monthBounds(year int, month time.Month) (from, to Day) {
	return Day{Year: year, Month: month, Day: 1}, dayOf(time.Date(year, month+1, 0, 0, 0, 0, 0, time.UTC))
}

func monthLabel(year int, month time.Month) string { return fmt.Sprintf("%04d-%02d", year, int(month)) }

// monthDayJSON is one listed day of an item's month. Count and Note are the viewer's own row; Total and State follow
// the shared contract; By (present only for an item with 2+ members, possibly empty) lists the members who logged.
type monthDayJSON struct {
	Day   string        `json:"day"`
	State string        `json:"state"`
	Total int64         `json:"total"`
	Count int           `json:"count"`
	Note  *string       `json:"note"`
	By    *[]homeByJSON `json:"by,omitempty"`
}

// monthAnswer is the GET /api/items/{id}/month body.
type monthAnswer struct {
	ItemID int64          `json:"item_id"`
	Month  string         `json:"month"`
	Today  string         `json:"today"`
	Days   []monthDayJSON `json:"days"`
}

// monthDayRows is one day's rows: the viewer's own row (any kind) and every member's counted rows.
type monthDayRows struct {
	day     Day
	own     *db.ListItemMonthLogsRow
	counted []db.ListItemMonthLogsRow
}

// groupMonthRows splits the day-ordered rows into per-day groups.
func groupMonthRows(viewer string, rows []db.ListItemMonthLogsRow) []monthDayRows {
	var out []monthDayRows
	for i := range rows {
		r := rows[i]
		day := dayOf(r.Day.Time)
		if len(out) == 0 || out[len(out)-1].day != day {
			out = append(out, monthDayRows{day: day})
		}
		g := &out[len(out)-1]
		if r.Email == viewer {
			g.own = &rows[i]
		}
		if r.Count > 0 {
			g.counted = append(g.counted, r)
		}
	}
	return out
}

// monthState is the day state: "none" without a total, "partial" for a counts item with a days target below its daily
// goal, otherwise "done".
func monthState(item db.GetViewerItemRow, total int64) string {
	switch {
	case total <= 0:
		return "none"
	case item.Mode == "counts" && item.TargetKind == "days" && total < dayGoal(item.Mode, int(item.DailyGoal.Int32)):
		return "partial"
	}
	return "done"
}

// buildMonth assembles an item's month. A day is listed when the viewer has a row of any kind, when the scope has a
// counted row, or (for 2+ members) when any member has one; another member's note-only row never lists a day. The
// scope is the viewer's own rows unless the item is Together (an unknown sharing mode fails closed to own rows).
func buildMonth(viewer string, item db.GetViewerItemRow, clock viewerClock, year int, month time.Month,
	members []db.ListItemMembersRow, rows []db.ListItemMonthLogsRow) monthAnswer {
	order := joinOrder(members, func(m db.ListItemMembersRow) string { return m.Email })
	multi := len(members) >= 2
	out := monthAnswer{ItemID: item.ID, Month: monthLabel(year, month), Today: clock.today.String(), Days: []monthDayJSON{}}
	for _, g := range groupMonthRows(viewer, rows) {
		var total int64
		for _, r := range g.counted {
			if item.SharingMode == "together" || r.Email == viewer {
				total += int64(r.Count)
			}
		}
		listed := g.own != nil || total > 0 || (multi && len(g.counted) > 0)
		if !listed {
			continue
		}
		if item.Mode == "once" && total > 0 {
			total = 1
		}
		d := monthDayJSON{Day: g.day.String(), State: monthState(item, total), Total: total}
		if g.own != nil {
			d.Count = int(g.own.Count)
			if g.own.HasNote {
				note := g.own.Note
				d.Note = &note
			}
		}
		if multi {
			sort.SliceStable(g.counted, func(i, j int) bool {
				return joinRank(order, g.counted[i].Email) < joinRank(order, g.counted[j].Email)
			})
			by := make([]homeByJSON, 0, len(g.counted))
			for _, r := range g.counted {
				by = append(by, homeByJSON{Email: r.Email, Count: int(r.Count)})
			}
			d.By = &by
		}
		out.Days = append(out.Days, d)
	}
	return out
}

// handleItemMonth serves GET /api/items/{id}/month?month=YYYY-MM: one item's month calendar under the viewer's scope.
func (s *Server) handleItemMonth(w http.ResponseWriter, r *http.Request) {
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
	item, err := s.Store.GetViewerItem(r.Context(), db.GetViewerItemParams{ItemID: id, ViewerEmail: viewer})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	if err != nil {
		s.Logger.Error("month failed", "step", "item", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	clock, err := viewerDay(r.Context(), s.Store, viewer, s.now())
	if err != nil {
		s.Logger.Error("month failed", "step", "viewer day", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	year, month, err := parseMonth(r.URL.Query().Get("month"), clock.today)
	if err != nil {
		writeInvalid(w, "month")
		return
	}
	members, rows, err := loadMonth(r.Context(), s.Store, viewer, item.ID, year, month)
	if err != nil {
		s.Logger.Error("month failed", "step", "load", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, buildMonth(viewer, item, clock, year, month, members, rows))
}

// loadMonth runs the month's two store reads: the item's members and its rows over the month. The item was already
// read through GetViewerItem, so the viewer is a member.
func loadMonth(ctx context.Context, q db.Querier, viewer string, itemID int64, year int, month time.Month) ([]db.ListItemMembersRow, []db.ListItemMonthLogsRow, error) {
	from, to := monthBounds(year, month)
	members, err := q.ListItemMembers(ctx, db.ListItemMembersParams{ItemID: itemID, ViewerEmail: viewer})
	if err != nil {
		return nil, nil, err
	}
	rows, err := q.ListItemMonthLogs(ctx, db.ListItemMonthLogsParams{ViewerEmail: viewer, ItemID: itemID,
		FromDay: toPGDate(from), ToDay: toPGDate(to)})
	if err != nil {
		return nil, nil, err
	}
	return members, rows, nil
}

// calendarItemJSON is one item of the combined calendar's legend.
type calendarItemJSON struct {
	ID    int64  `json:"id"`
	Name  string `json:"name"`
	Emoji string `json:"emoji"`
	Color int    `json:"color"`
}

// calendarDayJSON is one day of the combined calendar with the ids of the items done that day.
type calendarDayJSON struct {
	Day   string  `json:"day"`
	Items []int64 `json:"items"`
}

// calendarAnswer is the GET /api/calendar body.
type calendarAnswer struct {
	Month string             `json:"month"`
	Today string             `json:"today"`
	Items []calendarItemJSON `json:"items"`
	Days  []calendarDayJSON  `json:"days"`
}

// buildCalendar lists the viewer's non-archived items in position order and, per day, the ids of those done that day
// in the same order. An id the item list does not hold (archived or left meanwhile) is dropped.
func buildCalendar(clock viewerClock, year int, month time.Month, items []db.ListViewerItemsRow, rows []db.ListViewerCalendarDaysRow) calendarAnswer {
	out := calendarAnswer{Month: monthLabel(year, month), Today: clock.today.String(), Items: []calendarItemJSON{}, Days: []calendarDayJSON{}}
	rank := map[int64]int{}
	for _, it := range items {
		if it.ArchivedAt.Valid {
			continue
		}
		rank[it.ID] = len(out.Items)
		out.Items = append(out.Items, calendarItemJSON{ID: it.ID, Name: it.Name, Emoji: it.Emoji, Color: int(it.Color)})
	}
	byDay := map[Day][]int64{}
	var days []Day
	for _, r := range rows {
		if _, ok := rank[r.ItemID]; !ok {
			continue
		}
		day := dayOf(r.Day.Time)
		if _, seen := byDay[day]; !seen {
			days = append(days, day)
		}
		byDay[day] = append(byDay[day], r.ItemID)
	}
	sort.Slice(days, func(i, j int) bool { return days[i].utc().Before(days[j].utc()) })
	for _, day := range days {
		ids := byDay[day]
		sort.Slice(ids, func(i, j int) bool { return rank[ids[i]] < rank[ids[j]] })
		out.Days = append(out.Days, calendarDayJSON{Day: day.String(), Items: ids})
	}
	return out
}

// loadCalendar runs the calendar's two store reads: the viewer's items and one query over the month for all of them.
func loadCalendar(ctx context.Context, q db.Querier, viewer string, from, to Day) ([]db.ListViewerItemsRow, []db.ListViewerCalendarDaysRow, error) {
	items, err := q.ListViewerItems(ctx, viewer)
	if err != nil {
		return nil, nil, err
	}
	rows, err := q.ListViewerCalendarDays(ctx, db.ListViewerCalendarDaysParams{ViewerEmail: viewer, FromDay: toPGDate(from), ToDay: toPGDate(to)})
	if err != nil {
		return nil, nil, err
	}
	return items, rows, nil
}

// handleCalendar serves GET /api/calendar?month=YYYY-MM: the combined month calendar of the viewer's items.
func (s *Server) handleCalendar(w http.ResponseWriter, r *http.Request) {
	viewer, ok := s.memberViewer(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}
	clock, err := viewerDay(r.Context(), s.Store, viewer, s.now())
	if err != nil {
		s.Logger.Error("calendar failed", "step", "viewer day", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	year, month, err := parseMonth(r.URL.Query().Get("month"), clock.today)
	if err != nil {
		writeInvalid(w, "month")
		return
	}
	from, to := monthBounds(year, month)
	items, rows, err := loadCalendar(r.Context(), s.Store, viewer, from, to)
	if err != nil {
		s.Logger.Error("calendar failed", "step", "load", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, buildCalendar(clock, year, month, items, rows))
}
