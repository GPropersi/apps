package app

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

func TestLogWriteResponseShape(t *testing.T) {
	hn, _ := logHarness(t)
	wantBody(t, "add", postLog(hn, 1, lb("a1", "add", logToday, "")), 200,
		`{"v":1,"op_id":"a1","day":"2026-12-27","done":true,"count":1,"applied_delta":1,"day_total":1,"note":null,"week":null,`+
			`"goal_reached":false,"target_reached":false,"milestone_reached":null,"replayed":false}`)
	rows := ownRows(hn, 1, testEmail)
	if len(rows) != 1 || rows[0].Count != 1 || !rows[0].LoggedAt.Time.Equal(logNow) || !rows[0].UpdatedAt.Time.Equal(logNow) {
		t.Fatalf("rows = %+v", rows)
	}
	if hn.store.pruneCalls != 1 {
		t.Fatalf("pruneCalls = %d, want 1", hn.store.pruneCalls)
	}
}

func TestLogWriteApplyRulesCounts(t *testing.T) {
	hn, _ := logHarness(t)
	steps := []struct {
		kind, extra    string
		count, applied int
	}{
		{"delta", `,"delta":1`, 1, 1},
		{"delta", `,"delta":5`, 6, 5},
		{"set_count", `,"count":2`, 2, -4},
		{"set_count", `,"count":0`, 0, -2},
		{"delta", `,"delta":-1`, 0, 0},
		{"set_count", `,"count":999`, 999, 999},
		{"delta", `,"delta":1`, 999, 0},
		{"delta", `,"delta":-999`, 0, -999},
	}
	for i, st := range steps {
		res := ok200(t, postLog(hn, 2, lb("s"+string(rune('a'+i)), st.kind, logToday, st.extra)))
		if res.Count != st.count || res.AppliedDelta != st.applied || res.Done != (st.count > 0) || res.DayTotal != st.count {
			t.Fatalf("step %d %s: %+v, want count %d applied %d", i, st.kind, res, st.count, st.applied)
		}
		if rows := ownRows(hn, 2, testEmail); (len(rows) == 1) != (st.count > 0) {
			t.Fatalf("step %d: rows %+v for count %d (a count-0 day without a note must have no row)", i, rows, st.count)
		}
	}
}

func TestLogWriteApplyRulesOnce(t *testing.T) {
	hn, _ := logHarness(t)
	for i, st := range []struct {
		kind           string
		count, applied int
	}{{"add", 1, 1}, {"add", 1, 0}, {"remove", 0, -1}, {"remove", 0, 0}} {
		res := ok200(t, postLog(hn, 1, lb("o"+string(rune('a'+i)), st.kind, logToday, "")))
		if res.Count != st.count || res.AppliedDelta != st.applied || res.Done != (st.count > 0) {
			t.Fatalf("step %d %s: %+v", i, st.kind, res)
		}
	}
	if rows := ownRows(hn, 1, testEmail); len(rows) != 0 {
		t.Fatalf("rows = %+v, want none", rows)
	}
}

func TestLogWriteNotes(t *testing.T) {
	hn, _ := logHarness(t)
	res := ok200(t, postLog(hn, 1, lb("n1", "note", logToday, `,"note":"hi"`)))
	if res.Done || res.Count != 0 || res.AppliedDelta != 0 || res.Note == nil || *res.Note != "hi" {
		t.Fatalf("note-only create: %+v", res)
	}
	if rows := ownRows(hn, 1, testEmail); len(rows) != 1 || rows[0].Count != 0 {
		t.Fatalf("rows = %+v", rows)
	}
	if res = ok200(t, postLog(hn, 1, lb("n2", "add", logToday, ""))); res.Count != 1 || res.Note == nil || *res.Note != "hi" {
		t.Fatalf("add must keep the note: %+v", res)
	}
	if res = ok200(t, postLog(hn, 1, lb("n3", "remove", logToday, ""))); res.Count != 0 || res.Note == nil || *res.Note != "hi" {
		t.Fatalf("remove must keep the note: %+v", res)
	}
	if rows := ownRows(hn, 1, testEmail); len(rows) != 1 {
		t.Fatalf("remove on a noted day must keep a note-only row: %+v", rows)
	}
	if res = ok200(t, postLog(hn, 1, lb("n4", "note", logToday, `,"note":""`))); res.Note != nil {
		t.Fatalf("clearing: %+v", res)
	}
	if rows := ownRows(hn, 1, testEmail); len(rows) != 0 {
		t.Fatalf("clearing a note-only note must delete the row: %+v", rows)
	}
	ok200(t, postLog(hn, 1, lb("n5", "note", logToday, `,"note":"x"`)))
	if res = ok200(t, postLog(hn, 1, lb("n6", "note", logToday, `,"note":null`))); res.Note != nil || len(ownRows(hn, 1, testEmail)) != 0 {
		t.Fatalf("null clears: %+v", res)
	}
	ok200(t, postLog(hn, 2, lb("c1", "note", logToday, `,"note":"keep"`)))
	for i, st := range []struct{ kind, extra string }{{"delta", `,"delta":3`}, {"set_count", `,"count":7`}, {"delta", `,"delta":-7`}} {
		res = ok200(t, postLog(hn, 2, lb("c"+string(rune('2'+i)), st.kind, logToday, st.extra)))
		if res.Note == nil || *res.Note != "keep" {
			t.Fatalf("%s lost the note: %+v", st.kind, res)
		}
	}
}

