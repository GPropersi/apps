package app

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// expireNow is the job clock of every expire-pending test.
var expireNow = time.Date(2026, 12, 27, 15, 20, 0, 0, time.UTC)

// expireFx: Sam (id 1) sent Rae (id 2) batches at several ages; the job clock is expireNow.
type expireFx struct {
	t     *testing.T
	store *fakeStore
	j     *Jobs
	logs  *strings.Builder
}

func newExpireFx(t *testing.T) *expireFx {
	t.Helper()
	store := newFakeStore()
	store.users[nbSender] = testUser(1, nbSender)
	store.users[nbRecipient] = testUser(2, nbRecipient)
	f := &expireFx{t: t, store: store, logs: &strings.Builder{}}
	f.j = newJobs(store)
	f.j.Clock = fixedClock(expireNow)
	f.j.Logger = slog.New(slog.NewTextHandler(f.logs, nil))
	return f
}

// batch adds batch id created `age` before expireNow, with two items.
func (f *expireFx) batch(id int64, age time.Duration) {
	f.store.sendBatches = append(f.store.sendBatches, fSendBatch{ID: id, SenderID: 1, RecipientID: 2, CreatedAt: expireNow.Add(-age)})
	for i := int64(1); i <= 2; i++ {
		f.store.sendItems = append(f.store.sendItems, fSendItem{ID: id*10 + i, BatchID: id, Name: "N", Month: 1, Day: 2})
	}
}

func (f *expireFx) run() error {
	return f.j.ExpirePending(context.Background(), platform.JobRequest{RunID: "R1", Job: "expire-pending", Trigger: "schedule", Attempt: 1})
}

func (f *expireFx) mustRun() {
	f.t.Helper()
	if err := f.run(); err != nil {
		f.t.Fatalf("expire-pending: %v", err)
	}
}

func (f *expireFx) logsWant(sub string) {
	f.t.Helper()
	if !strings.Contains(f.logs.String(), sub) {
		f.t.Fatalf("log lacks %q:\n%s", sub, f.logs.String())
	}
}

func (f *expireFx) batchIDs() []int64 {
	var ids []int64
	for _, b := range f.store.sendBatches {
		ids = append(ids, b.ID)
	}
	slices.Sort(ids)
	return ids
}

func (f *expireFx) itemCount(batchID int64) int {
	n := 0
	for _, it := range f.store.sendItems {
		if it.BatchID == batchID {
			n++
		}
	}
	return n
}

func TestExpirePendingBoundary(t *testing.T) {
	const day = 24 * time.Hour
	f := newExpireFx(t)
	f.batch(1, 30*day)
	f.batch(2, 31*day)
	f.batch(3, 30*day-time.Hour)
	f.batch(4, 29*day+23*time.Hour)
	f.mustRun()
	if got := f.batchIDs(); !slices.Equal(got, []int64{3, 4}) {
		t.Fatalf("surviving batches = %v, want [3 4]", got)
	}
	for _, id := range []int64{1, 2} {
		if n := f.itemCount(id); n != 0 {
			t.Errorf("expired batch %d kept %d items", id, n)
		}
	}
	for _, id := range []int64{3, 4} {
		if n := f.itemCount(id); n != 2 {
			t.Errorf("kept batch %d has %d items, want 2", id, n)
		}
	}
	f.logsWant("deleted=2")
}

func TestExpirePendingLeavesLinkGroupsAlone(t *testing.T) {
	f := newExpireFx(t)
	f.store.linkGroups = []int64{7}
	f.store.birthdays = append(f.store.birthdays, fBirthday{ID: 100, OwnerID: 1, Name: "N", Month: 1, Day: 2, LinkGroupID: 7})
	f.batch(1, 40*24*time.Hour)
	f.store.sendItems[0].LinkGroupID = 7
	f.store.sendItems[0].SourceBirthdayID = 100
	f.mustRun()
	if len(f.store.sendBatches) != 0 {
		t.Fatalf("batch survived: %v", f.store.sendBatches)
	}
	if !slices.Equal(f.store.linkGroups, []int64{7}) {
		t.Fatalf("linkGroups = %v, want [7]", f.store.linkGroups)
	}
	found := false
	for _, b := range f.store.birthdays {
		if b.ID == 100 {
			found = true
			if b.LinkGroupID != 7 {
				t.Fatalf("birthday link group = %d, want 7", b.LinkGroupID)
			}
		}
	}
	if !found {
		t.Fatal("birthday 100 vanished")
	}
}

