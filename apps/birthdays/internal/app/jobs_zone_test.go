package app

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// Scan tests for the per-viewer local date and send hour (Pacific fallback, DST, send hour gate).

func TestReminderDue(t *testing.T) {
	today := Date{2026, 12, 12}
	cases := []struct {
		name     string
		remindOn Date
		hour     int
		sendHour int
		want     bool
	}{
		{"yesterday at hour 0", Date{2026, 12, 11}, 0, 23, true},
		{"yesterday at hour 23", Date{2026, 12, 11}, 23, 0, true},
		{"two days ago before the send hour", Date{2026, 12, 10}, 3, 20, true},
		{"today before the send hour", today, 6, 7, false},
		{"today at the send hour", today, 7, 7, true},
		{"today after the send hour", today, 8, 7, true},
		{"today, send hour 0 at hour 0", today, 0, 0, true},
		{"today, send hour 23 at hour 22", today, 22, 23, false},
		{"today, send hour 23 at hour 23", today, 23, 23, true},
		{"tomorrow is never due", Date{2026, 12, 13}, 23, 0, false},
	}
	for _, c := range cases {
		if got := reminderDue(c.remindOn, today, c.hour, c.sendHour); got != c.want {
			t.Errorf("%s: reminderDue(%s, %s, %d, %d) = %v, want %v", c.name, c.remindOn, today, c.hour, c.sendHour, got, c.want)
		}
	}
}

// at sets the scan clock to an RFC3339 instant.
func (f *scanFx) at(t *testing.T, instant string) {
	t.Helper()
	at, err := time.Parse(time.RFC3339, instant)
	if err != nil {
		t.Fatal(err)
	}
	f.j.Clock = fixedClock(at)
}

// setUser edits a seeded user in place.
func (f *scanFx) setUser(email string, fn func(*db.User)) {
	u := f.store.users[email]
	fn(&u)
	f.store.users[email] = u
}

// zoned puts the fixture user (id 1) in a zone with a send hour.
func (f *scanFx) zoned(zone string, hour int16) {
	f.setUser("sam@example.test", func(u *db.User) { u.TimeZone, u.SendHour = zone, hour })
}

// viewer adds a second viewer (id 2) of birthday id with their own zone and hour.
func (f *scanFx) viewer(id int64, zone string, hour int16, offsets ...int16) {
	u := testUserNtfy(2, "kim@example.test", "nu2")
	u.TimeZone, u.SendHour = zone, hour
	f.store.users["kim@example.test"] = u
	f.store.reminders = append(f.store.reminders, fReminder{BirthdayID: id, UserID: 2, Offsets: offsets})
}

func (f *scanFx) wantKeys(t *testing.T, want ...string) {
	t.Helper()
	if got := strings.Join(f.keys(), ","); got != strings.Join(want, ",") {
		t.Fatalf("queued %q, want %q", got, strings.Join(want, ","))
	}
}

func TestScanEachViewerGetsTheirOwnLocalDate(t *testing.T) {
	// 2026-12-12 09:00 UTC: Tokyo 18:00 on 12-12, Honolulu 23:00 on 12-11.
	f := newScanFx(t, 2026, 12, 12, 7)
	f.at(t, "2026-12-12T09:00:00Z")
	f.zoned("Asia/Tokyo", 7)
	id := f.add(12, 12, 0)
	f.viewer(id, "Pacific/Honolulu", 0, 0) // hour 0: a Pacific or UTC clock would wrongly send it
	f.scan(t)
	f.wantKeys(t, "rem-1-1-2026-12-12-0") // Honolulu is still a day before its remindOn
}

func TestScanSpringForwardGapHourSendsAtTheNextHour(t *testing.T) {
	f := newScanFx(t, 2027, 3, 14, 7)
	f.zoned("America/New_York", 2)
	f.add(3, 14, 0)
	f.at(t, "2027-03-14T06:59:00Z") // 01:59 EST
	f.scan(t)
	f.wantKeys(t)
	f.at(t, "2027-03-14T07:00:00Z") // 03:00 EDT: 02:00 does not exist
	f.scan(t)
	f.wantKeys(t, "rem-1-1-2027-03-14-0")
}