func TestLogWriteReplayReturnsStoredBody(t *testing.T) {
	cases := map[string]struct {
		item        int
		seed        int32 // the viewer's count today before the first write
		body, mid   string
		wantFlag    bool
		wantApplied int
	}{
		"add":       {1, 0, lb("r1", "add", logToday, ""), lb("mid", "remove", logToday, ""), false, 1},
		"remove":    {1, 1, lb("r2", "remove", logToday, ""), lb("mid", "add", logToday, ""), false, -1},
		"delta":     {2, 0, lb("r3", "delta", logToday, `,"delta":4`), lb("mid", "delta", logToday, `,"delta":3`), false, 4},
		"set_count": {2, 5, lb("r4", "set_count", logToday, `,"count":2`), lb("mid", "delta", logToday, `,"delta":3`), false, -3},
		"note":      {2, 0, lb("r5", "note", logToday, `,"note":"first"`), lb("mid", "note", logToday, `,"note":"mid"`), false, 0},
		"goal flag": {5, 0, lb("r6", "delta", logToday, `,"delta":3`), lb("mid", "delta", logToday, `,"delta":2`), true, 3},
	}
	for name, c := range cases {
		hn, _ := logHarness(t)
		seedTargetItem(hn, 5, "counts", "each", "days", 2, 3)
		if c.seed > 0 {
			seedCount(hn, int64(c.item), testEmail, logToday, c.seed, "")
		}
		first := ok200(t, postLog(hn, c.item, c.body))
		if first.GoalReached != c.wantFlag || first.AppliedDelta != c.wantApplied {
			t.Fatalf("%s: first = %+v", name, first)
		}
		// An intervening write on the same day changes the live state but never the stored answer.
		ok200(t, postLog(hn, c.item, c.mid))
		before, calls := snapState(hn.store), hn.store.pruneCalls
		again := ok200(t, postLog(hn, c.item, c.body))
		if !again.Replayed || first.Replayed {
			t.Fatalf("%s: replayed flags first=%v again=%v", name, first.Replayed, again.Replayed)
		}
		again.Replayed = false
		if a, f := mustJSON(t, again), mustJSON(t, first); a != f {
			t.Errorf("%s: replay %s differs from first %s", name, a, f)
		}
		wantUnchanged(t, name+" replay", hn, before)
		if hn.store.pruneCalls != calls {
			t.Errorf("%s: a replay pruned", name)
		}
	}
}

func TestLogWriteSamePayloadDifferentKeyOrderReplays(t *testing.T) {
	hn, _ := logHarness(t)
	ok200(t, postLog(hn, 2, `{"v":1,"op_id":"k1","kind":"delta","day":"2026-12-27","tapped_at":"2026-12-27T20:00:00Z","delta":2}`))
	res := ok200(t, postLog(hn, 2, ` { "delta":2, "tapped_at":"2026-12-27T12:00:00-08:00","day":"2026-12-27","kind":"delta","op_id":"k1","v":1 } `))
	if !res.Replayed || res.Count != 2 {
		t.Fatalf("res = %+v", res)
	}
}

func TestLogWritePayloadMismatchWritesNothing(t *testing.T) {
	hn, _ := logHarness(t)
	ok200(t, postLog(hn, 2, lb("m1", "delta", logToday, `,"delta":1`)))
	before := snapState(hn.store)
	calls := hn.store.pruneCalls
	wantBody(t, "mismatch", postLog(hn, 2, lb("m1", "delta", logToday, `,"delta":2`)), 400, `{"error":"invalid","field":"op_id"}`)
	wantUnchanged(t, "mismatch", hn, before)
	if hn.store.pruneCalls != calls {
		t.Fatal("a refusal pruned")
	}
}

