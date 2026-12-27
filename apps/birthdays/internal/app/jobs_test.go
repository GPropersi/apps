package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

func laClock(t *testing.T, y int, m time.Month, d, h int) platform.ClockFunc {
	t.Helper()
	zone, err := platform.ScheduleZone()
	if err != nil {
		t.Fatal(err)
	}
	return fixedClock(time.Date(y, m, d, h, 0, 0, 0, zone))
}

func newJobs(store *fakeStore) *Jobs {
	return &Jobs{Store: store, Tx: store, Queue: &fakeQueue{}, Notifs: &fakeSender{},
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
}

func TestDeclaredJobsMatchTheHandlers(t *testing.T) {
	declared, err := platform.DeclaredJobs(appYAMLForTest)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(declared, ","); got != "reminder-scan,send-reminder,notify-batch,expire-pending" {
		t.Fatalf("declared jobs = %q, want reminder-scan,send-reminder,notify-batch,expire-pending", got)
	}
	if err := platform.VerifyJobs(declared, newJobs(newFakeStore()).Funcs()); err != nil {
		t.Fatal(err)
	}
}

func TestAppYAMLDeclaresTheReminderContract(t *testing.T) {
	y := string(appYAMLForTest)
	for _, want := range []string{
		"notifs: true", "memory_cap: 40m",
		"name: reminder-scan", `schedule: "0 * * * *"`, "timeout: 55s", "catch_up: true",
		"name: send-reminder", "timeout: 45s",
		"name: notify-batch",
	} {
		if !strings.Contains(y, want) {
			t.Errorf("app.yaml lacks %q", want)
		}
	}
}

func TestAppYAMLDeclaresExpirePending(t *testing.T) {
	want := "  - name: expire-pending\n    schedule: \"20 7 * * *\"\n    timeout: 55s\n    catch_up: true\n"
	if !strings.Contains(string(appYAMLForTest), want) {
		t.Fatalf("app.yaml lacks the exact expire-pending block %q", want)
	}
}

func TestJobsHandlerAuthAndSuccess(t *testing.T) {
	j := newJobs(newFakeStore())
	h, err := platform.JobsHandler([]byte("s3cret"), j.Funcs())
	if err != nil {
		t.Fatal(err)
	}
	for _, job := range []string{"reminder-scan", "send-reminder", "notify-batch", "expire-pending"} {
		body := `{"v":1,"run_id":"R1","job":"` + job + `","trigger":"queue","attempt":1,"queue_id":"01Z","payload":{}}`
		post := func(auth string) int {
			r := httptest.NewRequest(http.MethodPost, "/_jobs/"+job, strings.NewReader(body))
			if auth != "" {
				r.Header.Set("Authorization", auth)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, r)
			return rec.Code
		}
		if code := post(""); code != 401 {
			t.Fatalf("%s: no bearer = %d, want 401", job, code)
		}
		// An empty scan and an unreadable send payload (dropped: a retry cannot fix it) both answer 200.
		if code := post("Bearer s3cret"); code != 200 {
			t.Fatalf("%s: with the bearer = %d, want 200", job, code)
		}
	}
}

// ---------------------------------------------------------------- scan

type scanFx struct {
	store *fakeStore
	q     *fakeQueue
	n     *fakeSender
	j     *Jobs
}

func newScanFx(t *testing.T, y int, m time.Month, d, h int) *scanFx {
	t.Helper()
	store := newFakeStore()
	// The scan pre-filter drops a viewer who can receive nothing, so the fixture user needs an ntfy id.
	store.users["sam@example.test"] = testUserNtfy(1, "sam@example.test", "nu1")
	f := &scanFx{store: store, q: &fakeQueue{}, n: &fakeSender{}}
	f.j = newJobs(store)
	f.j.Queue, f.j.Notifs, f.j.Clock = f.q, f.n, laClock(t, y, m, d, h)
	f.q.now = func() time.Time { return f.j.now(context.Background()) } // lazily, so f.j.Clock reassignments are honoured
	return f
}

func (f *scanFx) add(month, day int16, offsets ...int16) int64 {
	return f.addDate(month, day, 0, false, offsets...)
}

// addDate seeds a date with a stored year (0 = none) and the one-off flag.
func (f *scanFx) addDate(month, day, year int16, oneOff bool, offsets ...int16) int64 {
	id := int64(len(f.store.birthdays) + 1)
	f.store.birthdays = append(f.store.birthdays, fBirthday{ID: id, OwnerID: 1, Name: fmt.Sprintf("B%d", id), Month: month, Day: day,
		Year: pgtype.Int2{Int16: year, Valid: year != 0}, OneOff: oneOff})
	f.store.reminders = append(f.store.reminders, fReminder{BirthdayID: id, UserID: 1, Offsets: offsets})
	return id
}

func (f *scanFx) scan(t *testing.T) {
	t.Helper()
	if err := f.j.ReminderScan(context.Background(), platform.JobRequest{}); err != nil {
		t.Fatal(err)
	}
}

func (f *scanFx) keys() []string {
	var out []string
	for _, c := range f.q.calls {
		out = append(out, c.key)
	}
	return out
}

func TestScanDueDates(t *testing.T) {
	// Today in LA is 2026-11-20.
	cases := []struct {
		name          string
		month, day    int16
		year          int16 // stored year, 0 = none
		oneOff        bool
		offsets       []int16
		want          []string
		y             int
		mo            time.Month
		d, h          int
		prepareSentAs *fSent
	}{
		{name: "offset 0 on the day", month: 11, day: 20, offsets: []int16{0}, want: []string{"rem-1-1-2026-11-20-0"}},
		{name: "offset 1, the day before", month: 11, day: 21, offsets: []int16{1}, want: []string{"rem-1-1-2026-11-21-1"}},
		{name: "offset 7, a week before", month: 11, day: 27, offsets: []int16{7}, want: []string{"rem-1-1-2026-11-27-7"}},
		{name: "only the due offsets of several", month: 11, day: 21, offsets: []int16{7, 1, 0}, want: []string{"rem-1-1-2026-11-21-1"}},
		{name: "duplicate offsets are deduped", month: 11, day: 21, offsets: []int16{1, 1}, want: []string{"rem-1-1-2026-11-21-1"}},
		{name: "not yet due", month: 11, day: 29, offsets: []int16{7}, want: nil},
		{name: "missed by 2 days is still sent", month: 11, day: 25, offsets: []int16{7}, want: []string{"rem-1-1-2026-11-25-7"}},
		{name: "missed by 3 days is not", month: 11, day: 24, offsets: []int16{7}, want: nil},
		{name: "offset 0 with the occurrence before today waits for next year", month: 11, day: 19, offsets: []int16{0}, want: nil},
		{name: "offset 1 whose occurrence is already past", month: 11, day: 19, offsets: []int16{1}, want: nil},
		{name: "year rollover", month: 1, day: 2, offsets: []int16{7}, want: []string{"rem-1-1-2027-01-02-7"}, y: 2026, mo: 12, d: 26, h: 7},
		{name: "Feb 29 in a common year reminds for Feb 28", month: 2, day: 29, offsets: []int16{1}, want: []string{"rem-1-1-2027-02-28-1"}, y: 2027, mo: 2, d: 27, h: 7},
		{name: "Feb 29 in a leap year", month: 2, day: 29, offsets: []int16{1}, want: []string{"rem-1-1-2028-02-29-1"}, y: 2028, mo: 2, d: 28, h: 7},
		{name: "offset 14 due on its day", month: 12, day: 4, offsets: []int16{14}, want: []string{"rem-1-1-2026-12-04-14"}},
		{name: "offset 14 sent 2 days late", month: 12, day: 2, offsets: []int16{14}, want: []string{"rem-1-1-2026-12-02-14"}},
		{name: "offset 14 not sent 3 days late", month: 12, day: 1, offsets: []int16{14}, want: nil},
		{name: "offset 364 crosses the year boundary", month: 11, day: 19, offsets: []int16{364}, want: []string{"rem-1-1-2027-11-19-364"}},
		{name: "offset 14 on a birthday 10 days away was missed this year", month: 11, day: 30, offsets: []int16{14}, want: nil},
		{name: "Feb 29 with offset 14 in a common year", month: 2, day: 29, offsets: []int16{14}, want: []string{"rem-1-1-2027-02-28-14"}, y: 2027, mo: 2, d: 14, h: 7},
		{name: "one-off today with offset 0", month: 11, day: 20, year: 2026, oneOff: true, offsets: []int16{0}, want: []string{"rem-1-1-2026-11-20-0"}},
		{name: "one-off in 3 days with offset 3", month: 11, day: 23, year: 2026, oneOff: true, offsets: []int16{3}, want: []string{"rem-1-1-2026-11-23-3"}},
		{name: "one-off Feb 29 on its leap-year day", month: 2, day: 29, year: 2028, oneOff: true, offsets: []int16{0}, want: []string{"rem-1-1-2028-02-29-0"}, y: 2028, mo: 2, d: 29, h: 7},
		{name: "one-off in a future year inside the month-day window queues nothing", month: 11, day: 21, year: 2027, oneOff: true, offsets: []int16{1}, want: nil},
		{name: "one-off last year on today's month and day queues nothing", month: 11, day: 20, year: 2025, oneOff: true, offsets: []int16{0}, want: nil},
		{name: "one-off yesterday queues nothing (sanity)", month: 11, day: 19, year: 2026, oneOff: true, offsets: []int16{0}, want: nil},
		{name: "one-off a day ago with offset 1 queues nothing (sanity)", month: 11, day: 19, year: 2026, oneOff: true, offsets: []int16{1}, want: nil},
		{name: "one-off without a year fails closed", month: 11, day: 20, oneOff: true, offsets: []int16{0}, want: nil},
		{name: "already sent is skipped", month: 11, day: 21, offsets: []int16{1}, want: nil,
			prepareSentAs: &fSent{BirthdayID: 1, UserID: 1, Occurrence: Date{2026, 11, 21}, OffsetDays: 1, Outcome: "failed"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			y, mo, d, h := tc.y, tc.mo, tc.d, tc.h
			if y == 0 {
				y, mo, d, h = 2026, 11, 20, 7
			}
			f := newScanFx(t, y, mo, d, h)
			f.addDate(tc.month, tc.day, tc.year, tc.oneOff, tc.offsets...)
			if tc.prepareSentAs != nil {
				f.store.remSent = append(f.store.remSent, *tc.prepareSentAs)
			}
			f.scan(t)
			if got := strings.Join(f.keys(), ","); got != strings.Join(tc.want, ",") {
				t.Fatalf("queued %q, want %q", got, strings.Join(tc.want, ","))
			}
		})
	}
}

func TestScanLogsAOneOffWithoutAYear(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	var logs strings.Builder
	f.j.Logger = slog.New(slog.NewTextHandler(&logs, nil))
	id := f.addDate(11, 20, 0, true, 0)
	f.scan(t)
	if len(f.keys()) != 0 {
		t.Fatalf("queued %v, want nothing", f.keys())
	}
	if !strings.Contains(logs.String(), "one-off without a year skipped") || !strings.Contains(logs.String(), fmt.Sprintf("birthday_id=%d", id)) {
		t.Fatalf("log = %q, want the skip warning naming birthday_id=%d", logs.String(), id)
	}
}

func TestScanUsesTheLosAngelesDate(t *testing.T) {
	// 2026-11-21 02:00 UTC is still 2026-11-20 in Los Angeles.
	f := newScanFx(t, 2026, 11, 20, 18)
	f.j.Clock = fixedClock(time.Date(2026, 11, 21, 2, 0, 0, 0, time.UTC))
	f.add(11, 21, 1) // due: tomorrow in LA
	f.add(11, 22, 1) // not due: that would be the UTC reading
	f.scan(t)
	if got := strings.Join(f.keys(), ","); got != "rem-1-1-2026-11-21-1" {
		t.Fatalf("queued %q", got)
	}
}

func TestScanPayloadIsIdsOnly(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	f.add(11, 21, 1)
	f.scan(t)
	raw, _ := json.Marshal(f.q.calls[0].payload)
	if string(raw) != `{"birthday_id":1,"user_id":1,"occurrence":"2026-11-21","offset_days":1}` {
		t.Fatalf("payload = %s", raw)
	}
}

func TestScanTwiceQueuesOnce(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	f.add(11, 21, 1)
	f.scan(t)
	f.scan(t)
	if len(f.q.calls) != 1 {
		t.Fatalf("queued %d, want 1 (the duplicate key is a no-op)", len(f.q.calls))
	}
}

func TestScanCollapsesOffsetsDueTogether(t *testing.T) {
	// Today is 2026-11-20; the date is today, so offset 1 (due yesterday, inside the catch-up window) and 0 are both due.
	f := newScanFx(t, 2026, 11, 20, 7)
	f.add(11, 20, 1, 0)
	f.scan(t)
	if got := strings.Join(f.keys(), ","); got != "rem-1-1-2026-11-20-0" {
		t.Fatalf("queued %q, want only the nearest offset", got)
	}
	if len(f.store.remSent) != 1 || f.store.remSent[0].OffsetDays != 1 || f.store.remSent[0].Outcome != "skipped" {
		t.Fatalf("recorded %v, want one skipped row for offset 1", f.store.remSent)
	}
}

func TestScanSupersededOffsetStaysSkipped(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	f.add(11, 20, 1, 0)
	f.scan(t)
	// The kept reminder is recorded as sent; the next scan must not resurrect the superseded one.
	f.store.remSent = append(f.store.remSent, fSent{BirthdayID: 1, UserID: 1, Occurrence: Date{2026, 11, 20}, OffsetDays: 0, Outcome: "sent"})
	f.q.calls = nil
	f.scan(t)
	if len(f.q.calls) != 0 || len(f.store.remSent) != 2 {
		t.Fatalf("second scan queued %v and recorded %v, want nothing new", f.keys(), f.store.remSent)
	}
}

func TestScanCollapsesPerBirthday(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	f.add(11, 20, 1, 0)
	f.add(11, 21, 1) // a different date, due on its own
	f.scan(t)
	if got := strings.Join(f.keys(), ","); got != "rem-1-1-2026-11-20-0,rem-2-1-2026-11-21-1" {
		t.Fatalf("queued %q", got)
	}
}

func TestScanKeepsTheNearestOfThreeDueOffsets(t *testing.T) {
	// Today is 2026-11-20; a date on the 21st with offsets 3, 2 and 1 is due on the 18th, 19th and 20th: all inside the window.
	f := newScanFx(t, 2026, 11, 20, 7)
	f.add(11, 21, 3, 2, 1)
	f.scan(t)
	if got := strings.Join(f.keys(), ","); got != "rem-1-1-2026-11-21-1" {
		t.Fatalf("queued %q, want only offset 1", got)
	}
	var skipped []int16
	for _, r := range f.store.remSent {
		if r.Outcome != "skipped" {
			t.Fatalf("row %+v, want only skipped rows", r)
		}
		skipped = append(skipped, r.OffsetDays)
	}
	if len(skipped) != 2 || skipped[0] != 2 || skipped[1] != 3 {
		t.Fatalf("skipped offsets = %v, want [2 3]", skipped)
	}
}

func TestScanCollapsesPerViewer(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	f.add(11, 20, 1, 0)
	f.store.users["kim@example.test"] = testUserNtfy(2, "kim@example.test", "nu2")
	f.store.reminders = append(f.store.reminders, fReminder{BirthdayID: 1, UserID: 2, Offsets: []int16{1, 0}})
	f.scan(t)
	if got := strings.Join(f.keys(), ","); got != "rem-1-1-2026-11-20-0,rem-1-2-2026-11-20-0" {
		t.Fatalf("queued %q, want each viewer's own nearest offset", got)
	}
	if len(f.store.remSent) != 2 {
		t.Fatalf("recorded %v, want one skipped row per viewer", f.store.remSent)
	}
	for i, uid := range []int64{1, 2} {
		if r := f.store.remSent[i]; r.UserID != uid || r.OffsetDays != 1 || r.Outcome != "skipped" {
			t.Fatalf("row %d = %+v, want a skipped offset 1 row for user %d", i, r, uid)
		}
	}
}

func TestScanWithTheNearestOffsetAlreadyResolved(t *testing.T) {
	cases := []struct {
		name     string
		resolved int16
		outcome  string
		wantKey  string
	}{
		{"nearest sent", 0, "sent", "rem-1-1-2026-11-20-1"},
		{"older failed", 1, "failed", "rem-1-1-2026-11-20-0"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newScanFx(t, 2026, 11, 20, 7)
			f.add(11, 20, 1, 0)
			f.store.remSent = []fSent{{BirthdayID: 1, UserID: 1, Occurrence: Date{2026, 11, 20}, OffsetDays: c.resolved, Outcome: c.outcome}}
			f.scan(t)
			if got := strings.Join(f.keys(), ","); got != c.wantKey {
				t.Fatalf("queued %q, want %q", got, c.wantKey)
			}
			if len(f.store.remSent) != 1 || f.store.remSent[0].Outcome != c.outcome {
				t.Fatalf("rows = %+v, want only the pre-existing row, never written twice", f.store.remSent)
			}
		})
	}
}

