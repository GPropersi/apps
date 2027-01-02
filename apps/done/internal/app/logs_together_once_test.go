package app

import (
	"context"
	"testing"
	"time"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// TestLogWriteTogetherOnceCountsDaysOnce proves, against the fake store, that a Together once-a-day item counts a
// done day once in both day_total and the milestone tally, and that a counts item still sums every member's counts.
func TestLogWriteTogetherOnceCountsDaysOnce(t *testing.T) {
	const other = "other@example.test"
	hn, _ := logHarness(t)
	for _, id := range []int64{3, 4} {
		mode := "once"
		if id == 4 {
			mode = "counts"
		}
		hn.store.seedItem(db.Item{ID: id, Name: "T", Emoji: "x", Mode: mode, TargetKind: "none", SharingMode: "together"})
		hn.store.seedItemMember(db.ItemMember{ItemID: id, Email: testEmail})
		hn.store.seedItemMember(db.ItemMember{ItemID: id, Email: other})
	}
	// Item 3 (once): eight past done days by testEmail and the ninth, today, by the other member.
	for d := 1; d <= 8; d++ {
		hn.store.seedLog(db.Log{ItemID: 3, Email: testEmail, Day: toPGDate(Day{Year: 2026, Month: time.November, Day: d}), Count: 1})
	}
	hn.store.seedLog(db.Log{ItemID: 3, Email: other, Day: toPGDate(Day{Year: 2026, Month: time.December, Day: 27}), Count: 1})

	apply := func(email string, item int64, opID, kind, extra string) logWriteJSON {
		t.Helper()
		op := mustOp(t, lb(opID, kind, logToday, extra))
		res, outcome, _, err := applyLogWrite(context.Background(), hn.store, email, item, op, logNow)
		if err != nil || outcome != logApplied {
			t.Fatalf("%s: outcome %v err %v", opID, outcome, err)
		}
		return res
	}
	r := apply(testEmail, 3, "t1", "add", "")
	if r.DayTotal != 1 || r.MilestoneReached != nil {
		t.Fatalf("once, already-done day: day_total %d milestone %v, want 1 and none (9 done days, not 10)", r.DayTotal, r.MilestoneReached)
	}

	// Item 4 (counts): both members add; the day total is the sum, never capped.
	apply(other, 4, "c1", "delta", `,"delta":1`)
	if r = apply(testEmail, 4, "c2", "delta", `,"delta":1`); r.DayTotal != 2 {
		t.Fatalf("counts item: day_total %d, want 2", r.DayTotal)
	}
}

const strangerEmail = "stranger@example.test"

// sharedHarness is a log harness with Together once item 3 (members testEmail and otherEmail) and Together counts item 4.
func sharedHarness(t *testing.T) *harness {
	t.Helper()
	hn, _ := logHarness(t)
	seedTargetItem(hn, 3, "once", "together", "none", 0, 0)
	seedTargetItem(hn, 4, "counts", "together", "none", 0, 0)
	return hn
}

// homeTodayAs is the today block of the item in GET /api/home as the member sees it.
func homeTodayAs(t *testing.T, hn *harness, email string, itemID float64) map[string]any {
	t.Helper()
	rec := hn.do(req{method: "GET", path: "/api/home", header: map[string]string{"X-Test-Email": email}})
	for _, it := range decodeHome(t, rec)["items"].([]any) {
		m := it.(map[string]any)
		if m["id"] == itemID {
			return m["today"].(map[string]any)
		}
	}
	t.Fatalf("item %v not in home of %s", itemID, email)
	return nil
}

func TestSharedCheckRemovedByMemberWhoNeverLogged(t *testing.T) {
	hn := sharedHarness(t)
	seedCount(hn, 3, otherEmail, logToday, 1, "")
	res := ok200(t, postLogAs(hn, testEmail, 3, lb("s1", "remove", logToday, "")))
	if res.Done || res.Count != 0 || res.DayTotal != 0 || res.AppliedDelta != -1 || res.Replayed {
		t.Fatalf("remove reply = %+v, want done false, count 0, day_total 0, applied_delta -1", res)
	}
	if rows := snapState(hn.store).logs; len(rows) != 0 {
		t.Fatalf("rows left: %+v", rows)
	}
	for _, who := range []string{testEmail, otherEmail} {
		today := homeTodayAs(t, hn, who, 3)
		if by, _ := today["by"].([]any); len(by) != 0 || today["day_total"] != float64(0) || today["done"] != false {
			t.Errorf("home for %s = %+v, want an empty by and day_total 0", who, today)
		}
	}
}

func TestSharedCheckBothLoggedOneRemoveClearsBoth(t *testing.T) {
	hn := sharedHarness(t)
	seedCount(hn, 3, testEmail, logToday, 1, "")
	seedCount(hn, 3, otherEmail, logToday, 1, "")
	res := ok200(t, postLogAs(hn, otherEmail, 3, lb("s2", "remove", logToday, "")))
	if res.DayTotal != 0 || res.AppliedDelta != -1 {
		t.Fatalf("reply = %+v", res)
	}
	if rows := snapState(hn.store).logs; len(rows) != 0 {
		t.Fatalf("rows left: %+v", rows)
	}
}

func TestSharedCheckKeepsNotesAtCountZero(t *testing.T) {
	hn := sharedHarness(t)
	seedCount(hn, 3, testEmail, logToday, 1, "mine")
	seedCount(hn, 3, otherEmail, logToday, 1, "theirs")
	res := ok200(t, postLogAs(hn, testEmail, 3, lb("s3", "remove", logToday, "")))
	if res.Note == nil || *res.Note != "mine" || res.Count != 0 || res.DayTotal != 0 {
		t.Fatalf("reply = %+v, want the viewer's own note at count 0", res)
	}
	for email, want := range map[string]string{testEmail: "mine", otherEmail: "theirs"} {
		rows := ownRows(hn, 3, email)
		if len(rows) != 1 || rows[0].Count != 0 || !rows[0].Note.Valid || rows[0].Note.String != want {
			t.Fatalf("%s rows = %+v, want one row with note %q at count 0", email, rows, want)
		}
		if !rows[0].UpdatedAt.Time.Equal(logNow) {
			t.Errorf("%s updated_at = %v, want %v", email, rows[0].UpdatedAt.Time, logNow)
		}
	}
}

func TestSharedCheckLeavesOtherDaysItemsAndUnchangedRows(t *testing.T) {
	hn := sharedHarness(t)
	seedTargetItem(hn, 5, "once", "together", "none", 0, 0)
	seedCount(hn, 3, otherEmail, logToday, 1, "")
	seedCount(hn, 3, otherEmail, "2026-12-26", 1, "")
	seedCount(hn, 5, otherEmail, logToday, 1, "")
	seedCount(hn, 3, testEmail, logToday, 0, "note only")
	ok200(t, postLogAs(hn, testEmail, 3, lb("s4", "remove", logToday, "")))
	rows := snapState(hn.store).logs
	if len(rows) != 3 {
		t.Fatalf("rows = %+v, want the other day, the other item and the note-only row", rows)
	}
	for _, l := range rows {
		switch {
		case l.ItemID == 3 && l.Email == testEmail:
			if l.Count != 0 || l.UpdatedAt.Valid {
				t.Errorf("note-only row changed: %+v", l)
			}
		case l.Count != 1:
			t.Errorf("untouched row changed: %+v", l)
		}
	}
}

func TestSharedCheckAppliedDelta(t *testing.T) {
	hn := sharedHarness(t)
	for _, c := range []struct {
		op, kind, who string
		want          int
	}{
		{"d1", "remove", testEmail, 0},
		{"d2", "add", testEmail, 1},
		{"d3", "add", otherEmail, 0},
		{"d4", "remove", otherEmail, -1},
	} {
		if res := ok200(t, postLogAs(hn, c.who, 3, lb(c.op, c.kind, logToday, ""))); res.AppliedDelta != c.want {
			t.Errorf("%s %s by %s: applied_delta %d, want %d", c.op, c.kind, c.who, res.AppliedDelta, c.want)
		}
	}
}

func TestSharedCheckReplayKeepsNewMark(t *testing.T) {
	hn := sharedHarness(t)
	seedCount(hn, 3, otherEmail, logToday, 1, "")
	remove := lb("rp1", "remove", logToday, "")
	ok200(t, postLogAs(hn, testEmail, 3, remove))
	ok200(t, postLogAs(hn, otherEmail, 3, lb("rp2", "add", logToday, "")))
	before := snapState(hn.store)
	res := ok200(t, postLogAs(hn, testEmail, 3, remove))
	if !res.Replayed || res.AppliedDelta != -1 {
		t.Fatalf("replay = %+v", res)
	}
	wantUnchanged(t, "replayed remove", hn, before)
	if rows := ownRows(hn, 3, otherEmail); len(rows) != 1 || rows[0].Count != 1 {
		t.Fatalf("new mark lost: %+v", rows)
	}
}

func TestSharedCheckNonMemberChangesNothing(t *testing.T) {
	hn := sharedHarness(t)
	seedCount(hn, 3, otherEmail, logToday, 1, "")
	before := snapState(hn.store)
	wantBody(t, "non-member", postLogAs(hn, strangerEmail, 3, lb("n1", "remove", logToday, "")), 404, `{"error":"not_found"}`)
	wantUnchanged(t, "non-member remove", hn, before)
}

func TestSharedCheckWeekProgressDrops(t *testing.T) {
	hn := sharedHarness(t)
	seedTargetItem(hn, 6, "once", "together", "days", 3, 0)
	if res := ok200(t, postLogAs(hn, otherEmail, 6, lb("w1", "add", logToday, ""))); res.Week == nil || res.Week.Progress != 1 {
		t.Fatalf("after add: %+v", res.Week)
	}
	if res := ok200(t, postLogAs(hn, testEmail, 6, lb("w2", "remove", logToday, ""))); res.Week == nil || res.Week.Progress != 0 {
		t.Fatalf("after remove: %+v", res.Week)
	}
}

func TestSharedCheckDoesNotApplyToEachOnceOrTogetherCounts(t *testing.T) {
	hn := sharedHarness(t)
	seedTargetItem(hn, 7, "once", "each", "none", 0, 0)
	hn.store.seedItemMember(db.ItemMember{ItemID: 7, Email: otherEmail})
	seedCount(hn, 7, testEmail, logToday, 1, "")
	seedCount(hn, 7, otherEmail, logToday, 1, "")
	res := ok200(t, postLogAs(hn, testEmail, 7, lb("e1", "remove", logToday, "")))
	if res.AppliedDelta != -1 || len(ownRows(hn, 7, testEmail)) != 0 || len(ownRows(hn, 7, otherEmail)) != 1 {
		t.Fatalf("each once: %+v, rows %+v", res, snapState(hn.store).logs)
	}
	seedCount(hn, 4, otherEmail, logToday, 3, "")
	res = ok200(t, postLogAs(hn, testEmail, 4, lb("c1", "delta", logToday, `,"delta":2`)))
	if res.AppliedDelta != 2 || res.DayTotal != 5 || ownRows(hn, 4, otherEmail)[0].Count != 3 {
		t.Fatalf("together counts: %+v", res)
	}
}

func TestSharedCheckFailuresRollBack(t *testing.T) {
	for name, set := range map[string]func(*fakeStore){
		"delete day logs": func(s *fakeStore) { s.failDeleteDayLogs = errBoom },
		"zero day counts": func(s *fakeStore) { s.failZeroDayCounts = errBoom },
	} {
		hn := sharedHarness(t)
		seedCount(hn, 3, otherEmail, logToday, 1, "")
		seedCount(hn, 3, testEmail, logToday, 1, "mine")
		set(hn.store)
		before := snapState(hn.store)
		wantBody(t, name, postLogAs(hn, testEmail, 3, lb("f1", "remove", logToday, "")), 500, `{"error":"internal"}`)
		wantUnchanged(t, name, hn, before)
	}
}