func TestScanFallBackRepeatedHourSendsOnce(t *testing.T) {
	f := newScanFx(t, 2026, 11, 1, 7)
	f.zoned("America/New_York", 1)
	f.add(11, 1, 0)
	f.at(t, "2026-11-01T05:30:00Z") // 01:30 EDT
	f.scan(t)
	f.wantKeys(t, "rem-1-1-2026-11-01-0")
	// The send ran and recorded its outcome; an hour later the 50-minute dedupe key has expired in the fake queue, so
	// only the sent row can stop a second queueing.
	f.store.remSent = append(f.store.remSent, fSent{BirthdayID: 1, UserID: 1, Occurrence: Date{2026, 11, 1}, OffsetDays: 0, Outcome: "sent"})
	f.q.calls = nil
	f.at(t, "2026-11-01T06:30:00Z") // 01:30 EST, the repeated hour
	f.scan(t)
	f.wantKeys(t)
}

func TestScanFeb29IsObservedOnFeb28InTheViewersZone(t *testing.T) {
	// 2027-02-28 04:00 UTC: Tokyo 13:00 on 02-28, Pacific still 02-27.
	f := newScanFx(t, 2027, 2, 27, 20)
	f.at(t, "2027-02-28T04:00:00Z")
	f.zoned("Asia/Tokyo", 7)
	f.add(2, 29, 0)
	f.scan(t)
	f.wantKeys(t, "rem-1-1-2027-02-28-0")
}

func TestScanPerDateOverrideHour(t *testing.T) {
	f := newScanFx(t, 2026, 12, 12, 7)
	id := f.add(12, 12, 0)
	f.viewer(id, platform.ScheduleZoneName, 7, 0)
	f.store.sendHours = append(f.store.sendHours, fSendHour{UserID: 1, BirthdayID: id, SendHour: 9})
	f.scan(t)
	f.wantKeys(t, "rem-1-2-2026-12-12-0") // only the viewer with no override at 07:00
	// Two hours on, the 50-minute key for the viewer queued at 07:00 has expired (their send was never recorded in
	// this fixture), so that viewer is queued again beside the override viewer: each queued at most once per scan.
	f.q.calls = nil
	f.j.Clock = laClock(t, 2026, 12, 12, 9)
	f.scan(t)
	f.wantKeys(t, "rem-1-1-2026-12-12-0", "rem-1-2-2026-12-12-0")
}

func TestScanFallsBackToTheGlobalHourOnceTheOverrideIsCleared(t *testing.T) {
	f := newScanFx(t, 2026, 12, 12, 7)
	id := f.add(12, 12, 0)
	f.store.sendHours = append(f.store.sendHours, fSendHour{UserID: 1, BirthdayID: id, SendHour: 9})
	f.scan(t)
	f.wantKeys(t) // 07:00 is before the override of 9
	if err := f.store.DeleteViewerSendHour(context.Background(), db.DeleteViewerSendHourParams{UserID: 1, BirthdayID: id}); err != nil {
		t.Fatal(err)
	}
	f.scan(t)
	f.wantKeys(t, "rem-1-1-2026-12-12-0") // the global hour of 7 applies again
}

func TestScanOverrideEarlierThanGlobalSendsEarlier(t *testing.T) {
	f := newScanFx(t, 2026, 12, 12, 4)
	f.zoned(platform.ScheduleZoneName, 9)
	id := f.add(12, 12, 0)
	f.store.sendHours = append(f.store.sendHours, fSendHour{UserID: 1, BirthdayID: id, SendHour: 5})
	f.scan(t)
	f.wantKeys(t) // 04:00 is before the override
	f.j.Clock = laClock(t, 2026, 12, 12, 5)
	f.scan(t)
	f.wantKeys(t, "rem-1-1-2026-12-12-0")
}