func TestScanLogsTheSupersededCount(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	var buf bytes.Buffer
	f.j.Logger = slog.New(slog.NewTextHandler(&buf, nil))
	f.add(11, 20, 1, 0)
	f.scan(t)
	out := buf.String()
	for _, want := range []string{"superseded=1", "kept_offset=0"} {
		if !strings.Contains(out, want) {
			t.Errorf("scan log lacks %q: %s", want, out)
		}
	}
}

func TestScanSupersedeRecordFailureQueuesNothing(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	f.store.failRemSent = errors.New("db down")
	f.add(11, 20, 1, 0)
	if err := f.j.ReminderScan(context.Background(), platform.JobRequest{}); err == nil {
		t.Fatal("scan returned nil, want the record error")
	}
	if len(f.q.calls) != 0 {
		t.Fatalf("queued %v, want nothing when the superseded row could not be recorded", f.keys())
	}
	f.store.failRemSent = nil
	f.scan(t)
	if got := strings.Join(f.keys(), ","); got != "rem-1-1-2026-11-20-0" {
		t.Fatalf("after recovery queued %q, want the nearest offset", got)
	}
	if len(f.store.remSent) != 1 || f.store.remSent[0].OffsetDays != 1 || f.store.remSent[0].Outcome != "skipped" {
		t.Fatalf("after recovery recorded %v, want one skipped row for offset 1", f.store.remSent)
	}
}