func TestLogWriteRefusalsWriteNothing(t *testing.T) {
	hn, _ := logHarness(t)
	old := logNow.Add(-opRetentionDays*24*time.Hour - time.Nanosecond).Format(time.RFC3339Nano)
	future := logNow.Add(futureTolerance + time.Nanosecond).Format(time.RFC3339Nano)
	for name, c := range map[string]struct {
		item   int
		body   string
		status int
		want   string
	}{
		"op_expired":       {1, lbAt(old, "e1", "add", logToday, ""), 400, `{"error":"op_expired"}`},
		"future_tapped_at": {1, lbAt(future, "e2", "add", logToday, ""), 400, `{"error":"future_tapped_at"}`},
		"future_day":       {1, lb("e3", "add", "2026-12-29", ""), 400, `{"error":"future_day"}`},
		"add on counts":    {2, lb("e4", "add", logToday, ""), 400, `{"error":"invalid","field":"kind"}`},
		"delta on once":    {1, lb("e5", "delta", logToday, `,"delta":1`), 400, `{"error":"invalid","field":"kind"}`},
		"set_count on once": {1, lb("e6", "set_count", logToday, `,"count":1`), 400,
			`{"error":"invalid","field":"kind"}`},
		"remove on counts": {2, lb("e7", "remove", logToday, ""), 400, `{"error":"invalid","field":"kind"}`},
		"non-member":       {3, lb("e8", "add", logToday, ""), 404, `{"error":"not_found"}`},
	} {
		before := snapState(hn.store)
		calls := hn.store.pruneCalls
		wantBody(t, name, postLog(hn, c.item, c.body), c.status, c.want)
		wantUnchanged(t, name, hn, before)
		if hn.store.pruneCalls != calls {
			t.Errorf("%s pruned", name)
		}
	}
}

func TestLogWriteBoundaries(t *testing.T) {
	hn, _ := logHarness(t)
	okAt := []string{
		logNow.Add(futureTolerance).Format(time.RFC3339Nano),
		logNow.Add(-opRetentionDays * 24 * time.Hour).Format(time.RFC3339Nano),
	}
	for i, tp := range okAt {
		if rec := postLog(hn, 1, lbAt(tp, "b"+string(rune('a'+i)), "add", logToday, "")); rec.Code != 200 {
			t.Errorf("tapped_at %s = %d %q, want 200", tp, rec.Code, rec.Body.String())
		}
	}
	if rec := postLog(hn, 1, lb("bt", "add", "2026-12-28", "")); rec.Code != 200 {
		t.Errorf("day = today+1 = %d, want 200", rec.Code)
	}
	if rec := postLog(hn, 1, lb("bu", "add", "2026-12-29", "")); rec.Code != 400 {
		t.Errorf("day = today+2 = %d, want 400", rec.Code)
	}
}

func TestLogWriteKindMismatchWritesNothingEvenAfterModeChange(t *testing.T) {
	hn, _ := logHarness(t)
	ok200(t, postLog(hn, 1, lb("p1", "add", logToday, "")))
	hn.store.mu.Lock()
	it := hn.store.items[1]
	it.Mode = "counts"
	hn.store.items[1] = it
	hn.store.mu.Unlock()
	res := ok200(t, postLog(hn, 1, lb("p1", "add", logToday, "")))
	if !res.Replayed {
		t.Fatalf("a replay must beat a kind mismatch: %+v", res)
	}
	before := snapState(hn.store)
	wantBody(t, "fresh add", postLog(hn, 1, lb("p2", "add", logToday, "")), 400, `{"error":"invalid","field":"kind"}`)
	wantUnchanged(t, "fresh add", hn, before)
}

func TestLogWritePrecedence(t *testing.T) {
	farOld := logNow.Add(-91 * 24 * time.Hour).Format(time.RFC3339)
	farFuture := logNow.Add(48 * time.Hour).Format(time.RFC3339)
	for name, c := range map[string]struct {
		body, want string
	}{
		"mismatch beats op_expired":      {lbAt(farOld, "pp", "delta", logToday, `,"delta":9`), `{"error":"invalid","field":"op_id"}`},
		"op_expired beats future_day":    {lbAt(farOld, "q1", "delta", "2026-12-30", `,"delta":1`), `{"error":"op_expired"}`},
		"future_tapped_at beats day":     {lbAt(farFuture, "q2", "delta", "2026-12-30", `,"delta":1`), `{"error":"future_tapped_at"}`},
		"future_day beats kind mismatch": {lb("q3", "add", "2026-12-30", ""), `{"error":"future_day"}`},
	} {
		hn, _ := logHarness(t)
		ok200(t, postLog(hn, 2, lb("pp", "delta", logToday, `,"delta":1`)))
		before := snapState(hn.store)
		wantBody(t, name, postLog(hn, 2, c.body), 400, c.want)
		wantUnchanged(t, name, hn, before)
	}
}

func TestLogWriteReplayBeatsExpiry(t *testing.T) {
	hn, now := logHarness(t)
	body := lb("x1", "delta", logToday, `,"delta":2`)
	ok200(t, postLog(hn, 2, body))
	*now = now.Add(100 * 24 * time.Hour)
	before := snapState(hn.store)
	res := ok200(t, postLog(hn, 2, body))
	if !res.Replayed || res.Count != 2 {
		t.Fatalf("res = %+v", res)
	}
	wantUnchanged(t, "replay", hn, before)
}