func TestScanOverrideIsDueAtTheLocalHourInAnotherZone(t *testing.T) {
	f := newScanFx(t, 2026, 12, 12, 7)
	f.zoned("Asia/Tokyo", 9)
	id := f.add(12, 12, 0)
	f.store.sendHours = append(f.store.sendHours, fSendHour{UserID: 1, BirthdayID: id, SendHour: 1})
	f.at(t, "2026-12-11T15:59:00Z") // 00:59 Tokyo on 12-12
	f.scan(t)
	f.wantKeys(t)
	f.at(t, "2026-12-11T16:00:00Z") // 01:00 Tokyo
	f.scan(t)
	f.wantKeys(t, "rem-1-1-2026-12-12-0")
}

func TestSendReminderHoldsAnOverrideLaterThanNow(t *testing.T) {
	f := newScanFx(t, 2026, 12, 12, 7)
	id := f.add(12, 12, 0)
	f.scan(t)
	f.wantKeys(t, "rem-1-1-2026-12-12-0")
	f.store.sendHours = append(f.store.sendHours, fSendHour{UserID: 1, BirthdayID: id, SendHour: 10})
	f.sendCall(t, f.q.calls[0], "01QUEUE000000000000000001")
	if len(f.n.calls) != 0 || len(f.store.remSent) != 0 {
		t.Fatalf("calls=%v rows=%v, want not_yet with nothing recorded", f.n.calls, f.store.remSent)
	}
}

func TestScanHourChangedToOnePassedIsDueAtTheNextRun(t *testing.T) {
	f := newScanFx(t, 2026, 12, 12, 8)
	f.zoned(platform.ScheduleZoneName, 9)
	f.add(12, 12, 0)
	f.scan(t)
	f.wantKeys(t)
	f.zoned(platform.ScheduleZoneName, 6)
	f.scan(t)
	f.wantKeys(t, "rem-1-1-2026-12-12-0")
}

func TestScanNextDayCatchUpForAPositiveOffset(t *testing.T) {
	f := newScanFx(t, 2026, 12, 13, 7)
	f.zoned(platform.ScheduleZoneName, 9)
	f.add(12, 14, 1) // remindOn 12-13
	f.scan(t)
	f.wantKeys(t)
	f.j.Clock = laClock(t, 2026, 12, 14, 7)
	f.scan(t)
	f.wantKeys(t, "rem-1-1-2026-12-14-1")
}

func TestScanOffsetZeroMissedHourIsNotSentAndNotRecorded(t *testing.T) {
	f := newScanFx(t, 2026, 12, 13, 7)
	f.zoned(platform.ScheduleZoneName, 9)
	f.add(12, 13, 0)
	f.scan(t)
	f.j.Clock = laClock(t, 2026, 12, 14, 7)
	f.scan(t)
	f.wantKeys(t)
	if len(f.store.remSent) != 0 {
		t.Fatalf("recorded %v, want no row", f.store.remSent)
	}
}

func TestScanCollapseKeepsTheNearestEvenWhenNotYetDue(t *testing.T) {
	f := newScanFx(t, 2026, 12, 13, 7)
	f.zoned(platform.ScheduleZoneName, 9)
	f.add(12, 13, 1, 0) // offset 1 was due yesterday and unsent; offset 0 is due today at 09:00
	f.scan(t)
	f.wantKeys(t)
	if len(f.store.remSent) != 1 || f.store.remSent[0].OffsetDays != 1 || f.store.remSent[0].Outcome != "skipped" {
		t.Fatalf("recorded %v, want one skipped row for offset 1", f.store.remSent)
	}
	f.j.Clock = laClock(t, 2026, 12, 13, 9)
	f.scan(t)
	f.wantKeys(t, "rem-1-1-2026-12-13-0")
	if len(f.store.remSent) != 1 {
		t.Fatalf("recorded %v, want still only the skipped offset 1", f.store.remSent)
	}
}