func TestScanStopsAtTheEnqueueCap(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	for i := 0; i < 905; i++ {
		f.add(11, 21, 1)
	}
	f.scan(t)
	if len(f.q.calls) != 900 {
		t.Fatalf("queued %d, want the cap 900", len(f.q.calls))
	}
}

func TestScanQueueFullStopsCleanly(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	var logs strings.Builder
	f.j.Logger = slog.New(slog.NewTextHandler(&logs, nil))
	f.add(11, 21, 1)
	f.add(11, 21, 1)
	f.add(11, 21, 1)
	f.q.fullAfter = 1
	f.scan(t) // returns nil; the next scan re-finds the rest
	if len(f.q.calls) != 1 {
		t.Fatalf("queued %d, want 1: the scan must stop at the first ErrQueueFull", len(f.q.calls))
	}
	if !strings.Contains(logs.String(), "queue full") || !strings.Contains(logs.String(), "remaining=2") {
		t.Fatalf("the remainder was not logged: %s", logs.String())
	}
}

func TestScanQueueErrorIsReturned(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	f.add(11, 21, 1)
	f.q.err = errBoom
	if err := f.j.ReminderScan(context.Background(), platform.JobRequest{}); !errors.Is(err, errBoom) {
		t.Fatalf("err = %v, want the queue error", err)
	}
}

func TestScanUnconfiguredNotifsQueuesNothing(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	f.add(11, 21, 1)
	f.n.configErr = platform.ErrNotifsUnconfigured
	if err := f.j.ReminderScan(context.Background(), platform.JobRequest{}); !errors.Is(err, platform.ErrNotifsUnconfigured) {
		t.Fatalf("err = %v, want ErrNotifsUnconfigured", err)
	}
	if len(f.q.calls) != 0 {
		t.Fatal("an unconfigured scan must queue nothing")
	}
	f.j.Notifs = nil
	if err := f.j.ReminderScan(context.Background(), platform.JobRequest{}); !errors.Is(err, platform.ErrNotifsUnconfigured) {
		t.Fatalf("nil notifs: err = %v", err)
	}
}

// ---------------------------------------------------------------- send

type sendFx struct {
	t     *testing.T
	store *fakeStore
	n     *fakeSender
	j     *Jobs
	p     reminderPayload
	qid   string
}

// newSendFx: Sam (id 1, ntfy set up) owns birthday 1 on Nov 21 1995, reminders at offset 1; today is 2026-11-20.
func newSendFx(t *testing.T) *sendFx {
	t.Helper()
	store := newFakeStore()
	store.users["sam@example.test"] = testUserNtfy(1, "sam@example.test", "nu1")
	store.birthdays = []fBirthday{{ID: 1, OwnerID: 1, Name: "Sam Rivera", Month: 11, Day: 21, Year: pgtype.Int2{Int16: 1995, Valid: true}}}
	store.reminders = []fReminder{{BirthdayID: 1, UserID: 1, Offsets: []int16{1}}}
	f := &sendFx{t: t, store: store, n: &fakeSender{}, qid: "01QUEUE000000000000000001",
		p: reminderPayload{BirthdayID: 1, UserID: 1, Occurrence: "2026-11-21", OffsetDays: 1}}
	f.j = newJobs(store)
	f.j.Notifs, f.j.Clock = f.n, laClock(t, 2026, 11, 20, 8)
	return f
}

func (f *sendFx) run() error {
	f.t.Helper()
	raw, _ := json.Marshal(f.p)
	qid := f.qid
	err := f.j.SendReminder(context.Background(), platform.JobRequest{RunID: "R1", Job: "send-reminder", Trigger: "queue", QueueID: &qid, Payload: raw})
	if len(f.n.calls) > 4 {
		f.t.Fatalf("notifs calls = %v, the cap is four", f.n.calls)
	}
	return err
}

func (f *sendFx) mustRun() {
	f.t.Helper()
	if err := f.run(); err != nil {
		f.t.Fatalf("send: %v", err)
	}
}

func (f *sendFx) wantRows(outcomes ...string) {
	f.t.Helper()
	var got []string
	for _, r := range f.store.remSent {
		got = append(got, r.Outcome)
	}
	if strings.Join(got, ",") != strings.Join(outcomes, ",") {
		f.t.Fatalf("reminders_sent = %v, want %v", got, outcomes)
	}
	if len(outcomes) > 0 && len(f.store.jobRuns) != len(outcomes) {
		f.t.Fatalf("job_runs = %d, want %d", len(f.store.jobRuns), len(outcomes))
	}
	if len(outcomes) == 0 && len(f.store.jobRuns) != 0 {
		f.t.Fatalf("job_runs = %d, want none", len(f.store.jobRuns))
	}
}

func (f *sendFx) wantCalls(calls ...string) {
	f.t.Helper()
	if strings.Join(f.n.calls, ",") != strings.Join(calls, ",") {
		f.t.Fatalf("notifs calls = %v, want %v", f.n.calls, calls)
	}
}

func (f *sendFx) addDest(notifsID int64, stale bool) int64 {
	id := int64(len(f.store.dests) + 100)
	f.store.dests = append(f.store.dests, fDest{ID: id, UserID: 1, NotifsID: notifsID, Kind: "discord", Label: "d", Hint: "abc", Stale: stale})
	return id
}

func (f *sendFx) setNtfy(on bool) {
	u := f.store.users["sam@example.test"]
	u.NtfyUserID = pgtype.Text{String: "nu1", Valid: on}
	f.store.users["sam@example.test"] = u
}

func nerr(status int, msg string) error { return &platform.NotifsError{Status: status, Message: msg} }

