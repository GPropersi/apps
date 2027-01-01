package app

import (
	"encoding/json"
	"reflect"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

func TestStatsFromFakes(t *testing.T) {
	hn := homeHarness(t)
	seedHomeItem(hn.store, 1, "once", "together", testEmail, "a@example.test")
	seedHomeLog(hn.store, 1, testEmail, "2026-06-10", 1)
	seedHomeLog(hn.store, 1, "a@example.test", "2026-06-10", 1)
	rec := hn.do(req{method: "GET", path: "/api/items/1/stats"})
	if rec.Code != 200 {
		t.Fatalf("stats = %d %s", rec.Code, rec.Body.String())
	}
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	sum, _ := out["summary"].(map[string]any)
	if out["today"] != "2026-06-10" || sum["all_time"] != float64(1) || sum["this_week"] != float64(1) {
		t.Fatalf("body = %s", rec.Body.String())
	}
	for _, k := range []string{"recent_notes", "people", "weekdays"} {
		if _, ok := out[k].([]any); !ok {
			t.Errorf("%s = %#v, want an array", k, out[k])
		}
	}
	if out["week"] != nil || out["most_often"] != "wednesday" {
		t.Errorf("week = %v most_often = %v", out["week"], out["most_often"])
	}
}

func TestStatsStoreFailuresAre500(t *testing.T) {
	for name, c := range map[string]struct {
		mode string
		set  func(*fakeStore)
	}{
		"get settings":     {"once", func(s *fakeStore) { s.failGetUserSettings = errBoom }},
		"get viewer item":  {"once", func(s *fakeStore) { s.failGetViewerItem = errBoom }},
		"window tallies":   {"once", func(s *fakeStore) { s.failItemWindowTallies = errBoom }},
		"day counts":       {"once", func(s *fakeStore) { s.failListDayCounts = errBoom }},
		"done days (once)": {"once", func(s *fakeStore) { s.failCountItemDoneDays = errBoom }},
		"sum (counts)":     {"counts", func(s *fakeStore) { s.failSumItemCount = errBoom }},
		"weekday days":     {"once", func(s *fakeStore) { s.failListWeekdayDone = errBoom }},
		"recent notes":     {"once", func(s *fakeStore) { s.failListRecentNotes = errBoom }},
		"list members":     {"once", func(s *fakeStore) { s.failListItemMembers = errBoom }},
		"member tallies":   {"once", func(s *fakeStore) { s.failListMemberTallies = errBoom }},
		"bad stored zone":  {"once", func(s *fakeStore) { s.seedUserSettings(badZoneSettings()) }},
		"bad week start":   {"counts", func(s *fakeStore) { s.seedUserSettings(badWeekStartSettings()) }},
	} {
		t.Run(name, func(t *testing.T) {
			hn := homeHarness(t)
			seedHomeItem(hn.store, 1, c.mode, "each", testEmail)
			seedHomeLog(hn.store, 1, testEmail, "2026-06-10", 1)
			c.set(hn.store)
			rec := hn.do(req{method: "GET", path: "/api/items/1/stats"})
			wantError(t, rec.Code, rec.Body.String(), "internal", rec)
			if rec.Code != 500 {
				t.Fatalf("status = %d, want 500", rec.Code)
			}
		})
	}
}

func TestStatsUnseenItemIs404AndReadsNoLogs(t *testing.T) {
	hn := homeHarness(t)
	// Item 1 has other members only (a non-member, or a member who left); every log read would fail loudly.
	seedHomeItem(hn.store, 1, "once", "together", "other@example.test")
	seedHomeLog(hn.store, 1, "other@example.test", "2026-06-10", 1)
	hn.store.failItemWindowTallies, hn.store.failListDayCounts = errBoom, errBoom
	hn.store.failCountItemDoneDays, hn.store.failListWeekdayDone = errBoom, errBoom
	hn.store.failListRecentNotes, hn.store.failListMemberTallies = errBoom, errBoom
	for _, path := range []string{"/api/items/1/stats", "/api/items/99/stats", "/api/items/abc/stats", "/api/items/01/stats"} {
		rec := hn.do(req{method: "GET", path: path})
		wantError(t, rec.Code, rec.Body.String(), "not_found", rec)
		if rec.Code != 404 {
			t.Errorf("%s = %d, want 404", path, rec.Code)
		}
	}
}

func TestHeatLevel(t *testing.T) {
	for _, c := range []struct {
		mode        string
		total, peak int64
		want        int
	}{
		{"once", 1, 1, 4}, {"counts", 5, 5, 4}, {"counts", 1, 5, 1}, {"counts", 2, 5, 2}, {"counts", 3, 5, 3},
		{"counts", 4, 5, 4}, {"counts", 1, 100, 1}, {"counts", 26, 100, 2}, {"counts", 25, 100, 1}, {"counts", 0, 5, 1},
	} {
		if got := heatLevel(c.mode, c.total, c.peak); got != c.want {
			t.Errorf("heatLevel(%s, %d, %d) = %d, want %d", c.mode, c.total, c.peak, got, c.want)
		}
	}
}

func TestWeekdayBarsTieGoesToEarliestInWeekOrder(t *testing.T) {
	iso := map[int32]int64{1: 2, 7: 2, 3: 1} // Monday 2, Sunday 2, Wednesday 1
	bars, most := weekdayBars(WeekStartMonday, iso)
	if len(bars) != 7 || bars[0].Weekday != "monday" || bars[6].Weekday != "sunday" || most == nil || *most != "monday" {
		t.Fatalf("monday start: %+v most %v", bars, most)
	}
	bars, most = weekdayBars(WeekStartSunday, iso)
	if bars[0].Weekday != "sunday" || bars[0].Days != 2 || bars[1].Weekday != "monday" || most == nil || *most != "sunday" {
		t.Fatalf("sunday start: %+v most %v", bars, most)
	}
	bars, most = weekdayBars(WeekStartMonday, nil)
	if len(bars) != 7 || most != nil {
		t.Fatalf("empty: %+v most %v", bars, most)
	}
}

func TestMilestoneState(t *testing.T) {
	for _, c := range []struct {
		total          int64
		reached        []int
		next, toGo     int
		wantNextAbsent bool
	}{
		{0, []int{}, 10, 10, false}, {9, []int{}, 10, 1, false}, {10, []int{10}, 50, 40, false},
		{499, []int{10, 50, 100, 250}, 500, 1, false}, {500, []int{10, 50, 100, 250, 500}, 0, 0, true},
		{900, []int{10, 50, 100, 250, 500}, 0, 0, true},
	} {
		got := milestoneState(c.total)
		if !reflect.DeepEqual(got.Reached, c.reached) || got.Total != c.total || !reflect.DeepEqual(got.List, milestones) {
			t.Errorf("milestoneState(%d) = %+v", c.total, got)
		}
		if c.wantNextAbsent {
			if got.Next != nil || got.ToGo != nil {
				t.Errorf("milestoneState(%d) next = %v to_go = %v, want null", c.total, got.Next, got.ToGo)
			}
		} else if got.Next == nil || got.ToGo == nil || *got.Next != c.next || *got.ToGo != c.toGo {
			t.Errorf("milestoneState(%d) next/to_go = %v/%v, want %d/%d", c.total, got.Next, got.ToGo, c.next, c.toGo)
		}
	}
}

// TestStatsDayTotalsFutureAndOnce pins the split of day rows: a row after today is in the week but never a heatmap
// cell, a note-only day is nowhere, and a once item's cell is 1 while its week day keeps the raw sum.
func TestStatsDayTotalsFutureAndOnce(t *testing.T) {
	today, _ := ParseDay("2026-06-10") // Wednesday
	clock := viewerClock{today: today, weekStart: WeekStartMonday}
	rows := []db.ListDayCountsRow{
		{Day: toPGDate(today.AddDays(-1)), Total: 2}, {Day: toPGDate(today), Total: 0}, {Day: toPGDate(today.AddDays(1)), Total: 3},
	}
	week, heat := statsDayTotals(db.GetViewerItemRow{Mode: "once"}, clock, rows)
	if len(heat.Cells) != 1 || heat.Cells[0].Day != "2026-06-09" || heat.Cells[0].Total != 1 || heat.Cells[0].Level != 4 {
		t.Fatalf("cells = %+v", heat.Cells)
	}
	if len(week) != 2 || week[today.AddDays(1)] != 3 || week[today.AddDays(-1)] != 2 {
		t.Fatalf("week = %v", week)
	}
}

func TestStatsWeekBlockForATotalTarget(t *testing.T) {
	hn := homeHarness(t)
	hn.store.seedItem(db.Item{ID: 1, Name: "n", Emoji: "x", Color: 1, Mode: "counts", TargetKind: "total",
		TargetValue: pgtype.Int4{Int32: 10, Valid: true}, DailyGoal: pgtype.Int4{Int32: 1, Valid: true}, SharingMode: "each"})
	hn.store.seedItemMember(db.ItemMember{ItemID: 1, Email: testEmail, JoinedAt: pgtype.Timestamptz{Time: homeNow, Valid: true}})
	seedHomeLog(hn.store, 1, testEmail, "2026-06-10", 3)
	rec := hn.do(req{method: "GET", path: "/api/items/1/stats"})
	if rec.Code != 200 {
		t.Fatalf("stats = %d %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Week *struct {
			Start    string `json:"start"`
			Progress int    `json:"progress"`
			Target   int    `json:"target"`
		} `json:"week"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.Week == nil || out.Week.Progress != 3 || out.Week.Target != 10 || out.Week.Start == "" || out.Week.Start > "2026-06-10" {
		t.Fatalf("week = %+v, want start on or before today, progress 3, target 10", out.Week)
	}
}

func TestStatsPeopleJoinOrderMissingTallyAndPending(t *testing.T) {
	members := []db.ListItemMembersRow{
		{Email: "first@example.test"},
		{Email: "pending@example.test", Pending: true},
		{Email: "last@example.test"},
	}
	tallies := []db.ListMemberTalliesRow{
		{Email: "last@example.test", WeekSum: 4, WeekDays: 2, AllSum: 9, AllDays: 5},
	}
	for name, c := range map[string]struct {
		mode string
		want []statsPersonJSON
	}{
		"counts": {"counts", []statsPersonJSON{
			{Email: "first@example.test"},
			{Email: "pending@example.test", Pending: true},
			{Email: "last@example.test", ThisWeek: 4, AllTime: 9},
		}},
		"once": {"once", []statsPersonJSON{
			{Email: "first@example.test"},
			{Email: "pending@example.test", Pending: true},
			{Email: "last@example.test", ThisWeek: 2, AllTime: 5},
		}},
	} {
		t.Run(name, func(t *testing.T) {
			if got := statsPeople(c.mode, members, tallies); !reflect.DeepEqual(got, c.want) {
				t.Fatalf("people = %+v, want %+v", got, c.want)
			}
		})
	}
}

func TestTallyUnit(t *testing.T) {
	if tallyUnit("once", 7, 3) != 3 || tallyUnit("counts", 7, 3) != 7 || tallyUnit("other", 7, 3) != 7 {
		t.Fatal("tallyUnit picks done days for once and the sum otherwise")
	}
}
