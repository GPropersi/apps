package app

import (
	"bytes"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// Whole-day hourly runs of the reminder scan (app.yaml `0 * * * *`), each scan followed by sending every queued job.

func pacific(t *testing.T) *time.Location {
	t.Helper()
	loc, err := platform.ScheduleZone()
	if err != nil {
		t.Fatal(err)
	}
	return loc
}

// hourlyDay runs one scan per real hour from midnight of the given Pacific day to the next midnight, sending every
// queued job after each scan. It returns "hour:key" pairs (Pacific hour of the scan) and the number of scans.
func (f *scanFx) hourlyDay(t *testing.T, y int, m time.Month, d int) (string, int) {
	t.Helper()
	loc := pacific(t)
	end := time.Date(y, m, d+1, 0, 0, 0, 0, loc)
	var out []string
	scans := 0
	for at := time.Date(y, m, d, 0, 0, 0, 0, loc); at.Before(end); at = at.Add(time.Hour) {
		f.j.Clock = fixedClock(at)
		f.q.calls = nil
		f.scan(t)
		scans++
		for _, k := range f.keys() {
			out = append(out, fmt.Sprintf("%d:%s", at.In(loc).Hour(), k))
		}
		f.sendQueued(t)
	}
	return strings.Join(out, ","), scans
}

// ownViewer adds a Pacific viewer (user 2) with their own send hour and a birthday they own, offset 0, so the send
// job's access check passes for them.
func (f *scanFx) ownViewer(month, day int16, hour int16) {
	u := testUserNtfy(2, "kim@example.test", "nu2")
	u.TimeZone, u.SendHour = platform.ScheduleZoneName, hour
	f.store.users["kim@example.test"] = u
	id := int64(len(f.store.birthdays) + 1)
	f.store.birthdays = append(f.store.birthdays, fBirthday{ID: id, OwnerID: 2, Name: fmt.Sprintf("B%d", id), Month: month, Day: day})
	f.store.reminders = append(f.store.reminders, fReminder{BirthdayID: id, UserID: 2, Offsets: []int16{0}})
}

func TestHourlyDayDefaultUserIsSentOnceAt0700(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 0)
	f.add(11, 20, 0) // due through offset 0
	f.add(11, 21, 1) // due through offset 1
	got, scans := f.hourlyDay(t, 2026, 11, 20)
	if scans != 24 {
		t.Fatalf("scans = %d, want 24", scans)
	}
	if want := "7:rem-1-1-2026-11-20-0,7:rem-2-1-2026-11-21-1"; got != want {
		t.Fatalf("queued %q, want %q", got, want)
	}
	if len(f.n.calls) != 2 || len(f.store.remSent) != 2 {
		t.Fatalf("sends=%d rows=%d, want 2 of each", len(f.n.calls), len(f.store.remSent))
	}
}

func TestHourlyTokyoViewerIsSentAtTheirOwnHour(t *testing.T) {
	f := newScanFx(t, 2026, 12, 13, 13)
	f.zoned("Asia/Tokyo", 7)
	f.add(12, 14, 0) // Tokyo 07:00 on 12-14 is 14:00 Pacific on 12-13
	f.scan(t)        // 13:00 Pacific, Tokyo 06:00
	f.wantKeys(t)
	f.j.Clock = laClock(t, 2026, 12, 13, 14)
	f.scan(t)
	f.wantKeys(t, "rem-1-1-2026-12-14-0")
	f.sendQueued(t)
	f.q.calls = nil
	f.j.Clock = laClock(t, 2026, 12, 13, 15)
	f.scan(t)
	f.wantKeys(t)
	if len(f.n.calls) != 1 || len(f.store.remSent) != 1 {
		t.Fatalf("sends=%d rows=%d, want 1 of each", len(f.n.calls), len(f.store.remSent))
	}
}

func TestHourlyDayPacificViewerAtHour18IsSentAt1800(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 0)
	f.zoned(platform.ScheduleZoneName, 18)
	f.add(11, 20, 0)
	got, _ := f.hourlyDay(t, 2026, 11, 20)
	if want := "18:rem-1-1-2026-11-20-0"; got != want {
		t.Fatalf("queued %q, want %q", got, want)
	}
	if len(f.n.calls) != 1 {
		t.Fatalf("sends=%d, want 1", len(f.n.calls))
	}
}