var (
	errNoPublisher   = nerr(422, "app has no ntfy publisher")
	errNoPersonalDst = nerr(422, "personal destination not available for recipient")
)

func TestSendSent(t *testing.T) {
	f := newSendFx(t)
	f.mustRun()
	f.wantCalls("send")
	f.wantRows("sent")
	m := f.n.sent[0]
	if m.IdempotencyKey != "rem-1-1-2026-11-21-1" || m.Channel != "all" || m.Recipient != "sam@example.test" || m.Via != "ntfy" {
		t.Fatalf("message = %+v", m)
	}
	if m.Title != "Sam Rivera's birthday is tomorrow" || m.Body != "Saturday, November 21 - turns 31" {
		t.Fatalf("wording = %q / %q", m.Title, m.Body)
	}
	if f.store.jobRuns[f.qid] != "send-reminder" {
		t.Fatalf("job_runs = %v", f.store.jobRuns)
	}
}

func TestSendClickURL(t *testing.T) {
	t.Run("a configured base is carried on the message", func(t *testing.T) {
		f := newSendFx(t)
		f.j.ReturnURL = "https://dates.example.com/"
		f.mustRun()
		if got, want := f.n.sent[0].URL, "https://dates.example.com/#/b/1"; got != want {
			t.Fatalf("URL = %q, want %q", got, want)
		}
	})
	t.Run("no base carries no URL", func(t *testing.T) {
		f := newSendFx(t)
		f.mustRun()
		if got := f.n.sent[0].URL; got != "" {
			t.Fatalf("URL = %q, want empty", got)
		}
	})
}

// The JSON-to-state decoding of the unwired webpush row (fixture lookup_row_unwired, id 41) is proven by the platform
// test from Step 4; this proves the job reacts: 422, lookup, stale, resend to the survivor with the click URL.
func TestSendUnwiredWebPushChain(t *testing.T) {
	f := newSendFx(t)
	f.j.ReturnURL = "https://dates.example.com/"
	f.addKindDest(41, "webpush")
	f.store.dests[0].Fingerprint = "0123456789abcdef0123456789abcdef"
	f.addKindDest(502, "discord")
	f.n.sendResults = []error{errNoPersonalDst, nil}
	f.n.state = map[int64]platform.DestinationState{41: platform.DestUndeliverable, 502: platform.DestDeliverable}
	f.mustRun()
	f.wantCalls("send", "lookup", "send")
	f.wantRows("sent")
	if !f.store.dests[0].Stale || f.store.dests[0].NotifsID != 41 || f.store.dests[1].Stale {
		t.Fatalf("dests = %+v, want 41 staled and 502 untouched", f.store.dests)
	}
	if len(f.store.dests) != 2 || f.n.sent[0].URL != "https://dates.example.com/#/b/1" {
		t.Fatalf("dests = %d, first URL = %q", len(f.store.dests), f.n.sent[0].URL)
	}
	m := f.n.sent[1]
	if len(m.PersonalDestinationIDs) != 1 || m.PersonalDestinationIDs[0] != 502 || m.URL != "https://dates.example.com/#/b/1" {
		t.Fatalf("resend = %+v, want survivor 502 only with the click URL", m)
	}
}

func TestFallbackWarningBrowser(t *testing.T) {
	cases := []struct {
		removed, staled []int64
		want            string
	}{
		{[]int64{41}, nil, "Browser not delivered, re-add it in Settings."},
		{nil, []int64{41}, "Browser not delivered, check it in Settings."},
		{[]int64{41}, []int64{42}, "Browser not delivered, check Settings."},
	}
	kinds := map[int64]string{41: "webpush", 42: "webpush"}
	for _, c := range cases {
		if got := fallbackWarning(c.removed, c.staled, kinds); got != c.want {
			t.Fatalf("fallbackWarning(%v, %v) = %q, want %q", c.removed, c.staled, got, c.want)
		}
	}
}

func TestSendVia(t *testing.T) {
	cases := []struct {
		name     string
		ntfy     bool
		dests    []bool // stale flags
		wantVia  string
		wantIDs  []int64
		noTarget bool
	}{
		{name: "ntfy only", ntfy: true, wantVia: "ntfy"},
		{name: "both", ntfy: true, dests: []bool{false}, wantVia: "both", wantIDs: []int64{501}},
		{name: "personal only", dests: []bool{false, false}, wantVia: "personal", wantIDs: []int64{501, 502}},
		{name: "a stale destination is not counted or sent", ntfy: true, dests: []bool{true}, wantVia: "ntfy"},
		{name: "only stale and no ntfy is nowhere to send", dests: []bool{true}, noTarget: true},
		{name: "nothing at all is nowhere to send", noTarget: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newSendFx(t)
			f.setNtfy(tc.ntfy)
			for i, st := range tc.dests {
				f.addDest(int64(501+i), st)
			}
			f.mustRun()
			if tc.noTarget {
				f.wantCalls()
				f.wantRows()
				return
			}
			m := f.n.sent[0]
			if m.Via != tc.wantVia || fmt.Sprint(m.PersonalDestinationIDs) != fmt.Sprint(tc.wantIDs) {
				t.Fatalf("via=%q ids=%v, want %q %v", m.Via, m.PersonalDestinationIDs, tc.wantVia, tc.wantIDs)
			}
			f.wantRows("sent")
		})
	}
}

func TestSendNowhereToSendIsSentOnceADestinationExists(t *testing.T) {
	f := newSendFx(t)
	f.setNtfy(false)
	f.mustRun()
	f.wantRows()
	f.addDest(501, false) // the person sets one up; the next scan re-enqueues inside the window
	f.qid = "01QUEUE000000000000000002"
	f.mustRun()
	f.wantRows("sent")
	if f.n.sent[0].Via != "personal" {
		t.Fatalf("via = %q", f.n.sent[0].Via)
	}
}

func TestSendSkips(t *testing.T) {
	cases := []struct {
		name   string
		reason string
		setup  func(f *sendFx)
	}{
		{"viewer lost access", "no_access", func(f *sendFx) { f.store.birthdays[0].OwnerID = 2 }},
		{"offset no longer set", "offset_off", func(f *sendFx) { f.store.reminders[0].Offsets = []int16{7} }},
		{"reminders turned off", "offset_off", func(f *sendFx) { f.store.reminders = nil }},
		{"occurrence already past", "past_after_midnight", func(f *sendFx) { f.j.Clock = laClock(f.t, 2026, 11, 22, 8) }},
		{"occurrence two days past", "past", func(f *sendFx) { f.j.Clock = laClock(f.t, 2026, 11, 23, 8) }},
		{"birthday date edited after the scan", "date_changed", func(f *sendFx) { f.store.birthdays[0].Day = 22 }},
		{"passed one-off", "past_after_midnight", func(f *sendFx) {
			f.store.birthdays[0].Year, f.store.birthdays[0].OneOff = pgtype.Int2{Int16: 2026, Valid: true}, true
			f.j.Clock = laClock(f.t, 2026, 11, 22, 8)
		}},
		{"one-off whose stored year changed after the scan", "date_changed", func(f *sendFx) {
			f.store.birthdays[0].Year, f.store.birthdays[0].OneOff = pgtype.Int2{Int16: 2027, Valid: true}, true
		}},
		{"yearly flipped to a one-off in a later year", "date_changed", func(f *sendFx) {
			f.store.birthdays[0].Year, f.store.birthdays[0].OneOff = pgtype.Int2{Int16: 2030, Valid: true}, true
		}},
		{"Feb 29 edited to Mar 1 after the scan", "date_changed", func(f *sendFx) {
			f.j.Clock = laClock(f.t, 2027, 2, 27, 8)
			f.p.Occurrence = "2027-02-28"
			// The scan saw a Feb 29 birthday (occurrence Feb 28 in 2027); it is now Mar 1.
			f.store.birthdays[0].Month, f.store.birthdays[0].Day = 3, 1
		}},
		{"Feb 29 edited to Feb 27 after the scan", "date_changed", func(f *sendFx) {
			f.j.Clock = laClock(f.t, 2027, 2, 27, 8) // remindOn (Feb 27) has arrived, so the not-yet gate passes
			f.p.Occurrence = "2027-02-28"
			f.store.birthdays[0].Month, f.store.birthdays[0].Day = 2, 27
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newSendFx(t)
			var logs strings.Builder
			f.j.Logger = slog.New(slog.NewTextHandler(&logs, nil))
			tc.setup(f)
			f.mustRun()
			f.wantCalls()
			f.wantRows("skipped")
			if !strings.Contains(logs.String(), "reason="+tc.reason) {
				t.Fatalf("log = %q, want reason=%s", logs.String(), tc.reason)
			}
		})
	}
}

