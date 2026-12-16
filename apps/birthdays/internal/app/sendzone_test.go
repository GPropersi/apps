package app

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// zoneClock is a fixed clock at a wall time in a named zone.
func zoneClock(t *testing.T, zone string, y int, m time.Month, d, h, min int) platform.ClockFunc {
	t.Helper()
	loc, err := time.LoadLocation(zone)
	if err != nil {
		t.Fatal(err)
	}
	return fixedClock(time.Date(y, m, d, h, min, 0, 0, loc))
}

func (f *sendFx) setUser(zone string, hour int16) {
	u := f.store.users["sam@example.test"]
	if zone != "" {
		u.TimeZone = zone
	}
	u.SendHour = hour
	f.store.users["sam@example.test"] = u
}

func (f *sendFx) logs() *strings.Builder {
	var b strings.Builder
	f.j.Logger = slog.New(slog.NewTextHandler(&b, nil))
	return &b
}

func TestSendRetryAcrossLocalMidnight(t *testing.T) {
	f := newSendFx(t)
	logs := f.logs()
	f.store.birthdays[0].Month, f.store.birthdays[0].Day = 11, 20
	f.store.reminders[0].Offsets = []int16{0}
	f.p.Occurrence, f.p.OffsetDays = "2026-11-20", 0
	f.setUser("", 23)
	// 23:30 local: the send fails with a retryable error, so nothing is recorded.
	f.n.sendResults = []error{nerr(500, "boom")}
	f.j.Clock = zoneClock(t, "America/Los_Angeles", 2026, 11, 20, 23, 30)
	if err := f.run(); err == nil {
		t.Fatal("want a retryable error")
	}
	f.wantRows()
	// The runner retries after local midnight.
	f.n.calls = nil
	f.j.Clock = zoneClock(t, "America/Los_Angeles", 2026, 11, 21, 0, 30)
	f.mustRun()
	f.wantCalls()
	f.wantRows("skipped")
	if !strings.Contains(logs.String(), "reason=past_after_midnight") || !strings.Contains(logs.String(), "level=WARN") ||
		!strings.Contains(logs.String(), "skipped after local midnight") {
		t.Fatalf("log = %q", logs.String())
	}
}

func TestSendHourMovedLaterWaitsThenSends(t *testing.T) {
	f := newSendFx(t)
	logs := f.logs()
	f.setUser("", 9)
	f.j.Clock = zoneClock(t, "America/Los_Angeles", 2026, 11, 20, 8, 0)
	f.mustRun()
	f.wantCalls()
	f.wantRows()
	if !strings.Contains(logs.String(), "outcome=not_yet") {
		t.Fatalf("log = %q", logs.String())
	}
	f.j.Clock = zoneClock(t, "America/Los_Angeles", 2026, 11, 20, 9, 0)
	f.mustRun()
	f.wantCalls("send")
	f.wantRows("sent")
}

func TestSendZoneChangeAcrossDateBoundaryWaits(t *testing.T) {
	f := newSendFx(t)
	logs := f.logs()
	f.p.Occurrence, f.p.OffsetDays = "2026-11-21", 0
	f.store.reminders[0].Offsets = []int16{0}
	f.setUser("Pacific/Honolulu", 7)
	// 01:00 Pacific on Nov 21 is 23:00 Nov 20 in Honolulu: the remind date has not arrived there.
	f.j.Clock = zoneClock(t, "America/Los_Angeles", 2026, 11, 21, 1, 0)
	f.mustRun()
	f.wantCalls()
	f.wantRows()
	if !strings.Contains(logs.String(), "outcome=not_yet") {
		t.Fatalf("log = %q", logs.String())
	}
	f.j.Clock = zoneClock(t, "Pacific/Honolulu", 2026, 11, 21, 8, 0)
	f.mustRun()
	f.wantCalls("send")
	f.wantRows("sent")
}

func TestSendNotYetGateComesBeforeDateChanged(t *testing.T) {
	f := newSendFx(t)
	f.store.birthdays[0].Day = 22 // edited after enqueue: NextOccurrence no longer matches the payload
	f.setUser("", 9)
	logs := f.logs()
	f.j.Clock = zoneClock(t, "America/Los_Angeles", 2026, 11, 20, 8, 0)
	f.mustRun()
	f.wantCalls()
	f.wantRows()
	if !strings.Contains(logs.String(), "outcome=not_yet") {
		t.Fatalf("log = %q", logs.String())
	}
	f.j.Clock = zoneClock(t, "America/Los_Angeles", 2026, 11, 20, 9, 0)
	f.mustRun()
	f.wantCalls()
	f.wantRows("skipped")
	if !strings.Contains(logs.String(), "reason=date_changed") {
		t.Fatalf("log = %q", logs.String())
	}
}

