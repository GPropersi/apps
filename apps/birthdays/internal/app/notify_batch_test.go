package app

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"testing"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

const (
	nbSender    = "sam@example.test"
	nbRecipient = "rae@example.test"
)

// notifyFx: Sam (id 1) sent Rae (id 2, ntfy set up) batch 5 holding `items` dates.
type notifyFx struct {
	t     *testing.T
	store *fakeStore
	n     *fakeSender
	j     *Jobs
	logs  *strings.Builder
}

func newNotifyFx(t *testing.T, items int) *notifyFx {
	t.Helper()
	store := newFakeStore()
	store.users[nbSender] = testUser(1, nbSender)
	store.users[nbRecipient] = testUserNtfy(2, nbRecipient, "nu2")
	store.sendBatches = []fSendBatch{{ID: 5, SenderID: 1, RecipientID: 2}}
	for i := 1; i <= items; i++ {
		store.sendItems = append(store.sendItems, fSendItem{ID: int64(i), BatchID: 5, Name: "N", Month: 1, Day: 2})
	}
	f := &notifyFx{t: t, store: store, n: &fakeSender{}, logs: &strings.Builder{}}
	f.j = newJobs(store)
	f.j.Notifs = f.n
	f.j.Logger = slog.New(slog.NewTextHandler(f.logs, nil))
	return f
}

func (f *notifyFx) runPayload(raw []byte) error {
	f.t.Helper()
	err := f.j.NotifyBatch(context.Background(), platform.JobRequest{RunID: "R1", Job: "notify-batch", Trigger: "queue", Payload: raw})
	if len(f.n.calls) > 4 {
		f.t.Fatalf("notifs calls = %v, the cap is four", f.n.calls)
	}
	return err
}

func (f *notifyFx) run() error {
	f.t.Helper()
	return f.runPayload([]byte(`{"batch_id":5}`))
}

func (f *notifyFx) mustRun() {
	f.t.Helper()
	if err := f.run(); err != nil {
		f.t.Fatalf("notify: %v", err)
	}
}

func (f *notifyFx) wantCalls(calls ...string) {
	f.t.Helper()
	if strings.Join(f.n.calls, ",") != strings.Join(calls, ",") {
		f.t.Fatalf("notifs calls = %v, want %v", f.n.calls, calls)
	}
}

func (f *notifyFx) addDest(notifsID int64) {
	f.store.dests = append(f.store.dests, fDest{ID: notifsID + 100, UserID: 2, NotifsID: notifsID, Kind: "discord", Label: "d", Hint: "abc"})
}

func (f *notifyFx) setNtfy(on bool) {
	u := f.store.users[nbRecipient]
	u.NtfyUserID.Valid = on
	f.store.users[nbRecipient] = u
}

func (f *notifyFx) wantLog(sub string) {
	f.t.Helper()
	if !strings.Contains(f.logs.String(), sub) {
		f.t.Fatalf("log lacks %q:\n%s", sub, f.logs.String())
	}
}