func TestLogWriteFlags(t *testing.T) {
	hn, _ := logHarness(t)
	// days target 2 on a counts item with a daily goal of 3; a day in the previous week has 7, so the all-time total is 7.
	seedTargetItem(hn, 5, "counts", "each", "days", 2, 3)
	seedCount(hn, 5, testEmail, "2026-12-20", 7, "")
	send := func(op, kind, day, extra string) logWriteJSON {
		return ok200(t, postLog(hn, 5, lb(op, kind, day, extra)))
	}
	res := send("f1", "delta", logToday, `,"delta":2`)
	if res.GoalReached || res.TargetReached || res.MilestoneReached != nil {
		t.Fatalf("below the goal: %+v", res)
	}
	res = send("f2", "delta", logToday, `,"delta":1`) // day 3 passes the goal of 3; total 10 passes 10
	if !res.GoalReached || res.MilestoneReached == nil || *res.MilestoneReached != 10 || res.TargetReached {
		t.Fatalf("goal pass: %+v", res)
	}
	res = send("f3", "delta", logToday, `,"delta":1`)
	if res.GoalReached || res.MilestoneReached != nil {
		t.Fatalf("already past: %+v", res)
	}
	// Undo then redo fires again.
	send("f4", "delta", logToday, `,"delta":-1`)
	if res = send("f5", "delta", logToday, `,"delta":1`); res.GoalReached {
		t.Fatalf("3 -> 4 does not cross 3: %+v", res)
	}
	send("f6", "set_count", logToday, `,"count":2`)
	if res = send("f7", "set_count", logToday, `,"count":3`); !res.GoalReached {
		t.Fatalf("redo must fire goal_reached again: %+v", res)
	}
	// A second day reaching its goal passes the target of 2 days.
	if res = send("f8", "set_count", "2026-12-26", `,"count":3`); res.GoalReached || res.TargetReached {
		t.Fatalf("backdated write must never flag: %+v", res)
	}
	if res.Week == nil || res.Week.Progress != 2 || res.Week.Target != 2 || res.Week.Start != "2026-12-21" {
		t.Fatalf("week = %+v", res.Week)
	}
	send("f9", "set_count", logToday, `,"count":0`)
	if res = send("f10", "set_count", logToday, `,"count":3`); !res.TargetReached {
		t.Fatalf("today's second goal day passes the target: %+v", res)
	}
	if res = send("f11", "set_count", "2026-12-28", `,"count":3`); res.GoalReached || res.TargetReached || res.MilestoneReached != nil {
		t.Fatalf("tomorrow must never flag: %+v", res)
	}
}

func TestLogWriteMilestoneUsesLargestAndBackdatedNever(t *testing.T) {
	hn, _ := logHarness(t)
	if res := ok200(t, postLog(hn, 2, lb("g1", "set_count", "2026-12-20", `,"count":60`))); res.MilestoneReached != nil {
		t.Fatalf("backdated: %+v", res)
	}
	res := ok200(t, postLog(hn, 2, lb("g2", "set_count", logToday, `,"count":999`)))
	if res.MilestoneReached == nil || *res.MilestoneReached != 500 {
		t.Fatalf("0 -> 1059 passes 100,250,500 from 60: %+v", res)
	}
}

func TestLogWriteTogetherUsesCombinedCountsAndOwnAppliedDelta(t *testing.T) {
	hn, _ := logHarness(t)
	seedTargetItem(hn, 6, "counts", "together", "days", 3, 5)
	seedCount(hn, 6, otherEmail, logToday, 4, "secret")
	seedCount(hn, 6, otherEmail, "2026-12-21", 9, "")
	res := ok200(t, postLog(hn, 6, lb("t1", "delta", logToday, `,"delta":2`)))
	if res.Count != 2 || res.AppliedDelta != 2 || res.DayTotal != 6 || res.Note != nil {
		t.Fatalf("together: %+v", res)
	}
	if !res.GoalReached {
		t.Fatalf("combined 4 -> 6 passes the goal 5: %+v", res)
	}
	if res.MilestoneReached != nil {
		t.Fatalf("combined total 13 -> 15 passes nothing: %+v", res)
	}
	// Each mode counts only the viewer's own rows.
	seedTargetItem(hn, 7, "counts", "each", "days", 3, 5)
	seedCount(hn, 7, testEmail, "2026-12-21", 5, "")
	seedCount(hn, 7, otherEmail, logToday, 4, "")
	hn.store.seedItemMember(db.ItemMember{ItemID: 7, Email: otherEmail})
	res = ok200(t, postLog(hn, 7, lb("t2", "delta", logToday, `,"delta":2`)))
	if res.DayTotal != 2 || res.GoalReached || res.Week == nil || res.Week.Progress != 1 {
		t.Fatalf("each: %+v", res)
	}
	// Together week block: combined 12-21 (9) and today (6) both pass the goal 5, so progress is 2 of 3.
	hn2, _ := logHarness(t)
	seedTargetItem(hn2, 6, "counts", "together", "days", 2, 5)
	seedCount(hn2, 6, otherEmail, "2026-12-21", 9, "")
	seedCount(hn2, 6, otherEmail, logToday, 4, "")
	res = ok200(t, postLog(hn2, 6, lb("t3", "delta", logToday, `,"delta":2`)))
	if res.Week == nil || *res.Week != (logWeekJSON{Start: "2026-12-21", Progress: 2, Target: 2}) || !res.TargetReached {
		t.Fatalf("together week: %+v %+v", res, res.Week)
	}
	// A once item with a days target: add crosses it, remove then add fires again.
	seedTargetItem(hn2, 9, "once", "each", "days", 1, 0)
	if res = ok200(t, postLog(hn2, 9, lb("t4", "add", logToday, ""))); !res.TargetReached || res.Week == nil || res.Week.Progress != 1 {
		t.Fatalf("once add: %+v", res)
	}
	ok200(t, postLog(hn2, 9, lb("t5", "remove", logToday, "")))
	if res = ok200(t, postLog(hn2, 9, lb("t6", "add", logToday, ""))); !res.TargetReached {
		t.Fatalf("once redo: %+v", res)
	}
}

