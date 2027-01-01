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