func TestNotifyBatchDropsBadInput(t *testing.T) {
	for name, payload := range map[string]string{"unreadable": `{`, "zero id": `{"batch_id":0}`, "empty": `{}`, "negative": `{"batch_id":-3}`} {
		t.Run(name, func(t *testing.T) {
			f := newNotifyFx(t, 1)
			if err := f.runPayload([]byte(payload)); err != nil {
				t.Fatalf("err = %v, want nil", err)
			}
			f.wantCalls()
			f.wantLog("level=ERROR")
		})
	}
	t.Run("batch gone", func(t *testing.T) {
		f := newNotifyFx(t, 1)
		f.store.sendBatches = nil
		f.mustRun()
		f.wantCalls()
		f.wantLog("outcome=gone")
	})
	t.Run("nil notifs", func(t *testing.T) {
		f := newNotifyFx(t, 1)
		f.j.Notifs = nil
		if err := f.run(); !errors.Is(err, platform.ErrNotifsUnconfigured) {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("no destination at all", func(t *testing.T) {
		f := newNotifyFx(t, 1)
		f.setNtfy(false)
		f.mustRun()
		f.wantCalls()
		f.wantLog("outcome=skipped")
		f.wantLog("nowhere_to_send")
	})
}

func (f *notifyFx) setDefaultNtfy(mode string) {
	u := f.store.users[nbRecipient]
	u.DefaultNtfy = mode
	f.store.users[nbRecipient] = u
}

func TestNotifyBatchDefaultOff(t *testing.T) {
	t.Run("no destination is skipped routed_off", func(t *testing.T) {
		f := newNotifyFx(t, 1)
		f.setDefaultNtfy("off")
		f.mustRun()
		f.wantCalls()
		f.wantLog("outcome=skipped")
		f.wantLog("routed_off")
	})
	t.Run("an invalid default never sends", func(t *testing.T) {
		f := newNotifyFx(t, 1)
		f.setDefaultNtfy("loud")
		f.addDest(501)
		f.mustRun()
		f.wantCalls()
		f.wantLog("no_route")
	})
	t.Run("a live destination is sent personal only", func(t *testing.T) {
		f := newNotifyFx(t, 1)
		f.setDefaultNtfy("off")
		f.addDest(501)
		f.mustRun()
		f.wantCalls("send")
		if m := f.n.sent[0]; m.Via != "personal" || len(m.PersonalDestinationIDs) != 1 {
			t.Fatalf("send = via %q ids %v", m.Via, m.PersonalDestinationIDs)
		}
	})
}

func TestNotifyBatchMessage(t *testing.T) {
	for _, tc := range []struct {
		name         string
		ntfy         bool
		dests        int
		via, channel string
		ids          []int64
	}{
		{"ntfy only", true, 0, "ntfy", "all", nil},
		{"personal only", false, 2, "personal", "all", []int64{501, 502}},
		{"both", true, 1, "both", "all", []int64{501}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newNotifyFx(t, 12)
			f.setNtfy(tc.ntfy)
			for i := 0; i < tc.dests; i++ {
				f.addDest(int64(501 + i))
			}
			f.mustRun()
			f.wantCalls("send")
			m := f.n.sent[0]
			if m.Via != tc.via || m.Channel != tc.channel || fmt.Sprint(m.PersonalDestinationIDs) != fmt.Sprint(tc.ids) {
				t.Fatalf("message = %+v", m)
			}
			if m.Title != nbSender+" sent you 12 dates" || m.Body != "Open Dates to review them." ||
				m.IdempotencyKey != "batch-5" || m.Recipient != nbRecipient {
				t.Fatalf("message = %+v", m)
			}
		})
	}
	t.Run("singular", func(t *testing.T) {
		f := newNotifyFx(t, 1)
		f.mustRun()
		if got := f.n.sent[0].Title; got != nbSender+" sent you 1 date" {
			t.Fatalf("title = %q", got)
		}
	})
	t.Run("duplicate answer is success", func(t *testing.T) {
		f := newNotifyFx(t, 2)
		f.n.dupNext = true
		f.mustRun()
		f.wantCalls("send")
	})
	t.Run("a rerun sends again with the same key", func(t *testing.T) {
		f := newNotifyFx(t, 2)
		f.mustRun()
		f.mustRun()
		if len(f.n.sent) != 2 || f.n.sent[0].IdempotencyKey != "batch-5" || f.n.sent[1].IdempotencyKey != "batch-5" {
			t.Fatalf("sent = %+v", f.n.sent)
		}
	})
	t.Run("logs carry no email", func(t *testing.T) {
		f := newNotifyFx(t, 2)
		f.mustRun()
		f.n.sendResults = []error{nerr(400, "bad")}
		f.mustRun()
		f.wantLog("notify batch: start")
		f.wantLog("outcome=sent")
		f.wantLog("outcome=failed")
		for _, e := range []string{nbSender, nbRecipient, "example.test"} {
			if strings.Contains(f.logs.String(), e) {
				t.Fatalf("log leaks %q:\n%s", e, f.logs.String())
			}
		}
	})
}

func TestNotifyBatchErrors(t *testing.T) {
	t.Run("publisher 422 mints then resends", func(t *testing.T) {
		f := newNotifyFx(t, 2)
		f.n.sendResults = []error{errNoPublisher, nil}
		f.mustRun()
		f.wantCalls("send", "mint", "send")
	})
	t.Run("mint failure is an error", func(t *testing.T) {
		f := newNotifyFx(t, 2)
		f.n.sendResults = []error{errNoPublisher}
		f.n.publisher = nerr(500, "x")
		if err := f.run(); err == nil {
			t.Fatal("want an error")
		}
		f.wantCalls("send", "mint")
	})
	t.Run("retryable 5xx is an error", func(t *testing.T) {
		f := newNotifyFx(t, 2)
		f.n.sendResults = []error{nerr(503, "x")}
		if err := f.run(); err == nil {
			t.Fatal("want an error")
		}
		f.wantCalls("send")
	})
	t.Run("permanent 4xx is logged and dropped", func(t *testing.T) {
		f := newNotifyFx(t, 2)
		f.n.sendResults = []error{nerr(400, "x")}
		f.mustRun()
		f.wantCalls("send")
		f.wantLog("outcome=failed")
	})
	t.Run("store error is returned", func(t *testing.T) {
		f := newNotifyFx(t, 2)
		f.j.Store = failingBatchStore{f.store}
		if err := f.run(); err == nil {
			t.Fatal("want an error")
		}
		f.wantCalls()
	})
	t.Run("list destinations error is returned", func(t *testing.T) {
		f := newNotifyFx(t, 2)
		f.j.Store = failingDestinationsStore{f.store}
		if err := f.run(); err == nil {
			t.Fatal("want an error")
		}
		f.wantCalls()
	})
}

func TestNotifyBatchFirstSend422(t *testing.T) {
	t.Run("one stale and one survivor: resend to the survivor", func(t *testing.T) {
		f := newNotifyFx(t, 3)
		f.addDest(501)
		f.addDest(502)
		f.n.sendResults = []error{errNoPersonalDst, nil}
		f.n.state = map[int64]platform.DestinationState{501: platform.DestUndeliverable, 502: platform.DestDeliverable}
		f.mustRun()
		f.wantCalls("send", "lookup", "send")
		if !f.store.dests[0].Stale || f.store.dests[1].Stale {
			t.Fatalf("dests = %+v", f.store.dests)
		}
		if m := f.n.sent[1]; m.Via != "both" || fmt.Sprint(m.PersonalDestinationIDs) != "[502]" || m.IdempotencyKey != "batch-5" {
			t.Fatalf("resend = %+v", m)
		}
	})
	t.Run("no survivor and ntfy: resend over ntfy with the fallback line", func(t *testing.T) {
		f := newNotifyFx(t, 3)
		f.addDest(501)
		f.n.sendResults = []error{errNoPersonalDst, nil}
		f.n.state = map[int64]platform.DestinationState{501: platform.DestUndeliverable}
		f.mustRun()
		f.wantCalls("send", "lookup", "send")
		m := f.n.sent[1]
		if m.Via != "ntfy" || len(m.PersonalDestinationIDs) != 0 || !strings.Contains(m.Body, "Discord not delivered") ||
			!strings.HasPrefix(m.Body, "Open Dates to review them.\n") {
			t.Fatalf("resend = %+v", m)
		}
	})
	t.Run("nothing removed or staled: permanent", func(t *testing.T) {
		f := newNotifyFx(t, 3)
		f.addDest(501)
		f.n.sendResults = []error{errNoPersonalDst}
		f.n.state = map[int64]platform.DestinationState{501: platform.DestDeliverable}
		f.mustRun()
		f.wantCalls("send", "lookup")
		f.wantLog("outcome=failed")
	})
	t.Run("second personal 422 is permanent", func(t *testing.T) {
		f := newNotifyFx(t, 3)
		f.addDest(501)
		f.addDest(502)
		f.n.sendResults = []error{errNoPersonalDst, errNoPersonalDst}
		f.n.state = map[int64]platform.DestinationState{501: platform.DestUndeliverable, 502: platform.DestDeliverable}
		f.mustRun()
		f.wantCalls("send", "lookup", "send")
		f.wantLog("outcome=failed")
	})
	t.Run("no ids on a personal 422 is permanent", func(t *testing.T) {
		f := newNotifyFx(t, 3)
		f.n.sendResults = []error{errNoPersonalDst}
		f.mustRun()
		f.wantCalls("send")
		f.wantLog("outcome=failed")
	})
	t.Run("re-plan with nowhere to send: logged, no resend", func(t *testing.T) {
		f := newNotifyFx(t, 3)
		f.setNtfy(false)
		f.addDest(501)
		f.n.sendResults = []error{errNoPersonalDst}
		f.n.state = map[int64]platform.DestinationState{501: platform.DestUndeliverable}
		f.mustRun()
		f.wantCalls("send", "lookup")
		f.wantLog("outcome=skipped")
	})
	t.Run("resend after the re-plan fails with 5xx: error", func(t *testing.T) {
		f := newNotifyFx(t, 3)
		f.addDest(501)
		f.addDest(502)
		f.n.sendResults = []error{errNoPersonalDst, nerr(503, "x")}
		f.n.state = map[int64]platform.DestinationState{501: platform.DestUndeliverable, 502: platform.DestDeliverable}
		if err := f.run(); err == nil {
			t.Fatal("want an error")
		}
		f.wantCalls("send", "lookup", "send")
	})
	t.Run("lookup failure is an error", func(t *testing.T) {
		f := newNotifyFx(t, 3)
		f.addDest(501)
		f.n.sendResults = []error{errNoPersonalDst}
		f.n.lookupErr = nerr(500, "x")
		if err := f.run(); err == nil {
			t.Fatal("want an error")
		}
	})
}

func TestNotifyBatchAfterMint422(t *testing.T) {
	t.Run("with ids: stale call made, error returned", func(t *testing.T) {
		f := newNotifyFx(t, 3)
		f.addDest(501)
		f.n.sendResults = []error{errNoPublisher, errNoPersonalDst}
		f.n.state = map[int64]platform.DestinationState{501: platform.DestUndeliverable}
		if err := f.run(); err == nil {
			t.Fatal("want an error")
		}
		f.wantCalls("send", "mint", "send", "lookup")
		if !f.store.dests[0].Stale {
			t.Fatalf("dests = %+v", f.store.dests)
		}
	})
	t.Run("without ids: error returned, nothing staled", func(t *testing.T) {
		f := newNotifyFx(t, 3)
		f.n.sendResults = []error{errNoPublisher, errNoPersonalDst}
		if err := f.run(); err == nil {
			t.Fatal("want an error")
		}
		f.wantCalls("send", "mint", "send")
	})
}

// failingDestinationsStore makes ListDestinations fail with a database error.
type failingDestinationsStore struct{ *fakeStore }

func (failingDestinationsStore) ListDestinations(context.Context, int64) ([]db.ListDestinationsRow, error) {
	return nil, errors.New("db down")
}

// failingBatchStore makes GetNotifyBatchContext fail with a database error.
type failingBatchStore struct{ *fakeStore }

func (failingBatchStore) GetNotifyBatchContext(context.Context, int64) (db.GetNotifyBatchContextRow, error) {
	return db.GetNotifyBatchContextRow{}, errors.New("db down")
}