func TestHourlyDaySpringForwardSendsEachViewerOnce(t *testing.T) {
	f := newScanFx(t, 2027, 3, 14, 0)
	f.add(3, 14, 0) // the default hour-7 viewer
	f.ownViewer(3, 14, 2)
	got, scans := f.hourlyDay(t, 2027, 3, 14)
	if scans != 23 {
		t.Fatalf("scans = %d, want 23", scans)
	}
	// The hour-2 viewer is not due at 01:00, and 02:00 does not exist: they are sent at the 03:00 scan.
	if want := "3:rem-2-2-2027-03-14-0,7:rem-1-1-2027-03-14-0"; got != want {
		t.Fatalf("queued %q, want %q", got, want)
	}
	if len(f.n.calls) != 2 || len(f.store.remSent) != 2 {
		t.Fatalf("sends=%d rows=%d, want 2 of each", len(f.n.calls), len(f.store.remSent))
	}
}

func TestHourlyDayFallBackSendsEachViewerOnce(t *testing.T) {
	f := newScanFx(t, 2026, 11, 1, 0)
	f.add(11, 1, 0)
	f.ownViewer(11, 1, 1)
	got, scans := f.hourlyDay(t, 2026, 11, 1)
	if scans != 25 {
		t.Fatalf("scans = %d, want 25", scans)
	}
	// Sent at the first 01:00 (PDT); the second 01:00 (PST, 60 minutes later) queues nothing: the sent row filters it.
	if want := "1:rem-2-2-2026-11-01-0,7:rem-1-1-2026-11-01-0"; got != want {
		t.Fatalf("queued %q, want %q", got, want)
	}
	if len(f.n.calls) != 2 || len(f.store.remSent) != 2 {
		t.Fatalf("sends=%d rows=%d, want 2 of each", len(f.n.calls), len(f.store.remSent))
	}
}

func TestHourlyDayFallBackUnsentFirstHourAbsorbsTheSecondJob(t *testing.T) {
	f := newScanFx(t, 2026, 11, 1, 0)
	var logs bytes.Buffer
	f.j.Logger = slog.New(slog.NewTextHandler(&logs, nil))
	f.ownViewer(11, 1, 1) // only the hour-1 viewer (user 2, birthday 1)
	loc := pacific(t)
	start := time.Date(2026, 11, 1, 0, 0, 0, 0, loc)
	var last time.Time
	var hours []string
	for i := 0; i < 3; i++ { // 00:00 PDT, 01:00 PDT, 01:00 PST: nothing is sent in between
		last = start.Add(time.Duration(i) * time.Hour)
		f.j.Clock = fixedClock(last)
		n := len(f.q.calls)
		f.scan(t)
		hours = append(hours, fmt.Sprintf("%d:%d", last.In(loc).Hour(), len(f.q.calls)-n))
	}
	if got, want := strings.Join(hours, ","), "0:0,1:1,1:1"; got != want {
		t.Fatalf("queued per scan %q, want %q", got, want)
	}
	if got, want := strings.Join(f.keys(), ","), "rem-1-2-2026-11-01-0,rem-1-2-2026-11-01-0"; got != want {
		t.Fatalf("keys %q, want %q", got, want)
	}
	f.sendQueued(t) // both jobs run in order right after the second 01:00 scan
	if c := strings.Count(logs.String(), "outcome=sent"); c != 1 {
		t.Fatalf("outcome=sent logged %d times, want 1: %s", c, logs.String())
	}
	if c := strings.Count(logs.String(), "outcome=already_recorded"); c != 1 {
		t.Fatalf("outcome=already_recorded logged %d times, want 1: %s", c, logs.String())
	}
	if len(f.n.calls) != 1 || len(f.store.remSent) != 1 {
		t.Fatalf("sends=%d rows=%d, want 1 of each", len(f.n.calls), len(f.store.remSent))
	}
	f.q.calls = nil
	f.j.Clock = fixedClock(last.Add(time.Hour)) // 02:00 PST
	f.scan(t)
	f.wantKeys(t)
}