func TestLogWriteWeekBlock(t *testing.T) {
	type tc struct {
		name, weekStart, day, wantStart string
		kind                            string
		value                           int32
		wantProgress                    int
		wantReached                     bool
	}
	for _, c := range []tc{
		{"monday first day", "monday", "2026-12-21", "2026-12-21", "total", 10, 7, false},
		{"monday last day", "monday", logToday, "2026-12-21", "total", 7, 7, true},
		{"sunday first day", "sunday", logToday, "2026-12-27", "total", 3, 3, true},
		{"sunday last day", "sunday", "2026-12-26", "2026-12-20", "total", 20, 15, false},
		{"days target", "monday", logToday, "2026-12-21", "days", 2, 2, true},
	} {
		hn, _ := logHarness(t)
		hn.store.seedUserSettings(db.UserSetting{Email: testEmail, TimeZone: "America/Los_Angeles", DayEndsAt: 3, WeekStart: c.weekStart})
		seedTargetItem(hn, 5, "counts", "each", c.kind, c.value, 3)
		seedCount(hn, 5, testEmail, "2026-12-21", 4, "")
		seedCount(hn, 5, testEmail, "2026-12-20", 8, "") // the Sunday before a Monday week, inside a Sunday week
		seedCount(hn, 5, otherEmail, "2026-12-22", 8, "")
		res := ok200(t, postLog(hn, 5, lb("w1", "delta", c.day, `,"delta":3`)))
		w := res.Week
		if w == nil || w.Start != c.wantStart || w.Target != int(c.value) || w.Progress != c.wantProgress || res.TargetReached != c.wantReached {
			t.Errorf("%s: week = %+v reached %v", c.name, w, res.TargetReached)
		}
	}
}

func TestLogWriteLogicalDayDiffersFromUTC(t *testing.T) {
	hn, now := logHarness(t)
	*now = time.Date(2026, 12, 27, 8, 0, 0, 0, time.UTC) // 00:00 in Los Angeles: before day_ends_at, so still the 26th
	seedTargetItem(hn, 5, "counts", "each", "total", 1, 1)
	res := ok200(t, postLog(hn, 5, lbAt(now.Format(time.RFC3339), "l2", "delta", "2026-12-26", `,"delta":1`)))
	if !res.TargetReached || res.Week == nil || res.Week.Start != "2026-12-21" {
		t.Fatalf("the 26th is today for this person: %+v", res)
	}
	seedTargetItem(hn, 6, "counts", "each", "total", 1, 1) // a fresh item, so tomorrow's write would cross the target if it counted as today
	seedCount(hn, 6, testEmail, "2026-12-01", 9, "")       // and the all-time total is one short of a milestone
	res = ok200(t, postLog(hn, 6, lbAt(now.Format(time.RFC3339), "l1", "delta", "2026-12-27", `,"delta":1`)))
	if res.TargetReached || res.GoalReached || res.MilestoneReached != nil || res.Week == nil || res.Week.Progress != 1 {
		t.Fatalf("the 27th is tomorrow for this person and must not flag: %+v", res)
	}
	wantBody(t, "the 28th", postLog(hn, 5, lbAt(now.Format(time.RFC3339), "l3", "delta", "2026-12-28", `,"delta":1`)), 400, `{"error":"future_day"}`)
}

func TestLogWriteCorruptSettingsIs500AndWritesNothing(t *testing.T) {
	for name, s := range map[string]db.UserSetting{
		"zone": {Email: testEmail, TimeZone: "Nope/Zone", DayEndsAt: 3, WeekStart: "monday"},
		"week": {Email: testEmail, TimeZone: "America/Los_Angeles", DayEndsAt: 3, WeekStart: "friday"},
	} {
		hn, _ := logHarness(t)
		hn.store.seedUserSettings(s)
		before := snapState(hn.store)
		wantBody(t, name, postLog(hn, 1, lb("z1", "add", logToday, "")), 500, `{"error":"internal"}`)
		// the same op would otherwise be a step-6 kind mismatch: the 500 still wins
		wantBody(t, name+" mismatch", postLog(hn, 1, lb("z2", "delta", logToday, `,"delta":1`)), 500, `{"error":"internal"}`)
		wantBody(t, name+" future day", postLog(hn, 1, lb("z3", "add", "2026-12-30", "")), 500, `{"error":"internal"}`)
		wantUnchanged(t, name, hn, before)
		if hn.store.pruneCalls != 0 {
			t.Errorf("%s pruned", name)
		}
	}
}

