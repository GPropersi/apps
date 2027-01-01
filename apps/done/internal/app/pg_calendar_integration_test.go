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

// monthFor runs the month read for a viewer the way the handler does, against the real database.
func (e *lpEnv) monthFor(viewer string, id int64, year int, month time.Month) monthAnswer {
	e.t.Helper()
	ctx := context.Background()
	item, err := e.be.GetViewerItem(ctx, db.GetViewerItemParams{ItemID: id, ViewerEmail: viewer})
	if err != nil {
		e.t.Fatalf("GetViewerItem: %v", err)
	}
	clock, err := viewerDay(ctx, e.be, viewer, time.Date(2028, 2, 15, 12, 0, 0, 0, time.UTC))
	if err != nil {
		e.t.Fatalf("viewerDay: %v", err)
	}
	members, rows, err := loadMonth(ctx, e.be, viewer, id, year, month)
	if err != nil {
		e.t.Fatalf("loadMonth: %v", err)
	}
	return buildMonth(viewer, item, clock, year, month, members, rows)
}

// monthDigest is one line per listed day: day:state:total:count:note:by.
func monthDigest(a monthAnswer) string {
	var days []string
	for _, d := range a.Days {
		note, by := "-", "-"
		if d.Note != nil {
			note = *d.Note
		}
		if d.By != nil {
			var parts []string
			for _, b := range *d.By {
				parts = append(parts, fmt.Sprintf("%s=%d", b.Email, b.Count))
			}
			by = "[" + strings.Join(parts, ",") + "]"
		}
		days = append(days, fmt.Sprintf("%s:%s:%d:%d:%s:%s", d.Day, d.State, d.Total, d.Count, note, by))
	}
	return strings.Join(days, " | ")
}

// calendarFor runs the combined calendar read for a viewer, with ids replaced by the labels.
func (e *lpEnv) calendarFor(viewer string, year int, month time.Month, labels map[int64]string) string {
	e.t.Helper()
	ctx := context.Background()
	clock, err := viewerDay(ctx, e.be, viewer, time.Date(2028, 2, 15, 12, 0, 0, 0, time.UTC))
	if err != nil {
		e.t.Fatalf("viewerDay: %v", err)
	}
	from, to := monthBounds(year, month)
	items, rows, err := loadCalendar(ctx, e.be, viewer, from, to)
	if err != nil {
		e.t.Fatalf("loadCalendar: %v", err)
	}
	a := buildCalendar(clock, year, month, items, rows)
	var legend, days []string
	for _, it := range a.Items {
		legend = append(legend, labels[it.ID])
	}
	for _, d := range a.Days {
		var ids []string
		for _, id := range d.Items {
			ids = append(ids, labels[id])
		}
		days = append(days, d.Day+":"+strings.Join(ids, ","))
	}
	return "items=[" + strings.Join(legend, ",") + "] days=[" + strings.Join(days, " ") + "]"
}

