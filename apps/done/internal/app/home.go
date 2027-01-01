package app

import (
	"context"
	"net/http"
	"sort"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// homeByJSON is one member who logged a counted row on the day.
type homeByJSON struct {
	Email string `json:"email"`
	Count int    `json:"count"`
}

// homeTodayJSON is an item's state on the viewer's logical day. Count and Done are the viewer's own; DayTotal follows
// the shared contract (scope total, 1 for a done once item); By lists every member with a counted row, in join order.
type homeTodayJSON struct {
	Done     bool         `json:"done"`
	Count    int          `json:"count"`
	DayTotal int          `json:"day_total"`
	By       []homeByJSON `json:"by"`
}

// homeItemJSON is one tile of the home screen: the item answer plus its members, today's state and the week.
type homeItemJSON struct {
	itemJSON
	Members []memberJSON  `json:"members"`
	Today   homeTodayJSON `json:"today"`
	Week    *logWeekJSON  `json:"week"`
}

// homeAnswer is the GET /api/home body.
type homeAnswer struct {
	Today    string         `json:"today"`
	Settings settingsJSON   `json:"settings"`
	Items    []homeItemJSON `json:"items"`
}

// homeData is what the bulk queries return, grouped by item id.
type homeData struct {
	items    []db.ListViewerItemsRow
	members  map[int64][]db.ListViewerItemMembersRow
	today    map[int64][]db.ListViewerTodayLogsRow
	weekDays map[int64]map[Day]int64
}

// loadHomeData runs the four bulk reads for the viewer: a fixed number of queries whatever the item count.
func loadHomeData(ctx context.Context, q db.Querier, viewer string, clock viewerClock) (homeData, error) {
	d := homeData{members: map[int64][]db.ListViewerItemMembersRow{}, today: map[int64][]db.ListViewerTodayLogsRow{},
		weekDays: map[int64]map[Day]int64{}}
	var err error
	if d.items, err = q.ListViewerItems(ctx, viewer); err != nil {
		return homeData{}, err
	}
	memberRows, err := q.ListViewerItemMembers(ctx, viewer)
	if err != nil {
		return homeData{}, err
	}
	for _, m := range memberRows {
		d.members[m.ItemID] = append(d.members[m.ItemID], m)
	}
	todayRows, err := q.ListViewerTodayLogs(ctx, db.ListViewerTodayLogsParams{ViewerEmail: viewer, Day: toPGDate(clock.today)})
	if err != nil {
		return homeData{}, err
	}
	for _, l := range todayRows {
		d.today[l.ItemID] = append(d.today[l.ItemID], l)
	}
	weekFrom := WeekStart(clock.today, clock.weekStart)
	weekRows, err := q.ListViewerWeekTotals(ctx, db.ListViewerWeekTotalsParams{ViewerEmail: viewer,
		FromDay: toPGDate(weekFrom), ToDay: toPGDate(weekFrom.AddDays(6))})
	if err != nil {
		return homeData{}, err
	}
	for _, w := range weekRows {
		if d.weekDays[w.ItemID] == nil {
			d.weekDays[w.ItemID] = map[Day]int64{}
		}
		d.weekDays[w.ItemID][dayOf(w.Day.Time)] = w.Total
	}
	return d, nil
}

// joinOrder maps each member's email to its index in join order (the order of the members list).
// The member row types differ per query, so email reads one member's address (a one-line accessor).
func joinOrder[M any](members []M, email func(M) string) map[string]int {
	order := make(map[string]int, len(members))
	for i, m := range members {
		order[email(m)] = i
	}
	return order
}

// joinRank is a member's place in join order; an email with no membership row (cannot happen in SQL) sorts last.
func joinRank(order map[string]int, email string) int {
	if i, ok := order[email]; ok {
		return i
	}
	return len(order)
}

// homeToday builds an item's today block from the day's counted rows. The scope is the viewer's own rows unless the
// item is Together (an unknown sharing mode fails closed to own rows); a once item's done day total is 1.
func homeToday(viewer string, item db.ListViewerItemsRow, members []db.ListViewerItemMembersRow, rows []db.ListViewerTodayLogsRow) homeTodayJSON {
	order := joinOrder(members, func(m db.ListViewerItemMembersRow) string { return m.Email })
	sort.SliceStable(rows, func(i, j int) bool {
		return joinRank(order, rows[i].Email) < joinRank(order, rows[j].Email)
	})
	out := homeTodayJSON{By: make([]homeByJSON, 0, len(rows))}
	var total int64
	for _, r := range rows {
		out.By = append(out.By, homeByJSON{Email: r.Email, Count: int(r.Count)})
		if r.Email == viewer {
			out.Count = int(r.Count)
		}
		if item.SharingMode == "together" || r.Email == viewer {
			total += int64(r.Count)
		}
	}
	out.Done = out.Count > 0
	if item.Mode == "once" && total > 0 {
		total = 1
	}
	out.DayTotal = int(total)
	return out
}

// homeWeek is the week block: nil unless the item has a total or days target. Progress is weekProgress over the
// scope's per-day totals; a Together item sums every member's rows (the write response's week block does the same).
func homeWeek(item db.ListViewerItemsRow, weekStart Day, days map[Day]int64) *logWeekJSON {
	return weekBlock(item.Mode, item.TargetKind, int(item.DailyGoal.Int32), int(item.TargetValue.Int32), weekStart, days)
}

// weekBlock is the week block shared by the home tile and the stats body: nil unless the item has a total or days
// target, else the week's start, progress over the per-day totals and the target.
func weekBlock(mode, targetKind string, dailyGoal, targetValue int, weekStart Day, days map[Day]int64) *logWeekJSON {
	if targetKind != "total" && targetKind != "days" {
		return nil
	}
	return &logWeekJSON{Start: weekStart.String(), Progress: weekProgress(targetKind, dayGoal(mode, dailyGoal), days),
		Target: targetValue}
}

// buildHome assembles the answer from the bulk data.
func buildHome(viewer string, clock viewerClock, d homeData) homeAnswer {
	weekStart := WeekStart(clock.today, clock.weekStart)
	out := homeAnswer{Today: clock.today.String(), Settings: settingsAnswer(clock.settings, clock.isDefault),
		Items: make([]homeItemJSON, 0, len(d.items))}
	for _, item := range d.items {
		members := d.members[item.ID]
		tile := homeItemJSON{itemJSON: itemFromListRow(item), Members: make([]memberJSON, 0, len(members)),
			Today: homeToday(viewer, item, members, d.today[item.ID]), Week: homeWeek(item, weekStart, d.weekDays[item.ID])}
		for _, m := range members {
			tile.Members = append(tile.Members, memberJSON{Email: m.Email, Pending: m.Pending})
		}
		out.Items = append(out.Items, tile)
	}
	return out
}

// handleHome serves GET /api/home: everything the home screen needs in one request.
func (s *Server) handleHome(w http.ResponseWriter, r *http.Request) {
	viewer, ok := s.memberViewer(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}
	clock, err := viewerDay(r.Context(), s.Store, viewer, s.now())
	if err != nil {
		s.Logger.Error("home failed", "step", "viewer day", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	data, err := loadHomeData(r.Context(), s.Store, viewer, clock)
	if err != nil {
		s.Logger.Error("home failed", "step", "load", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, buildHome(viewer, clock, data))
}