func TestLogWriteReplayOfCorruptStoredResultIs500AndWritesNothing(t *testing.T) {
	hn, _ := logHarness(t)
	body := lb("c1", "add", logToday, "")
	ok200(t, postLog(hn, 1, body))
	// Corrupt the stored result; the payload hash still matches, so the same op reaches the replay decode.
	hn.store.mu.Lock()
	hn.store.appliedOps[len(hn.store.appliedOps)-1].Result = []byte(`{not json`)
	hn.store.mu.Unlock()
	before, calls := snapState(hn.store), hn.store.pruneCalls
	wantBody(t, "corrupt replay", postLog(hn, 1, body), 500, `{"error":"internal"}`)
	wantUnchanged(t, "corrupt replay", hn, before)
	if hn.store.pruneCalls != calls {
		t.Error("a corrupt replay pruned")
	}
}

func TestLogWriteFailuresRollBack(t *testing.T) {
	add := lb("r1", "add", logToday, "")
	for name, c := range map[string]struct {
		set    func(*fakeStore)
		seeded bool // an "add" is applied first, so the failing request is a remove that deletes the row
		body   string
		item   int // the item posted to: 1 is a once item, 2 a counts item
	}{
		"insert op":       {func(s *fakeStore) { s.failInsertAppliedOp = errBoom }, false, add, 1},
		"prune":           {func(s *fakeStore) { s.failPruneAppliedOps = errBoom }, false, add, 1},
		"set log":         {func(s *fakeStore) { s.failSetLog = errBoom }, false, add, 1},
		"get op":          {func(s *fakeStore) { s.failGetAppliedOp = errBoom }, false, add, 1},
		"get log":         {func(s *fakeStore) { s.failGetLog = errBoom }, false, add, 1},
		"list day counts": {func(s *fakeStore) { s.failListDayCounts = errBoom }, false, add, 1},
		"sum item count":  {func(s *fakeStore) { s.failSumItemCount = errBoom }, false, lb("r3", "delta", logToday, `,"delta":1`), 2},
		"count done days": {func(s *fakeStore) { s.failCountItemDoneDays = errBoom }, false, add, 1},
		"get viewer item": {func(s *fakeStore) { s.failGetViewerItem = errBoom }, false, add, 1},
		"delete log":      {func(s *fakeStore) { s.failDeleteLog = errBoom }, true, lb("r2", "remove", logToday, ""), 1},
	} {
		hn, _ := logHarness(t)
		if c.seeded {
			ok200(t, postLog(hn, 1, add))
		}
		c.set(hn.store)
		before := snapState(hn.store)
		wantBody(t, name, postLog(hn, c.item, c.body), 500, `{"error":"internal"}`)
		wantUnchanged(t, name, hn, before)
	}
}

func TestLogWritePrunesOnlyOnAppliedWrite(t *testing.T) {
	hn, _ := logHarness(t)
	stale := logNow.Add(-(opRetentionDays + futureToleranceDays) * 24 * time.Hour).Add(-time.Hour)
	hn.store.seedAppliedOp(db.AppliedOp{ItemID: 9, Email: "gone@example.test", OpID: "old", PayloadHash: make([]byte, 32), Result: []byte(`{}`),
		CreatedAt: pgtype.Timestamptz{Time: stale, Valid: true}})
	wantBody(t, "refusal", postLog(hn, 1, lb("a", "delta", logToday, `,"delta":1`)), 400, `{"error":"invalid","field":"kind"}`)
	if hn.store.pruneCalls != 0 || len(snapState(hn.store).ops) != 1 {
		t.Fatal("a refusal pruned")
	}
	ok200(t, postLog(hn, 1, lb("b", "add", logToday, "")))
	if hn.store.pruneCalls != 1 || hn.store.pruneBatchLimit != opPruneBatch {
		t.Fatalf("pruneCalls %d batch %d", hn.store.pruneCalls, hn.store.pruneBatchLimit)
	}
	if ops := snapState(hn.store).ops; len(ops) != 1 || ops[0].OpID != "b" {
		t.Fatalf("ops = %+v, want only the new op", ops)
	}
}

func TestLogWriteLeftMemberAndArchivedItem(t *testing.T) {
	hn, _ := logHarness(t)
	body := lb("m1", "add", logToday, "")
	ok200(t, postLog(hn, 1, body))
	hn.store.mu.Lock()
	hn.store.itemMembers = nil
	hn.store.mu.Unlock()
	wantBody(t, "removed member replay", postLog(hn, 1, body), 404, `{"error":"not_found"}`)

	hn2, _ := logHarness(t)
	seedViewerItem(hn2.store, 8, "Old", testEmail, 0, true)
	if res := ok200(t, postLog(hn2, 8, lb("ar", "add", logToday, ""))); res.Count != 1 {
		t.Fatalf("archived write: %+v", res)
	}
	if len(ownRows(hn2, 8, testEmail)) != 1 {
		t.Fatal("archived write was not stored")
	}
}

