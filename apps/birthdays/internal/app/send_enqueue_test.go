package app

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

// enqueueSetup is a harness with Alice (sender) holding one date and Bob (recipient) known, and a clock that never
// meets the send limiter.
func enqueueSetup(t *testing.T) (*harness, viewer, int64) {
	t.Helper()
	hn := newHarness(t)
	hn.stepClock()
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	return hn, a, d.ID
}

func TestSendEnqueuesOneNotifyBatch(t *testing.T) {
	hn, a, id := enqueueSetup(t)
	res := hn.wantSend(a, sendBody(bob, false, id), "")
	if res.batchID == 0 {
		t.Fatalf("result %+v", res)
	}
	if len(hn.queue.calls) != 1 {
		t.Fatalf("queued %d jobs, want 1", len(hn.queue.calls))
	}
	c := hn.queue.calls[0]
	if c.job != "notify-batch" || c.key != fmt.Sprintf("batch-%d", res.batchID) || c.ttl != 24*time.Hour {
		t.Fatalf("call = %+v", c)
	}
	if p, ok := c.payload.(notifyBatchPayload); !ok || p.BatchID != res.batchID {
		t.Fatalf("payload = %#v", c.payload)
	}
}

func TestSendEnqueuesNothingWithoutABatch(t *testing.T) {
	t.Run("all skipped", func(t *testing.T) {
		hn, a, id := enqueueSetup(t)
		hn.store.linkGroups = []int64{1}
		for i := range hn.store.birthdays {
			hn.store.birthdays[i].LinkGroupID = 1
		}
		bobID := hn.store.users[bob].ID
		hn.store.birthdays = append(hn.store.birthdays, fBirthday{ID: 900, OwnerID: bobID, Name: "x", Month: 1, Day: 1, LinkGroupID: 1})
		res := hn.wantSend(a, sendBody(bob, true, id), "")
		if res.batchID != 0 || res.skipped != 1 {
			t.Fatalf("result %+v", res)
		}
		if len(hn.queue.calls) != 0 {
			t.Fatalf("queued %+v", hn.queue.calls)
		}
	})
	t.Run("refusals", func(t *testing.T) {
		hn, a, id := enqueueSetup(t)
		hn.wantSend(a, `{}`, sendEmpty)
		hn.wantSend(a, sendBody(alice, false, id), sendSelf)
		hn.wantSend(a, sendBody(dan, false, id), sendUnknownRecipient)
		hn.wantSend(a, sendBody(bob, false, id+999), sendNotFound)
		if len(hn.queue.calls) != 0 {
			t.Fatalf("queued %+v", hn.queue.calls)
		}
	})
	t.Run("pending cap rollback", func(t *testing.T) {
		hn, a, id := enqueueSetup(t)
		for i := 0; i < maxPendingPerPair; i++ {
			hn.store.sendBatches = append(hn.store.sendBatches, fSendBatch{ID: int64(i + 1), SenderID: a.user.ID, RecipientID: hn.store.users[bob].ID})
		}
		hn.wantSend(a, sendBody(bob, false, id), sendPendingPair)
		if len(hn.queue.calls) != 0 {
			t.Fatalf("queued %+v", hn.queue.calls)
		}
	})
	t.Run("transaction error", func(t *testing.T) {
		hn, a, id := enqueueSetup(t)
		hn.store.failInsertSendBatch = errors.New("boom")
		if _, err := hn.srv.sendCopies(context.Background(), a, []byte(sendBody(bob, false, id))); err == nil {
			t.Fatal("want an error")
		}
		if len(hn.queue.calls) != 0 {
			t.Fatalf("queued %+v", hn.queue.calls)
		}
	})
}

func TestSendSurvivesEnqueueFailure(t *testing.T) {
	t.Run("queue error", func(t *testing.T) {
		hn, a, id := enqueueSetup(t)
		hn.queue.err = errors.New("redis down")
		res := hn.wantSend(a, sendBody(bob, false, id), "")
		if res.batchID == 0 || len(hn.store.sendBatches) != 1 {
			t.Fatalf("result %+v", res)
		}
		if !strings.Contains(hn.logs.String(), "level=ERROR") || !strings.Contains(hn.logs.String(), "notify batch: enqueue failed") {
			t.Fatalf("no ERROR logged:\n%s", hn.logs.String())
		}
	})
	t.Run("queue full", func(t *testing.T) {
		hn, a, id := enqueueSetup(t)
		hn.queue.fullAfter = 1
		hn.queue.calls = append(hn.queue.calls, queued{job: "send-reminder"}) // the queue already holds one job
		res := hn.wantSend(a, sendBody(bob, false, id), "")
		if res.batchID == 0 {
			t.Fatalf("result %+v", res)
		}
		if !strings.Contains(hn.logs.String(), "level=ERROR") || !strings.Contains(hn.logs.String(), "full=true") {
			t.Fatalf("no ERROR logged:\n%s", hn.logs.String())
		}
	})
	t.Run("nil queue", func(t *testing.T) {
		hn, a, id := enqueueSetup(t)
		hn.srv.Queue = nil
		res := hn.wantSend(a, sendBody(bob, false, id), "")
		if res.batchID == 0 {
			t.Fatalf("result %+v", res)
		}
		if !strings.Contains(hn.logs.String(), "level=WARN") || !strings.Contains(hn.logs.String(), "notify batch: no queue") {
			t.Fatalf("no WARN logged:\n%s", hn.logs.String())
		}
	})
}

func TestEnqueueBatchNotifyIsDeduped(t *testing.T) {
	hn := newHarness(t)
	hn.srv.enqueueBatchNotify(context.Background(), 7)
	hn.srv.enqueueBatchNotify(context.Background(), 7)
	if len(hn.queue.calls) != 1 || len(hn.queue.uniqueCtxs) != 2 {
		t.Fatalf("calls %d, enqueue attempts %d, want 1 and 2", len(hn.queue.calls), len(hn.queue.uniqueCtxs))
	}
}

func TestSendEnqueuesAfterCommitEvenWhenTheRequestIsCancelled(t *testing.T) {
	hn, a, id := enqueueSetup(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	res, err := hn.srv.sendCopies(ctx, a, []byte(sendBody(bob, false, id)))
	if err != nil || res.batchID == 0 {
		t.Fatalf("res %+v err %v", res, err)
	}
	if len(hn.queue.calls) != 1 || len(hn.queue.uniqueCtxs) != 1 {
		t.Fatalf("queued %d", len(hn.queue.calls))
	}
	if err := hn.queue.uniqueErrs[0]; err != nil {
		t.Fatalf("the enqueue ctx was already done at the call: %v", err)
	}
	dl := hn.queue.uniqueDeadlines[0]
	if dl.IsZero() || time.Until(dl) > notifyBatchEnqueueTimeout || !dl.After(time.Now().Add(-time.Minute)) {
		t.Fatalf("deadline = %v, want one within %v of now", dl, notifyBatchEnqueueTimeout)
	}
}
