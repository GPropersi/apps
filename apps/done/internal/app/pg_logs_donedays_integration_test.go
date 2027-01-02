//go:build integration

package app

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// doneDays is CountItemDoneDays for an item and scope (an invalid email covers every member).
func (e *lpEnv) doneDays(item int64, email pgtype.Text) int64 {
	e.t.Helper()
	n, err := e.be.CountItemDoneDays(context.Background(), db.CountItemDoneDaysParams{ItemID: item, Email: email})
	if err != nil {
		e.t.Fatal(err)
	}
	return n
}

func TestPGCountItemDoneDays(t *testing.T) {
	e := newLP(t)
	const a, b = "a@t.test", "b@t.test"
	id := e.item("once", "together", "none", 0, 0, a, b)
	other := e.item("once", "together", "none", 0, 0, a)
	e.row(id, a, "2026-12-01", 1, "")
	e.row(id, b, "2026-12-01", 1, "") // two members on one day: one done day
	e.row(id, a, "2026-12-02", 0, "note only")
	e.row(id, b, "2026-12-03", 1, "")
	e.row(other, a, "2026-12-01", 1, "")

	count := e.doneDays
	if n := count(id, pgtype.Text{}); n != 2 {
		t.Fatalf("every member = %d, want 2 (shared day once, note-only day not done)", n)
	}
	if n := count(id, pgtype.Text{String: a, Valid: true}); n != 1 {
		t.Fatalf("a alone = %d, want 1 (note-only day is 0)", n)
	}
	if n := count(id, pgtype.Text{String: b, Valid: true}); n != 2 {
		t.Fatalf("b alone = %d, want 2", n)
	}
	if n := count(id+999, pgtype.Text{}); n != 0 {
		t.Fatalf("unknown item = %d, want 0", n)
	}
}

func TestPGLogTogetherOnceCountsDaysOnce(t *testing.T) {
	e := newLP(t)
	const a, b = "a@t.test", "b@t.test"
	id := e.item("once", "together", "none", 0, 0, a, b)
	for d := 1; d <= 8; d++ {
		e.row(id, a, time.Date(2026, 11, d, 0, 0, 0, 0, time.UTC).Format("2006-01-02"), 1, "")
	}
	e.row(id, b, logToday, 1, "") // the 9th done day is the second member's today

	r := e.applied(a, id, logNow, "add", logToday, "")
	if r.MilestoneReached != nil || r.DayTotal != 1 {
		t.Fatalf("a on the already-done day: milestone %v day_total %d, want none 1", r.MilestoneReached, r.DayTotal)
	}

	next := logNow.Add(24 * time.Hour)
	const nextDay = "2026-12-28"
	r = e.applied(a, id, next, "add", nextDay, "")
	if r.MilestoneReached == nil || *r.MilestoneReached != 10 || r.DayTotal != 1 {
		t.Fatalf("a on the new day: milestone %v day_total %d, want 10 1", r.MilestoneReached, r.DayTotal)
	}
	r = e.applied(b, id, next, "add", nextDay, "")
	if r.MilestoneReached != nil || r.DayTotal != 1 {
		t.Fatalf("b on the done day: milestone %v day_total %d, want none 1", r.MilestoneReached, r.DayTotal)
	}
	r = e.applied(b, id, next, "remove", nextDay, "")
	if r.DayTotal != 0 || r.Done || r.AppliedDelta != -1 {
		t.Fatalf("b removes: day_total %d done %v applied_delta %d, want 0 false -1 (a shared check clears for everyone)", r.DayTotal, r.Done, r.AppliedDelta)
	}
	if n := e.logState(id); strings.Contains(n, "a@t.test|"+nextDay) {
		t.Fatalf("a's row of the cleared day remains: %s", n)
	}
}