func TestScanFarAheadViewerLosesAnOffsetZeroKeeperAtPacific0700(t *testing.T) {
	// The scan at 07:00 Pacific on 12-13 is 00:00 on 12-14 in Tokyo: offset 0 on 12-14 has not reached hour 7.
	f := newScanFx(t, 2026, 12, 13, 7)
	f.zoned("Asia/Tokyo", 7)
	f.add(12, 14, 1, 0)
	f.scan(t)
	f.wantKeys(t)
	if len(f.store.remSent) != 1 || f.store.remSent[0].OffsetDays != 1 || f.store.remSent[0].Outcome != "skipped" {
		t.Fatalf("recorded %v, want one skipped row for offset 1", f.store.remSent)
	}
	f.j.Clock = laClock(t, 2026, 12, 14, 7) // Tokyo 12-15 00:00: the next occurrence is 2027
	f.scan(t)
	f.wantKeys(t)
	if len(f.store.remSent) != 1 {
		t.Fatalf("recorded %v, want no new row", f.store.remSent)
	}
}

func TestScanCorruptStoredZoneUsesPacificAndLogsOnce(t *testing.T) {
	f := newScanFx(t, 2026, 12, 12, 7)
	var buf bytes.Buffer
	f.j.Logger = slog.New(slog.NewTextHandler(&buf, nil))
	f.zoned("Mars/Phobos", 7)
	f.add(12, 12, 0)
	id := f.add(12, 13, 1)
	f.viewer(id, "Mars/Phobos", 7, 1)
	f.scan(t)
	f.wantKeys(t, "rem-1-1-2026-12-12-0", "rem-2-1-2026-12-13-1", "rem-2-2-2026-12-13-1")
	if n := strings.Count(buf.String(), "reminder zone invalid, using fallback"); n != 2 {
		t.Fatalf("fallback logged %d times, want once per user (2): %s", n, buf.String())
	}
	if !strings.Contains(buf.String(), "zone_fallbacks=2") || !strings.Contains(buf.String(), "not_yet=0") {
		t.Fatalf("scan done log lacks the new counts: %s", buf.String())
	}
}

func TestScanPaddedAndLocalStoredZonesFallBackToPacific(t *testing.T) {
	f := newScanFx(t, 2026, 12, 12, 7)
	var buf bytes.Buffer
	f.j.Logger = slog.New(slog.NewTextHandler(&buf, nil))
	f.zoned(" Asia/Tokyo ", 7)
	f.add(12, 12, 0)
	id := f.add(12, 13, 1)
	f.viewer(id, "Local", 7, 1)
	f.scan(t)
	f.wantKeys(t, "rem-1-1-2026-12-12-0", "rem-2-1-2026-12-13-1", "rem-2-2-2026-12-13-1")
	if !strings.Contains(buf.String(), "zone_fallbacks=2") {
		t.Fatalf("scan done log lacks zone_fallbacks=2: %s", buf.String())
	}
}