func TestSendOneOffDatedTodaySendsWithoutACount(t *testing.T) {
	f := newSendFx(t)
	f.store.birthdays[0].Month, f.store.birthdays[0].Day = 11, 20
	f.store.birthdays[0].Year, f.store.birthdays[0].OneOff = pgtype.Int2{Int16: 2026, Valid: true}, true
	f.store.reminders[0].Offsets = []int16{0}
	f.p.Occurrence, f.p.OffsetDays = "2026-11-20", 0
	f.mustRun()
	f.wantRows("sent")
	if body := f.n.sent[0].Body; body != "Friday, November 20" {
		t.Fatalf("body = %q, want no count", body)
	}
}

func TestSendFeb29IsNotSkippedInACommonYear(t *testing.T) {
	f := newSendFx(t)
	f.j.Clock = laClock(t, 2027, 2, 27, 8)
	f.p.Occurrence = "2027-02-28"
	f.store.birthdays[0].Month, f.store.birthdays[0].Day, f.store.birthdays[0].Year = 2, 29, pgtype.Int2{}
	f.mustRun()
	f.wantRows("sent")
	if f.n.sent[0].Body != "Sunday, February 28" {
		t.Fatalf("body = %q (no age without a year)", f.n.sent[0].Body)
	}
}

func TestSendGoneRowsAreANoOp(t *testing.T) {
	f := newSendFx(t)
	f.store.birthdays = nil
	f.mustRun()
	f.wantCalls()
	f.wantRows()

	f = newSendFx(t)
	delete(f.store.users, "sam@example.test")
	f.mustRun()
	f.wantCalls()
	f.wantRows()
}

func TestSendExistingRowIsANoOp(t *testing.T) {
	f := newSendFx(t)
	f.store.remSent = []fSent{{BirthdayID: 1, UserID: 1, Occurrence: Date{2026, 11, 21}, OffsetDays: 1, Outcome: "failed"}}
	f.mustRun()
	f.wantCalls()
	if len(f.store.remSent) != 1 || f.store.remSent[0].Outcome != "failed" {
		t.Fatalf("rows = %+v", f.store.remSent)
	}
}

func TestSendRecordLogsAZeroRowInsert(t *testing.T) {
	f := newSendFx(t)
	var buf bytes.Buffer
	f.j.Logger = slog.New(slog.NewTextHandler(&buf, nil))
	// The scan superseded this offset after the job's alreadyRecorded check: the row exists when the job records.
	f.store.remSent = []fSent{{BirthdayID: 1, UserID: 1, Occurrence: Date{2026, 11, 21}, OffsetDays: 1, Outcome: "skipped"}}
	qid := f.qid
	req := platform.JobRequest{RunID: "R1", Job: "send-reminder", Trigger: "queue", QueueID: &qid}
	if err := f.j.record(context.Background(), req, f.p, Date{2026, 11, 21}, "sent", "", func(string, ...any) {}); err != nil {
		t.Fatal(err)
	}
	out := buf.String()
	for _, want := range []string{"already recorded", "key=rem-1-1-2026-11-21-1", "wanted=sent"} {
		if !strings.Contains(out, want) {
			t.Errorf("log lacks %q: %s", want, out)
		}
	}
	if len(f.store.remSent) != 1 || f.store.remSent[0].Outcome != "skipped" {
		t.Fatalf("rows = %+v, want the existing row untouched", f.store.remSent)
	}
}

func TestSendRerunIsIdempotent(t *testing.T) {
	f := newSendFx(t)
	f.mustRun()
	f.mustRun() // the same queue id again
	f.wantCalls("send")
	f.wantRows("sent")
}

func TestSendRollbackThenRetryReusesTheKey(t *testing.T) {
	f := newSendFx(t)
	f.store.failRemSent = errBoom
	if err := f.run(); !errors.Is(err, errBoom) {
		t.Fatalf("err = %v, want the record error", err)
	}
	f.wantRows()
	f.store.failRemSent = nil
	f.mustRun()
	f.wantRows("sent")
	if len(f.n.sent) != 2 || f.n.sent[0].IdempotencyKey != f.n.sent[1].IdempotencyKey {
		t.Fatalf("the retry must reuse the idempotency key: %+v", f.n.sent)
	}
}

func TestSendRetryableErrorsRecordNothing(t *testing.T) {
	cases := map[string]error{
		"500":          nerr(500, "boom"),
		"503":          nerr(503, ""),
		"429":          nerr(429, "rate limited"),
		"408":          nerr(408, "request timeout"),
		"425":          nerr(425, "too early"),
		"401":          nerr(401, "unauthorized"),
		"403 json":     nerr(403, "forbidden"),
		"403 non-json": nerr(403, ""),
		"network":      fmt.Errorf("%w: notifs send: network", platform.ErrNotifsRetryable),
		"unconfigured": platform.ErrNotifsUnconfigured,
	}
	for name, sendErr := range cases {
		t.Run(name, func(t *testing.T) {
			f := newSendFx(t)
			f.n.sendResults = []error{sendErr}
			if err := f.run(); err == nil {
				t.Fatal("want an error so the runner retries")
			}
			f.wantCalls("send")
			f.wantRows()
		})
	}
}

func TestSendRejectionsAreRecordedFailed(t *testing.T) {
	for name, sendErr := range map[string]error{
		"400": nerr(400, "bad"), "409": nerr(409, "conflict"), "404": nerr(404, "no"), "422 other": nerr(422, "something else"),
	} {
		t.Run(name, func(t *testing.T) {
			f := newSendFx(t)
			f.n.sendResults = []error{sendErr}
			f.mustRun()
			f.wantCalls("send")
			f.wantRows("failed")
		})
	}
}

func TestSendPublisher422(t *testing.T) {
	t.Run("mint then resend sends", func(t *testing.T) {
		f := newSendFx(t)
		f.n.sendResults = []error{errNoPublisher, nil}
		f.mustRun()
		f.wantCalls("send", "mint", "send")
		f.wantRows("sent")
	})
	for name, mintErr := range map[string]error{
		"409": nerr(409, "x"), "404": nerr(404, "app has no approved binding"), "429": nerr(429, "x"), "500": nerr(500, "x"),
		"network": fmt.Errorf("%w: notifs", platform.ErrNotifsRetryable), "unconfigured": platform.ErrNotifsUnconfigured,
	} {
		t.Run("mint "+name+" is an error, never failed", func(t *testing.T) {
			f := newSendFx(t)
			f.n.sendResults = []error{errNoPublisher}
			f.n.publisher = mintErr
			if err := f.run(); err == nil {
				t.Fatal("want an error")
			}
			f.wantCalls("send", "mint")
			f.wantRows()
		})
	}
	t.Run("a second publisher 422 mints only once", func(t *testing.T) {
		f := newSendFx(t)
		f.n.sendResults = []error{errNoPublisher, errNoPublisher}
		if err := f.run(); err == nil {
			t.Fatal("want an error")
		}
		f.wantCalls("send", "mint", "send")
		f.wantRows()
	})
	t.Run("a personal 422 after the mint only looks up and stales, then errors", func(t *testing.T) {
		f := newSendFx(t)
		local := f.addDest(501, false)
		f.n.sendResults = []error{errNoPublisher, errNoPersonalDst}
		f.n.state = map[int64]platform.DestinationState{501: platform.DestUndeliverable}
		if err := f.run(); err == nil {
			t.Fatal("want an error")
		}
		f.wantCalls("send", "mint", "send", "lookup")
		f.wantRows()
		if !f.store.dests[0].Stale || f.store.dests[0].ID != local {
			t.Fatalf("destination not staled: %+v", f.store.dests)
		}
	})
	t.Run("a gone id after the mint is deleted too, still errors, no resend, no warning", func(t *testing.T) {
		f := newSendFx(t)
		f.addDest(501, false)
		f.n.sendResults = []error{errNoPublisher, errNoPersonalDst}
		if err := f.run(); err == nil {
			t.Fatal("want an error")
		}
		f.wantCalls("send", "mint", "send", "lookup")
		f.wantRows()
		if len(f.store.dests) != 0 {
			t.Fatalf("dests = %+v, want the gone row deleted", f.store.dests)
		}
		for _, m := range f.n.sent {
			if strings.Contains(m.Body, "not delivered") {
				t.Fatalf("warning on the no-resend path: %q", m.Body)
			}
		}
	})
}