// TestPGMonthAndCalendar covers February 2028 (a leap month), its neighbours' boundary days, partial and done days,
// every note rule, and the scope of each sharing mode, against hand-written literals.
func TestPGMonthAndCalendar(t *testing.T) {
	e := newLP(t)
	const v, b = "v@t.test", "b@t.test"

	// E: Each counts, daily goal 3, days target. Viewer position 2; every item's positions differ from id order.
	each := e.item("counts", "each", "days", 2, 3)
	seedMember(t, e.pool, each, v, 2, 0, false)
	seedMember(t, e.pool, each, b, 0, 1, false)
	e.row(each, v, "2028-01-31", 3, "") // outside the month
	e.row(each, v, "2028-02-01", 2, "")
	e.row(each, b, "2028-02-01", 1, "bn") // b's note never reaches v
	e.row(each, v, "2028-02-02", 3, "")
	e.row(each, b, "2028-02-02", 1, "")
	e.row(each, v, "2028-02-03", 0, "mine") // note-only
	e.row(each, b, "2028-02-04", 5, "")     // a day only b logged
	e.row(each, b, "2028-02-05", 0, "theirs")
	e.row(each, v, "2028-03-01", 3, "") // outside the month

	// T: Together counts (goal 3, days target), position 0.
	tog := e.item("counts", "together", "days", 2, 3)
	seedMember(t, e.pool, tog, v, 0, 0, false)
	seedMember(t, e.pool, tog, b, 0, 1, false)
	e.row(tog, v, "2028-02-02", 1, "")
	e.row(tog, b, "2028-02-02", 1, "bt")
	e.row(tog, v, "2028-02-10", 1, "vn")
	e.row(tog, b, "2028-02-10", 1, "")
	e.row(tog, b, "2028-02-11", 0, "theirs")
	e.row(tog, b, "2028-02-29", 3, "") // the leap day, logged only by b
	e.row(tog, v, "2028-03-01", 1, "")

	// O: Together once, position 1; both members on one day count it once.
	once := e.item("once", "together", "none", 0, 0)
	seedMember(t, e.pool, once, v, 1, 0, false)
	seedMember(t, e.pool, once, b, 0, 1, false)
	e.row(once, v, "2028-02-12", 1, "")
	e.row(once, b, "2028-02-12", 1, "")

	// G: Together counts whose only rows are note-only, position 3.
	notes := e.item("counts", "together", "none", 0, 0)
	seedMember(t, e.pool, notes, v, 3, 0, false)
	seedMember(t, e.pool, notes, b, 0, 1, false)
	e.row(notes, v, "2028-02-21", 0, "own")
	e.row(notes, b, "2028-02-20", 0, "other")

	// A: archived by the viewer; N: the viewer is not a member.
	archived := e.item("once", "each", "none", 0, 0)
	seedMember(t, e.pool, archived, v, 4, 0, true)
	e.row(archived, v, "2028-02-02", 1, "")
	other := e.item("once", "together", "none", 0, 0, b)
	e.row(other, b, "2028-02-02", 1, "")

	const wantEach = "2028-02-01:partial:2:2:-:[v@t.test=2,b@t.test=1] | 2028-02-02:done:3:3:-:[v@t.test=3,b@t.test=1] | " +
		"2028-02-03:none:0:0:mine:[] | 2028-02-04:none:0:0:-:[b@t.test=5]"
	const wantTog = "2028-02-02:partial:2:1:-:[v@t.test=1,b@t.test=1] | 2028-02-10:partial:2:1:vn:[v@t.test=1,b@t.test=1] | " +
		"2028-02-29:done:3:0:-:[b@t.test=3]"
	const wantOnce = "2028-02-12:done:1:1:-:[v@t.test=1,b@t.test=1]"
	const wantNotes = "2028-02-21:none:0:0:own:[]"
	for name, c := range map[string]struct {
		id   int64
		want string
	}{"each": {each, wantEach}, "together counts": {tog, wantTog}, "together once": {once, wantOnce}, "note-only": {notes, wantNotes}} {
		if got := monthDigest(e.monthFor(v, c.id, 2028, time.February)); got != c.want {
			t.Errorf("%s:\n got %s\nwant %s", name, got, c.want)
		}
	}
	// The neighbouring months hold only their own day.
	if got := monthDigest(e.monthFor(v, each, 2028, time.March)); got != "2028-03-01:done:3:3:-:[v@t.test=3]" {
		t.Errorf("each March = %s", got)
	}
	if got := monthDigest(e.monthFor(v, each, 2028, time.January)); got != "2028-01-31:done:3:3:-:[v@t.test=3]" {
		t.Errorf("each January = %s", got)
	}
	// b sees the same Each item from its own side: v's log and note stay out of b's own fields, and v's note-only day
	// is absent.
	if got := monthDigest(e.monthFor(b, each, 2028, time.February)); !strings.HasPrefix(got, "2028-02-01:partial:1:1:bn:[v@t.test=2,b@t.test=1] | 2028-02-02:partial:1:1:-:") ||
		strings.Contains(got, "2028-02-03") || !strings.HasSuffix(got, "2028-02-04:done:5:5:-:[b@t.test=5] | 2028-02-05:none:0:0:theirs:[]") {
		t.Errorf("each as b = %s", got)
	}

	labels := map[int64]string{each: "E", tog: "T", once: "O", notes: "G", archived: "A", other: "N"}
	const wantCal = "items=[T,O,E,G] days=[2028-02-01:E 2028-02-02:T,E 2028-02-10:T 2028-02-12:O 2028-02-29:T]"
	if got := e.calendarFor(v, 2028, time.February, labels); got != wantCal {
		t.Errorf("calendar:\n got %s\nwant %s", got, wantCal)
	}
	if got := e.calendarFor(v, 2028, time.March, labels); got != "items=[T,O,E,G] days=[2028-03-01:T,E]" {
		t.Errorf("calendar March = %s", got)
	}
}
