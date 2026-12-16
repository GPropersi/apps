package app

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// shiftedInstant is 15:00 America/Los_Angeles on 2026-11-20 (PST), as the UTC instant a test run is told.
const shiftedInstant = "2026-11-20T23:00:00Z"

// runScanAsTestInstance drives ReminderScan through the real jobs handler on a test instance, so the ctx carries the
// instant exactly as it does in production.
func runScanAsTestInstance(t *testing.T, f *scanFx) {
	t.Helper()
	t.Setenv(platform.TestInstanceEnv, "1")
	h, err := platform.JobsHandler([]byte("s3cret"), f.j.Funcs())
	if err != nil {
		t.Fatal(err)
	}
	body := `{"v":1,"run_id":"r1","job":"reminder-scan","attempt":1,"now":"` + shiftedInstant + `"}`
	req := httptest.NewRequest(http.MethodPost, "/_jobs/reminder-scan", strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer s3cret")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("handler status = %d (%s)", rec.Code, rec.Body.String())
	}
}

func TestScanWithJobInstantPlansAsAFixedClockDoes(t *testing.T) {
	fixed := newScanFx(t, 2026, 11, 20, 15)
	fixed.add(11, 20, 0)
	fixed.scan(t)
	want := fixed.keys()
	if len(want) == 0 {
		t.Fatal("fixed-clock scan enqueued nothing; the comparison would be vacuous")
	}

	shifted := newScanFx(t, 2026, 11, 20, 15)
	shifted.j.Clock = platform.JobClock{}
	shifted.add(11, 20, 0)
	runScanAsTestInstance(t, shifted)
	if got := shifted.keys(); !slices.Equal(got, want) {
		t.Fatalf("shifted scan keys = %v, want %v", got, want)
	}
}

func TestSendReminderSeesTheScansInstant(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 15)
	f.j.Clock = platform.JobClock{}
	f.add(11, 20, 0)
	runScanAsTestInstance(t, f)
	if len(f.q.uniqueCtxs) == 0 {
		t.Fatal("scan did not call EnqueueUnique")
	}
	want, err := time.Parse(time.RFC3339, shiftedInstant)
	if err != nil {
		t.Fatal(err)
	}
	got := f.j.now(f.q.uniqueCtxs[0])
	if d := got.Sub(want); d < 0 || d > time.Second {
		t.Fatalf("send-reminder clock = %s, want within 1s after %s", got.UTC().Format(time.RFC3339Nano), shiftedInstant)
	}
}

// A send-reminder run given a shifted instant behaves as that day: with the real clock the 2026-11-21 occurrence would
// be long past and nothing would send.
func TestSendReminderRunsAtTheShiftedInstant(t *testing.T) {
	f := newSendFx(t)
	f.j.Clock = platform.JobClock{}
	t.Setenv(platform.TestInstanceEnv, "1")
	h, err := platform.JobsHandler([]byte("s3cret"), f.j.Funcs())
	if err != nil {
		t.Fatal(err)
	}
	body := `{"v":1,"run_id":"r1","job":"send-reminder","attempt":1,"trigger":"queue","queue_id":"01QUEUE000000000000000001",` +
		`"now":"2026-11-20T16:00:00Z","payload":{"birthday_id":1,"user_id":1,"occurrence":"2026-11-21","offset_days":1}}`
	req := httptest.NewRequest(http.MethodPost, "/_jobs/send-reminder", strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer s3cret")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("handler status = %d (%s)", rec.Code, rec.Body.String())
	}
	if len(f.n.calls) == 0 {
		t.Fatal("nothing was sent: the shifted instant did not reach SendReminder")
	}
}

func TestScanSummaryLogsTheShiftedNow(t *testing.T) {
	f := newScanFx(t, 2026, 11, 20, 15)
	f.j.Clock = platform.JobClock{}
	var buf bytes.Buffer
	f.j.Logger = slog.New(slog.NewTextHandler(&buf, nil))
	f.add(11, 20, 0)
	runScanAsTestInstance(t, f)
	if want := "now=" + shiftedInstant; !strings.Contains(buf.String(), want) {
		t.Fatalf("scan log lacks %q:\n%s", want, buf.String())
	}
}

func TestJobsWithNilClockUsesTheJobClock(t *testing.T) {
	j := &Jobs{}
	if d := time.Since(j.now(context.Background())); d < 0 || d > time.Second {
		t.Fatalf("nil-Clock now is %s off real time", d)
	}
}