func TestSendPersonal422(t *testing.T) {
	t.Run("lookup fails: error, nothing staled or recorded", func(t *testing.T) {
		f := newSendFx(t)
		f.addDest(501, false)
		f.n.sendResults = []error{errNoPersonalDst}
		f.n.lookupErr = nerr(500, "x")
		if err := f.run(); err == nil {
			t.Fatal("want an error")
		}
		f.wantCalls("send", "lookup")
		f.wantRows()
		if f.store.dests[0].Stale {
			t.Fatal("nothing may be staled when the lookup fails")
		}
	})
	t.Run("nothing non-deliverable: failed, no retry", func(t *testing.T) {
		f := newSendFx(t)
		f.addDest(501, false)
		f.n.sendResults = []error{errNoPersonalDst}
		f.n.state = map[int64]platform.DestinationState{501: platform.DestDeliverable}
		f.mustRun()
		f.wantCalls("send", "lookup")
		f.wantRows("failed")
		if f.store.dests[0].Stale {
			t.Fatal("a deliverable destination must stay")
		}
	})
	t.Run("one stale, one survivor: retry with the survivor", func(t *testing.T) {
		f := newSendFx(t)
		f.addDest(501, false)
		f.addDest(502, false)
		f.n.sendResults = []error{errNoPersonalDst, nil}
		f.n.state = map[int64]platform.DestinationState{501: platform.DestUndeliverable, 502: platform.DestDeliverable}
		f.mustRun()
		f.wantCalls("send", "lookup", "send")
		f.wantRows("sent")
		if !f.store.dests[0].Stale || f.store.dests[1].Stale {
			t.Fatalf("dests = %+v", f.store.dests)
		}
		if m := f.n.sent[1]; m.Via != "both" || fmt.Sprint(m.PersonalDestinationIDs) != "[502]" {
			t.Fatalf("retry = %+v", m)
		}
	})
	t.Run("no survivor, ntfy kept: retry ntfy-only", func(t *testing.T) {
		f := newSendFx(t)
		f.addDest(501, false)
		f.n.sendResults = []error{errNoPersonalDst, nil}
		f.mustRun()
		f.wantCalls("send", "lookup", "send")
		f.wantRows("sent")
		if m := f.n.sent[1]; m.Via != "ntfy" || len(m.PersonalDestinationIDs) != 0 {
			t.Fatalf("retry = %+v", m)
		}
	})
	t.Run("no survivor and no ntfy: nothing recorded, nothing more called", func(t *testing.T) {
		f := newSendFx(t)
		f.setNtfy(false)
		f.addDest(501, false)
		f.n.sendResults = []error{errNoPersonalDst}
		f.n.state = map[int64]platform.DestinationState{501: platform.DestUndeliverable}
		f.mustRun()
		f.wantCalls("send", "lookup")
		f.wantRows()
		if !f.store.dests[0].Stale {
			t.Fatal("the destination should be staled")
		}
		// After a destination is re-added inside the window, the next scan's job sends it.
		f.addDest(502, false)
		f.qid = "01QUEUE000000000000000002"
		f.mustRun()
		f.wantRows("sent")
	})
	t.Run("retry returns a second personal 422: failed", func(t *testing.T) {
		f := newSendFx(t)
		f.addDest(501, false)
		f.addDest(502, false)
		f.n.sendResults = []error{errNoPersonalDst, errNoPersonalDst}
		f.n.state = map[int64]platform.DestinationState{501: platform.DestUndeliverable, 502: platform.DestDeliverable}
		f.mustRun()
		f.wantCalls("send", "lookup", "send")
		f.wantRows("failed")
	})
	t.Run("retry returns 5xx: error, ids stay stale", func(t *testing.T) {
		f := newSendFx(t)
		f.addDest(501, false)
		f.addDest(502, false)
		f.n.sendResults = []error{errNoPersonalDst, nerr(503, "")}
		f.n.state = map[int64]platform.DestinationState{501: platform.DestUndeliverable, 502: platform.DestDeliverable}
		if err := f.run(); err == nil {
			t.Fatal("want an error")
		}
		f.wantRows()
		if !f.store.dests[0].Stale {
			t.Fatal("the staled id must stay stale")
		}
	})
	t.Run("retry returns a publisher 422: error, no mint", func(t *testing.T) {
		f := newSendFx(t)
		f.addDest(501, false)
		f.addDest(502, false)
		f.n.sendResults = []error{errNoPersonalDst, errNoPublisher}
		f.n.state = map[int64]platform.DestinationState{501: platform.DestUndeliverable, 502: platform.DestDeliverable}
		if err := f.run(); err == nil {
			t.Fatal("want an error")
		}
		f.wantCalls("send", "lookup", "send")
		f.wantRows()
	})
}

// addKindDest adds a personal destination of the given kind.
func (f *sendFx) addKindDest(notifsID int64, kind string) {
	f.addDest(notifsID, false)
	f.store.dests[len(f.store.dests)-1].Kind = kind
	f.store.dests[len(f.store.dests)-1].Label = "SECRET-LABEL"
}

