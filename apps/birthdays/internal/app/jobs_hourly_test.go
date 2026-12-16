package app

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// Hourly-scan safety: the 50-minute dedupe TTL lets the next hourly scan re-queue an unsent reminder, and the
// recorded-outcome checks (never the TTL) keep a reminder from being sent twice.

const (
	// scanTimeout mirrors the reminder-scan `timeout: 55s` that TestAppYAMLDeclaresTheReminderContract pins.
	scanTimeout = 55 * time.Second
	// scanPeriod is the hourly schedule the scan runs on (the app.yaml schedule `0 * * * *`).
	scanPeriod = time.Hour
)

// The 55s scan timeout and the 1h period are hard-coded copies of `timeout: 55s` and the hourly schedule in
// app.yaml (scanTimeout above); update them together or this check passes against stale values.
func TestScanDedupeTTLFitsInsideTheHourlyPeriod(t *testing.T) {
	if scanDedupeTTL <= scanTimeout {
		t.Fatalf("scanDedupeTTL = %s, must outlast one scan (%s)", scanDedupeTTL, scanTimeout)
	}
	if scanDedupeTTL+scanTimeout >= scanPeriod {
		t.Fatalf("scanDedupeTTL %s + scan timeout %s reaches the %s period: the next hourly scan could not re-queue", scanDedupeTTL, scanTimeout, scanPeriod)
	}
}

func TestScanPassesTheDedupeTTL(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	f.add(11, 21, 1)
	f.scan(t)
	if len(f.q.calls) != 1 || f.q.calls[0].ttl != scanDedupeTTL {
		t.Fatalf("calls = %+v, want one queued with ttl %s", f.q.calls, scanDedupeTTL)
	}
}

// sendCall runs the send job for one queued call under its own queue id.
func (f *scanFx) sendCall(t *testing.T, c queued, qid string) {
	t.Helper()
	raw, err := json.Marshal(c.payload)
	if err != nil {
		t.Fatal(err)
	}
	req := platform.JobRequest{RunID: "R-" + qid, Job: "send-reminder", Trigger: "queue", QueueID: &qid, Payload: raw}
	if err := f.j.SendReminder(context.Background(), req); err != nil {
		t.Fatalf("send: %v", err)
	}
}

func (f *scanFx) setLAClock(t *testing.T, h, minute int) {
	t.Helper()
	f.j.Clock = zoneClock(t, "America/Los_Angeles", 2026, 11, 20, h, minute)
}

// A key queued at 07:00 is still live at 07:49 (the repeat scan is a duplicate) and expired at 07:51 (re-queued).
func TestScanDedupeKeyBoundaryAt49And51Minutes(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	f.add(11, 21, 1)
	f.scan(t)
	if len(f.q.calls) != 1 {
		t.Fatalf("07:00 scan queued %v, want one", f.keys())
	}
	f.setLAClock(t, 7, 49)
	f.scan(t)
	if len(f.q.calls) != 1 {
		t.Fatalf("07:49 scan queued %v, want the duplicate suppressed", f.keys())
	}
	f.setLAClock(t, 7, 51)
	f.scan(t)
	if len(f.q.calls) != 2 || f.q.calls[0].key != f.q.calls[1].key {
		t.Fatalf("07:51 scan queued %v, want the same key re-queued", f.keys())
	}
}

func TestScanRequeuesAReminderHeldBackByNotYetOnceItsHourArrives(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	var logs bytes.Buffer
	f.j.Logger = slog.New(slog.NewTextHandler(&logs, nil))
	f.add(11, 21, 1)
	f.scan(t)
	if got := strings.Join(f.keys(), ","); got != "rem-1-1-2026-11-21-1" {
		t.Fatalf("first scan queued %q", got)
	}
	first := f.q.calls[0]
	f.zoned("America/Los_Angeles", 10) // the viewer moves the send hour later
	f.sendCall(t, first, "01QUEUE000000000000000001")
	if len(f.n.calls) != 0 || len(f.store.remSent) != 0 {
		t.Fatalf("calls=%v rows=%v, want not_yet with nothing recorded", f.n.calls, f.store.remSent)
	}
	if !strings.Contains(logs.String(), "outcome=not_yet") {
		t.Fatalf("send log lacks outcome=not_yet: %s", logs.String())
	}

	// 07:30: the hour has not arrived, so the scan skips it before it reaches the queue.
	logs.Reset()
	f.q.calls = nil
	f.setLAClock(t, 7, 30)
	f.scan(t)
	if len(f.q.calls) != 0 {
		t.Fatalf("07:30 scan queued %v, want nothing", f.keys())
	}
	if !strings.Contains(logs.String(), "not_yet=1") || !strings.Contains(logs.String(), "duplicates=0") {
		t.Fatalf("07:30 scan log lacks not_yet=1 duplicates=0: %s", logs.String())
	}

	// 10:00: the hour has arrived and the 07:00 key (50 min) has expired: queued exactly once.
	f.setLAClock(t, 10, 0)
	f.scan(t)
	if got := strings.Join(f.keys(), ","); got != "rem-1-1-2026-11-21-1" {
		t.Fatalf("10:00 scan queued %q, want the reminder once", got)
	}
	f.sendCall(t, f.q.calls[0], "01QUEUE000000000000000002")
	if len(f.n.calls) != 1 || len(f.store.remSent) != 1 || f.store.remSent[0].Outcome != "sent" {
		t.Fatalf("calls=%v rows=%v, want exactly one sent", f.n.calls, f.store.remSent)
	}
}