func TestWriteLogOutcomeTable(t *testing.T) {
	for name, c := range map[string]struct {
		outcome logWriteOutcome
		status  int
		body    string
	}{
		"applied":          {logApplied, 200, `"op_id":"x"`},
		"replayed":         {logReplayed, 200, `"op_id":"x"`},
		"not found":        {logNotFound, 404, `{"error":"not_found"}`},
		"payload mismatch": {logPayloadMismatch, 400, `{"error":"invalid","field":"op_id"}`},
		"op expired":       {logOpExpired, 400, `{"error":"op_expired"}`},
		"future tapped":    {logFutureTappedAt, 400, `{"error":"future_tapped_at"}`},
		"future day":       {logFutureDay, 400, `{"error":"future_day"}`},
		"kind mismatch":    {logKindMismatch, 400, `{"error":"invalid","field":"kind"}`},
		"zero":             {0, 500, `{"error":"internal"}`},
		"out of range":     {logWriteOutcome(99), 500, `{"error":"internal"}`},
	} {
		rec := httptest.NewRecorder()
		writeLogOutcome(rec, c.outcome, logWriteJSON{OpID: "x"})
		if rec.Code != c.status || !strings.Contains(rec.Body.String(), c.body) {
			t.Errorf("%s = %d %q, want %d %s", name, rec.Code, rec.Body.String(), c.status, c.body)
		}
	}
}

func TestApplyLogWriteRefusesUnknownKind(t *testing.T) {
	hn, _ := logHarness(t)
	before := snapState(hn.store)
	for _, k := range []logKind{0, logKind(99), -1} {
		op := logOp{Version: 1, OpID: "u1", Kind: k, Day: Day{2026, 12, 27}, TappedAt: logNow}
		if res, outcome, _, err := applyLogWrite(context.Background(), hn.store, testEmail, 1, op, logNow); err == nil || outcome != 0 {
			t.Errorf("kind %d: %+v %v %v, want an error and no outcome", k, res, outcome, err)
		}
	}
	wantUnchanged(t, "unknown kind", hn, before)
	if hn.store.pruneCalls != 0 || hn.store.lockItemCalls != 0 {
		t.Fatal("an unknown kind reached the store")
	}
}

func TestLogWriteLogLineHasNoPersonalData(t *testing.T) {
	now := logNow
	hn := newHarnessLogged(t, func(s *Server) { s.Now = func() time.Time { return now } })
	hn.store.seedItem(db.Item{ID: 1, Name: "Walk", Emoji: "x", Mode: "once", TargetKind: "none", SharingMode: "each"})
	hn.store.seedItemMember(db.ItemMember{ItemID: 1, Email: testEmail})
	ok200(t, postLog(hn, 1, lb("opsecret-123", "note", logToday, `,"note":"my private note"`)))
	out := hn.logs.String()
	for _, bad := range []string{testEmail, "my private note", "opsecret-123"} {
		if strings.Contains(out, bad) {
			t.Errorf("log contains %q:\n%s", bad, out)
		}
	}
	if !strings.Contains(out, "kind=note outcome=applied pruned=0") {
		t.Errorf("log line missing:\n%s", out)
	}
}

func TestLogWriteLogLinesShowPrunedAndErrClass(t *testing.T) {
	now := logNow
	hn := newHarnessLogged(t, func(s *Server) { s.Now = func() time.Time { return now } })
	hn.store.seedItem(db.Item{ID: 1, Name: "Walk", Emoji: "x", Mode: "once", TargetKind: "none", SharingMode: "each"})
	hn.store.seedItemMember(db.ItemMember{ItemID: 1, Email: testEmail})
	stale := logNow.Add(-(opRetentionDays + futureToleranceDays) * 24 * time.Hour).Add(-time.Hour)
	hn.store.seedAppliedOp(db.AppliedOp{ItemID: 9, Email: "gone@example.test", OpID: "old", PayloadHash: make([]byte, 32), Result: []byte(`{}`),
		CreatedAt: pgtype.Timestamptz{Time: stale, Valid: true}})
	ok200(t, postLog(hn, 1, lb("pr1", "add", logToday, "")))
	if out := hn.logs.String(); !strings.Contains(out, "kind=add outcome=applied pruned=1") {
		t.Errorf("pruned=1 missing:\n%s", out)
	}
	hn.store.failInsertAppliedOp = errBoom
	wantBody(t, "failing write", postLog(hn, 1, lb("pr2", "remove", logToday, "")), 500, `{"error":"internal"}`)
	out := hn.logs.String()
	if !strings.Contains(out, "log write failed") || !strings.Contains(out, "err_class=") {
		t.Errorf("error line missing err_class:\n%s", out)
	}
	for _, bad := range []string{testEmail, "pr2", "boom"} {
		if strings.Contains(out, bad) {
			t.Errorf("log contains %q:\n%s", bad, out)
		}
	}
}