func TestSendReconcileWarning(t *testing.T) {
	const plainWant = "\nDiscord not delivered, re-add it in Settings."
	t.Run("gone, no survivors: row deleted, ntfy-only with the re-add line, logged", func(t *testing.T) {
		f := newSendFx(t)
		var buf strings.Builder
		f.j.Logger = slog.New(slog.NewTextHandler(&buf, nil))
		f.addKindDest(501, "discord")
		f.n.sendResults = []error{errNoPersonalDst, nil}
		f.mustRun()
		f.wantCalls("send", "lookup", "send")
		f.wantRows("sent")
		if len(f.store.dests) != 0 {
			t.Fatalf("dests = %+v, want the gone row deleted", f.store.dests)
		}
		first, m := f.n.sent[0], f.n.sent[1]
		if m.Via != "ntfy" || m.Body != first.Body+plainWant {
			t.Fatalf("retry = %+v, first body %q", m, first.Body)
		}
		logs := buf.String()
		if !strings.Contains(logs, "destinations removed") || !strings.Contains(logs, "count=1") || !strings.Contains(logs, "requested=1") {
			t.Fatalf("log missing the removed line:\n%s", logs)
		}
		if strings.Contains(logs, "abc") || strings.Contains(logs, "SECRET-LABEL") || strings.Contains(m.Body, "SECRET-LABEL") {
			t.Fatalf("log or body leaks a hint or label:\n%s", logs)
		}
	})
	t.Run("webhook and mixed kinds name the kind or Destination", func(t *testing.T) {
		f := newSendFx(t)
		f.addKindDest(501, "webhook")
		f.n.sendResults = []error{errNoPersonalDst, nil}
		f.mustRun()
		if got, want := f.n.sent[1].Body, f.n.sent[0].Body+"\nWebhook not delivered, re-add it in Settings."; got != want {
			t.Fatalf("body = %q, want %q", got, want)
		}
		g := newSendFx(t)
		g.addKindDest(501, "webhook")
		g.addKindDest(502, "discord")
		g.n.sendResults = []error{errNoPersonalDst, nil}
		g.mustRun()
		if got, want := g.n.sent[1].Body, g.n.sent[0].Body+"\nDestination not delivered, re-add it in Settings."; got != want {
			t.Fatalf("body = %q, want %q", got, want)
		}
	})
	t.Run("undeliverable, no survivors: row stays stale, check line", func(t *testing.T) {
		f := newSendFx(t)
		var buf strings.Builder
		f.j.Logger = slog.New(slog.NewTextHandler(&buf, nil))
		f.addKindDest(501, "discord")
		f.n.sendResults = []error{errNoPersonalDst, nil}
		f.n.state = map[int64]platform.DestinationState{501: platform.DestUndeliverable}
		f.mustRun()
		if len(f.store.dests) != 1 || !f.store.dests[0].Stale {
			t.Fatalf("dests = %+v", f.store.dests)
		}
		if got, want := f.n.sent[1].Body, f.n.sent[0].Body+"\nDiscord not delivered, check it in Settings."; got != want {
			t.Fatalf("body = %q, want %q", got, want)
		}
		if logs := buf.String(); !strings.Contains(logs, "destinations staled") || !strings.Contains(logs, "count=1") {
			t.Fatalf("log missing the staled line:\n%s", logs)
		}
	})
	t.Run("unknown destination state fails closed: staled, never deleted", func(t *testing.T) {
		f := newSendFx(t)
		f.addKindDest(501, "discord")
		f.n.sendResults = []error{errNoPersonalDst, nil}
		f.n.state = map[int64]platform.DestinationState{501: platform.DestinationState(99)}
		f.mustRun()
		if len(f.store.dests) != 1 || !f.store.dests[0].Stale {
			t.Fatalf("dests = %+v, want the row staled not deleted", f.store.dests)
		}
	})
	t.Run("gone plus survivor: deleted, survivor sent both, body unchanged", func(t *testing.T) {
		f := newSendFx(t)
		var buf strings.Builder
		f.j.Logger = slog.New(slog.NewTextHandler(&buf, nil))
		f.addKindDest(501, "discord")
		f.addKindDest(502, "discord")
		f.n.sendResults = []error{errNoPersonalDst, nil}
		f.n.state = map[int64]platform.DestinationState{502: platform.DestDeliverable}
		f.mustRun()
		if logs := buf.String(); !strings.Contains(logs, "count=1") || !strings.Contains(logs, "requested=2") {
			t.Fatalf("want count=1 requested=2 in:\n%s", logs)
		}
		if len(f.store.dests) != 1 || f.store.dests[0].NotifsID != 502 {
			t.Fatalf("dests = %+v", f.store.dests)
		}
		if m := f.n.sent[1]; m.Via != "both" || m.Body != f.n.sent[0].Body {
			t.Fatalf("retry = %+v", m)
		}
	})
	t.Run("one gone, one undeliverable: both effects, mixed line", func(t *testing.T) {
		f := newSendFx(t)
		f.addKindDest(501, "discord")
		f.addKindDest(502, "discord")
		f.n.sendResults = []error{errNoPersonalDst, nil}
		f.n.state = map[int64]platform.DestinationState{502: platform.DestUndeliverable}
		f.mustRun()
		if len(f.store.dests) != 1 || f.store.dests[0].NotifsID != 502 || !f.store.dests[0].Stale {
			t.Fatalf("dests = %+v", f.store.dests)
		}
		if got, want := f.n.sent[1].Body, f.n.sent[0].Body+"\nDiscord not delivered, check Settings."; got != want {
			t.Fatalf("body = %q, want %q", got, want)
		}
	})
	t.Run("gone and no ntfy: row deleted, nothing recorded, no send", func(t *testing.T) {
		f := newSendFx(t)
		var buf strings.Builder
		f.j.Logger = slog.New(slog.NewTextHandler(&buf, nil))
		f.setNtfy(false)
		f.addKindDest(501, "discord")
		f.n.sendResults = []error{errNoPersonalDst}
		f.mustRun()
		f.wantCalls("send", "lookup")
		f.wantRows()
		if len(f.store.dests) != 0 {
			t.Fatalf("dests = %+v", f.store.dests)
		}
		if logs := buf.String(); !strings.Contains(logs, "nowhere_to_send") || !strings.Contains(logs, "removed=1") || !strings.Contains(logs, "staled=0") {
			t.Fatalf("log missing nowhere_to_send removed=1 staled=0:\n%s", logs)
		}
	})
	t.Run("lookup error: nothing deleted or staled, error returned", func(t *testing.T) {
		f := newSendFx(t)
		f.addKindDest(501, "discord")
		f.n.sendResults = []error{errNoPersonalDst}
		f.n.lookupErr = nerr(503, "x")
		if err := f.run(); err == nil {
			t.Fatal("want an error")
		}
		f.wantCalls("send", "lookup")
		if len(f.store.dests) != 1 || f.store.dests[0].Stale {
			t.Fatalf("dests = %+v", f.store.dests)
		}
		f.wantRows()
	})
	t.Run("a plain successful send has no warning line", func(t *testing.T) {
		f := newSendFx(t)
		f.addKindDest(501, "discord")
		f.n.state = map[int64]platform.DestinationState{501: platform.DestDeliverable}
		f.mustRun()
		if strings.Contains(f.n.sent[0].Body, "not delivered") {
			t.Fatalf("body = %q", f.n.sent[0].Body)
		}
	})
	t.Run("delete reporting 0 rows is not an error and still counts as removed", func(t *testing.T) {
		f := newSendFx(t)
		f.addKindDest(501, "discord")
		f.store.deleteReportsZero = true
		f.n.sendResults = []error{errNoPersonalDst, nil}
		f.mustRun()
		f.wantRows("sent")
		if got, want := f.n.sent[1].Body, f.n.sent[0].Body+plainWant; got != want {
			t.Fatalf("body = %q, want %q", got, want)
		}
	})
	t.Run("ntfy-only resend 5xx after removal: error, then a retry sends a plain body", func(t *testing.T) {
		f := newSendFx(t)
		f.addKindDest(501, "discord")
		f.n.sendResults = []error{errNoPersonalDst, nerr(503, ""), nil}
		if err := f.run(); err == nil {
			t.Fatal("want an error")
		}
		f.wantRows()
		if len(f.store.dests) != 0 {
			t.Fatalf("dests = %+v, the row must already be deleted", f.store.dests)
		}
		f.mustRun()
		f.wantRows("sent")
		last := f.n.sent[len(f.n.sent)-1]
		if last.Via != "ntfy" || last.Body != f.n.sent[0].Body {
			t.Fatalf("retry = %+v, want a plain ntfy body", last)
		}
	})
	t.Run("a failing stale or delete rolls the whole reconcile back", func(t *testing.T) {
		for name, set := range map[string]func(*fakeStore){
			"stale fails": func(s *fakeStore) { s.failStaleDest = errors.New("stale boom") },
			// Deletes run before stales, so this case proves only that a delete error surfaces and leaves rows intact;
			// atomicity (an applied delete undone by a later failure) is proven by "stale fails".
			"delete fails": func(s *fakeStore) { s.failDeleteDest = errors.New("delete boom") },
		} {
			f := newSendFx(t)
			f.addKindDest(501, "discord")
			f.addKindDest(502, "discord")
			f.n.sendResults = []error{errNoPersonalDst}
			f.n.state = map[int64]platform.DestinationState{502: platform.DestUndeliverable}
			set(f.store)
			if err := f.run(); err == nil {
				t.Fatalf("%s: want an error", name)
			}
			if len(f.store.dests) != 2 || f.store.dests[0].Stale || f.store.dests[1].Stale {
				t.Fatalf("%s: partial change: %+v", name, f.store.dests)
			}
			f.wantRows()
		}
	})
}

