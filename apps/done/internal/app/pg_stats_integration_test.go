//go:build integration

package app

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// statsFor runs the stats read for a viewer the way the handler does, against the real database.
func (e *lpEnv) statsFor(viewer string, id int64, now time.Time) statsAnswer {
	e.t.Helper()
	ctx := context.Background()
	item, err := e.be.GetViewerItem(ctx, db.GetViewerItemParams{ItemID: id, ViewerEmail: viewer})
	if err != nil {
		e.t.Fatalf("GetViewerItem: %v", err)
	}
	clock, err := viewerDay(ctx, e.be, viewer, now)
	if err != nil {
		e.t.Fatalf("viewerDay: %v", err)
	}
	data, err := loadStats(ctx, e.be, viewer, item, clock)
	if err != nil {
		e.t.Fatalf("loadStats: %v", err)
	}
	return buildStats(item, clock, data)
}

// statsDigest reduces an answer to one comparable string; the figures are compared against literals.
func statsDigest(a statsAnswer) string {
	var cells, days, people, notes []string
	for _, c := range a.Heatmap.Cells {
		cells = append(cells, fmt.Sprintf("%s:%d:%d", c.Day, c.Total, c.Level))
	}
	for _, w := range a.Weekdays {
		days = append(days, fmt.Sprintf("%s:%d", w.Weekday, w.Days))
	}
	for _, p := range a.People {
		people = append(people, fmt.Sprintf("%s:%v:%d:%d", p.Email, p.Pending, p.ThisWeek, p.AllTime))
	}
	for _, n := range a.RecentNotes {
		notes = append(notes, fmt.Sprintf("%s:%s:%s", n.Day, n.Email, n.Note))
	}
	week, most, next := "nil", "nil", "nil"
	if a.Week != nil {
		week = fmt.Sprintf("%s %d/%d", a.Week.Start, a.Week.Progress, a.Week.Target)
	}
	if a.MostOften != nil {
		most = *a.MostOften
	}
	if a.Milestones.Next != nil {
		next = fmt.Sprintf("%d/%d", *a.Milestones.Next, *a.Milestones.ToGo)
	}
	return fmt.Sprintf("summary=%d/%d/%d/%d week=%s cells=[%s] weekdays=[%s] most=%s ms=%d/%v/%s people=[%s] notes=[%s]",
		a.Summary.ThisWeek, a.Summary.Last30Days, a.Summary.Year, a.Summary.AllTime, week, strings.Join(cells, " "),
		strings.Join(days, " "), most, a.Milestones.Total, a.Milestones.Reached, next, strings.Join(people, " "),
		strings.Join(notes, " "))
}

func (e *lpEnv) setWeekStart(email, weekStart string) {
	e.t.Helper()
	if _, err := e.pool.Exec(context.Background(), "UPDATE user_settings SET week_start = $2 WHERE email = $1", email, weekStart); err != nil {
		e.t.Fatalf("set week start: %v", err)
	}
}

