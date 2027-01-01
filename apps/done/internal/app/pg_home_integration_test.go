//go:build integration

package app

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"
)

// homeTile is a tile reduced to one comparable string: archived, the today block and the week block.
func homeTile(h homeItemJSON) string {
	var by []string
	for _, b := range h.Today.By {
		by = append(by, fmt.Sprintf("%s:%d", b.Email, b.Count))
	}
	week := "nil"
	if h.Week != nil {
		week = fmt.Sprintf("%s %d/%d", h.Week.Start, h.Week.Progress, h.Week.Target)
	}
	return fmt.Sprintf("archived=%v done=%v count=%d total=%d by=[%s] week=%s", h.Archived, h.Today.Done, h.Today.Count,
		h.Today.DayTotal, strings.Join(by, ","), week)
}

func (e *lpEnv) homeFor(viewer string, now time.Time) homeAnswer {
	e.t.Helper()
	ctx := context.Background()
	clock, err := viewerDay(ctx, e.be, viewer, now)
	if err != nil {
		e.t.Fatalf("viewerDay: %v", err)
	}
	data, err := loadHomeData(ctx, e.be, viewer, clock)
	if err != nil {
		e.t.Fatalf("loadHomeData: %v", err)
	}
	return buildHome(viewer, clock, data)
}

func TestPGHome(t *testing.T) {
	e := newLP(t)
	ctx := context.Background()
	const v, b, c, ghost = "v@t.test", "b@t.test", "c@t.test", "ghost@t.test"
	for _, m := range []string{v, b, c} { // ghost has no members row: pending
		if _, err := e.pool.Exec(ctx, "INSERT INTO members (email) VALUES ($1)", m); err != nil {
			t.Fatal(err)
		}
	}
	// 2026-06-10 16:00 UTC is 2026-06-11 06:00 in Kiritimati (past the default day-ends-at hour), so the viewer's today
	// (06-11) differs from the UTC date.
	now := time.Date(2026, 6, 10, 16, 0, 0, 0, time.UTC)
	e.settings(v, "Pacific/Kiritimati", "monday")
	const today, yday = "2026-06-11", "2026-06-10"

	together := e.item("counts", "together", "none", 0, 0, v, b, c)
	e.row(together, v, today, 3, "")
	e.row(together, b, today, 2, "")
	e.row(together, v, yday, 7, "") // yesterday for the viewer: not today's state

	each := e.item("counts", "each", "total", 10, 0) // members seeded below with explicit join order
	seedMember(t, e.pool, each, ghost, 0, 0, false)
	seedMember(t, e.pool, each, v, 0, 10, false)
	seedMember(t, e.pool, each, b, 0, 20, false)
	e.row(each, v, today, 1, "")
	e.row(each, v, "2026-06-08", 2, "")
	e.row(each, v, "2026-06-07", 8, "") // a Sunday: in the week only under a Sunday week start
	e.row(each, b, today, 4, "")
	e.row(each, b, "2026-06-09", 5, "")

	archived := e.item("once", "each", "none", 0, 0)
	seedMember(t, e.pool, archived, v, 0, 0, true)

	notMine := e.item("once", "each", "none", 0, 0, b)
	e.row(notMine, b, today, 1, "")

	noteOnly := e.item("once", "each", "none", 0, 0, v)
	e.row(noteOnly, v, today, 0, "just a note")

	togetherOnce := e.item("once", "together", "none", 0, 0, v, b)
	e.row(togetherOnce, v, today, 1, "")
	e.row(togetherOnce, b, today, 1, "")

	daysGoal := e.item("counts", "each", "days", 5, 3, v)
	e.row(daysGoal, v, "2026-06-08", 2, "") // below the goal of 3
	e.row(daysGoal, v, "2026-06-09", 3, "") // at the goal

	togetherTotal := e.item("counts", "together", "total", 20, 0, v, b)
	e.row(togetherTotal, v, today, 4, "")
	e.row(togetherTotal, b, today, 6, "")
	e.row(togetherTotal, b, "2026-06-09", 5, "")

	// Positions differ from id order: the viewer's order is the reverse of creation.
	ids := []int64{together, each, archived, notMine, noteOnly, togetherOnce, daysGoal, togetherTotal}
	for i, id := range ids {
		if _, err := e.pool.Exec(ctx, "UPDATE item_members SET position = $1 WHERE item_id = $2 AND email = $3", 100-i, id, v); err != nil {
			t.Fatal(err)
		}
	}

	got := e.homeFor(v, now)
	if got.Today != today {
		t.Fatalf("today = %s, want %s (the viewer's logical day, not the UTC date)", got.Today, today)
	}
	wantOrder := []int64{togetherTotal, daysGoal, togetherOnce, noteOnly, archived, each, together}
	if len(got.Items) != len(wantOrder) {
		t.Fatalf("items = %d, want %d (an item the viewer is not on must be absent)", len(got.Items), len(wantOrder))
	}
	tiles := map[int64]homeItemJSON{}
	for i, it := range got.Items {
		if it.ID != wantOrder[i] {
			t.Fatalf("item %d is id %d, want %d (position order)", i, it.ID, wantOrder[i])
		}
		tiles[it.ID] = it
	}
	want := map[int64]string{
		together:      "archived=false done=true count=3 total=5 by=[b@t.test:2,v@t.test:3] week=nil", // equal join times: email order
		each:          "archived=false done=true count=1 total=1 by=[v@t.test:1,b@t.test:4] week=2026-06-08 3/10",
		archived:      "archived=true done=false count=0 total=0 by=[] week=nil",
		noteOnly:      "archived=false done=false count=0 total=0 by=[] week=nil",
		togetherOnce:  "archived=false done=true count=1 total=1 by=[b@t.test:1,v@t.test:1] week=nil",
		daysGoal:      "archived=false done=false count=0 total=0 by=[] week=2026-06-08 1/5",
		togetherTotal: "archived=false done=true count=4 total=10 by=[b@t.test:6,v@t.test:4] week=2026-06-08 15/20",
	}
	for id, w := range want {
		if g := homeTile(tiles[id]); g != w {
			t.Errorf("item %d:\n got  %s\n want %s", id, g, w)
		}
	}
	var members []string
	for _, m := range tiles[each].Members {
		members = append(members, fmt.Sprintf("%s:%v", m.Email, m.Pending))
	}
	if g := strings.Join(members, ","); g != "ghost@t.test:true,v@t.test:false,b@t.test:false" {
		t.Errorf("members in join order = %s", g)
	}
	if tiles[together].Week != nil {
		t.Error("week must be null for target_kind none")
	}

	// Under a Sunday week start the Sunday row joins the Each item's week; Together rows and the others are unchanged.
	if _, err := e.pool.Exec(ctx, "UPDATE user_settings SET week_start = 'sunday' WHERE email = $1", v); err != nil {
		t.Fatal(err)
	}
	sun := e.homeFor(v, now)
	for _, it := range sun.Items {
		if it.ID == each {
			if g := homeTile(it); !strings.HasSuffix(g, "week=2026-06-07 11/10") {
				t.Errorf("each under a Sunday week start = %s, want progress 11 from 2026-06-07", g)
			}
		}
		if it.ID == togetherTotal {
			if g := homeTile(it); !strings.HasSuffix(g, "week=2026-06-07 15/20") {
				t.Errorf("together total under a Sunday week start = %s", g)
			}
		}
	}
}