func TestScanAfterASentReminderQueuesNothing(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	f.add(11, 21, 1)
	f.scan(t)
	f.sendQueued(t)
	f.q.calls = nil
	f.setLAClock(t, 8, 0) // the dedupe key has expired; only the sent row can stop it
	f.scan(t)
	if len(f.q.calls) != 0 {
		t.Fatalf("second hourly scan queued %v, want nothing", f.keys())
	}
	if len(f.n.calls) != 1 || len(f.store.remSent) != 1 {
		t.Fatalf("calls=%v rows=%v, want one send and one row", f.n.calls, f.store.remSent)
	}
}

func TestRequeueAfterExpiryOfAnUnsentJobSendsOnce(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	var logs bytes.Buffer
	f.j.Logger = slog.New(slog.NewTextHandler(&logs, nil))
	f.add(11, 21, 1)
	f.scan(t) // job A queued, still unsent
	f.setLAClock(t, 8, 0)
	f.scan(t) // the key expired while A is still queued: job B for the same reminder
	if len(f.q.calls) != 2 || f.q.calls[0].key != f.q.calls[1].key {
		t.Fatalf("queued %v, want the same key twice after expiry", f.keys())
	}
	f.sendCall(t, f.q.calls[0], "01QUEUE000000000000000001")
	f.sendCall(t, f.q.calls[1], "01QUEUE000000000000000002")
	if len(f.n.calls) != 1 || len(f.store.remSent) != 1 {
		t.Fatalf("calls=%v rows=%v, want exactly one send and one row", f.n.calls, f.store.remSent)
	}
	if !strings.Contains(logs.String(), "outcome=already_recorded") {
		t.Fatalf("second job did not log already_recorded: %s", logs.String())
	}
}

// This validates the scan's use of EnqueueUnique (one key per reminder across overlapping scans), not the real queue's
// atomicity: the fake queue serialises enqueues under its own mutex.
func TestConcurrentScansQueueEachKeyOnce(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	f.j.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	const n = 25
	for i := 0; i < n; i++ {
		f.add(11, 21, 1)
	}
	var wg sync.WaitGroup
	errs := make([]error, 2)
	for i := range errs {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			errs[i] = f.j.ReminderScan(context.Background(), platform.JobRequest{})
		}(i)
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	seen := map[string]bool{}
	for _, k := range f.keys() {
		if seen[k] {
			t.Fatalf("key %s queued twice", k)
		}
		seen[k] = true
	}
	if len(f.q.calls) != n {
		t.Fatalf("queued %d, want %d", len(f.q.calls), n)
	}
	f.sendQueued(t)
	if len(f.n.calls) != n || len(f.store.remSent) != n {
		t.Fatalf("sends=%d rows=%d, want %d of each", len(f.n.calls), len(f.store.remSent), n)
	}
}

func TestSendDuplicateAnswerFromNotifsIsRecordedSent(t *testing.T) {
	f := newSendFx(t)
	f.n.dupNext = true
	f.mustRun() // a retryable error would fail here
	f.wantCalls("send")
	f.wantRows("sent")
}

func TestCapRemainderIsQueuedByTheNextHourlyRun(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	var logs bytes.Buffer
	f.j.Logger = slog.New(slog.NewTextHandler(&logs, nil))
	for i := 0; i < 905; i++ {
		f.add(11, 21, 1)
	}
	f.scan(t)
	if len(f.q.calls) != 900 || !strings.Contains(logs.String(), "enqueue cap reached") {
		t.Fatalf("queued %d, want 900 with the cap logged", len(f.q.calls))
	}
	sent := map[string]bool{}
	for _, k := range f.keys() {
		sent[k] = true
	}
	f.sendQueued(t)
	f.q.calls = nil
	f.setLAClock(t, 8, 0)
	f.scan(t)
	if len(f.q.calls) != 5 {
		t.Fatalf("next hourly run queued %d, want the remaining 5", len(f.q.calls))
	}
	for _, k := range f.keys() {
		if sent[k] {
			t.Fatalf("key %s was already sent but queued again", k)
		}
	}
}

func TestScanAtCapVolumeWithManyUnroutableViewersStaysInBudget(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 7)
	f.j.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	for i := 0; i < 300; i++ {
		f.add(6, 15, 1) // not due
	}
	for i := 0; i < 905; i++ {
		f.add(11, 21, 1) // due
	}
	shared := int64(len(f.store.birthdays) + 1)
	f.store.birthdays = append(f.store.birthdays, fBirthday{ID: shared, OwnerID: 1, Name: "Shared", Month: 11, Day: 21})
	for i := 0; i < 1000; i++ {
		id := int64(100 + i)
		email := fmt.Sprintf("u%d@example.test", i)
		f.store.users[email] = testUser(id, email) // no ntfy id, no destination, no rule
		f.store.reminders = append(f.store.reminders, fReminder{BirthdayID: shared, UserID: id, Offsets: []int16{1}})
	}
	ctx, cancel := context.WithTimeout(context.Background(), scanTimeout)
	defer cancel()
	if err := f.j.ReminderScan(ctx, platform.JobRequest{}); err != nil {
		t.Fatal(err)
	}
	if ctx.Err() != nil {
		t.Fatalf("scan outran its %s budget: %v", scanTimeout, ctx.Err())
	}
	if len(f.q.calls) != 900 {
		t.Fatalf("queued %d, want the cap 900", len(f.q.calls))
	}
	for _, c := range f.q.calls {
		if p, ok := c.payload.(reminderPayload); !ok || p.UserID != 1 {
			t.Fatalf("queued %+v, want only the routable viewer", c.payload)
		}
	}
}