func TestScanSentRowBoundIsTheEarliestLocalToday(t *testing.T) {
	// 2026-12-12 09:00 UTC: Pacific 12-12 01:00, Honolulu 12-11 23:00, Tokyo 12-12 18:00.
	const instant = "2026-12-12T09:00:00Z"
	honoluluSent := fSent{BirthdayID: 1, UserID: 1, Occurrence: Date{2026, 12, 11}, OffsetDays: 0, Outcome: "sent"}

	t.Run("Honolulu row blocks a re-enqueue", func(t *testing.T) {
		f := newScanFx(t, 2026, 12, 12, 1)
		f.at(t, instant)
		f.zoned("Pacific/Honolulu", 23)
		f.add(12, 11, 0)
		f.scan(t) // due, so the row is the only thing that blocks it
		f.wantKeys(t, "rem-1-1-2026-12-11-0")
		f.q.calls, f.q.seenKeys = nil, nil
		f.store.remSent = []fSent{honoluluSent}
		f.scan(t)
		f.wantKeys(t)
	})
	t.Run("a mixed run still uses the Honolulu bound", func(t *testing.T) {
		f := newScanFx(t, 2026, 12, 12, 1)
		f.at(t, instant)
		// Tokyo is the first candidate, so a "first candidate's today" bound would also fail here.
		f.zoned("Asia/Tokyo", 7)
		f.add(12, 12, 0)
		id := f.add(12, 11, 0)
		f.viewer(id, "Pacific/Honolulu", 23, 0)
		f.store.remSent = []fSent{{BirthdayID: id, UserID: 2, Occurrence: Date{2026, 12, 11}, OffsetDays: 0, Outcome: "sent"}}
		f.scan(t)
		f.wantKeys(t, "rem-1-1-2026-12-12-0")
	})
	t.Run("Tokyo only sanity", func(t *testing.T) {
		f := newScanFx(t, 2026, 12, 12, 1)
		f.at(t, instant)
		f.zoned("Asia/Tokyo", 7)
		f.add(12, 12, 0)
		f.store.remSent = []fSent{{BirthdayID: 1, UserID: 1, Occurrence: Date{2026, 12, 12}, OffsetDays: 0, Outcome: "sent"}}
		f.scan(t)
		f.wantKeys(t)
	})
}

func TestScanWindowIsMeasuredInTheViewersZone(t *testing.T) {
	// Honolulu today is 12-11 (Pacific 12-12): remindOn 12-09 is exactly scanWindowDays back, 12-08 is one more.
	f := newScanFx(t, 2026, 12, 12, 1)
	f.at(t, "2026-12-12T09:00:00Z")
	f.zoned("Pacific/Honolulu", 7)
	f.add(12, 16, 7) // remindOn 12-09
	f.add(12, 16, 8) // remindOn 12-08
	f.scan(t)
	f.wantKeys(t, "rem-1-1-2026-12-16-7")
}

func TestScanOneOffUsesTheViewersLocalDate(t *testing.T) {
	t.Run("Tokyo ahead of Pacific", func(t *testing.T) {
		f := newScanFx(t, 2026, 12, 12, 8)
		f.at(t, "2026-12-12T16:00:00Z") // Tokyo 12-13 01:00, Pacific 12-12 08:00
		f.zoned("Asia/Tokyo", 0)
		f.addDate(12, 13, 2026, true, 0)
		f.scan(t)
		f.wantKeys(t, "rem-1-1-2026-12-13-0")
		f.q.calls, f.q.seenKeys = nil, nil
		f.at(t, "2026-12-13T16:00:00Z") // Tokyo 12-14
		f.scan(t)
		f.wantKeys(t)
	})
	t.Run("Honolulu behind Pacific", func(t *testing.T) {
		f := newScanFx(t, 2026, 12, 12, 1)
		f.at(t, "2026-12-12T09:00:00Z") // Honolulu 12-11 23:00, Pacific 12-12 01:00
		f.zoned("Pacific/Honolulu", 23)
		f.addDate(12, 11, 2026, true, 0)
		f.scan(t)
		f.wantKeys(t, "rem-1-1-2026-12-11-0")
	})
	t.Run("passed in the viewer's zone", func(t *testing.T) {
		f := newScanFx(t, 2026, 12, 12, 1)
		f.at(t, "2026-12-12T09:00:00Z")
		f.zoned("Pacific/Honolulu", 0)
		f.addDate(12, 10, 2026, true, 0)
		f.scan(t)
		f.wantKeys(t)
	})
}

func TestScanFailedEnqueueIsRetriedOnTheNextRun(t *testing.T) {
	f := newScanFx(t, 2026, 12, 12, 7)
	f.add(12, 12, 0)
	f.q.err = errBoom
	if err := f.j.ReminderScan(context.Background(), platform.JobRequest{}); !errors.Is(err, errBoom) {
		t.Fatalf("err = %v, want the queue error", err)
	}
	f.q.err = nil
	f.scan(t)
	f.wantKeys(t, "rem-1-1-2026-12-12-0")
}
