package app

import (
	"context"
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// statsSummaryJSON is the stats body's tallies over this week, the last 30 days, the year and all time.
type statsSummaryJSON struct {
	ThisWeek   int64 `json:"this_week"`
	Last30Days int64 `json:"last_30_days"`
	Year       int64 `json:"year"`
	AllTime    int64 `json:"all_time"`
}

// heatCellJSON is one counted day of the heatmap with its total and shade level.
type heatCellJSON struct {
	Day   string `json:"day"`
	Total int64  `json:"total"`
	Level int    `json:"level"`
}

// heatmapJSON is the heatmap's date range and its counted-day cells.
type heatmapJSON struct {
	From  string         `json:"from"`
	To    string         `json:"to"`
	Cells []heatCellJSON `json:"cells"`
}

// recentNoteJSON is one recent note with its day and author.
type recentNoteJSON struct {
	Day   string `json:"day"`
	Email string `json:"email"`
	Note  string `json:"note"`
}

// statsPersonJSON is one member with their own this-week and all-time tally.
type statsPersonJSON struct {
	Email    string `json:"email"`
	Pending  bool   `json:"pending"`
	ThisWeek int64  `json:"this_week"`
	AllTime  int64  `json:"all_time"`
}

// statsAnswer is the GET /api/items/{id}/stats body.
type statsAnswer struct {
	ItemID      int64             `json:"item_id"`
	Today       string            `json:"today"`
	Summary     statsSummaryJSON  `json:"summary"`
	Week        *logWeekJSON      `json:"week"`
	Heatmap     heatmapJSON       `json:"heatmap"`
	Weekdays    []weekdayRow      `json:"weekdays"`
	MostOften   *string           `json:"most_often"`
	Milestones  milestoneJSON     `json:"milestones"`
	RecentNotes []recentNoteJSON  `json:"recent_notes"`
	People      []statsPersonJSON `json:"people"`
}

// statsData is what the store queries return for one item.
type statsData struct {
	windows    db.ItemWindowTalliesRow
	dayCounts  []db.ListDayCountsRow
	allTime    int64
	weekdays   []db.ListWeekdayDoneDaysRow
	notes      []db.ListRecentNotesRow
	members    []db.ListItemMembersRow
	memberTall []db.ListMemberTalliesRow
}

// statsScope is the scope of the item's figures: the viewer's own rows unless the item is Together (an unknown
// sharing mode fails closed to own rows).
func statsScope(viewer string, item db.GetViewerItemRow) pgtype.Text {
	if item.SharingMode == "together" {
		return pgtype.Text{}
	}
	return pgtype.Text{String: viewer, Valid: true}
}

// loadStats runs the store reads of one item's stats. The item was already read through GetViewerItem, so the viewer
// is a member.
func loadStats(ctx context.Context, q db.Querier, viewer string, item db.GetViewerItemRow, clock viewerClock) (statsData, error) {
	scope := statsScope(viewer, item)
	weekFrom := WeekStart(clock.today, clock.weekStart)
	weekTo := weekFrom.AddDays(6)
	heatFrom := WeekStart(clock.today.AddDays(-(statsHeatmapDays - 1)), clock.weekStart)
	var d statsData
	var err error
	if d.windows, err = q.ItemWindowTallies(ctx, db.ItemWindowTalliesParams{ItemID: item.ID, Email: scope,
		WeekFrom: toPGDate(weekFrom), WeekTo: toPGDate(weekTo), MonthFrom: toPGDate(clock.today.AddDays(-29)),
		YearFrom: toPGDate(clock.today.AddDays(-(statsHeatmapDays - 1))), ToDay: toPGDate(clock.today)}); err != nil {
		return statsData{}, err
	}
	// One read covers the heatmap and the week: from the heatmap start to the end of this week.
	if d.dayCounts, err = q.ListDayCounts(ctx, db.ListDayCountsParams{ItemID: item.ID, Email: scope,
		FromDay: toPGDate(heatFrom), ToDay: toPGDate(weekTo)}); err != nil {
		return statsData{}, err
	}
	if d.allTime, err = allTimeTally(ctx, q, item, scope); err != nil {
		return statsData{}, err
	}
	if d.weekdays, err = q.ListWeekdayDoneDays(ctx, db.ListWeekdayDoneDaysParams{ItemID: item.ID, Email: scope}); err != nil {
		return statsData{}, err
	}
	if d.notes, err = q.ListRecentNotes(ctx, item.ID); err != nil {
		return statsData{}, err
	}
	if d.members, err = q.ListItemMembers(ctx, db.ListItemMembersParams{ItemID: item.ID, ViewerEmail: viewer}); err != nil {
		return statsData{}, err
	}
	if d.memberTall, err = q.ListMemberTallies(ctx, db.ListMemberTalliesParams{ItemID: item.ID,
		WeekFrom: toPGDate(weekFrom), WeekTo: toPGDate(weekTo)}); err != nil {
		return statsData{}, err
	}
	return d, nil
}

// statsDayTotals splits the day-count rows into the week's per-day totals (for weekProgress) and the heatmap cells
// (counted days up to today only, a once item's cell 1).
func statsDayTotals(item db.GetViewerItemRow, clock viewerClock, rows []db.ListDayCountsRow) (week map[Day]int64, heat heatmapJSON) {
	weekFrom := WeekStart(clock.today, clock.weekStart)
	week = map[Day]int64{}
	heat = heatmapJSON{From: WeekStart(clock.today.AddDays(-(statsHeatmapDays - 1)), clock.weekStart).String(),
		To: clock.today.String(), Cells: []heatCellJSON{}}
	var peak int64
	type cell struct {
		day   Day
		total int64
	}
	var cells []cell
	for _, r := range rows {
		day := dayOf(r.Day.Time)
		if r.Total <= 0 {
			continue
		}
		if !day.utc().Before(weekFrom.utc()) && !day.utc().After(weekFrom.AddDays(6).utc()) {
			week[day] = r.Total
		}
		if day.utc().After(clock.today.utc()) {
			continue
		}
		total := r.Total
		if item.Mode == "once" {
			total = 1
		}
		peak = max(peak, total)
		cells = append(cells, cell{day, total})
	}
	for _, c := range cells {
		heat.Cells = append(heat.Cells, heatCellJSON{Day: c.day.String(), Total: c.total, Level: heatLevel(item.Mode, c.total, peak)})
	}
	return week, heat
}

// statsPeople lists every member in join order with their own this-week and all-time tally.
func statsPeople(mode string, members []db.ListItemMembersRow, tallies []db.ListMemberTalliesRow) []statsPersonJSON {
	byEmail := make(map[string]db.ListMemberTalliesRow, len(tallies))
	for _, t := range tallies {
		byEmail[t.Email] = t
	}
	out := make([]statsPersonJSON, 0, len(members))
	for _, m := range members {
		t := byEmail[m.Email]
		out = append(out, statsPersonJSON{Email: m.Email, Pending: m.Pending,
			ThisWeek: tallyUnit(mode, t.WeekSum, t.WeekDays), AllTime: tallyUnit(mode, t.AllSum, t.AllDays)})
	}
	return out
}

// buildStats assembles the answer from the store data.
func buildStats(item db.GetViewerItemRow, clock viewerClock, d statsData) statsAnswer {
	weekDays, heat := statsDayTotals(item, clock, d.dayCounts)
	isoDays := make(map[int32]int64, len(d.weekdays))
	for _, w := range d.weekdays {
		isoDays[w.Isodow] = w.Days
	}
	bars, most := weekdayBars(clock.weekStart, isoDays)
	notes := make([]recentNoteJSON, 0, len(d.notes))
	for _, n := range d.notes {
		notes = append(notes, recentNoteJSON{Day: dayOf(n.Day.Time).String(), Email: n.Email, Note: n.Note.String})
	}
	week := weekBlock(item.Mode, item.TargetKind, int(item.DailyGoal.Int32), int(item.TargetValue.Int32),
		WeekStart(clock.today, clock.weekStart), weekDays)
	w := d.windows
	return statsAnswer{
		ItemID: item.ID, Today: clock.today.String(),
		Summary: statsSummaryJSON{ThisWeek: tallyUnit(item.Mode, w.WeekSum, w.WeekDays),
			Last30Days: tallyUnit(item.Mode, w.MonthSum, w.MonthDays), Year: tallyUnit(item.Mode, w.YearSum, w.YearDays),
			AllTime: d.allTime},
		Week: week, Heatmap: heat, Weekdays: bars, MostOften: most, Milestones: milestoneState(d.allTime),
		RecentNotes: notes, People: statsPeople(item.Mode, d.members, d.memberTall),
	}
}

// handleItemStats serves GET /api/items/{id}/stats: one item's aggregates under the viewer's scope and logical day.
func (s *Server) handleItemStats(w http.ResponseWriter, r *http.Request) {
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
		s.Logger.Error("stats failed", "step", "item", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	clock, err := viewerDay(r.Context(), s.Store, viewer, s.now())
	if err != nil {
		s.Logger.Error("stats failed", "step", "viewer day", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	data, err := loadStats(r.Context(), s.Store, viewer, item, clock)
	if err != nil {
		s.Logger.Error("stats failed", "step", "load", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, buildStats(item, clock, data))
}