func TestSendWording(t *testing.T) {
	cases := []struct {
		name       string
		month, day int16
		occ        string
		offset     int16
		title      string
	}{
		{"today", 11, 20, "2026-11-20", 0, "Sam Rivera's birthday is today"},
		{"tomorrow", 11, 21, "2026-11-21", 1, "Sam Rivera's birthday is tomorrow"},
		{"in 6 days with offset 7", 11, 26, "2026-11-26", 7, "Sam Rivera's birthday is in 6 days"},
		{"in 7 days", 11, 27, "2026-11-27", 7, "Sam Rivera's birthday is in 7 days"},
		{"in 14 days", 12, 4, "2026-12-04", 14, "Sam Rivera's birthday is in 14 days"},
		{"in 364 days", 11, 19, "2027-11-19", 364, "Sam Rivera's birthday is in 364 days"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newSendFx(t)
			f.store.birthdays[0].Month, f.store.birthdays[0].Day = tc.month, tc.day
			f.store.reminders[0].Offsets = []int16{tc.offset}
			f.p.Occurrence, f.p.OffsetDays = tc.occ, tc.offset
			f.mustRun()
			if got := f.n.sent[0].Title; got != tc.title {
				t.Fatalf("title = %q, want %q", got, tc.title)
			}
			if want := fmt.Sprintf("rem-1-1-%s-%d", tc.occ, tc.offset); f.n.sent[0].IdempotencyKey != want {
				t.Fatalf("key = %q, want %q", f.n.sent[0].IdempotencyKey, want)
			}
		})
	}
}

func TestOrdinal(t *testing.T) {
	want := map[int]string{1: "1st", 2: "2nd", 3: "3rd", 4: "4th", 11: "11th", 12: "12th", 13: "13th", 21: "21st", 22: "22nd",
		23: "23rd", 101: "101st", 111: "111th", 112: "112th", 113: "113th"}
	for n, w := range want {
		if got := ordinal(n); got != w {
			t.Errorf("ordinal(%d) = %q, want %q", n, got, w)
		}
	}
}

func TestReminderWording(t *testing.T) {
	occ, err := ParseDate("2026-11-23")
	if err != nil {
		t.Fatal(err)
	}
	n35, n31 := 35, 31
	cases := []struct {
		name        string
		kindID      int64
		kindName    string
		count       *int
		days        int
		title, body string
	}{
		{"birthday with count", kindBirthdayID, "Birthday", &n31, 3, "Mom's birthday is in 3 days", "Monday, November 23 - turns 31"},
		{"birthday without count", kindBirthdayID, "Birthday", nil, 0, "Mom's birthday is today", "Monday, November 23"},
		{"anniversary with count", kindAnniversaryID, "Anniversary", &n35, 1, "Mom's 35th anniversary is tomorrow", "Monday, November 23"},
		{"anniversary without count", kindAnniversaryID, "Anniversary", nil, 3, "Mom's anniversary is in 3 days", "Monday, November 23"},
		{"other kinds with count", kindOtherID, "Other kinds", &n35, 3, "Mom is in 3 days", "Monday, November 23"},
		{"other kinds without count", kindOtherID, "Other kinds", nil, 0, "Mom is today", "Monday, November 23"},
		{"custom with count", 7, "Gym day", &n35, 3, "Mom's 35th Gym day is in 3 days", "Monday, November 23"},
		{"custom without count", 7, "Gym day", nil, 1, "Mom's Gym day is tomorrow", "Monday, November 23"},
		// A one-off reaches the wording function with a nil count, once per kind.
		{"one-off birthday", kindBirthdayID, "Birthday", nil, 3, "Mom's birthday is in 3 days", "Monday, November 23"},
		{"one-off anniversary", kindAnniversaryID, "Anniversary", nil, 14, "Mom's anniversary is in 14 days", "Monday, November 23"},
		{"one-off other kinds", kindOtherID, "Other kinds", nil, 1, "Mom is tomorrow", "Monday, November 23"},
		{"one-off custom", 7, "Gym day", nil, 0, "Mom's Gym day is today", "Monday, November 23"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			title, body := reminderWording("Mom", tc.kindID, tc.kindName, tc.count, occ, tc.days)
			if title != tc.title || body != tc.body {
				t.Fatalf("got %q / %q, want %q / %q", title, body, tc.title, tc.body)
			}
		})
	}
}

func TestSendKindWordingAnniversary(t *testing.T) {
	f := newSendFx(t)
	f.store.birthdays[0] = fBirthday{ID: 1, OwnerID: 1, Name: "Mom & Dad", Month: 11, Day: 23, Year: pgtype.Int2{Int16: 1991, Valid: true}, KindID: kindAnniversaryID}
	f.store.reminders[0].Offsets = []int16{3}
	f.p.Occurrence, f.p.OffsetDays = "2026-11-23", 3
	f.mustRun()
	if got, want := f.n.sent[0].Title, "Mom & Dad's 35th anniversary is in 3 days"; got != want {
		t.Fatalf("title = %q, want %q", got, want)
	}
}

func TestSendKindWordingOneOffHasNoCount(t *testing.T) {
	f := newSendFx(t)
	f.store.birthdays[0] = fBirthday{ID: 1, OwnerID: 1, Name: "Mom & Dad", Month: 11, Day: 21, Year: pgtype.Int2{Int16: 2026, Valid: true}, KindID: kindAnniversaryID, OneOff: true}
	f.mustRun()
	if got, want := f.n.sent[0].Title, "Mom & Dad's anniversary is tomorrow"; got != want {
		t.Fatalf("title = %q, want %q", got, want)
	}
}

// TestSendWordingUsesViewerEffectiveKind: the reminder is worded with the kind the receiving person files the date
// under (re-file, then a same-name custom kind of theirs, then Other kinds), not the owner's stored kind.
func TestSendWordingUsesViewerEffectiveKind(t *testing.T) {
	tests := []struct {
		name      string
		ownerKind int64 // the owner's stored kind for the date
		viewerID  int64 // 1 = the owner, 2 = a recipient
		recipient func(f *sendFx)
		want      string
	}{
		{"owner keeps own stored kind", 4, 1, nil, "Sam Rivera's 31st Gym day is tomorrow"},
		{"recipient with no same-name kind gets Other kinds", 4, 2, func(f *sendFx) {
			f.store.kinds = append(f.store.kinds, fKind{ID: 5, UserID: 2, Name: "Walk"})
		}, "Sam Rivera is tomorrow"},
		{"recipient with a same-name kind gets their own kind name", 4, 2, func(f *sendFx) {
			f.store.kinds = append(f.store.kinds, fKind{ID: 5, UserID: 2, Name: "gym DAY"})
		}, "Sam Rivera's 31st gym DAY is tomorrow"},
		{"re-file beats the same-name kind", 4, 2, func(f *sendFx) {
			f.store.kinds = append(f.store.kinds, fKind{ID: 5, UserID: 2, Name: "gym DAY"})
			f.store.overrides = append(f.store.overrides, fOverride{UserID: 2, BirthdayID: 1, KindID: kindAnniversaryID})
		}, "Sam Rivera's 31st anniversary is tomorrow"},
		{"recipient of a built-in kind keeps the built-in", kindAnniversaryID, 2, nil, "Sam Rivera's 31st anniversary is tomorrow"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			f := newSendFx(t)
			f.store.kinds = append(f.store.kinds, fKind{ID: 4, UserID: 1, Name: "Gym day"})
			f.store.birthdays[0].KindID = tc.ownerKind
			if tc.viewerID == 2 {
				f.store.users["pat@example.test"] = testUserNtfy(2, "pat@example.test", "nu2")
				f.store.shares = append(f.store.shares, fShare{BirthdayID: 1, Email: "pat@example.test"})
				f.store.reminders = append(f.store.reminders, fReminder{BirthdayID: 1, UserID: 2, Offsets: []int16{1}})
				f.p.UserID = 2
			}
			if tc.recipient != nil {
				tc.recipient(f)
			}
			f.mustRun()
			if got := f.n.sent[0].Title; got != tc.want {
				t.Fatalf("title = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestSendUnreadablePayloadIsDropped(t *testing.T) {
	f := newSendFx(t)
	err := f.j.SendReminder(context.Background(), platform.JobRequest{RunID: "R1", Payload: json.RawMessage(`{"birthday_id":`)})
	if err != nil {
		t.Fatalf("err = %v, want nil (a retry cannot fix it)", err)
	}
	f.wantCalls()
	f.wantRows()
}

func TestSendWithoutANotifsClientErrors(t *testing.T) {
	f := newSendFx(t)
	f.j.Notifs = nil
	if err := f.run(); !errors.Is(err, platform.ErrNotifsUnconfigured) {
		t.Fatalf("err = %v", err)
	}
}