// TestPGItemStats checks every figure against hand-computed literals. The viewer's zone is Kiritimati, so with now =
// 2026-06-10 16:00 UTC the viewer's today is Thursday 2026-06-11 (not the UTC date); today+1 (06-12) is in this week
// under both week starts. The heatmap starts at the week start on or before today-364 (2025-06-12, a Thursday):
// Monday 2025-06-09 or Sunday 2025-06-08.
func TestPGItemStats(t *testing.T) {
	e := newLP(t)
	ctx := context.Background()
	const v, b, c, ghost = "v@t.test", "b@t.test", "c@t.test", "ghost@t.test"
	for _, m := range []string{v, b, c} { // ghost has no members row: pending
		if _, err := e.pool.Exec(ctx, "INSERT INTO members (email) VALUES ($1)", m); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Date(2026, 6, 10, 16, 0, 0, 0, time.UTC)
	e.settings(v, "Pacific/Kiritimati", "monday")

	// A: an Each once item. Viewer rows on every edge day; b's row and the note-only row move no figure of the viewer.
	each := e.item("once", "each", "none", 0, 0)
	seedMember(t, e.pool, each, v, 0, 0, false)
	seedMember(t, e.pool, each, b, 0, 1, false)
	seedMember(t, e.pool, each, ghost, 0, 2, false)
	for _, day := range []string{"2026-06-12", "2026-06-11", "2026-05-13", "2026-05-12", "2025-06-12", "2025-06-11", "2025-06-09", "2025-06-08", "2025-06-07"} {
		e.row(each, v, day, 1, "")
	}
	e.row(each, v, "2026-06-10", 0, "hello") // note-only
	e.row(each, b, "2026-06-11", 1, "")

	// T: a Together once item; two members on the same days count once. c's rows go when c leaves.
	tog := e.item("once", "together", "none", 0, 0)
	seedMember(t, e.pool, tog, v, 0, 0, false)
	seedMember(t, e.pool, tog, b, 0, 1, false)
	seedMember(t, e.pool, tog, c, 0, 2, false)
	e.row(tog, v, "2026-06-11", 1, "")
	e.row(tog, b, "2026-06-11", 1, "")
	e.row(tog, v, "2026-06-10", 1, "")
	e.row(tog, b, "2026-06-09", 1, "")
	e.row(tog, b, "2026-06-12", 1, "")
	e.row(tog, c, "2026-06-08", 1, "")

	// C: a Together counts item with a daily goal of 3 and a days target of 2.
	cnt := e.item("counts", "together", "days", 2, 3)
	seedMember(t, e.pool, cnt, v, 0, 0, false)
	seedMember(t, e.pool, cnt, b, 0, 1, false)
	e.row(cnt, v, "2026-06-01", 1, "")
	e.row(cnt, v, "2026-06-05", 2, "")
	e.row(cnt, b, "2026-06-07", 3, "")
	e.row(cnt, v, "2026-06-10", 4, "")
	e.row(cnt, v, "2026-06-11", 2, "")
	e.row(cnt, b, "2026-06-11", 3, "")
	e.row(cnt, b, "2026-06-12", 1, "")

	empty := e.item("counts", "each", "total", 5, 0, v)

	const eachMon = "summary=2/2/4/9 week=nil cells=[2025-06-09:1:4 2025-06-11:1:4 2025-06-12:1:4 2026-05-12:1:4 2026-05-13:1:4 2026-06-11:1:4] " +
		"weekdays=[monday:1 tuesday:1 wednesday:2 thursday:2 friday:1 saturday:1 sunday:1] most=wednesday ms=9/[]/10/1 " +
		"people=[v@t.test:false:2:9 b@t.test:false:1:1 ghost@t.test:true:0:0] notes=[2026-06-10:v@t.test:hello]"
	const eachSun = "summary=2/2/4/9 week=nil cells=[2025-06-08:1:4 2025-06-09:1:4 2025-06-11:1:4 2025-06-12:1:4 2026-05-12:1:4 2026-05-13:1:4 2026-06-11:1:4] " +
		"weekdays=[sunday:1 monday:1 tuesday:1 wednesday:2 thursday:2 friday:1 saturday:1] most=wednesday ms=9/[]/10/1 " +
		"people=[v@t.test:false:2:9 b@t.test:false:1:1 ghost@t.test:true:0:0] notes=[2026-06-10:v@t.test:hello]"
	const togMon = "summary=4/3/3/4 week=nil cells=[2026-06-09:1:4 2026-06-10:1:4 2026-06-11:1:4] " +
		"weekdays=[monday:0 tuesday:1 wednesday:1 thursday:1 friday:1 saturday:0 sunday:0] most=tuesday ms=4/[]/10/6 " +
		"people=[v@t.test:false:2:2 b@t.test:false:3:3] notes=[]"
	const cntMon = "summary=10/15/15/16 week=2026-06-08 2/2 cells=[2026-06-01:1:1 2026-06-05:2:2 2026-06-07:3:3 2026-06-10:4:4 2026-06-11:5:4] " +
		"weekdays=[monday:1 tuesday:0 wednesday:1 thursday:1 friday:2 saturday:0 sunday:1] most=friday ms=16/[10]/50/34 " +
		"people=[v@t.test:false:6:9 b@t.test:false:4:7] notes=[]"
	const cntSun = "summary=13/15/15/16 week=2026-06-07 3/2 cells=[2026-06-01:1:1 2026-06-05:2:2 2026-06-07:3:3 2026-06-10:4:4 2026-06-11:5:4] " +
		"weekdays=[sunday:1 monday:1 tuesday:0 wednesday:1 thursday:1 friday:2 saturday:0] most=friday ms=16/[10]/50/34 " +
		"people=[v@t.test:false:6:9 b@t.test:false:7:7] notes=[]"
	const emptyMon = "summary=0/0/0/0 week=2026-06-08 0/5 cells=[] weekdays=[monday:0 tuesday:0 wednesday:0 thursday:0 friday:0 saturday:0 sunday:0] " +
		"most=nil ms=0/[]/10/10 people=[v@t.test:false:0:0] notes=[]"

	// Before c leaves, c's 06-08 row is a done day of the Together once item.
	if got := statsDigest(e.statsFor(v, tog, now)); !strings.HasPrefix(got, "summary=5/4/4/5 ") || !strings.Contains(got, "c@t.test:false:1:1") {
		t.Fatalf("together once before leave = %s", got)
	}
	for _, q := range []string{"DELETE FROM logs WHERE item_id = $1 AND email = $2", "DELETE FROM item_members WHERE item_id = $1 AND email = $2"} {
		if _, err := e.pool.Exec(ctx, q, tog, c); err != nil {
			t.Fatal(err)
		}
	}

	for _, tc := range []struct {
		name, weekStart string
		item            int64
		want            string
	}{
		{"each once monday", "monday", each, eachMon}, {"together once monday", "monday", tog, togMon},
		{"together counts monday", "monday", cnt, cntMon}, {"empty", "monday", empty, emptyMon},
		{"each once sunday", "sunday", each, eachSun}, {"together counts sunday", "sunday", cnt, cntSun},
	} {
		e.setWeekStart(v, tc.weekStart)
		if got := statsDigest(e.statsFor(v, tc.item, now)); got != tc.want {
			t.Errorf("%s:\n got %s\nwant %s", tc.name, got, tc.want)
		}
	}
}

// TestPGItemStatsRecentNotes seeds 12 notes across two members, with two same-day pairs inside the newest 10, and
// checks the exact 10 returned in order.
func TestPGItemStatsRecentNotes(t *testing.T) {
	e := newLP(t)
	ctx := context.Background()
	const v, b = "v@t.test", "b@t.test"
	for _, m := range []string{v, b} {
		if _, err := e.pool.Exec(ctx, "INSERT INTO members (email) VALUES ($1)", m); err != nil {
			t.Fatal(err)
		}
	}
	id := e.item("once", "together", "none", 0, 0, v, b)
	// email, day, updated_at hour: a same-day pair orders by the later updated_at.
	for _, r := range []struct {
		email, day string
		hour       int
	}{
		{v, "2026-06-01", 1}, {v, "2026-06-02", 1}, {v, "2026-06-03", 1}, {v, "2026-06-04", 1},
		{v, "2026-06-05", 9}, {b, "2026-06-05", 8}, {v, "2026-06-06", 1}, {v, "2026-06-07", 1},
		{v, "2026-06-08", 10}, {b, "2026-06-08", 11}, {b, "2026-06-09", 1}, {b, "2026-06-10", 1},
	} {
		q := `INSERT INTO logs (item_id, email, day, count, note, updated_at)
		      VALUES ($1, $2, $3::text::date, 0, $4, timestamptz '2026-06-11 00:00:00+00' + make_interval(hours => $5))`
		if _, err := e.pool.Exec(ctx, q, id, r.email, r.day, "n-"+r.day+"-"+r.email[:1], r.hour); err != nil {
			t.Fatal(err)
		}
	}
	got := statsDigest(e.statsFor(v, id, time.Date(2026, 6, 11, 12, 0, 0, 0, time.UTC)))
	const want = "notes=[2026-06-10:b@t.test:n-2026-06-10-b 2026-06-09:b@t.test:n-2026-06-09-b 2026-06-08:b@t.test:n-2026-06-08-b " +
		"2026-06-08:v@t.test:n-2026-06-08-v 2026-06-07:v@t.test:n-2026-06-07-v 2026-06-06:v@t.test:n-2026-06-06-v " +
		"2026-06-05:v@t.test:n-2026-06-05-v 2026-06-05:b@t.test:n-2026-06-05-b 2026-06-04:v@t.test:n-2026-06-04-v " +
		"2026-06-03:v@t.test:n-2026-06-03-v]"
	if !strings.HasSuffix(got, want) {
		t.Fatalf("recent notes:\n got %s\nwant suffix %s", got, want)
	}
	if !strings.HasPrefix(got, "summary=0/0/0/0 ") {
		t.Fatalf("note-only rows moved a figure: %s", got)
	}
}