func TestSendPassedOneOffInTokyo(t *testing.T) {
	oneOff := func(f *sendFx) {
		f.store.birthdays[0].Year, f.store.birthdays[0].OneOff = pgtype.Int2{Int16: 2026, Valid: true}, true
		f.setUser("Asia/Tokyo", 7)
	}
	cases := []struct {
		name   string
		day    int
		reason string
	}{
		{"one local day back", 22, "past_after_midnight"},
		{"two local days back", 23, "past"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newSendFx(t)
			logs := f.logs()
			oneOff(f)
			f.j.Clock = zoneClock(t, "Asia/Tokyo", 2026, 11, tc.day, 12, 0)
			f.mustRun()
			f.wantCalls()
			f.wantRows("skipped")
			if !strings.Contains(logs.String(), "reason="+tc.reason) || (tc.reason == "past") == strings.Contains(logs.String(), "past_after_midnight") {
				t.Fatalf("log = %q, want reason=%s", logs.String(), tc.reason)
			}
			if strings.Contains(logs.String(), "date_changed") {
				t.Fatalf("log = %q, a passed one-off must not be date_changed", logs.String())
			}
		})
	}
}

func TestSendOneOffDatedTodayInTokyoSends(t *testing.T) {
	f := newSendFx(t)
	f.store.birthdays[0].Year, f.store.birthdays[0].OneOff = pgtype.Int2{Int16: 2026, Valid: true}, true
	f.store.reminders[0].Offsets = []int16{0}
	f.p.Occurrence, f.p.OffsetDays = "2026-11-21", 0
	f.setUser("Asia/Tokyo", 7)
	f.j.Clock = zoneClock(t, "Asia/Tokyo", 2026, 11, 21, 8, 0) // Nov 20 in Pacific
	f.mustRun()
	f.wantCalls("send")
	f.wantRows("sent")
}

func TestSendWordingUsesTheViewerLocalDate(t *testing.T) {
	f := newSendFx(t)
	f.setUser("Asia/Tokyo", 7)
	f.j.Clock = zoneClock(t, "Asia/Tokyo", 2026, 11, 20, 8, 0) // Nov 19 in Pacific, which would say "in 2 days"
	f.mustRun()
	if got := f.n.sent[0].Title; got != "Sam Rivera's birthday is tomorrow" {
		t.Fatalf("title = %q", got)
	}
	// Offset 0 on the occurrence day in Tokyo: "today" (the Pacific date is still the day before).
	g := newSendFx(t)
	g.store.reminders[0].Offsets = []int16{0}
	g.p.Occurrence, g.p.OffsetDays = "2026-11-21", 0
	g.setUser("Asia/Tokyo", 7)
	g.j.Clock = zoneClock(t, "Asia/Tokyo", 2026, 11, 21, 8, 0)
	g.mustRun()
	if got := g.n.sent[0].Title; got != "Sam Rivera's birthday is today" {
		t.Fatalf("title = %q", got)
	}
}

func TestSendCorruptZoneFallsBackToPacific(t *testing.T) {
	f := newSendFx(t)
	logs := f.logs()
	f.setUser("Not/AZone", 7)
	f.mustRun()
	f.wantRows("sent")
	if !strings.Contains(logs.String(), "reminder zone invalid, using fallback") {
		t.Fatalf("log = %q", logs.String())
	}
}

func TestScanThenSendWithHourChangedBetween(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	f.add(11, 21, 1)
	f.scan(t)
	if len(f.q.calls) != 1 {
		t.Fatalf("queued = %v", f.keys())
	}
	p, ok := f.q.calls[0].payload.(reminderPayload)
	if !ok {
		t.Fatalf("payload type %T", f.q.calls[0].payload)
	}
	u := f.store.users["sam@example.test"]
	u.SendHour = 10
	f.store.users["sam@example.test"] = u
	send := func() {
		t.Helper()
		raw, _ := json.Marshal(p)
		qid := "01QUEUE000000000000000001"
		if err := f.j.SendReminder(context.Background(), platform.JobRequest{RunID: "R1", Job: "send-reminder", Trigger: "queue", QueueID: &qid, Payload: raw}); err != nil {
			t.Fatal(err)
		}
	}
	send()
	if len(f.n.calls) != 0 || len(f.store.remSent) != 0 {
		t.Fatalf("calls=%v rows=%d, want not-yet with nothing recorded", f.n.calls, len(f.store.remSent))
	}
	// The next day's 07:00 run is catch-up (offset 1 remindOn is before the new today). The fake queue expires the
	// dedupe key (50 min TTL) against the injected clock, so no manual reset is needed.
	f.q.calls = nil
	f.j.Clock = laClock(t, 2026, 11, 21, 7)
	f.scan(t)
	if len(f.q.calls) != 1 {
		t.Fatalf("next-day queued = %v", f.keys())
	}
	send()
	if len(f.n.calls) != 1 || len(f.store.remSent) != 1 || f.store.remSent[0].Outcome != "sent" {
		t.Fatalf("calls=%v rows=%v, want exactly one sent", f.n.calls, f.store.remSent)
	}
}