func TestLogWriteSundayWeekTargetReachedOnLastDay(t *testing.T) {
	hn, now := logHarness(t)
	*now = time.Date(2026, 12, 26, 20, 0, 0, 0, time.UTC) // Saturday noon in Los Angeles: today, and the last day of a Sunday week
	hn.store.seedUserSettings(db.UserSetting{Email: testEmail, TimeZone: "America/Los_Angeles", DayEndsAt: 3, WeekStart: "sunday"})
	seedTargetItem(hn, 5, "counts", "each", "total", 11, 3)
	seedCount(hn, 5, testEmail, "2026-12-20", 8, "")
	res := ok200(t, postLog(hn, 5, lbAt(now.Format(time.RFC3339), "su1", "delta", "2026-12-26", `,"delta":3`)))
	if res.Week == nil || *res.Week != (logWeekJSON{Start: "2026-12-20", Progress: 11, Target: 11}) || !res.TargetReached {
		t.Fatalf("sunday week last day: %+v %+v", res, res.Week)
	}
}

func TestLogRouteErrorClasses(t *testing.T) {
	hn, _ := logHarness(t)
	good := lb("ec", "add", logToday, "")
	big := `{"v":1,"op_id":"x","note":"` + strings.Repeat("a", maxBody) + `"}`
	for name, c := range map[string]struct {
		r      req
		status int
		code   string
	}{
		"401":              {req{method: "POST", path: "/api/items/1/logs", json: true, body: good, noAuth: true}, 401, "unauthenticated"},
		"403 cross_site":   {req{method: "POST", path: "/api/items/1/logs", json: true, body: good, header: map[string]string{"Origin": "https://evil.example.test"}}, 403, "cross_site"},
		"404 missing item": {req{method: "POST", path: "/api/items/99/logs", json: true, body: good}, 404, "not_found"},
		"404 non-member":   {req{method: "POST", path: "/api/items/1/logs", json: true, body: good, header: map[string]string{"X-Test-Email": otherEmail}}, 404, "not_found"},
		"404 bad id":       {req{method: "POST", path: "/api/items/01/logs", json: true, body: good}, 404, "not_found"},
		"413":              {req{method: "POST", path: "/api/items/1/logs", json: true, body: big}, 413, "too_large"},
		"415":              {req{method: "POST", path: "/api/items/1/logs", body: good}, 415, "unsupported_media_type"},
		"400 invalid":      {req{method: "POST", path: "/api/items/1/logs", json: true, body: `{"v":2}`}, 400, "invalid"},
		"400 future_day":   {req{method: "POST", path: "/api/items/1/logs", json: true, body: lb("ec2", "add", "2026-12-31", "")}, 400, "future_day"},
		"400 future_tapped_at": {req{method: "POST", path: "/api/items/1/logs", json: true,
			body: lbAt(logNow.Add(48*time.Hour).Format(time.RFC3339), "ec3", "add", logToday, "")}, 400, "future_tapped_at"},
		"400 op_expired": {req{method: "POST", path: "/api/items/1/logs", json: true,
			body: lbAt(logNow.Add(-100*24*time.Hour).Format(time.RFC3339), "ec4", "add", logToday, "")}, 400, "op_expired"},
	} {
		rec := hn.do(c.r)
		if rec.Code != c.status {
			t.Errorf("%s = %d %q, want %d", name, rec.Code, rec.Body.String(), c.status)
			continue
		}
		wantError(t, rec.Code, rec.Body.String(), c.code, rec)
	}
	if len(snapState(hn.store).ops) != 0 {
		t.Fatal("a refused request stored an op")
	}
}

func TestLogRouteBodyValidationOrder(t *testing.T) {
	hn, _ := logHarness(t)
	for name, c := range map[string]struct{ body, field string }{
		"unknown key":    {`{"v":1,"zzz":1,"aaa":1}`, "aaa"},
		"v first":        {`{"v":2,"op_id":"","kind":"x"}`, "v"},
		"bad op id":      {`{"v":1,"op_id":"a b","kind":"x"}`, "op_id"},
		"bad kind":       {`{"v":1,"op_id":"a","kind":"x"}`, "kind"},
		"foreign key":    {lb("a", "add", logToday, `,"count":1`), "count"},
		"delta zero":     {lb("a", "delta", logToday, `,"delta":0`), "delta"},
		"count too big":  {lb("a", "set_count", logToday, `,"count":1000`), "count"},
		"note missing":   {lb("a", "note", logToday, ""), "note"},
		"day too early":  {lb("a", "add", "1999-12-31", ""), "day"},
		"tapped garbage": {lbAt("yesterday", "a", "add", logToday, ""), "tapped_at"},
	} {
		wantBody(t, name, postLog(hn, 1, c.body), 400, `{"error":"invalid","field":"`+c.field+`"}`)
	}
	if hn.store.storeCalls != 0 {
		t.Fatal("body validation reached the store")
	}
}