func TestExpirePendingSecondRunDeletesNothing(t *testing.T) {
	f := newExpireFx(t)
	f.batch(1, 40*24*time.Hour)
	f.mustRun()
	f.logs.Reset()
	f.mustRun()
	f.logsWant("deleted=0")
	if len(f.store.sendBatches) != 0 {
		t.Fatalf("batches = %v", f.store.sendBatches)
	}
}

func TestExpirePendingLogsAndCutoff(t *testing.T) {
	f := newExpireFx(t)
	f.batch(1, 40*24*time.Hour)
	f.mustRun()
	cutoff := expireNow.Add(-720 * time.Hour).UTC().Format(time.RFC3339)
	f.logsWant("expire pending: start")
	f.logsWant("expire pending: end")
	f.logsWant("cutoff=" + cutoff)
	f.logsWant("deleted=1")
	f.logsWant("duration_ms=")
	f.logsWant("run_id=R1")
	if strings.Contains(f.logs.String(), "@") || strings.Contains(f.logs.String(), nbSender) || strings.Contains(f.logs.String(), nbRecipient) {
		t.Fatalf("log leaks an email:\n%s", f.logs.String())
	}
}

func TestExpirePendingStoreError(t *testing.T) {
	f := newExpireFx(t)
	f.batch(1, 40*24*time.Hour)
	f.store.failExpire = errBoom
	err := f.run()
	if err == nil || !errors.Is(err, errBoom) || !strings.HasPrefix(err.Error(), "expire pending: ") {
		t.Fatalf("err = %v, want wrapped errBoom", err)
	}
	f.logsWant("expire pending: failed")
	if len(f.store.sendBatches) != 1 {
		t.Fatalf("a failed run deleted batches: %v", f.store.sendBatches)
	}
	if len(f.store.jobRuns) != 0 {
		t.Fatalf("job_runs written: %v", f.store.jobRuns)
	}
}

func TestExpirePendingEmptyStoreAndNoJobRun(t *testing.T) {
	f := newExpireFx(t)
	f.mustRun()
	f.logsWant("deleted=0")
	f.batch(1, 40*24*time.Hour)
	f.mustRun()
	if len(f.store.jobRuns) != 0 {
		t.Fatalf("job_runs written after success: %v", f.store.jobRuns)
	}
}

// The cutoff follows the test-instance "now" in the request, not wall time.
func TestExpirePendingFollowsTheJobInstant(t *testing.T) {
	f := newExpireFx(t)
	f.j.Clock = platform.JobClock{}
	// Created 20 days before the shifted instant: kept at it, but it is far older than 30 days against wall time.
	shifted, err := time.Parse(time.RFC3339, "2026-01-30T12:00:00Z")
	if err != nil {
		t.Fatal(err)
	}
	f.store.sendBatches = []fSendBatch{
		{ID: 1, SenderID: 1, RecipientID: 2, CreatedAt: shifted.Add(-20 * 24 * time.Hour)},
		{ID: 2, SenderID: 1, RecipientID: 2, CreatedAt: shifted.Add(-31 * 24 * time.Hour)},
	}
	t.Setenv(platform.TestInstanceEnv, "1")
	h, err := platform.JobsHandler([]byte("s3cret"), f.j.Funcs())
	if err != nil {
		t.Fatal(err)
	}
	body := `{"v":1,"run_id":"r1","job":"expire-pending","trigger":"schedule","attempt":1,"now":"2026-01-30T12:00:00Z"}`
	req := httptest.NewRequest(http.MethodPost, "/_jobs/expire-pending", strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer s3cret")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("handler status = %d (%s)", rec.Code, rec.Body.String())
	}
	if got := f.batchIDs(); !slices.Equal(got, []int64{1}) {
		t.Fatalf("surviving batches = %v, want [1]", got)
	}
}
